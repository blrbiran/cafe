import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import type { Order, ThreadMeta } from "@cafe/protocol";
import { Store } from "../packages/daemon/src/store.ts";
import { startDaemon } from "./helpers.ts";

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });

// #292 (r78): a Thread closed before `finalReport` existed keeps `reportedOrderId` but no report in
// its row, and never gets another event. The daemon fills it in once at start from the journal.
it("fills in the result report of Threads closed before the field existed (#292 r78)", async () => {
  const home = mkdtempSync(join(tmpdir(), "cafe-final-report-backfill-"));
  cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  const store = new Store(home);
  const host = "backfill";
  const meta = (threadId: string, status: ThreadMeta["status"], createdAt: number, extra: Partial<ThreadMeta> = {}): ThreadMeta => ({
    threadId, orderId: `order-${threadId}`, kind: "order", from: { id: `cli:${threadId}`, address: `cli@${host}`, host }, origin: "human",
    targets: [], status, summary: threadId, summaryTurn: 1, createdAt, closedAt: createdAt + 500,
    file: store.threadFile(threadId, createdAt), turns: 1,
    replies: [{ agentId: "agent:orch", address: `orch@${host}`, text: "interim", at: createdAt + 10 }], declines: [],
    reportedOrderId: `order-${threadId}`, ...extra,
  });
  const write = (m: ThreadMeta, report: string | undefined, closedFirst: boolean) => {
    const order: Order = {
      orderId: m.orderId, threadId: m.threadId, kind: "order", channel: "default", from: m.from,
      origin: m.origin, body: m.summary, chain: [], depth: 0, createdAt: m.createdAt, turn: 1, history: [],
    };
    store.putThread(m);
    const at = m.createdAt;
    store.appendEvent(m.file, { eventId: `${m.orderId}-created`, threadId: m.threadId, orderId: m.orderId, host, at, event: { type: "order.created", order } });
    const closed = { eventId: `${m.orderId}-closed`, threadId: m.threadId, orderId: m.orderId, host, at: at + 100, event: { type: "order.closed" as const, status: m.status as "done" } };
    if (closedFirst) store.appendEvent(m.file, closed);
    if (report !== undefined) store.appendEvent(m.file, { eventId: `${m.orderId}-reported`, threadId: m.threadId, orderId: m.orderId, host, at: at + 200, event: { type: "order.reported", agentId: "agent:orch", text: report } });
    if (!closedFirst) store.appendEvent(m.file, closed);
  };
  const done = meta("done", "done", 100);
  const long = meta("long", "done", 200);
  const late = meta("late", "cancelled", 300);
  const kept = meta("kept", "done", 400, { finalReport: { orderId: "order-kept", agentId: "agent:orch", text: "already here", at: 450 } });
  const longText = `R done. ${"x".repeat(5000)}`;
  write(done, "all green on the committed tree", false);
  write(long, longText, false);
  write(late, "finished anyway", true);
  write(kept, "journal text", false);
  const events = store.readEvents(done.file).length;
  store.close();

  const d = await startDaemon(host, { mode: "root", home });
  cleanup.push(d.stop);
  const health = await fetch(`http://${d.addr}/api/health`).then((r) => r.json()) as { finalReportBackfilled?: number };
  expect(health.finalReportBackfilled).toBe(3);
  expect(d.daemon.store.getThread("done")?.finalReport).toMatchObject({ orderId: "order-done", agentId: "agent:orch", address: `orch@${host}`, text: "all green on the committed tree", at: 300 });
  expect(d.daemon.store.getThread("done")?.finalReport?.afterCancel).toBeUndefined();
  expect(d.daemon.store.getThread("long")?.finalReport).toMatchObject({ truncated: true, length: longText.length });
  expect(d.daemon.store.getThread("late")?.finalReport).toMatchObject({ text: "finished anyway", afterCancel: true });
  expect(d.daemon.store.getThread("kept")?.finalReport?.text).toBe("already here");
  // The list and `--json` read the row: the conclusion is there without digging through events.
  const listed = await fetch(`http://${d.addr}/api/threads?limit=10`).then((r) => r.json()) as ThreadMeta[];
  expect(listed.find((t) => t.threadId === "done")?.finalReport?.text).toBe("all green on the committed tree");
  // Nothing appended to the journal.
  expect(d.daemon.store.readEvents(done.file)).toHaveLength(events);

  await d.stop();
  const again = await startDaemon(host, { mode: "root", home });
  cleanup.push(again.stop);
  const second = await fetch(`http://${again.addr}/api/health`).then((r) => r.json()) as { finalReportBackfilled?: number };
  expect(second.finalReportBackfilled).toBe(0);
}, 20_000);
