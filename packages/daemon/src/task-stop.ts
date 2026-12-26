import { isOpenStatus, isPersonId, MAX_ORDER_DEPTH, ORDER_START_FEATURE, type AgentRecord, type Order, type TaskGrant, type TaskRef, type TaskStopReason, type TaskStopReport, type TaskStopView, type ThreadEnvelope, type ThreadMeta } from "@cafe/protocol";
import type { Peer } from "@cafe/protocol/peer";
import type { TaskStopRecord } from "./store.ts";

/** #410: the key of a task root (its Thread and Order). */
export function taskKey(root: { threadId: string; orderId: string }): string {
  return `${root.threadId}\u0000${root.orderId}`;
}

/**
 * The key a stop of the task rooted at `root` on Home `host` is stored and matched under. This Home's
 * own tasks keep the plain key; another Home's carry that Home, so a stop forwarded by one Home never
 * matches work of a task another Home owns (rev.2 §6).
 */
export function stopKey(root: { threadId: string; orderId: string }, host: string, self: string): string {
  return host === self ? taskKey(root) : `${host}\u0000${taskKey(root)}`;
}

/** The stop key of the task an Order (any copy) belongs to: its `task`, or the Order itself as a root. */
export function orderStopKey(order: { task?: TaskRef; threadId: string; orderId: string; from: { host: string } }, self: string): string {
  return order.task ? stopKey(order.task, order.task.host, self) : stopKey(order, order.from.host, self);
}

/** The key a stop row is stored under. */
export function recordKey(record: TaskStopRecord, self: string): string {
  return stopKey(record, record.host ?? self, self);
}

/** How long a stop may still read "stopping" before it reads "not confirmed". */
export const STOP_CONFIRM_MS = 30_000;
const MAX_CHILDREN = 1_000;

type Grant = { threadId: string; orderId: string; key?: string };
type Session = { agentId: string; address: string; peer?: Peer; grants: Map<string, Grant> };
/**
 * What one stopped task still has, built once (at the stop, or on first read after a restart) and kept
 * current by close events, so a status read never walks the task again.
 */
type StopState = {
  /** Open Orders of the task this Home owns: `threadId\0orderId`. */
  open: Set<string>;
  /** Open Orders of the task owned by another Home, and that Home. */
  remote: Map<string, string>;
  /** Agents given or creating work of the task, captured while their records are known. */
  involved: Map<string, { address: string; managed: boolean; host: string }>;
  partial: boolean;
  /** Cross-Home design §3: the last report of each other Home this stop was forwarded to. */
  reports: Map<string, TaskStopReport>;
};

export type TaskStopDeps = {
  host(): string;
  stops: ReadonlyMap<string, TaskStopRecord>;
  /** The Order by exact pair, any copy (a stop of its task decides whether it may start here). */
  order(threadId: string, orderId: string): Order | undefined;
  openOrders(): Iterable<Order>;
  openThreads(): Iterable<ThreadMeta>;
  listByParent(threadId: string, limit: number): ThreadMeta[];
  thread(threadId: string): ThreadMeta | undefined;
  readEvents(file: string): ThreadEnvelope[];
  agent(agentId: string): AgentRecord | undefined;
};

/**
 * #410: the runtime half of a task stop. Managed sessions ask before every start and wake; their
 * grants live here, in memory, per Agent (a dropped connection keeps its grants until the session
 * re-announces). A daemon restart loses them, so a managed member of a stopped task that has not
 * re-announced since this daemon started is "not reconnected" until it does (#422: a fact, not a
 * timer). Only the stop row is durable.
 */
export class TaskStopControl {
  private sessions = new Map<string, Session>();
  /** Agent IDs and addresses of sessions that announced their grants since this daemon started. */
  private announced = new Set<string>();
  private states = new Map<string, StopState>();
  private readonly deps: TaskStopDeps;

  constructor(deps: TaskStopDeps) {
    this.deps = deps;
  }

  /** The stop key of the task an Order belongs to, from any copy of it. */
  keyOf(threadId: string, orderId: string): string | undefined {
    const order = this.deps.order(threadId, orderId);
    return order ? orderStopKey(order, this.deps.host()) : undefined;
  }

  private session(agentId: string, address: string, peer: Peer): Session {
    let s = this.sessions.get(agentId);
    if (!s) this.sessions.set(agentId, s = { agentId, address, grants: new Map() });
    s.peer = peer;
    s.address = address;
    return s;
  }

  /** `order/start`: a start or wake. Refused once its task is stopped; otherwise recorded. */
  start(agentId: string, address: string, peer: Peer, grant: TaskGrant): { granted: boolean; reason?: string } {
    const s = this.session(agentId, address, peer);
    if (s.grants.has(grant.grantId)) return { granted: true };
    const key = this.keyOf(grant.threadId, grant.orderId);
    if (key && this.deps.stops.has(key)) return { granted: false, reason: "task_stopped" };
    s.grants.set(grant.grantId, { threadId: grant.threadId, orderId: grant.orderId, ...(key ? { key } : {}) });
    return { granted: true };
  }

