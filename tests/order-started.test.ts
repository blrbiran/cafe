import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { hasStarted, isQueued, shownTurns, type ThreadEventBody } from "@cafe/protocol";
import { managedAgentResumeStore } from "@cafe/protocol/cafe-file";
import { CafeClient, type OrderHandle } from "@cafe/protocol/client";
import { RpcError } from "@cafe/protocol/peer";
import { OrderQueue } from "../packages/cli/src/queue.ts";
import { serve } from "../packages/cli/src/serve.ts";
import { initialOrderState, reduceOrder, type OrderContext } from "../packages/daemon/src/domain/order-core.ts";
import { FAST, barista, customer, identity, startDaemon, tempDir, untilClosed, useCleanup, waitFor } from "./helpers.ts";
import { order } from "./fixtures/envelopes.ts";

/** Round 194: work on an Order begins at one recorded moment. Received and not begun is "queued", for every runtime. */
const cleanup = useCleanup();
afterEach(() => { vi.useRealTimers(); });

async function setup(config = {}) {
  const d = await startDaemon("pc", { mode: "root", timing: { ...FAST, unicastDeadlineMs: 60_000 }, ...config });
  cleanup.push(d.stop);
  const got: OrderHandle[] = [];
  const dev = await barista(d.addr, identity("dev"), async (h) => { got.push(h); await h.ack(); await new Promise(() => {}); });
  cleanup.push(() => dev.client.close());
  const c = await customer(d.addr);
  cleanup.push(() => c.close());
  const meta = (id: string) => d.daemon.thread(id)!.meta;
  const starts = (id: string) => d.daemon.thread(id)!.events.filter((e) => e.event.type === "order.started").length;
  const record = () => d.daemon.registry.get(dev.rec.agentId)!;
  const ask = async (body: string, extra = {}) => {
    const n = got.length;
    const r = await c.ask({ body, to: "dev", ...extra });
    await waitFor(() => got.length > n && meta(r.threadId).status === "working");
    return { ...r, h: got[n]! };
  };
  return { d, c, got, dev, meta, starts, record, ask };
}

