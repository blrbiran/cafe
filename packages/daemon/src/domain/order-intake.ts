import { channelsOf, DEFAULT_CHANNEL, hasStarted, isOpenStatus, isPersonId, MAX_ORDER_DEPTH, type AgentRecord, type CreateOrderParams, type Order, type Party, type TaskRef, type ThreadMeta } from "@cafe/protocol";
import { CUSTOMER_NAME_RULE, isCustomerName, workChannel } from "@cafe/protocol/names";
import { RpcError } from "@cafe/protocol/peer";
import { summarize } from "../summary.ts";

/**
 * Round 199: what a request to create an Order is, whether its caller may make it, and what the Order
 * inherits. Every rule about that is here, once; `Daemon.createOrderInner` routes, writes and sends.
 *
 * Synchronous, writes nothing, reads only through `IntakeFacts`. A caller reads one refusal at a time, so
 * their order is behaviour: the steps below run in it, and `tests/order-intake.test.ts` pins it.
 */

/** Who asks. A person and a connector have no connection. */
export interface IntakeCaller {
  from: Party;
  connected: boolean;
  /** The Agent this connection registered as. */
  agentId?: string;
  /** … and still is: a newer session of the Agent takes its rights with it. */
  live: boolean;
  /** What is known of the Agent that asks, also when it asks from its shell (`via`). */
  asker?: AskerRecord;
}
type AskerRecord = Pick<AgentRecord, "channels">;

/** The last Order of a Thread, still open on this Host. */
export interface OpenOrder { order: Order }

export interface IntakeFacts<O extends OpenOrder = OpenOrder> {
  /** This Host's stable name. */
  host: string;
  /** An Order this Home can read. Without its Thread only recent ones are found. */
  order(orderId: string, threadId?: string): Order | undefined;
  thread(threadId: string): ThreadMeta | undefined;
  open(turn: ThreadMeta): O | undefined;
  /** How an Order ended; nothing while no close of it is known here. */
  ended(threadId: string, orderId: string): string | undefined;
  /** The Host whose journal created an Order. */
  creatorHost(threadId: string, orderId: string): string | undefined;
  /** Whether the calling Agent received this Order; `provenIdentity`: under an identity it can prove. */
  received(order: Order, provenIdentity?: boolean): boolean;
  /** v4-7: what the calling Agent was shown of an Order it received. The router may split a question; never another recipient's part. */
  shown(order: Order): string | undefined;
  /** Whether the caller is the person who owns this Order. */
  ownedByPerson(order: Order): boolean;
  mayReplace(open: O): boolean;
  /** Whether a question for a person can reach that Host now. */
  reachesPerson(host: string): boolean;
  /** A command that sends the refused Notice another way. */
  noticeRetry(open: O): string | undefined;
  /** Throws when the parent was deleted or withdrawn. */
  assertAvailable(parent: Order, namedThreadId?: string): void;
  missingParent(orderId: string, threadId?: string): RpcError;
  unknownThread(threadId: string): RpcError;
}

export interface Intake<O extends OpenOrder = OpenOrder> {
  /** question: a new Thread. task: a new linked Thread. escalation: a new linked Thread to who asked. turn: the next Order of `prior`. */
  kind: "question" | "task" | "escalation" | "turn";
  prior?: ThreadMeta;
  /** The open Order of `prior` that this one takes the place of. */
  replaces?: O;
  /** The parent Order this one records, and that Order when this Home can read it. */
  parentOrderId?: string;
  parent?: Order;
  /** The parent's Thread. Present: linked work. Absent: `parentOrderId` only says where this came from. */
  parentThreadId?: string;
  /** #397: the parent's Home, when the parent is new to this Thread: a Root that cannot derive it routes by this. */
  parentHost?: string;
  /** An escalation that the person in the original conversation answers. */
  toPerson: boolean;
  /** The caller is the person who owns `parent`. */
  askedByOwner: boolean;
  depth: number;
  chain: string[];
  parentContext?: string;
  rootContext?: string;
  /** #410: the task this Order joins. A parent that is only named gives none. */
  task?: TaskRef;
  /** The channel it is asked in, which scopes routing. Where it is filed: `filedIn`. */
  askedIn: string;
}

type Link = Pick<Intake, "parentOrderId" | "parent" | "parentThreadId" | "askedByOwner">;