  settled(agentId: string, grantIds: readonly string[]): void {
    const s = this.sessions.get(agentId);
    if (s) for (const id of grantIds) s.grants.delete(id);
  }

  /** `task/grants`: a (re)registered session's unsettled grants. Returns those of stopped tasks. */
  announce(agentId: string, address: string, peer: Peer, grants: readonly TaskGrant[]): string[] {
    this.announced.add(agentId).add(address);
    // The same session under a new Agent ID replaces its old entry, grants included.
    for (const [id, s] of this.sessions) if (id !== agentId && s.address === address) this.sessions.delete(id);
    const s = this.session(agentId, address, peer);
    s.grants.clear();
    const stopped: string[] = [];
    for (const grant of grants) {
      const key = this.keyOf(grant.threadId, grant.orderId);
      s.grants.set(grant.grantId, { threadId: grant.threadId, orderId: grant.orderId, ...(key ? { key } : {}) });
      if (key && this.deps.stops.has(key)) stopped.push(grant.grantId);
    }
    return stopped;
  }

  /** The connection is gone; its grants stay until the session re-announces. */
  disconnected(peer: Peer): void {
    for (const s of this.sessions.values()) if (s.peer === peer) s.peer = undefined;
  }

  /** Grants of `key` held by connected sessions, by connection (to push `task/stopped`). */
  holders(key: string): Array<{ peer: Peer; grantIds: string[] }> {
    const out: Array<{ peer: Peer; grantIds: string[] }> = [];
    for (const s of this.sessions.values()) {
      const grantIds = [...s.grants].filter(([, g]) => g.key === key).map(([id]) => id);
      if (s.peer && !s.peer.isClosed && grantIds.length) out.push({ peer: s.peer, grantIds });
    }
    return out;
  }

  /** An Order closed: it no longer keeps any stopped task open. */
  closed(threadId: string, orderId: string): void {
    if (!this.states.size) return;
    const pair = taskKey({ threadId, orderId });
    for (const state of this.states.values()) { state.open.delete(pair); state.remote.delete(pair); }
  }

  /**
   * Build what a stopped task still has: one pass over this Home's open Orders and open Threads, and
   * the task's linked Threads from the root (indexed, bounded by the Order depth limit) for who was
   * given or created its work. Done at the stop, or on the first read after a restart.
   */
  prime(record: TaskStopRecord): StopState {
    const host = this.deps.host();
    const key = recordKey(record, host);
    const state: StopState = { open: new Set(), remote: new Map(), involved: new Map(), partial: false, reports: this.states.get(key)?.reports ?? new Map() };
    const note = (agentId: string) => {
      if (state.involved.has(agentId) || isPersonId(agentId)) return;
      const rec = this.deps.agent(agentId);
      if (rec) state.involved.set(agentId, { address: rec.address, managed: !!rec.toolFeatures?.includes(ORDER_START_FEATURE), host: rec.host });
    };
    for (const order of this.deps.openOrders()) {
      if (order.from.host === host && orderStopKey(order, host) === key) state.open.add(taskKey(order));
    }
    for (const meta of this.deps.openThreads()) {
      if (meta.task && stopKey(meta.task, meta.task.host, host) === key && meta.orderHost && meta.orderHost !== host) state.remote.set(taskKey(meta), meta.orderHost);
    }
    const inTask = (task: NonNullable<ThreadMeta["task"]>) => stopKey(task, task.host, host) === key;
    const hadRound = (child: ThreadMeta) => this.deps.readEvents(child.file).some(({ event }) => (event.type === "order.created" || event.type === "order.replaced") && !!event.order.task && inTask(event.order.task));
    let level = [record.threadId];
    const seen = new Set(level);
    for (let depth = 0; level.length && depth <= MAX_ORDER_DEPTH; depth++) {
      const next: string[] = [];
      for (const threadId of level) {
        const meta = this.deps.thread(threadId);
        if (meta) {
          // The root Thread's later turns are other tasks, and so can be the rounds of a linked child.
          const other = new Set<string>();
          for (const env of this.deps.readEvents(meta.file)) {
            const ev = env.event;
            if ((ev.type === "order.created" || ev.type === "order.replaced") && ev.order.task && !inTask(ev.order.task)) other.add(env.orderId);
            if (depth === 0 ? env.orderId !== record.orderId : other.has(env.orderId)) continue;
            if (ev.type === "order.delivered") note(ev.agentId);
            if ((ev.type === "order.created" || ev.type === "order.replaced") && ev.order.from.id) note(ev.order.from.id);
          }
          if (depth > 0 && !other.has(meta.orderId) && isOpenStatus(meta.status) && meta.orderHost && meta.orderHost !== host) state.remote.set(taskKey(meta), meta.orderHost);
        }
        const children = this.deps.listByParent(threadId, MAX_CHILDREN);
        if (children.length >= MAX_CHILDREN) state.partial = true;
        for (const child of children) {
          // #421: one rule for membership, the one open Orders use: the child's immutable task. A
          // child without one (older) belongs when its parent does: below the root, or by the root Order.
          // An earlier round of a child that has moved on to a later task is looked up in its events.
          const member = (child.task ? inTask(child.task) : depth > 0 || child.parentOrderId === record.orderId) || (child.turns > 1 && hadRound(child));
          if (member && !seen.has(child.threadId)) { seen.add(child.threadId); next.push(child.threadId); }
        }
      }
      level = next;
    }
    if (level.length) state.partial = true;
    this.states.set(key, state);
    return state;
  }

