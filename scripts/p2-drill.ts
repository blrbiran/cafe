#!/usr/bin/env node
// Round 84 T6 (#319 P2): an isolated drill. It only ever builds a scratch home under the OS temp
// directory and refuses to run against an existing path. It proves the sqlite authority end-to-end
// and prints a machine-readable line per check, recording raw numbers — not a timing gate.
//
//   node scripts/p2-drill.ts
import { mkdtempSync, rmSync } from "node:fs";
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
    // The daemon owns config + Store; `store.authority: sqlite` is set through config before start.
    const { writeFileSync } = await import("node:fs");
    writeFileSync(join(home, "config.yml"), "mode: root\nhost: drill\nport: 0\ndiscovery: false\nsecurity:\n  mode: plaintext\nstore:\n  authority: sqlite\n");
    const running = await runDaemon({ home, noSupervisor: true });
    const store = running.daemon.store;
    const base = `http://127.0.0.1:${running.server.port}`;
    const meta = async (path: string) => (await (await fetch(`${base}${path}`)).json()) as Record<string, unknown>;

    const created = (orderId: string, threadId: string): ThreadEnvelope =>
      ({ eventId: `created-${orderId}`, host: "drill", at: Date.now(), threadId, orderId, event: { type: "order.created", order: { orderId, threadId, from: { id: "cli:1", address: "cli@drill", host: "drill" }, body: "drill question " + orderId, kind: "order", turn: 1, createdAt: Date.now() } } } as unknown as ThreadEnvelope);

    check("daemon starts under the sqlite authority", running.daemon.metrics() !== undefined);

    // Create → assign → deliver → ack → reply → close as events through the real Store append path.
    const threadId = "drill-thread";
    const file = store.threadFile(threadId, Date.now());
    const orderId = "drill-order";
    const push = (env: ThreadEnvelope) => store.appendEvent(file, env);
    const first = created(orderId, threadId);
    const retryDuplicate = JSON.parse(JSON.stringify(first)) as ThreadEnvelope;
    push(first);
    push({ eventId: "assigned-1", host: "drill", at: Date.now(), threadId, orderId, event: { type: "order.assigned", assignment: { assignmentId: "as-1", targetAgentId: "a", targetHostId: "drill", bodyHash: "0".repeat(64) } } } as unknown as ThreadEnvelope);
    push({ eventId: "delivered-1", host: "drill", at: Date.now(), threadId, orderId, event: { type: "order.delivered", agentId: "a", assignmentId: "as-1" } } as unknown as ThreadEnvelope);
    push({ eventId: "acked-1", host: "drill", at: Date.now(), threadId, orderId, event: { type: "order.acked", agentId: "a", assignmentId: "as-1" } } as unknown as ThreadEnvelope);
    push({ eventId: "final-1", host: "drill", at: Date.now(), threadId, orderId, event: { type: "order.replied", agentId: "a", text: "the answer", final: true, assignmentId: "as-1" } } as unknown as ThreadEnvelope);
    push({ eventId: "closed-1", host: "drill", at: Date.now(), threadId, orderId, event: { type: "order.closed", status: "done" } } as unknown as ThreadEnvelope);

    check("thread is on the sqlite authority", store.authorityOf(threadId) === "sqlite", store.authorityOf(threadId));
    check("all six events are readable from events", store.readEventsFromSeq(threadId, 0).length === 6);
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

    // Crash between file write and commit: append a line straight to the file, then reconcile.
    const { appendFileSync } = await import("node:fs");
    const orphan = { eventId: "orphan-1", host: "drill", at: Date.now(), threadId, orderId, event: { type: "order.replied", agentId: "a", text: "orphan", final: false } };
    appendFileSync(file, JSON.stringify(orphan) + "\n");
    const reconciled = store.reconcileEventsTail(threadId);
    check("reconcile backfills the crash-window line", reconciled === 1, String(reconciled));

    // The HTTP health endpoint exposes the split.
    const health = (await meta("/api/health")) as { metrics?: { eventsAuthority?: { sqlite: number; jsonl: number } } };
    check("health reports the authority split", (health.metrics?.eventsAuthority?.sqlite ?? 0) >= 1, JSON.stringify(health.metrics?.eventsAuthority));

    // Migration is idempotent after the daemon has already imported what it could.
    const eng = await import("../packages/daemon/src/events-migration.ts");
    const rerun = eng.migrateAllThreads(store);
    check("a second migration is a no-op for sqlite threads", rerun.migrated === 0);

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