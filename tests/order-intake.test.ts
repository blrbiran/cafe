import { MAX_ORDER_DEPTH, type CreateOrderParams, type Order, type ThreadMeta } from "@cafe/protocol";
import { RpcError } from "@cafe/protocol/peer";
import { expect, it } from "vitest";
import { filedIn, resolveIntake, type IntakeCaller, type IntakeFacts, type OpenOrder } from "../packages/daemon/src/domain/order-intake.ts";

/**
 * The rules of `domain/order-intake.ts` over plain objects. A small world: a person's task P (Orders p1, p2)
 * that the Agent `lead` received, and its child C (Order c1) that `dev` answered for `lead`.
 */
const person = { id: "cli:ann", address: "ann@home", host: "home" };
const agent = (id: string) => ({ id, address: `${id}@home`, host: "home" });
const order = (orderId: string, threadId: string, more: Partial<Order> = {}) =>
  ({ orderId, threadId, kind: "order", body: `body of ${orderId}`, from: person, depth: 0, chain: [], turn: 1, createdAt: 1, history: [], ...more }) as Order;
const thread = (threadId: string, orderId: string, more: Partial<ThreadMeta> = {}) =>
  ({ threadId, orderId, status: "done", turns: 1, channel: "ops", from: person, ...more }) as ThreadMeta;

function world(change: { orders?: Order[]; threads?: ThreadMeta[]; open?: string[]; received?: string[]; cancelled?: string[]; gone?: string[]; owner?: boolean; mayReplace?: boolean; reachable?: boolean } = {}) {
  const orders = [
    order("p1", "P"), order("p2", "P", { turn: 2 }),
    order("c1", "C", { from: agent("lead"), parentOrderId: "p1", parentThreadId: "P", depth: 1, chain: ["cli:ann"], task: { threadId: "P", orderId: "p1", host: "home" } }),
    ...change.orders ?? [],
  ];
  const threads = [
    thread("P", "p2", { turns: 2 }), thread("C", "c1", { parentOrderId: "p1", parentThreadId: "P", channel: "lab" }), ...change.threads ?? [],
  ];
  const find = (id: string) => orders.findLast((o) => o.orderId === id);
  const received = new Set(change.received ?? ["p1", "p2"]);
  const facts: IntakeFacts = {
    host: "home",
    order: find,
    thread: (id) => threads.findLast((t) => t.threadId === id),
    open: (turn): OpenOrder | undefined => change.open?.includes(turn.orderId) ? { order: find(turn.orderId)! } : undefined,
    ended: (_threadId, id) => change.cancelled?.includes(id) ? "cancelled" : undefined,
    creatorHost: () => "home",
    received: (o) => received.has(o.orderId),
    shown: (o) => `shown ${o.orderId}`,
    ownedByPerson: (o) => change.owner === true && o.from.id === person.id,
    mayReplace: () => change.mayReplace ?? true,
    reachesPerson: () => change.reachable ?? true,
    noticeRetry: () => undefined,
    assertAvailable: (o) => { if (change.gone?.includes(o.orderId)) throw new RpcError("unknown_parent", "deleted"); },
    missingParent: () => new RpcError("unknown_parent", "missing"),
    unknownThread: () => new RpcError("not_found", "missing"),
  };
  return facts;
}

const ann: IntakeCaller = { from: person, connected: false, live: false };
const lead: IntakeCaller = { from: agent("lead"), connected: true, agentId: "lead", live: true, asker: { channels: ["crew"] } };
/** The same Agent after a newer session took its place. */
const oldLead: IntakeCaller = { ...lead, live: false };

type Request = Partial<CreateOrderParams>;
const ask = (request: Request, caller = ann, facts = world()) => resolveIntake({ kind: "order", body: "do it", ...request } as CreateOrderParams, caller, facts);
const refusal = (request: Request, caller?: IntakeCaller, facts?: IntakeFacts) => {
  try { ask(request, caller, facts); } catch (error) { return (error as RpcError).code; }
  return "accepted";
};

