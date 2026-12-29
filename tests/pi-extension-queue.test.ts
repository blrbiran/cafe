import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { isQueued, Methods } from "@cafe/protocol";
import { Peer, RpcError } from "@cafe/protocol/peer";
import { managedAgentResumeStore } from "@cafe/protocol/cafe-file";
import { CafeClient, keepAlive, type OrderHandle } from "@cafe/protocol/client";
import { FAST, barista, customer, identity, startDaemon, tempDir, untilClosed, waitFor } from "./helpers.ts";
import { asCustom, assistant, orders, usePiExtensionFixture, type fakePi } from "./harness/pi-extension.ts";

/**
 * #552: a request that arrives while delegated work is unfinished can go back into the member's own
 * queue. The Order stays open, comes back by itself when the work is done, and its answer is an
 * ordinary final reply: nobody has to remember it.
 */
let dir: string;
const { cleanup, setup, run, runTurn } = usePiExtensionFixture((cwd) => { dir = cwd; });
type Pi = ReturnType<typeof fakePi>;

/** A goal the session has delegated and ended its run on; `finish` lets the worker answer. */
async function withGoal() {
  const s = await setup(undefined, { deadlineIdleMs: 60_000 });
  const held: OrderHandle[] = [];
  const worker = await barista(s.root.addr, identity("worker", { description: "works" }), async (h) => { await h.ack(); keepAlive(h, 50); held.push(h); });
  cleanup.push(() => worker.client.close());
  const goal = await s.c.ask({ body: "build the parser", to: "widgets" });
  await waitFor(() => orders(s.pi).length === 1);
  const step = await s.pi.tools.get("cafe_ask").execute("d1", { body: "step one", to: "worker", delegate: true });
  const child = /threadId ([A-Z0-9]+)/.exec(step.content[0].text)![1]!;
  await runTurn(s.pi, "delegated");
  await untilClosed(s.c, goal.threadId);
  await waitFor(() => held.length === 1);
  const wake = () => s.pi.sent.find((m) => m.message.customType === "cafe-reply" && m.options?.triggerTurn && String(m.message.content).includes(`Delegated child ${child}`));
  return { ...s, goal, child, wake, workerClient: worker.client, finish: (step = 0) => held[step]!.reply("done") };
}
const injected = (pi: Pi, n: number) => waitFor(() => orders(pi).length === n);
const bodyOf = (pi: Pi, i: number) => orders(pi)[i]!.message.details.order.body as string;
/** The run of the latest injected Order, in which the model puts it off. */
async function putOff(pi: Pi, text = "Queued behind the parser.") {
  await pi.fire("agent_start", { type: "agent_start" }, dir);
  await pi.fire("message_end", { type: "message_end", message: asCustom(orders(pi).at(-1)!) }, dir);
  const result = await pi.tools.get("cafe_reply").execute("q", { queue: true, text });
  await pi.fire("message_end", { type: "message_end", message: assistant("I queued it.") }, dir);
  await pi.fire("agent_settled", { type: "agent_settled", aborted: false }, dir);
  return result.content[0].text as string;
}