describe("order.started at the daemon", () => {
  it("is the difference between waiting and working, and is recorded once", async () => {
    const { ask, meta, starts, record } = await setup();
    const a = await ask("a");
    const b = await ask("b");
    expect([isQueued(meta(a.threadId)), isQueued(meta(b.threadId))]).toEqual([true, true]);
    expect(await a.h.begin()).toBe(true);
    expect(await a.h.begin()).toBe(true); // a lost receipt is asked for again
    expect(starts(a.threadId)).toBe(1);
    expect([isQueued(meta(a.threadId)), isQueued(meta(b.threadId))]).toEqual([false, true]);
    // The work is the one that began, not the one that arrived last.
    expect(record().activeOrders).toEqual([{ threadId: b.threadId, orderId: b.orderId }, { threadId: a.threadId, orderId: a.orderId, started: true }]);
    await a.h.hold("behind b");
    expect(isQueued(meta(a.threadId))).toBe(true);
    expect(record().activeOrders!.some((o) => o.started)).toBe(false);
    expect(meta(a.threadId).firstReplyAt).toBeUndefined(); // "queued" is not an answer
    expect(await a.h.begin()).toBe(true);
    expect(starts(a.threadId)).toBe(2);
  });

  it("refuses an Order that ended, was replaced, given up, or belongs to a stopped task", async () => {
    const { d, c, ask, meta, starts } = await setup();
    const cancelled = await ask("a");
    await c.cancel(cancelled.threadId);
    expect(await cancelled.h.begin()).toBe(false);
    const replaced = await ask("b");
    await c.ask({ body: "b2", threadId: replaced.threadId, replaceOrderId: replaced.orderId });
    expect(await replaced.h.begin()).toBe(false);
    expect(meta(replaced.threadId)).toMatchObject({ turns: 2, editedTurns: 1 });
    expect(shownTurns(meta(replaced.threadId))).toBe(1);
    const stopped = await ask("c");
    vi.spyOn(d.daemon as any, "taskAdmits").mockReturnValue(false);
    expect(await stopped.h.begin()).toBe(false);
    for (const { threadId } of [cancelled, replaced, stopped]) expect(starts(threadId)).toBe(0);
  });

  it("counts a replaced request that had started as a turn, and refuses to edit it", async () => {
    const { c, ask, meta } = await setup();
    const a = await ask("a");
    await a.h.begin();
    await expect(c.ask({ body: "a2", threadId: a.threadId, replaceOrderId: a.orderId, replaceQueuedOnly: true })).rejects.toMatchObject({ code: "order_started" });
    await c.ask({ body: "a2", threadId: a.threadId, replaceOrderId: a.orderId });
    expect(shownTurns(meta(a.threadId))).toBe(2);
  });

  it("says no to a member another machine gave up on, although only that machine tracks the Order", async () => {
    const timing = { ...FAST, unicastDeadlineMs: 60_000 };
    const root = await startDaemon("root", { mode: "root", timing });
    cleanup.push(root.stop);
    const far = await startDaemon("far", { config: { root: root.addr }, timing });
    cleanup.push(far.stop);
    const got: OrderHandle[] = [];
    const dev = await barista(far.addr, identity("dev"), async (h) => { got.push(h); await h.ack(); await new Promise(() => {}); });
    cleanup.push(() => dev.client.close());
    await waitFor(() => root.daemon.snapshot().agents.some((a) => a.name === "dev"));
    const c = await customer(root.addr);
    cleanup.push(() => c.close());
    const { threadId, orderId } = await c.ask({ body: "x", to: "dev" });
    await waitFor(() => isQueued(root.daemon.thread(threadId)!.meta) && isQueued(far.daemon.thread(threadId)!.meta));
    // The Order goes on with somebody else: only this member's part failed.
    const tracking = (root.daemon as any).tracking.get(orderId);
    tracking.state.candidates.push("nobody-yet");
    vi.spyOn(root.daemon as any, "dispatch").mockImplementation(() => {});
    (root.daemon as any).orderInput(tracking, { kind: "command", command: "fail-target", agentId: dev.rec.agentId, reason: "lost", emit: true });
    await waitFor(() => far.daemon.thread(threadId)!.meta.targetStates![0]!.state === "failed");
    expect(far.daemon.thread(threadId)!.meta.closedAt).toBeUndefined();
    expect(await got[0]!.begin()).toBe(false);
  }, 20_000);

  it("does not count a start that could not be written", async () => {
    const { d, ask, meta, starts } = await setup();
    const a = await ask("a");
    vi.spyOn(d.daemon.store as any, "group").mockImplementationOnce(() => { throw Object.assign(new Error("disk is full"), { code: "ERR_SQLITE_ERROR" }); });
    await expect(a.h.begin()).rejects.toMatchObject({ code: "not_ready" });
    expect(isQueued(meta(a.threadId))).toBe(true);
    expect(await a.h.begin()).toBe(true);
    expect(starts(a.threadId)).toBe(1);
  });

  it("leaves no trace of an answer that could not be written, and takes it when it comes again", async () => {
    const { d, ask, meta } = await setup();
    const a = await ask("a");
    await a.h.begin();
    const before = structuredClone(meta(a.threadId));
    vi.spyOn(d.daemon.store as any, "group").mockImplementationOnce(() => { throw Object.assign(new Error("disk is full"), { code: "ERR_SQLITE_ERROR" }); });
    await expect(a.h.reply("done")).rejects.toThrow();
    expect(meta(a.threadId)).toEqual(before);
    await a.h.reply("done");
    await waitFor(() => meta(a.threadId).status === "done");
    expect(meta(a.threadId).replies.map((r) => r.text)).toEqual(["done"]);
  });

  it("does not count a start when the log itself could not be opened", async () => {
    const { d, ask, starts } = await setup();
    const a = await ask("a");
    vi.spyOn(d.daemon.store, "ensureLogOpen").mockImplementationOnce(() => { throw new Error("database is locked"); });
    await expect(a.h.begin()).rejects.toMatchObject({ code: "not_ready" });
    expect(await a.h.begin()).toBe(true);
    expect(starts(a.threadId)).toBe(1);
  });

  it("writes the close of an answered Order again when it failed the first time", async () => {
    const { d, c, ask, meta } = await setup();
    const a = await ask("a");
    await a.h.begin();
    const append = d.daemon.store.appendEvent.bind(d.daemon.store);
    let failed = 0;
    vi.spyOn(d.daemon.store, "appendEvent").mockImplementation((file, env) => {
      if (env.event.type === "order.closed" && failed++ < 1) throw new Error("database is locked");
      return append(file, env);
    });
    await a.h.reply("done"); // the answer is saved, so its sender hears nothing of this
    expect(meta(a.threadId).status).toBe("working");
    await waitFor(() => meta(a.threadId).status === "done");
    expect(d.daemon.thread(a.threadId)!.events.filter((e) => e.event.type === "order.closed")).toHaveLength(1);
    await c.ask({ body: "next", threadId: a.threadId });
  });

  it("lets a busy member read a Notice whose short window is over", async () => {
    const { d, got, c, starts } = await setup({ timing: { ...FAST, broadcastDeadlineMs: 300 } });
    const { threadId } = await c.ask({ body: "lunch", to: "dev", kind: "notice" });
    await waitFor(() => got.length === 1 && d.daemon.thread(threadId)!.meta.closedAt !== undefined);
    expect(await got[0]!.begin()).toBe(true);
    expect(starts(threadId)).toBe(0);
  });

  it("keeps the queue row of an Order that waits past its routed deadline, with one write an hour", async () => {
    const { d, got, dev } = await setup();
    dev.client.close();
    const file = join(tempDir(cleanup), "agent.json");
    const client = new CafeClient({ daemon: d.addr, resumeStore: managedAgentResumeStore(file) });
    cleanup.push(() => client.close());
    client.onOrder((h) => { got.push(h); void h.ack(); });
    await client.connect(identity("late"));
    const c = await customer(d.addr);
    cleanup.push(() => c.close());
    await c.ask({ body: "x", to: "late" });
    await waitFor(() => got.length === 1);
    const writes = vi.spyOn(d.daemon.store as any, "transaction");
    await got[0]!.heartbeat();
    const once = writes.mock.calls.length;
    await got[0]!.heartbeat();
    expect(writes.mock.calls.length).toBe(once);
    expect(d.daemon.store.reclaimExpiredRecipientAssignments(Date.now() + 20 * 60 * 60_000)).toBe(0);
  });
});