it("tells the four kinds of request apart", () => {
  expect(ask({})).toMatchObject({ kind: "question", depth: 0, chain: [], askedIn: "default", task: undefined });
  expect(ask({}, lead).askedIn).toBe("crew");
  expect(ask({ parentOrderId: "p1", parentThreadId: "P" }, lead)).toMatchObject({
    kind: "task", depth: 1, chain: ["cli:ann"], parentContext: "shown p1", task: { threadId: "P", orderId: "p1" }, askedIn: "crew", parentHost: "home",
  });
  // A turn stays in its Thread's channel, and its known parent needs no routing hint again.
  expect(ask({ threadId: "C" }, lead)).toMatchObject({ kind: "turn", parentOrderId: "p1", parentThreadId: "P", askedIn: "lab", parentHost: undefined });
  // An escalation is always a new Thread, in the channel of the one it comes from.
  expect(ask({ escalate: true, parentOrderId: "p1", threadId: "C" }, lead)).toMatchObject({ kind: "escalation", prior: undefined, parentThreadId: "P", askedIn: "ops", rootContext: "shown p1" });
});

it("takes only the origin, the depth and the owner from a parent that is named without its Thread", () => {
  const named = ask({ parentOrderId: "p1" }, ann, world({ owner: true }));
  expect(named).toMatchObject({ kind: "question", depth: 1, chain: ["cli:ann"], askedByOwner: true });
  expect([named.parentThreadId, named.parentContext, named.task]).toEqual([undefined, undefined, undefined]);
  expect(ask({ parentOrderId: "elsewhere" })).toMatchObject({ kind: "question", depth: 0, parentOrderId: "elsewhere", parent: undefined });
});

it("lets a round of a child Thread move to a later Order of its parent Thread, never back or away", () => {
  expect(ask({ threadId: "C", parentOrderId: "p2", parentThreadId: "P" }, lead).parentOrderId).toBe("p2");
  expect(ask({ threadId: "C", taskProvenance: { threadId: "P", orderId: "p2" } }, lead).parentOrderId).toBe("p2");
  expect(ask({ threadId: "C", taskProvenance: { threadId: "P", orderId: "p2" } }, lead, world({ received: ["p1"] })).parentOrderId).toBe("p1");
  const onSecond = { threads: [thread("C", "c1", { parentOrderId: "p2", parentThreadId: "P" })], orders: [order("x1", "X", { turn: 9 })] };
  expect(refusal({ threadId: "C", parentOrderId: "p1", parentThreadId: "P" }, lead, world(onSecond))).toBe("conflict");
  expect(refusal({ threadId: "C", parentOrderId: "x1", parentThreadId: "X" }, lead, world(onSecond))).toBe("conflict");
  expect(refusal({ threadId: "Q", parentOrderId: "p1", parentThreadId: "P" }, lead, world({ threads: [thread("Q", "q1")] }))).toBe("conflict");
});

it("sends an escalation to the person only when they can answer it there", () => {
  const theirs = (host = "home") => ({ orders: [order("p1", "P", { humanClarifications: true, from: { ...person, host } })] });
  expect(ask({ escalate: true, parentOrderId: "p1" }, lead, world(theirs())).toPerson).toBe(true);
  expect(ask({ escalate: true, parentOrderId: "p1", to: "dev" }, lead, world(theirs())).toPerson).toBe(false);
  expect(refusal({ escalate: true, parentOrderId: "p1" }, lead, world({ ...theirs("far"), reachable: false }))).toBe("parent_unavailable");
});

const linked = { parentOrderId: "p1", parentThreadId: "P" };
const deep = { orders: [order("p1", "P", { depth: MAX_ORDER_DEPTH })] };
const toAnswer = { threads: [thread("Q", "q1", { clarification: true } as unknown as Partial<ThreadMeta>)] };

