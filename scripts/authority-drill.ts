#!/usr/bin/env node
// Round 85 (#319 Phase 1): an isolated drill for the single authority. It only ever builds a scratch
// home under the OS temp directory. It proves the end-to-end path — commit, export, re-import,
// recovery — and prints one machine-readable line per check. Raw numbers, not a timing gate.
//
//   node scripts/authority-drill.ts
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ThreadEnvelope } from "@cafe/protocol";
import { runDaemon } from "../packages/daemon/src/index.ts";
import { Store } from "../packages/daemon/src/store.ts";

type Check = { name: string; ok: boolean; detail?: string };
const checks: Check[] = [];
const check = (name: string, ok: boolean, detail?: string) => { checks.push({ name, ok, ...(detail ? { detail } : {}) }); };

async function main() {
  const home = mkdtempSync(join(tmpdir(), "cafe-p2-drill-"));
  try {
    // The daemon owns config + Store; there is no authority switch any more.
    const { writeFileSync } = await import("node:fs");
    writeFileSync(join(home, "config.yml"), "mode: root\nhost: drill\nport: 0\ndiscovery: false\nsecurity:\n  mode: plaintext\n");
    const running = await runDaemon({ home, noSupervisor: true });
    const store = running.daemon.store;
    const base = `http://127.0.0.1:${running.server.port}`;
    const meta = async (path: string) => (await (await fetch(`${base}${path}`)).json()) as Record<string, unknown>;

    const created = (orderId: string, threadId: string): ThreadEnvelope =>
      ({ eventId: `created-${orderId}`, host: "drill", at: Date.now(), threadId, orderId, event: { type: "order.created", order: { orderId, threadId, from: { id: "cli:1", address: "cli@drill", host: "drill" }, body: "drill question " + orderId, kind: "order", turn: 1, createdAt: Date.now() } } } as unknown as ThreadEnvelope);

    check("daemon starts", running.daemon.metrics() !== undefined);

    // Create → assign → deliver → ack → reply → close as events through the real Store append path.
    const threadId = "drill-thread";
    const file = store.threadFile(threadId, Date.now());
    const orderId = "drill-order";
    const push = (env: ThreadEnvelope) => store.appendEvent(file, env);
    const first = created(orderId, threadId);
    push(first);
    // Round 86: `appendEvent` stamps the replication position onto the envelope, so a replay of the
    // same event must clone it *after* the write, or the json differs and is (correctly) a conflict.
    const retryDuplicate = JSON.parse(JSON.stringify(first)) as ThreadEnvelope;
    push({ eventId: "assigned-1", host: "drill", at: Date.now(), threadId, orderId, event: { type: "order.assigned", assignment: { assignmentId: "as-1", targetAgentId: "a", targetHostId: "drill", bodyHash: "0".repeat(64) } } } as unknown as ThreadEnvelope);
    push({ eventId: "delivered-1", host: "drill", at: Date.now(), threadId, orderId, event: { type: "order.delivered", agentId: "a", assignmentId: "as-1" } } as unknown as ThreadEnvelope);
    push({ eventId: "acked-1", host: "drill", at: Date.now(), threadId, orderId, event: { type: "order.acked", agentId: "a", assignmentId: "as-1" } } as unknown as ThreadEnvelope);
    push({ eventId: "final-1", host: "drill", at: Date.now(), threadId, orderId, event: { type: "order.replied", agentId: "a", text: "the answer", final: true, assignmentId: "as-1" } } as unknown as ThreadEnvelope);
    push({ eventId: "closed-1", host: "drill", at: Date.now(), threadId, orderId, event: { type: "order.closed", status: "done" } } as unknown as ThreadEnvelope);

    check("all six events are readable from events", store.readEventsFromSeq(threadId, 0).length === 6);
    check("the export holds the same six events", readFileSync(file, "utf8").trim().split("\n").length === 6);
    check("the close is found", store.readOrderClose(file, orderId)?.eventId === "closed-1");
    const markers = store.readOrderResultMarkers(file, orderId);
    check("result markers find the final reply", markers.finalReplyAt !== undefined);

    // Exact old-order read after appended history does not depend on the thread length.
    push({ eventId: "reply-late", host: "drill", at: Date.now(), threadId, orderId, event: { type: "order.replied", agentId: "a", text: "late", final: false } } as unknown as ThreadEnvelope);
    check("readOrderEvents still slices from the creation window", store.readOrderEvents(file, orderId).length >= 6);

    // Idempotent retry of the same event id + json is a no-op.
    const before = store.readEvents(file).length;
    push(retryDuplicate);
    check("same-id same-json replay is a no-op", store.readEvents(file).length === before);

    // A line an external writer appended to the export file is picked up on the next read.
    const { appendFileSync } = await import("node:fs");
    const orphan = { eventId: "orphan-1", host: "drill", at: Date.now(), threadId, orderId, event: { type: "order.replied", agentId: "a", text: "orphan", final: false } };
    appendFileSync(file, JSON.stringify(orphan) + "\n");
    check("an external append is re-imported", store.readEvents(file).some((e) => e.eventId === "orphan-1"));

    // The export watermark is honest: nothing lags after the writes above.
    const metrics = store.eventsMetrics();
    check("no export lag after the appends", metrics.exportLagSeq === 0, String(metrics.exportLagSeq));

    // Delete the file: the authority still answers, because it is the source.
    rmSync(file, { force: true });
    check("reads survive deleting the export file", store.readOrderClose(file, orderId)?.eventId === "closed-1");

    // A pruned Thread must leave no export watermark, or a recreated one never exports.
    check("a pruned Thread leaves no export watermark", (() => {
      const metaRow = { threadId, orderId, kind: "order", from: { id: "cli:1", address: "cli@drill", host: "drill" }, targets: [], status: "done", summary: "s", createdAt: Date.now(), file, turns: 1, replies: [], declines: [] } as never;
      store.deleteThreads([metaRow]);
      return store.lastSeq(threadId) === 0;
    })());

    await running.stop();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
  for (const c of checks) console.log(`[${c.ok ? "ok" : "FAIL"}] ${c.name}${c.detail ? ` — ${c.detail}` : ""}`);
  const failed = checks.filter((c) => !c.ok);
  console.log(JSON.stringify({ checks: checks.length, failed: failed.length }));
  process.exitCode = failed.length ? 1 : 0;
}

main().catch((err) => { console.error(err); process.exit(1); });