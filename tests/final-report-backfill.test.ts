import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import type { Order, ThreadMeta } from "@cafe/protocol";
import { Store } from "../packages/daemon/src/store.ts";
import { useCleanup, tempDir } from "./helpers.ts";
import { restartableRoot } from "./harness/pair.ts";

const cleanup = useCleanup();

// #292 (r78): a Thread closed before `finalReport` existed keeps `reportedOrderId` but no report in
// its row, and never gets another event. Opening the home fills it in once from the journal, as the
// schema-4 step of the ladder.
it("fills in the result report of Threads closed before the field existed (#292 r78)", async () => {
  const home = tempDir(cleanup, "cafe-final-report-backfill-");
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
  // r54 live check: a reported Thread usually already has finalReplyAt; it must still be filled in.
  const done = meta("done", "done", 100, { finalReplyAt: 150 });
  const long = meta("long", "done", 200);
  const late = meta("late", "cancelled", 300);
  const kept = meta("kept", "done", 400, { finalReport: { orderId: "order-kept", agentId: "agent:orch", text: "already here", at: 450 } });
  const longText = `R done. ${"x".repeat(5000)}`;
  write(done, "all green on the committed tree", false);
  write(long, longText, false);
  write(late, "finished anyway", true);
  write(kept, "journal text", false);
  // A report after its Order was cancelled, then a follow-up Order on the same Thread: live, the
  // report was marked afterCancel by its own Order's close; a later close must not change that.
  const follow = meta("follow", "done", 500, { reportedOrderId: "order-follow-a", orderId: "order-follow-b" });
  store.putThread(follow);
  const orderOf = (orderId: string, createdAt: number): Order => ({ orderId, threadId: "follow", kind: "order", channel: "default", from: follow.from, origin: "human", body: "x", chain: [], depth: 0, createdAt, turn: 1, history: [] });
  store.appendEvent(follow.file, { eventId: "fa-created", threadId: "follow", orderId: "order-follow-a", host, at: 500, event: { type: "order.created", order: orderOf("order-follow-a", 500) } });
  store.appendEvent(follow.file, { eventId: "fa-closed", threadId: "follow", orderId: "order-follow-a", host, at: 510, event: { type: "order.closed", status: "cancelled" } });
  store.appendEvent(follow.file, { eventId: "fa-reported", threadId: "follow", orderId: "order-follow-a", host, at: 520, event: { type: "order.reported", agentId: "agent:orch", text: "late" } });
  store.appendEvent(follow.file, { eventId: "fb-created", threadId: "follow", orderId: "order-follow-b", host, at: 530, event: { type: "order.created", order: orderOf("order-follow-b", 530) } });
  store.appendEvent(follow.file, { eventId: "fb-closed", threadId: "follow", orderId: "order-follow-b", host, at: 540, event: { type: "order.closed", status: "done" } });
  const events = store.readEvents(done.file).length;
  store.close();
  // These rows predate the field: the home is one from before the schema-4 step that repairs them.
  const db = new DatabaseSync(join(home, "cafe.db"));
  db.exec("PRAGMA user_version = 3");
  db.close();

  const root = await restartableRoot({ host, home });
  cleanup.push(root.close);
  const d = root.current();
  const health = await fetch(`http://${d.addr}/api/health`).then((r) => r.json()) as { finalReportBackfilled?: number };
  expect(health.finalReportBackfilled).toBe(4);
  expect(d.daemon.store.threads.get("follow")?.finalReport).toMatchObject({ orderId: "order-follow-a", text: "late", afterCancel: true });
  expect(d.daemon.store.threads.get("done")?.finalReport).toMatchObject({ orderId: "order-done", agentId: "agent:orch", address: `orch@${host}`, text: "all green on the committed tree", at: 300 });
  expect(d.daemon.store.threads.get("done")?.finalReport?.afterCancel).toBeUndefined();
  expect(d.daemon.store.threads.get("long")?.finalReport).toMatchObject({ truncated: true, length: longText.length });
  expect(d.daemon.store.threads.get("late")?.finalReport).toMatchObject({ text: "finished anyway", afterCancel: true });
  expect(d.daemon.store.threads.get("kept")?.finalReport?.text).toBe("already here");
  // The list and `--json` read the row: the conclusion is there without digging through events.
  const listed = await fetch(`http://${d.addr}/api/threads?limit=10`).then((r) => r.json()) as ThreadMeta[];
  expect(listed.find((t) => t.threadId === "done")?.finalReport?.text).toBe("all green on the committed tree");
  // Nothing appended to the journal.
  expect(d.daemon.store.readEvents(done.file)).toHaveLength(events);

  await root.restart();
  const again = root.current();
  const second = await fetch(`http://${again.addr}/api/health`).then((r) => r.json()) as { finalReportBackfilled?: number };
  expect(second.finalReportBackfilled).toBe(0);
}, 20_000);