describe("cafe_reply({ queue: true }) (#552)", () => {
  it("brings the Order back when the delegated work is finished, and its answer is the ordinary reply", async () => {
    const { pi, c, root, wake, finish } = await withGoal();
    const later = await c.ask({ body: "add a dark theme", to: "widgets" });
    await injected(pi, 2);
    await putOff(pi);
    const open = root.daemon.thread(later.threadId)!;
    expect(open.meta.status).toBe("working");
    expect(isQueued(open.meta)).toBe(true);
    // The asker sees where it stands; the run's closing text is not an answer.
    expect(open.events.flatMap(({ event }) => (event.type === "order.replied" ? [event] : []))).toMatchObject([{ final: false, queued: true, text: "Queued behind the parser." }]);

    // A question meanwhile is answered at once.
    const status = await c.ask({ body: "how is it going?", to: "widgets" });
    await injected(pi, 3);
    await runTurn(pi, "half way");
    await untilClosed(c, status.threadId);
    expect(orders(pi)).toHaveLength(3);

    await finish();
    await waitFor(() => !!wake());
    // The wake about the goal goes first, and its run decides whether the goal goes on. The model
    // remembers the queued request; starting it here would do it twice.
    expect(wake()!.message.content).toContain("Do not start them now");
    await expect(pi.tools.get("cafe_ask").execute("early", { body: "theme", to: "worker", delegate: true, parentThreadId: later.threadId, parentOrderId: later.orderId })).rejects.toThrow(/back in the queue/);
    expect(orders(pi)).toHaveLength(3);
    await run(pi, [asCustom(wake()!), assistant("reported")]);
    await injected(pi, 4);
    expect(bodyOf(pi, 3)).toBe("add a dark theme");
    await waitFor(() => !isQueued(root.daemon.thread(later.threadId)!.meta));
    await runTurn(pi, "dark theme added");
    await untilClosed(c, later.threadId);
    expect(root.daemon.thread(later.threadId)!.meta).toMatchObject({ status: "done", replies: [{ text: "dark theme added" }] });
    expect(orders(pi)).toHaveLength(4);
  }, 40_000);

  it("waits for the next step of the goal, then takes the queued Orders oldest first", async () => {
    const { pi, c, goal, wake, finish, root } = await withGoal();
    await c.ask({ body: "first", to: "widgets" });
    await injected(pi, 2);
    await putOff(pi);
    await c.ask({ body: "second", to: "widgets" });
    await injected(pi, 3);
    await putOff(pi);
    await finish();
    await waitFor(() => !!wake());
    await pi.fire("agent_start", { type: "agent_start" }, dir);
    await pi.fire("message_end", { type: "message_end", message: asCustom(wake()!) }, dir);
    const next = await pi.tools.get("cafe_ask").execute("d2", { body: "step two", to: "worker", delegate: true, parentThreadId: goal.threadId, parentOrderId: goal.orderId });
    const child = /threadId ([A-Z0-9]+)/.exec(next.content[0].text)![1]!;
    await pi.fire("agent_settled", { type: "agent_settled", aborted: false }, dir);
    await new Promise((r) => setTimeout(r, 300));
    expect(orders(pi)).toHaveLength(3);
    await waitFor(() => root.daemon.thread(child)!.meta.status === "working");
    await finish(1);
    const second = () => pi.sent.find((m) => m.message.customType === "cafe-reply" && m.options?.triggerTurn && String(m.message.content).includes(`Delegated child ${child}`));
    await waitFor(() => !!second());
    await run(pi, [asCustom(second()!), assistant("ok")]);
    await injected(pi, 4);
    expect(bodyOf(pi, 3)).toBe("first");
    // It waited once; putting it off again would keep its asker waiting without end.
    await pi.fire("agent_start", { type: "agent_start" }, dir);
    await pi.fire("message_end", { type: "message_end", message: asCustom(orders(pi)[3]!) }, dir);
    await expect(pi.tools.get("cafe_reply").execute("q", { queue: true, text: "later" })).rejects.toThrow(/already waited/);
    await pi.fire("message_end", { type: "message_end", message: assistant("first done") }, dir);
    await pi.fire("agent_settled", { type: "agent_settled", aborted: false }, dir);
    await injected(pi, 5);
    expect(bodyOf(pi, 4)).toBe("second");
    await runTurn(pi, "second done");
    await waitFor(() => root.daemon.registry.all().find((r) => r.name === "widgets")?.status === "idle");
  }, 40_000);

  it("refuses when nothing is under way, so an Order cannot wait for nothing", async () => {
    const { pi, c } = await setup();
    const only = await c.ask({ body: "add a dark theme", to: "widgets" });
    await injected(pi, 1);
    await pi.fire("agent_start", { type: "agent_start" }, dir);
    await pi.fire("message_end", { type: "message_end", message: asCustom(orders(pi)[0]!) }, dir);
    const reply = pi.tools.get("cafe_reply");
    await expect(reply.execute("q", { queue: true, text: "later" })).rejects.toThrow(/Nothing you delegated or asked for is unfinished.*now/);
    await expect(reply.execute("q", { queue: true, finalResult: true, text: "later" })).rejects.toThrow(/queue/);
    await pi.fire("message_end", { type: "message_end", message: assistant("done now") }, dir);
    await pi.fire("agent_settled", { type: "agent_settled", aborted: false }, dir);
    await untilClosed(c, only.threadId);
  }, 20_000);

  it("waits for a goal a person typed in the terminal, whose steps are ordinary asks", async () => {
    const s = await setup(undefined, { deadlineIdleMs: 60_000 });
    let answer!: () => Promise<void>;
    const worker = await barista(s.root.addr, identity("worker", { description: "works" }), async (h) => { await h.ack(); keepAlive(h, 50); answer = () => h.reply("done"); });
    cleanup.push(() => worker.client.close());
    await s.pi.tools.get("cafe_ask").execute("a1", { body: "step one", to: "worker" });
    const later = await s.c.ask({ body: "add a dark theme", to: "widgets" });
    await injected(s.pi, 1);
    await putOff(s.pi);
    await new Promise((r) => setTimeout(r, 200));
    expect(orders(s.pi)).toHaveLength(1);
    await answer();
    const wake = () => s.pi.sent.find((m) => m.message.customType === "cafe-reply" && m.options?.triggerTurn);
    await waitFor(() => !!wake());
    await run(s.pi, [asCustom(wake()!), assistant("ok")]);
    await injected(s.pi, 2);
    await runTurn(s.pi, "dark theme added");
    await untilClosed(s.c, later.threadId);
  }, 30_000);

  it("refuses to put off a question from the very work it would wait for", async () => {
    const { pi, root, child, workerClient } = await withGoal();
    await workerClient.ask({ body: "which parser?", to: "widgets", parentThreadId: child, parentOrderId: root.daemon.thread(child)!.meta.orderId });
    await injected(pi, 2);
    await expect(putOff(pi)).rejects.toThrow(/answer it now/);
  }, 20_000);

  it("starts an Order it announced, also when the person's own run came first and asked others", async () => {
    const { pi, c, root, wake, finish } = await withGoal();
    const later = await c.ask({ body: "dark theme", to: "widgets" });
    await injected(pi, 2);
    await putOff(pi);
    const request = Peer.prototype.request;
    const spy = vi.spyOn(Peer.prototype, "request").mockImplementation(async function (this: Peer, method: string, params: any, timeoutMs?: number) {
      const r = await request.call(this, method, params, timeoutMs);
      if (method === Methods.orderBegin && params.orderId === later.orderId) pi.setIdle(false);
      return r;
    } as any);
    try {
      await finish();
      await waitFor(() => !!wake());
      await run(pi, [asCustom(wake()!), assistant("ok")]);
      await waitFor(() => !isQueued(root.daemon.thread(later.threadId)!.meta));
    } finally { spy.mockRestore(); }
    await pi.fire("agent_start", { type: "agent_start" }, dir);
    await pi.tools.get("cafe_ask").execute("x", { body: "other work", to: "worker" });
    pi.setIdle(true);
    await pi.fire("agent_settled", { type: "agent_settled", aborted: false }, dir);
    await injected(pi, 3);
    expect(bodyOf(pi, 2)).toBe("dark theme");
  }, 20_000);

  it("catches up after a reconnect whose first catch-up failed, so nothing waits behind finished work", async () => {
    process.env.CAFE_AGENT_RESUME_FILE = join(tempDir(cleanup), "agent.json");
    cleanup.push(() => { delete process.env.CAFE_AGENT_RESUME_FILE; });
    const { pi, c, root, wake, finish } = await withGoal();
    await c.ask({ body: "dark theme", to: "widgets" });
    await injected(pi, 2);
    await putOff(pi);
    const request = Peer.prototype.request;
    let failed = 0;
    const spy = vi.spyOn(Peer.prototype, "request").mockImplementation(async function (this: Peer, method: string, params: any, timeoutMs?: number) {
      if (method === Methods.orderResumeResults) { failed++; throw new RpcError("timeout", "no answer"); }
      return request.call(this, method, params, timeoutMs);
    } as any);
    try {
      const me = root.daemon.registry.all().find((r) => r.name === "widgets")!.agentId;
      (root.daemon as any).agents.get(me).close();
      await waitFor(() => failed > 0);
    } finally { spy.mockRestore(); }
    await finish();
    await waitFor(() => !!wake(), 10_000);
    await run(pi, [asCustom(wake()!), assistant("ok")]);
    await injected(pi, 3);
  }, 30_000);

  it("does not start a queued Order that failed while it waited", async () => {
    const { pi, c, root, wake, finish } = await withGoal();
    const failed = await c.ask({ body: "add a dark theme", to: "widgets" });
    await injected(pi, 2);
    await putOff(pi);
    const me = root.daemon.registry.all().find((r) => r.name === "widgets")!.agentId;
    const tracking = (root.daemon as any).tracking.get(failed.orderId);
    (root.daemon as any).orderInput(tracking, { kind: "command", command: "fail-target", agentId: me, reason: "lost", emit: true });
    await waitFor(() => root.daemon.thread(failed.threadId)!.meta.status === "failed");
    await finish();
    await waitFor(() => !!wake());
    await run(pi, [asCustom(wake()!), assistant("reported")]);
    await new Promise((r) => setTimeout(r, 300));
    expect(orders(pi)).toHaveLength(2);
  }, 30_000);

  it("does only the new request when its asker replaces a queued one", async () => {
    const { pi, c, root, wake, finish } = await withGoal();
    const later = await c.ask({ body: "add a dark theme", to: "widgets" });
    await injected(pi, 2);
    await putOff(pi);
    await c.ask({ body: "add a blue theme", threadId: later.threadId, replaceOrderId: later.orderId });
    await injected(pi, 3);
    // The model put the old one off, so it is told to drop it; nothing repeats its text.
    const prompt = String(orders(pi)[2]!.message.content);
    expect(prompt).toMatch(/^Before this Order: the Order from .* was replaced by a newer one/);
    expect(prompt).not.toMatch(/dark theme|follow-up|earlier conversation/);
    expect(isQueued(root.daemon.thread(later.threadId)!.meta)).toBe(false);
    await putOff(pi); // the new one has a wait of its own
    await finish();
    await waitFor(() => !!wake());
    await run(pi, [asCustom(wake()!), assistant("reported")]);
    await injected(pi, 4);
    expect(bodyOf(pi, 3)).toBe("add a blue theme");
    await runTurn(pi, "blue theme added");
    await waitFor(() => root.daemon.thread(later.threadId)!.meta.status === "done");
    expect(orders(pi)).toHaveLength(4);
  }, 40_000);

  it("drops a queued Order its asker cancels, and hands one back when the session closes", async () => {
    const { pi, c, root, wake, finish } = await withGoal();
    const gone = await c.ask({ body: "cancelled", to: "widgets" });
    await injected(pi, 2);
    await putOff(pi);
    const left = await c.ask({ body: "left over", to: "widgets" });
    await injected(pi, 3);
    await putOff(pi);
    await c.cancel(gone.threadId);
    await waitFor(() => root.daemon.thread(gone.threadId)!.meta.status === "cancelled");
    expect(isQueued(root.daemon.thread(gone.threadId)!.meta)).toBe(false);
    // The model promised it, so its next prompt says it owes nothing.
    await c.ask({ body: "status?", to: "widgets" });
    await injected(pi, 4);
    expect(orders(pi)[3]!.message.content).toMatch(/^Before this Order: .*cancelled/);
    await runTurn(pi, "fine");
    await finish();
    await waitFor(() => !!wake());
    expect(orders(pi)).toHaveLength(4);
    await pi.fire("session_shutdown", { type: "session_shutdown", reason: "quit" }, dir);
    await waitFor(() => root.daemon.thread(left.threadId)!.meta.closedAt !== undefined);
    expect(root.daemon.thread(left.threadId)!.meta).toMatchObject({ status: "failed", declines: [{ unavailable: true }] });
    // The model saw it before it put it off, so nobody can say that nothing was done.
    expect(root.daemon.thread(left.threadId)!.meta.declines[0]).not.toHaveProperty("started");
  }, 40_000);
});