describe("order.started in the fold", () => {
  const timing = { ackTimeoutMs: 1_000, heartbeatIntervalMs: 1_000, heartbeatMisses: 3, unicastDeadlineMs: 7_200_000, broadcastDeadlineMs: 120_000, deadlineHardMs: 6 * 3_600_000, graceMs: 2_000 };
  const start = (targets: string[], candidates: string[] = []) => {
    const o = order({ orderId: "o", threadId: "t", createdAt: 0 });
    let state = initialOrderState(o, { decision: { mode: targets.length > 1 ? "multicast" : "unicast", targets, candidates, reason: "", router: "explicit" } as never, targets });
    return (at: number, event: ThreadEventBody) => {
      const ctx: OrderContext = { now: at, ownOrder: true, assignmentIdOf: () => undefined, timing };
      state = reduceOrder(state, { kind: "event", env: { eventId: `${at}`, threadId: "t", orderId: "o", host: "h", at, event } }, ctx).state;
      return state;
    };
  };

  it("takes a start as proof of the receipt", () => {
    expect(start(["a"])(5, { type: "order.started", agentId: "a" }).targets.get("a")).toBe("acked");
  });

  it("reads a candidate that waits as queued although the one before it had started", () => {
    const base = { status: "working" as const, kind: "order" as const, mode: "unicast" as const };
    const gaveUp = { agentId: "a", state: "declined" as const, startedAt: 1 };
    expect(isQueued({ ...base, targetStates: [gaveUp, { agentId: "b", state: "acked" }] })).toBe(true);
    expect(hasStarted({ targetStates: [gaveUp, { agentId: "b", state: "pending" }] })).toBe(false);
    // Two busy members are not promised a start: that Order ends after two minutes.
    expect(isQueued({ ...base, mode: "multicast", targetStates: [{ agentId: "a", state: "acked" }, { agentId: "b", state: "acked" }] })).toBe(false);
  });
});

