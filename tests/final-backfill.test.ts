import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import type { Order, ThreadMeta } from "@cafe/protocol";
import { useCleanup, tempDir } from "./helpers.ts";
import { restartableRoot } from "./harness/pair.ts";
import { openStore } from "./harness/store.ts";

/**
 * The schema-4 step of the ladder fills in Thread-row fields that predate their own introduction,
 * once, from each terminal Order's journal: `finalReplyAt` (#240) and `finalReport` (#292 r78). Both
 * cases seed a home from before that step, open it, check the repaired rows and the health counter,
 * and check that a second start repairs nothing.
 */
const cleanup = useCleanup();
const host = "backfill";
type Store = ReturnType<typeof openStore>;
type Running = ReturnType<Awaited<ReturnType<typeof restartableRoot>>["current"]>;

/** A done human Thread row with the fields both backfills read; `extra` overrides any of them. */
const threadRow = (store: Store, threadId: string, createdAt: number, extra: Partial<ThreadMeta> = {}): ThreadMeta => ({
  threadId, orderId: `order-${threadId}`, kind: "order", from: { id: `cli:${threadId}`, address: `cli@${host}`, host }, origin: "human",
  targets: [], status: "done", summary: threadId, summaryTurn: 1, createdAt, closedAt: createdAt + 500,
  file: store.threadFile(threadId, createdAt), turns: 1, replies: [], declines: [], ...extra,
});

const orderOf = (meta: ThreadMeta, orderId = meta.orderId, createdAt = meta.createdAt): Order => ({
  orderId, threadId: meta.threadId, kind: "order", channel: "default", from: meta.from,
  origin: meta.origin, body: meta.summary, chain: [], depth: 0, createdAt, turn: 1, history: [],
});

/** Seeds a scratch home, then marks it as one from before the schema-4 step that repairs it. */
function legacyHome(prefix: string, seed: (store: Store) => void): string {
  const home = tempDir(cleanup, prefix);
  const store = openStore(home);
  seed(store);
  store.close();
  const db = new DatabaseSync(join(home, "cafe.db"));
  db.exec("PRAGMA user_version = 3");
  db.close();
  return home;
}

/** Opens the home: `counter` on /api/health reports `repaired` the first time and 0 after a restart. */
async function backfillsOnce(home: string, counter: "finalReplyAtBackfilled" | "finalReportBackfilled", repaired: number, check: (d: Running) => Promise<void>): Promise<void> {
  const root = await restartableRoot({ host, home });
  cleanup.push(root.close);
  const health = async (d: Running) => (await fetch(`http://${d.addr}/api/health`).then((r) => r.json()) as Record<string, number | undefined>)[counter];
  expect(await health(root.current())).toBe(repaired);
  await check(root.current());
  await root.restart();
  expect(await health(root.current())).toBe(0);
}

describe("historical final reply backfill (#240)", () => {
  it("repairs only missing timestamps from each terminal Order journal and reports per-start counts", async () => {
    let after!: ThreadMeta, before!: ThreadMeta, none!: ThreadMeta;
    const eventCounts = new Map<string, number>();
    const home = legacyHome("cafe-final-reply-backfill-", (store) => {
      const child = (threadId: string, parent: ThreadMeta, createdAt: number, closedAt: number): ThreadMeta => threadRow(store, threadId, createdAt, {
        parentThreadId: parent.threadId, parentOrderId: parent.orderId, from: { id: "agent:dev", address: `dev@${host}`, host }, origin: "agent", closedAt,
      });
      const addTerminal = (meta: ThreadMeta, finalAt?: number) => {
        store.putThread(meta);
        store.appendEvent(meta.file, { eventId: `${meta.orderId}-created`, threadId: meta.threadId, orderId: meta.orderId, host, at: meta.createdAt, event: { type: "order.created", order: orderOf(meta) } });
        if (finalAt !== undefined) store.appendEvent(meta.file, { eventId: `${meta.orderId}-reply`, threadId: meta.threadId, orderId: meta.orderId, host, at: finalAt, event: { type: "order.replied", agentId: "agent:lead", text: `answer ${meta.threadId}`, final: true } });
        store.appendEvent(meta.file, { eventId: `${meta.orderId}-closed`, threadId: meta.threadId, orderId: meta.orderId, host, at: meta.closedAt!, event: { type: "order.closed", status: "done" } });
      };
      after = threadRow(store, "after", 100);
      before = threadRow(store, "before", 1000);
      none = threadRow(store, "none", 2000);
      addTerminal(after, 400);
      addTerminal(before, 1150);
      addTerminal(none);
      const broken = threadRow(store, "broken", 50);
      // An inaccessible historical journal must not prevent later rows from being repaired.
      mkdirSync(broken.file);
      store.putThread(broken);
      store.putThread(child("child-after", after, 250, 300));
      store.putThread(child("child-before", before, 1250, 1300));
      for (const meta of [after, before, none]) eventCounts.set(meta.threadId, store.readOrderEvents(meta.file, meta.orderId).length);
    });

    await backfillsOnce(home, "finalReplyAtBackfilled", 2, async (d) => {
      const threads = d.daemon.store.threads;
      expect(threads.get(after.threadId)?.finalReplyAt).toBe(400);
      expect(threads.get(before.threadId)?.finalReplyAt).toBe(1150);
      expect(threads.get(none.threadId)?.finalReplyAt).toBeUndefined();
      expect((await d.daemon.projectTaskMeta(threads.get(after.threadId)!)).taskStatus).toBe("done");
      expect((await d.daemon.projectTaskMeta(threads.get(before.threadId)!)).taskStatus).toBe("awaiting_report");
      for (const meta of [after, before, none]) {
        expect(d.daemon.store.readOrderEvents(meta.file, meta.orderId)).toHaveLength(eventCounts.get(meta.threadId)!);
      }

      const repaired = threads.get(after.threadId)!;
      d.daemon.store.putThread({ ...repaired, finalReplyAt: undefined });
      await expect(d.daemon.orderResult(after.threadId, after.orderId)).resolves.toMatchObject({
        taskStatus: "done", finalReplyAt: 400, replies: [{ text: "answer after", final: true }],
      });
      d.daemon.store.putThread(repaired);
    });
  }, 20_000);
});