export function resolveIntake<O extends OpenOrder>(p: CreateOrderParams, caller: IntakeCaller, facts: IntakeFacts<O>): Intake<O> {
  assertRequest(p, caller);
  const named = namedParent(p, facts);
  const toPerson = !!p.escalate && escalatesToPerson(p, named!, caller, facts);
  // An escalation is always a new Thread: one open Order per Thread keeps replies, history and cancel
  // unambiguous (v4-11).
  const prior = !p.escalate && p.threadId ? continued(p.threadId, p.channel, facts) : undefined;
  const link: Link = p.escalate
    ? { parentOrderId: named!.orderId, parent: named, parentThreadId: named!.threadId, askedByOwner: facts.ownedByPerson(named!) }
    : linkOf(p, prior, named, caller, facts);
  const replaces = lastTurn(p, prior, facts);
  const inherited = inherit(link, !!p.escalate, caller, facts);
  const { parent, parentOrderId, parentThreadId } = link;
  const newToThread = parentOrderId && parentThreadId && prior?.parentOrderId !== parentOrderId;
  return {
    kind: p.escalate ? "escalation" : prior ? "turn" : parentThreadId ? "task" : "question",
    prior, replaces, ...link, toPerson, ...inherited,
    parentHost: newToThread ? facts.creatorHost(parentThreadId, parentOrderId) : undefined,
    task: taskOf(parentThreadId ? parent : underWay(p, caller, facts)),
    askedIn: askedIn(p, prior, link, caller, facts),
  };
}

function assertRequest(p: CreateOrderParams, caller: IntakeCaller): void {
  if (!p.body.trim()) throw new RpcError("empty_body", "the message is empty\nnext: write the question or the notice, then send it again");
  // #149: `as` is a label, not an identity: `#` and `@` are what make an Agent address
  // (`name#n@host`), so a label can never be shaped like one.
  if (!caller.connected && p.as !== undefined && !isCustomerName(p.as)) throw new RpcError("bad_request", `as: ${CUSTOMER_NAME_RULE}`);
  if (p.escalate && !p.parentOrderId) throw new RpcError("unknown_parent", "escalate: true requires parentOrderId");
  if (p.parentThreadId && !p.parentOrderId) throw new RpcError("bad_request", "parentThreadId requires parentOrderId");
}

/** The parent the request names. By its Order alone it is provenance and may be unknown here; linked work must resolve it. */
function namedParent(p: CreateOrderParams, facts: IntakeFacts): Order | undefined {
  if (!p.parentOrderId) return undefined;
  const parent = facts.order(p.parentOrderId, p.parentThreadId);
  if (!p.escalate && !p.parentThreadId) return parent;
  if (!parent) throw facts.missingParent(p.parentOrderId, p.parentThreadId);
  if (p.parentThreadId && parent.threadId !== p.parentThreadId) throw notInThread(p.parentOrderId, p.parentThreadId);
  facts.assertAvailable(parent, p.parentThreadId);
  return parent;
}

const notInThread = (orderId: string, threadId: string) => new RpcError("unknown_parent", `parent order ${orderId} is not in thread ${threadId}`);

function escalatesToPerson(p: CreateOrderParams, parent: Order, caller: IntakeCaller, facts: IntakeFacts): boolean {
  if (!caller.live || !facts.received(parent)) {
    throw new RpcError("not_a_target", "escalate: only a registered Barista that received the parent Order may create a sub-Thread");
  }
  if (p.to || p.broadcast || !parent.humanClarifications || !isPersonId(parent.from.id) || !facts.received(parent, true)) return false;
  if (parent.from.host !== facts.host && !facts.reachesPerson(parent.from.host)) {
    throw new RpcError("parent_unavailable", "the original requester’s Host is offline or does not support human clarifications");
  }
  return true;
}

function continued(threadId: string, channel: string | undefined, facts: IntakeFacts): ThreadMeta {
  const prior = facts.thread(threadId);
  if (!prior) throw facts.unknownThread(threadId);
  if (prior.clarification) throw new RpcError("clarification_required", "answer the clarification from the original conversation");
  const its = prior.channel ?? DEFAULT_CHANNEL;
  if (channel && channel !== its) throw new RpcError("channel_mismatch", `thread ${prior.threadId} is in channel ${its}`);
  return prior;
}