describe("the queue of serve, the bridges and Claude sessions", () => {
  const handle = (id: string, begin: () => Promise<boolean>) => ({
    order: order({ orderId: id, threadId: `t-${id}` }), begin: vi.fn(begin), ack: vi.fn(async () => {}), heartbeat: vi.fn(async () => {}), decline: vi.fn(async () => {}),
  }) as unknown as OrderHandle & { begin: ReturnType<typeof vi.fn>; decline: ReturnType<typeof vi.fn> };

  it("drops what ended, and asks again only when nobody answered", async () => {
    vi.useFakeTimers();
    const queue = new OrderQueue();
    let calls = 0;
    const ended = handle("a", async () => false);
    const slow = handle("b", async () => { if (!calls++) throw new RpcError("timeout", "no answer"); return true; });
    queue.enqueue(ended); queue.enqueue(slow);
    const next = queue.next();
    await vi.advanceTimersByTimeAsync(2_100);
    expect((await next)?.order.orderId).toBe("b");
    expect(ended.decline).not.toHaveBeenCalled();
  });

  it("hands nothing over that was cancelled or drained while the daemon was asked", async () => {
    for (const end of ["cancel", "drain"] as const) {
      const queue = new OrderQueue();
      let answer!: (v: boolean) => void;
      const h = handle("a", () => new Promise((r) => { answer = r; }));
      queue.enqueue(h);
      const next = queue.next();
      if (end === "cancel") expect(queue.cancel("a")).toBe(true);
      else await queue.drain("bye");
      answer(true);
      expect(await next).toBeUndefined();
      expect(h.decline).toHaveBeenCalledTimes(end === "drain" ? 1 : 0);
    }
  });

  it("leaves the Order queued when its process is to be replaced, and queues a redelivery once", async () => {
    vi.useFakeTimers();
    let leaving = false;
    const queue = new OrderQueue(undefined, () => leaving);
    const h = handle("a", async () => { leaving = true; throw new RpcError("closed", "gone"); });
    queue.enqueue(h);
    queue.enqueue(handle("a", async () => true));
    const next = queue.next();
    await vi.advanceTimersByTimeAsync(2_100);
    expect(await next).toBeUndefined(); // the holder is idle now, and may be replaced
    expect(queue.length).toBe(1);
    expect(h.decline).not.toHaveBeenCalled();
  });

  it("stops asking when the queue is drained while it waits to ask again", async () => {
    vi.useFakeTimers();
    const queue = new OrderQueue();
    const h = handle("a", async () => { throw new RpcError("closed", "gone"); });
    queue.enqueue(h);
    const next = queue.next();
    await vi.advanceTimersByTimeAsync(100);
    await queue.drain("bye");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await next).toBeUndefined();
    expect(h.begin).toHaveBeenCalledTimes(1);
  });

  it("works through `cafe serve`: the second waits, is not run past its cap, and an edit replaces it", async () => {
    const d = await startDaemon("pc", { mode: "root", timing: { ...FAST, unicastDeadlineMs: 60_000, deadlineHardMs: 2_500 } });
    cleanup.push(d.stop);
    const dir = tempDir(cleanup);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, ".cafe"), "name: dev\ndescription: d\nconcurrency: 1\n");
    const s = await serve({ dir, daemon: d.addr, token: "t0k", exec: "sleep 1.8; grep -oE 'ONE|TWO|THREE' | sort -u", log: () => {} });
    cleanup.push(s.stop);
    const c = await customer(d.addr);
    cleanup.push(() => c.close());
    const meta = (id: string) => d.daemon.thread(id)!.meta;
    const one = await c.ask({ body: "ONE", to: "dev" });
    await waitFor(() => hasStarted(meta(one.threadId)));
    const two = await c.ask({ body: "TWO", to: "dev" });
    await waitFor(() => isQueued(meta(two.threadId)));
    const three = await c.ask({ body: "THREE", threadId: two.threadId, replaceOrderId: two.orderId, replaceQueuedOnly: true });
    await untilClosed(c, one.threadId);
    await untilClosed(c, two.threadId, three.orderId);
    // It waited 1.8 s and worked 1.8 s, with 2.5 s for the work.
    expect(meta(two.threadId).status).toBe("done");
    expect(meta(two.threadId).replies[0]!.text).toBe("THREE");
    expect(d.daemon.thread(two.threadId)!.events.filter((e) => e.event.type === "order.started").map((e) => e.orderId)).toEqual([three.orderId]);
  }, 20_000);
});

it("a linked machine cannot say that somebody else's member began", async () => {
  const { d, ask } = await setup();
  const a = await ask("a");
  const forged = { eventId: "x", threadId: a.threadId, orderId: a.orderId, host: "evil", eventHostId: "evil-id", at: 1, actor: { kind: "agent", principalId: "dev" }, event: { type: "order.started", agentId: "dev", assignmentId: "nope" } };
  (d.daemon as any).tlsContext = { network: "n" };
  try {
    expect((d.daemon as any).missingAssignmentEvidence(forged)).toEqual({ kind: "assignment", id: "nope" });
  } finally { (d.daemon as any).tlsContext = undefined; }
});