it.each<[string, string, Request, IntakeCaller?, IntakeFacts?]>([
  ["empty_body", "no text", { body: " " }],
  ["bad_request", "a label shaped like an address", { as: "ann@home" }],
  ["unknown_parent", "an escalation without its Order", { escalate: true }, lead],
  ["bad_request", "a parent Thread without its Order", { parentThreadId: "P" }],
  ["unknown_parent", "a parent nobody knows", { parentOrderId: "nope", parentThreadId: "P" }, lead],
  ["unknown_parent", "a parent in another Thread", { parentOrderId: "p1", parentThreadId: "C" }, lead],
  ["unknown_parent", "a deleted parent", linked, lead, world({ gone: ["p1"] })],
  ["unknown_parent", "a deleted parent of the Thread", { threadId: "C" }, lead, world({ gone: ["p1"] })],
  ["not_a_target", "an escalation of someone else's Order", { escalate: true, parentOrderId: "p1" }, lead, world({ received: [] })],
  ["not_found", "an unknown Thread", { threadId: "nope" }],
  ["clarification_required", "a follow-up in a clarification", { threadId: "Q" }, ann, world(toAnswer)],
  ["channel_mismatch", "a Thread in another channel", { threadId: "P", channel: "lab" }],
  ["conflict", "new work under a cancelled parent", linked, lead, world({ cancelled: ["p1"] })],
  ["accepted", "a person's follow-up under a cancelled parent", { threadId: "C" }, ann, world({ cancelled: ["p1"], owner: true })],
  ["not_a_target", "an Agent that did not receive the parent", linked, lead, world({ received: [] })],
  ["accepted", "an Agent that answered the child", { threadId: "C" }, lead, world({ received: ["c1"] })],
  ["not_a_target", "an Agent session that was superseded", linked, oldLead],
  ["not_owner", "a person who does not own the parent", linked],
  ["accepted", "the person who owns the parent", linked, ann, world({ owner: true })],
  ["bad_request", "replaceQueuedOnly alone", { threadId: "P", replaceQueuedOnly: true }],
  ["stale_order", "replacing an earlier Order", { threadId: "P", replaceOrderId: "p1" }],
  ["stale_order", "replacing an Order that ended", { threadId: "P", replaceOrderId: "p2" }],
  ["not_order_owner", "replacing someone else's Order", { threadId: "P", replaceOrderId: "p2" }, ann, world({ open: ["p2"], mayReplace: false })],
  ["accepted", "replacing one's own open Order", { threadId: "P", replaceOrderId: "p2" }, ann, world({ open: ["p2"] })],
  ["thread_busy", "a follow-up while the turn is open", { threadId: "P" }, ann, world({ open: ["p2"] })],
  ["thread_busy", "a turn that may be open on another Host", { threadId: "Q" }, ann, world({ threads: [thread("Q", "q1", { status: "working" })] })],
  ["too_deep", "one level too many", linked, lead, world(deep)],
  ["too_deep", "one level too many, by name only", { parentOrderId: "p1" }, lead, world(deep)],
  ["channel_mismatch", "an escalation into another channel", { escalate: true, parentOrderId: "p1", channel: "lab" }, lead],
])("%s: %s", (code, _what, request, caller, facts) => expect(refusal(request, caller, facts)).toBe(code));

// Two faults at once: the caller reads one refusal, and it must stay the same one.
it.each<[string, string, Request, IntakeCaller?, IntakeFacts?]>([
  ["empty_body", "a bad label", { body: "", as: "a@b" }],
  ["not_a_target", "an escalation's other channel", { escalate: true, parentOrderId: "p1", channel: "lab" }, lead, world({ received: [] })],
  ["too_deep", "an escalation's other channel", { escalate: true, parentOrderId: "p1", channel: "lab" }, lead, world(deep)],
  ["unknown_parent", "an unknown Thread", { ...linked, threadId: "nope" }, lead, world({ gone: ["p1"] })],
  ["clarification_required", "another channel", { threadId: "Q", channel: "lab" }, ann, world(toAnswer)],
  ["conflict", "no right to the cancelled parent", linked, lead, world({ cancelled: ["p1"], received: [] })],
  ["not_a_target", "an open turn", { threadId: "C" }, lead, world({ received: [], open: ["c1"] })],
  ["stale_order", "no right to replace", { threadId: "P", replaceOrderId: "p1" }, ann, world({ open: ["p2"], mayReplace: false })],
  ["thread_busy", "one level too many", { threadId: "C" }, lead, world({ ...deep, open: ["c1"] })],
])("%s comes before %s", (code, _other, request, caller, facts) => expect(refusal(request, caller, facts)).toBe(code));

it("files a new conversation where its reader looks for it, and moves nothing else", () => {
  const target = { channels: ["bench"], teamChannel: "squad" };
  const filed = (request: Request, caller = ann, facts = world(), to: Parameters<typeof filedIn>[3] = target) =>
    filedIn(request, ask(request, caller, facts), caller, to);
  expect(filed({})).toBe("squad");
  expect(filed({}, ann, world(), { channels: ["bench"] })).toBe("bench");
  expect(filed({}, lead, world(), { channels: ["bench"] })).toBe("crew");
  expect(filed(linked, lead)).toBe("squad");
  expect(filed({ channel: "ops" })).toBe("ops");
  expect(filed({ threadId: "C" }, ann, world({ owner: true }))).toBe("lab");
  expect(filed({ escalate: true, parentOrderId: "p1", to: "dev" }, lead)).toBe("ops");
});