it.each([false, true])("starts the next ordinary Order after its queued predecessor expires (missed close: %s)", async (missClose) => {
  process.env.CAFE_AGENT_RESUME_FILE = join(tempDir(cleanup), "agent.json");
  cleanup.push(() => { delete process.env.CAFE_AGENT_RESUME_FILE; });
  const { root, c, pi } = await setup(undefined, { deadlineIdleMs: 60_000 });
  const active = await c.ask({ body: "active", to: "widgets" });
  await injected(pi, 1);
  pi.setIdle(false);
  const workerId = root.daemon.registry.all().find((r) => r.name === "widgets")!.agentId;
  const notify = Peer.prototype.notify;
  let expiredId: string | undefined;
  const drop = vi.spyOn(Peer.prototype, "notify").mockImplementation(function (this: Peer, method, params, wire) {
    const env = params as { orderId?: string; event?: { type?: string } } | undefined;
    if (missClose && this.meta.agentId === workerId && method === Methods.threadEvent && env?.orderId === expiredId && env?.event?.type === "order.closed") return;
    return notify.call(this, method, params, wire);
  });
  try {
    const expired = await c.ask({ body: "expires before starting", to: "widgets", deadlineMs: 700 });
    expiredId = expired.orderId;
    const next = await c.ask({ body: "next", to: "widgets" });
    await waitFor(() => isQueued(root.daemon.thread(expired.threadId)!.meta) && isQueued(root.daemon.thread(next.threadId)!.meta));
    const events = await untilClosed(c, expired.threadId, expired.orderId);
    expect(events.map((e) => e.event)).toContainEqual(expect.objectContaining({ type: "order.failed", reason: "deadline" }));
    pi.setIdle(true);
    await runTurn(pi, "first finished");
    await untilClosed(c, active.threadId, active.orderId);
    await waitFor(() => orders(pi).length > 1, 2_000);
    expect(orders(pi).map((s) => s.message.details.order.orderId)).toEqual([active.orderId, next.orderId]);
    await runTurn(pi, "next finished");
    expect((await untilClosed(c, next.threadId, next.orderId)).at(-1)?.event).toMatchObject({ type: "order.closed", status: "done" });
  } finally { drop.mockRestore(); }
}, 15_000);