/** What a question, a task or a turn hangs from, and whether this caller may hang it there. */
function linkOf(p: CreateOrderParams, prior: ThreadMeta | undefined, named: Order | undefined, caller: IntakeCaller, facts: IntakeFacts): Link {
  const child = prior?.parentThreadId && prior.parentOrderId ? { ...prior, parentThreadId: prior.parentThreadId, parentOrderId: prior.parentOrderId } : undefined;
  if (prior && !child && p.parentThreadId) throw new RpcError("conflict", "an existing Thread cannot be linked to a parent retroactively");
  const parentThreadId = child?.parentThreadId ?? p.parentThreadId ?? prior?.parentThreadId;
  const parentOrderId = child ? roundParent(p, child, named, caller, facts) : p.parentOrderId ?? prior?.parentOrderId;
  if (parentThreadId && !parentOrderId) throw new RpcError("bad_request", "parentThreadId requires parentOrderId");
  const parent = !parentOrderId ? undefined : named?.orderId === parentOrderId ? named : facts.order(parentOrderId, parentThreadId);
  if (!parentThreadId) return { parentOrderId, parent, askedByOwner: !!parent && facts.ownedByPerson(parent) };

  if (!parent) throw facts.missingParent(parentOrderId!, parentThreadId);
  if (parent.threadId !== parentThreadId) throw notInThread(parentOrderId!, parentThreadId);
  if (!p.parentThreadId) facts.assertAvailable(parent, parentThreadId);
  // A cancelled parent cannot adopt new delegated work; the cascade already ran. A person's own
  // follow-up in the child is exempt, and so is an escalation: it comes after its parent closed.
  if ((p.parentThreadId || caller.agentId) && facts.ended(parent.threadId, parent.orderId) === "cancelled") {
    throw new RpcError("conflict", "the parent task is cancelled; linked work cannot be created");
  }
  const askedByOwner = facts.ownedByPerson(parent);
  // Whoever worked on the child may continue it, for the Order it already belongs to.
  const workedOnIt = () => {
    const last = child && parentOrderId === child.parentOrderId ? facts.order(child.orderId, child.threadId) : undefined;
    return !!last && facts.received(last);
  };
  if (!askedByOwner && !(caller.live && (facts.received(parent) || workedOnIt()))) {
    throw new RpcError(caller.connected ? "not_a_target" : "not_owner", "linked work requires the parent recipient or its human owner");
  }
  return { parentOrderId, parent, parentThreadId, askedByOwner };
}

/**
 * One child Thread is one piece of work of its parent Thread. A later round of it may be handed out for
 * a later Order there ("try again"); it never moves back or to another Thread.
 */
function roundParent(p: CreateOrderParams, child: ThreadMeta & { parentThreadId: string; parentOrderId: string }, named: Order | undefined, caller: IntakeCaller, facts: IntakeFacts): string {
  const wanted = p.parentOrderId
    ? named ?? facts.order(p.parentOrderId, child.parentThreadId)
    : p.taskProvenance?.threadId === child.parentThreadId && caller.live ? facts.order(p.taskProvenance.orderId, p.taskProvenance.threadId) : undefined;
  const current = facts.order(child.parentOrderId, child.parentThreadId);
  const later = wanted && wanted.threadId === child.parentThreadId && (!current || wanted.turn > current.turn) ? wanted : undefined;
  if ((p.parentThreadId && p.parentThreadId !== child.parentThreadId) || (p.parentOrderId && p.parentOrderId !== child.parentOrderId && !later)) {
    throw new RpcError("conflict", `Thread ${child.threadId} belongs to Thread ${child.parentThreadId}, Order ${child.parentOrderId}; it can only continue there or for a later Order of that Thread\nnext: leave the parent out to continue it, or start a new linked Thread for the other task`);
  }
  return later && (p.parentOrderId || facts.received(later)) ? later.orderId : child.parentOrderId;
}

/** The turn before this one is over, or the caller may put this one in its place. */
function lastTurn<O extends OpenOrder>(p: CreateOrderParams, prior: ThreadMeta | undefined, facts: IntakeFacts<O>): O | undefined {
  if (p.replaceQueuedOnly && !p.replaceOrderId) throw new RpcError("bad_request", "replaceQueuedOnly needs replaceOrderId");
  if (p.replaceOrderId && prior?.orderId !== p.replaceOrderId) throw new RpcError("stale_order", `the Order selected for replacement is no longer current\nnext: cafe thread ${p.threadId ?? "<threadId>"}`);
  if (!prior) return undefined;
  const open = facts.open(prior);
  if (p.replaceOrderId) {
    if (!open) throw new RpcError("stale_order", `the Order selected for replacement is no longer open, so there is nothing to replace\nnext: ask it as a follow-up: cafe ask --thread ${prior.threadId} "<question>"`);
    if (!facts.mayReplace(open) || open.order.from.host !== facts.host) throw new RpcError("not_order_owner", "only the requester can replace this Order");
    assertReplaceable(p, prior);
    return open;
  }
  if (!open && (!isOpenStatus(prior.status) || facts.ended(prior.threadId, prior.orderId))) return undefined;
  if (p.kind === "notice") {
    const retry = open && !p.to && !p.broadcast && !p.parentOrderId && !p.attachments?.length && facts.ownedByPerson(open.order) ? facts.noticeRetry(open) : undefined;
    const next = retry ? `send a separate linked Notice from the same Home with the original requester credential: \`${retry}\`; if you are using another client, send it from a client of the same person (run \`cafe web\` to link a browser) or from the original one`
      : `check \`cafe thread ${prior.threadId} --order ${prior.orderId}\` and retry after it closes`;
    throw new RpcError("thread_busy", `the Notice was not sent because the previous question ${open ? "is still open" : "may still be open on its originating Host"}; ${next}`);
  }
  throw new RpcError("thread_busy", open
    ? `the previous question in this thread is still open; wait, run \`cafe cancel ${prior.threadId}\`, or put a new question in its place with \`cafe ask --thread ${prior.threadId} --replace "<question>"\``
    : "the previous Order may still be open on its originating Host; verify or cancel it there before following up");
}