// #292 (r78): a Thread closed before `finalReport` existed keeps `reportedOrderId` but no report in
// its row, and never gets another event.
describe("historical final report backfill (#292 r78)", () => {
  it("fills in the result report of Threads closed before the field existed", async () => {
    const longText = `R done. ${"x".repeat(5000)}`;
    let doneFile = "";
    let events = 0;
    const home = legacyHome("cafe-final-report-backfill-", (store) => {
      const meta = (threadId: string, status: ThreadMeta["status"], createdAt: number, extra: Partial<ThreadMeta> = {}): ThreadMeta => threadRow(store, threadId, createdAt, {
        status, replies: [{ agentId: "agent:orch", address: `orch@${host}`, text: "interim", at: createdAt + 10 }], reportedOrderId: `order-${threadId}`, ...extra,
      });
      const write = (m: ThreadMeta, report: string | undefined, closedFirst: boolean) => {
        store.putThread(m);
        const at = m.createdAt;
        store.appendEvent(m.file, { eventId: `${m.orderId}-created`, threadId: m.threadId, orderId: m.orderId, host, at, event: { type: "order.created", order: orderOf(m) } });
        const closed = { eventId: `${m.orderId}-closed`, threadId: m.threadId, orderId: m.orderId, host, at: at + 100, event: { type: "order.closed" as const, status: m.status as "done" } };
        if (closedFirst) store.appendEvent(m.file, closed);
        if (report !== undefined) store.appendEvent(m.file, { eventId: `${m.orderId}-reported`, threadId: m.threadId, orderId: m.orderId, host, at: at + 200, event: { type: "order.reported", agentId: "agent:orch", text: report } });
        if (!closedFirst) store.appendEvent(m.file, closed);
      };
      // r54 live check: a reported Thread usually already has finalReplyAt; it must still be filled in.
      const done = meta("done", "done", 100, { finalReplyAt: 150 });
      write(done, "all green on the committed tree", false);
      write(meta("long", "done", 200), longText, false);
      write(meta("late", "cancelled", 300), "finished anyway", true);
      write(meta("kept", "done", 400, { finalReport: { orderId: "order-kept", agentId: "agent:orch", text: "already here", at: 450 } }), "journal text", false);
      // A report after its Order was cancelled, then a follow-up Order on the same Thread: live, the
      // report was marked afterCancel by its own Order's close; a later close must not change that.
      const follow = meta("follow", "done", 500, { reportedOrderId: "order-follow-a", orderId: "order-follow-b" });
      store.putThread(follow);
      const append = (eventId: string, orderId: string, when: number, event: Parameters<Store["appendEvent"]>[1]["event"]) => store.appendEvent(follow.file, { eventId, threadId: "follow", orderId, host, at: when, event });
      append("fa-created", "order-follow-a", 500, { type: "order.created", order: { ...orderOf(follow, "order-follow-a", 500), body: "x" } });
      append("fa-closed", "order-follow-a", 510, { type: "order.closed", status: "cancelled" });
      append("fa-reported", "order-follow-a", 520, { type: "order.reported", agentId: "agent:orch", text: "late" });
      append("fb-created", "order-follow-b", 530, { type: "order.created", order: { ...orderOf(follow, "order-follow-b", 530), body: "x" } });
      append("fb-closed", "order-follow-b", 540, { type: "order.closed", status: "done" });
      doneFile = done.file;
      events = store.readEvents(done.file).length;
    });

    await backfillsOnce(home, "finalReportBackfilled", 4, async (d) => {
      const threads = d.daemon.store.threads;
      expect(threads.get("follow")?.finalReport).toMatchObject({ orderId: "order-follow-a", text: "late", afterCancel: true });
      expect(threads.get("done")?.finalReport).toMatchObject({ orderId: "order-done", agentId: "agent:orch", address: `orch@${host}`, text: "all green on the committed tree", at: 300 });
      expect(threads.get("done")?.finalReport?.afterCancel).toBeUndefined();
      expect(threads.get("long")?.finalReport).toMatchObject({ truncated: true, length: longText.length });
      expect(threads.get("late")?.finalReport).toMatchObject({ text: "finished anyway", afterCancel: true });
      expect(threads.get("kept")?.finalReport?.text).toBe("already here");
      // The list and `--json` read the row: the conclusion is there without digging through events.
      const listed = await fetch(`http://${d.addr}/api/threads?limit=10`).then((r) => r.json()) as ThreadMeta[];
      expect(listed.find((t) => t.threadId === "done")?.finalReport?.text).toBe("all green on the committed tree");
      // Nothing appended to the journal.
      expect(d.daemon.store.readEvents(doneFile)).toHaveLength(events);
    });
  }, 20_000);
});