describe("a queued Order across a restart and at the daemon (#552)", () => {
  it("comes back to the next process, marked as put off, after longer than its first deadline", async () => {
    const root = await startDaemon("root", { mode: "root", timing: { ...FAST, deadlineIdleMs: 60_000, heartbeatIntervalMs: 60_000 } });
    cleanup.push(root.stop);
    const file = join(tempDir(cleanup), "agent.json");
    const connect = async () => {
      const got: OrderHandle[] = [];
      const client = new CafeClient({ daemon: root.addr, resumeStore: managedAgentResumeStore(file) });
      cleanup.push(() => client.close());
      client.onOrder((h) => { got.push(h); void h.ack().catch(() => {}); });
      await client.connect(identity("dev"));
      return { client, got };
    };
    const first = await connect();
    const c = await customer(root.addr);
    cleanup.push(() => c.close());
    const { threadId } = await c.ask({ body: "later", to: "dev" });
    await waitFor(() => first.got.length === 1);
    expect(first.got[0]!.held).toBeUndefined();
    await waitFor(() => root.daemon.thread(threadId)!.meta.status === "working");
    first.got[0]!.markDispatched!();
    await first.got[0]!.hold("behind the parser");
    await first.got[0]!.heartbeat();
    // The recipient's row would otherwise be reclaimed minutes after the deadline it was routed with.
    root.daemon.store.reclaimExpiredRecipientAssignments(Date.now() + 60 * 60_000);
    first.client.close();
    const next = await connect();
    await waitFor(() => next.got.length === 1);
    expect(next.got[0]!.held).toBe(true);
    await next.got[0]!.begin();
    expect(isQueued(root.daemon.thread(threadId)!.meta)).toBe(false);
  }, 20_000);

  it("waits on another machine for longer than the work itself may take", async () => {
    // The asker's daemon keeps the time, the member's keeps the row, and the Root passes both on.
    const timing = { ...FAST, unicastDeadlineMs: 800, deadlineIdleMs: 800, deadlineHardMs: 1_200 };
    const root = await startDaemon("root", { mode: "root", timing });
    cleanup.push(root.stop);
    const [asks, works] = await Promise.all(["asks", "works"].map((host) => startDaemon(host, { config: { root: root.addr }, timing })));
    cleanup.push(asks!.stop, works!.stop);
    await waitFor(() => asks!.daemon.rootOnline && works!.daemon.rootOnline);
    const got: OrderHandle[] = [];
    const { client } = await barista(works!.addr, identity("dev"), async (h) => { await h.ack(); await h.hold("behind the parser"); keepAlive(h, 50); got.push(h); });
    cleanup.push(() => client.close());
    const c = await customer(asks!.addr);
    cleanup.push(() => c.close());
    await waitFor(() => asks!.daemon.snapshot().agents.some((a) => a.name === "dev"));
    const { threadId } = await c.ask({ body: "later", to: "dev" });
    for (const d of [asks!, root, works!]) await waitFor(() => isQueued(d.daemon.thread(threadId)!.meta));
    await new Promise((r) => setTimeout(r, 2_000)); // past the cap on work
    await got[0]!.begin();
    await got[0]!.reply("done");
    await untilClosed(c, threadId);
    expect(asks!.daemon.thread(threadId)!.meta).toMatchObject({ status: "done", replies: [{ text: "done" }] });
    expect(isQueued(asks!.daemon.thread(threadId)!.meta)).toBe(false);
  }, 30_000);

  it("is refused for an Order several members received", async () => {
    const root = await startDaemon("root", { mode: "root" });
    cleanup.push(root.stop);
    const codes: string[] = [];
    for (const name of ["a", "b"]) {
      const { client } = await barista(root.addr, identity(name), async (h) => { await h.ack(); await h.hold("later").catch((e) => codes.push(e.code)); await h.reply("ok"); });
      cleanup.push(() => client.close());
    }
    const c = await customer(root.addr);
    cleanup.push(() => c.close());
    const { threadId } = await c.ask({ body: "all", broadcast: true, collect: "all" });
    await untilClosed(c, threadId);
    expect(codes).toEqual(["queue_unsupported", "queue_unsupported"]);
  });
});