  /**
   * The other Homes a stop is forwarded to: those holding open Orders of the task, those whose Agents
   * were given or created its work, and every Home a report named. Grows during a stop, never shrinks.
   */
  involvedHosts(record: TaskStopRecord): Set<string> {
    const host = this.deps.host();
    const state = this.stateOf(record);
    const out = new Set<string>(state.remote.values());
    for (const a of state.involved.values()) out.add(a.host);
    for (const r of state.reports.values()) for (const h of r.hosts) out.add(h);
    out.delete(host);
    if (record.host) out.delete(record.host);
    return out;
  }

  /** Drop what `prime` built for a stop that was not recorded. */
  forget(record: TaskStopRecord): void {
    this.states.delete(recordKey(record, this.deps.host()));
  }

  /** A Home answered a forward. */
  reported(record: TaskStopRecord, host: string, report: TaskStopReport): void {
    this.stateOf(record).reports.set(host, report);
  }

  private stateOf(record: TaskStopRecord): StopState {
    return this.states.get(recordKey(record, this.deps.host())) ?? this.prime(record);
  }

  /** This Home's own part of a stop: its grants, open Orders, Agents it cannot confirm. */
  private localPart(record: TaskStopRecord, state: StopState, now: number) {
    const key = recordKey(record, this.deps.host());
    const host = this.deps.host();
    const reasons: TaskStopReason[] = [];
    let pending = false;
    for (const s of this.sessions.values()) {
      let held = 0;
      for (const g of s.grants.values()) if (g.key === key) held++;
      if (!held) continue;
      pending = true;
      reasons.push(s.peer ? { code: "finishing", who: s.address, count: held } : { code: "disconnected", who: s.address });
    }
    for (const [agentId, a] of state.involved) {
      if (a.managed && a.host === host && !this.announced.has(agentId) && !this.announced.has(a.address)) {
        pending = true;
        reasons.push({ code: "not_reconnected", who: a.address });
      }
    }
    if (state.open.size) { pending = true; reasons.push({ code: "cancelling", count: state.open.size }); }
    let outside = 0;
    for (const a of state.involved.values()) {
      if (a.managed || a.host !== host) continue;
      outside++;
      reasons.push({ code: "outside", who: a.address });
    }
    if (state.partial) reasons.push({ code: "partial" });
    return { reasons, pending, unconfirmable: outside > 0 || state.partial };
  }

  private stateName(pending: boolean, unconfirmable: boolean, record: TaskStopRecord, now: number): TaskStopView["state"] {
    return !pending && !unconfirmable ? "stopped"
      : pending && !unconfirmable && now - record.requestedAt < STOP_CONFIRM_MS ? "stopping" : "unconfirmed";
  }

  /** Cross-Home §3: the answer to a forwarded stop, this Home's part only, each reason tagged with it. */
  report(record: TaskStopRecord, now = Date.now()): TaskStopReport {
    const host = this.deps.host();
    const state = this.stateOf(record);
    const part = this.localPart(record, state, now);
    const hosts = new Set<string>(state.remote.values());
    for (const a of state.involved.values()) hosts.add(a.host);
    hosts.delete(host);
    if (record.host) hosts.delete(record.host);
    return { state: this.stateName(part.pending, part.unconfirmable, record, now), reasons: part.reasons.map((r) => ({ ...r, host })), hosts: [...hosts].slice(0, 64) };
  }

  view(record: TaskStopRecord, now = Date.now()): TaskStopView {
    const state = this.stateOf(record);
    const part = this.localPart(record, state, now);
    const reasons = part.reasons;
    let { pending, unconfirmable } = part;
    const confirmed = new Set(record.confirmed);
    for (const other of this.involvedHosts(record)) {
      const report = state.reports.get(other);
      // A Home that reported Stopped wins over this Home's own copies of its Orders, which may lag.
      if (confirmed.has(other) || report?.state === "stopped") continue;
      if (report) reasons.push(...report.reasons.map((r) => ({ ...r, host: other })));
      if (report?.state === "stopping" || (!report && now - record.requestedAt < STOP_CONFIRM_MS)) pending = true;
      else unconfirmable = true;
      if (!report || report.state === "unconfirmed") reasons.push({ code: "elsewhere", host: other });
    }
    return { threadId: record.threadId, orderId: record.orderId, requestedAt: record.requestedAt, state: this.stateName(pending, unconfirmable, record, now), reasons };
  }
}

/** #401: the key of a withdrawal record: the Order's creator Home and the Order (cross-Home rev.2 §6). */
export function withdrawalKey(host: string, pair: { threadId: string; orderId: string }): string {
  return `${host}\u0000${taskKey(pair)}`;
}