/** `replaceQueuedOnly` holds only until a member starts. The daemon asks again right before it commits. */
export function assertReplaceable(p: Pick<CreateOrderParams, "replaceQueuedOnly">, turn: ThreadMeta): void {
  if (!p.replaceQueuedOnly || !hasStarted(turn)) return;
  throw new RpcError("order_started", `the request has already started, so it was not changed; ask again when it is answered, or put the new one in its place with \`cafe ask --thread ${turn.threadId} --replace "<question>"\``);
}

function inherit({ parent, parentThreadId }: Link, escalate: boolean, caller: IntakeCaller, facts: IntakeFacts): Pick<Intake, "depth" | "chain" | "parentContext" | "rootContext"> {
  if (!parent) return { depth: 0, chain: [] };
  const depth = parent.depth + 1;
  const own = parent.from.id === caller.from.id;
  const parentContext = parentThreadId ? (own ? summarize(parent.body, 639) : facts.shown(parent)) : undefined;
  // #187: keep the top task of an authorized chain visible at the second hop. Only text the escalating
  // Agent was itself shown travels forward: the parent's own contexts, or the parent's body when this
  // caller created that Order. A delegated escalator never gets the base body, because a per-target
  // variant may be all it received.
  const rootContext = escalate ? parent.rootContext ?? parent.parentContext ?? parentContext : undefined;
  if (depth > MAX_ORDER_DEPTH) throw new RpcError("too_deep", `order depth ${depth} exceeds ${MAX_ORDER_DEPTH}`);
  return { depth, chain: [...(parent.chain ?? []), parent.from.id], parentContext, rootContext };
}

/** For an independent ask: the Order its Agent is working on. Nothing but the task comes from it. */
function underWay(p: CreateOrderParams, caller: IntakeCaller, facts: IntakeFacts): Order | undefined {
  if (!p.taskProvenance || !caller.live) return undefined;
  const { threadId, orderId } = p.taskProvenance;
  const order = facts.order(orderId, threadId);
  if (order?.threadId !== threadId) return undefined;
  return facts.received(order) || (order.from.id === caller.agentId && order.from.host === facts.host) ? order : undefined;
}

/**
 * #410: the task a new linked Order joins from its authenticated parent, wherever the parent was
 * created (cross-Home design §2): its `task`, or the parent itself when it is an unlinked root on its
 * creator Home. A replicated `task` can only tie work under its creator's own Orders to a task, and
 * only that task's Home can stop it (stop keys carry the Home). A parent that is itself linked but
 * carries no task (an older release) gives none, so a legacy middle never becomes a root.
 */
export function taskOf(parent: Order | undefined): TaskRef | undefined {
  if (!parent) return undefined;
  if (parent.task) return parent.task;
  if (parent.parentThreadId || parent.escalate || parent.needsHuman || parent.clarificationRecipient) return undefined;
  return { threadId: parent.threadId, orderId: parent.orderId, host: parent.from.host };
}

/** v4-11: a turn and an escalation stay in their conversation's channel; otherwise a named one wins, then the asking Agent's first. */
function askedIn(p: CreateOrderParams, prior: ThreadMeta | undefined, { parentThreadId }: Link, caller: IntakeCaller, facts: IntakeFacts): string {
  if (p.escalate) {
    const channel = facts.thread(parentThreadId!)?.channel ?? DEFAULT_CHANNEL;
    if (p.channel && p.channel !== channel) throw new RpcError("channel_mismatch", `an escalation stays in its parent thread's channel (${channel})`);
    return channel;
  }
  if (prior) return prior.channel ?? DEFAULT_CHANNEL;
  return p.channel ?? (caller.asker ? channelsOf(caller.asker)[0]! : DEFAULT_CHANNEL);
}

/**
 * Round 198 (#569): the channel a conversation is kept in, once its address resolved to `target`. A person
 * finds a question where the Agent works. An Agent's own question, and linked work, stay with the asker
 * unless the target is a team's member. An asker this machine does not know counts as a person.
 */
export function filedIn(p: Pick<CreateOrderParams, "channel">, intake: Intake, caller: IntakeCaller, target: Pick<AgentRecord, "teamChannel" | "channels"> | undefined): string {
  if (!target || p.channel || (intake.kind !== "question" && intake.kind !== "task")) return intake.askedIn;
  const personAsks = !caller.agentId && !caller.asker && intake.kind === "question";
  return (personAsks ? workChannel(target) : target.teamChannel) ?? intake.askedIn;
}
