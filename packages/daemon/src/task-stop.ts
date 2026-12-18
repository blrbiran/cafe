import { isOpenStatus, MAX_ORDER_DEPTH, ORDER_START_FEATURE, type AgentRecord, type Order, type TaskGrant, type TaskRef, type TaskStopReason, type TaskStopView, type ThreadEnvelope, type ThreadMeta } from "@cafe/protocol";
import type { Peer } from "@cafe/protocol/peer";
import type { TaskStopRecord } from "./store.ts";

/** #410: the key of a task root (its Thread and Order). */
export function taskKey(root: { threadId: string; orderId: string }): string {
  return `${root.threadId}\u0000${root.orderId}`;
}

/** How long a stop may still read "stopping" before it reads "not confirmed". */
export const STOP_CONFIRM_MS = 30_000;
/** A session seen this recently before a restart may still be running after it; watched this long. */
const RESTART_WATCH_MS = 10 * 60_000;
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
  involved: Map<string, { address: string; managed: boolean; local: boolean }>;
  partial: boolean;
};

export type TaskStopDeps = {
  host(): string;
  stops: ReadonlyMap<string, TaskStopRecord>;
  /** The Order this Home created, by exact pair (never a replicated copy). */
  localOrder(threadId: string, orderId: string): Order | undefined;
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
 * re-announces). A daemon restart loses them, so sessions alive before it are watched for a while
 * until they re-announce. Only the stop row is durable.
 */
export class TaskStopControl {
  private sessions = new Map<string, Session>();
  private restartWatch = new Map<string, string>();
  private watchUntil = 0;
  private states = new Map<string, StopState>();
  private readonly deps: TaskStopDeps;

  constructor(deps: TaskStopDeps) {
    this.deps = deps;
  }

  /** Sessions alive at the last registry save before this daemon started. */
  watchRestart(records: readonly AgentRecord[], now = Date.now()): void {
    this.watchUntil = now + RESTART_WATCH_MS;
    for (const r of records) {
      if (r.host === this.deps.host() && r.status !== "offline" && r.lastSeenAt > now - RESTART_WATCH_MS && r.toolFeatures?.includes(ORDER_START_FEATURE)) {
        this.restartWatch.set(r.agentId, r.address);
      }
    }
  }

  /** The stopped-task key an Order belongs to, if this Home created it. */
  keyOf(threadId: string, orderId: string): string | undefined {
    const order = this.deps.localOrder(threadId, orderId);
    if (!order || order.from.host !== this.deps.host()) return undefined;
    const root: TaskRef | Order = order.task ?? order;
    return "host" in root && root.host !== this.deps.host() ? undefined : taskKey(root);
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
    this.restartWatch.delete(agentId);
    for (const [id, watched] of this.restartWatch) if (watched === address) this.restartWatch.delete(id);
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
    const key = taskKey(record);
    const state: StopState = { open: new Set(), remote: new Map(), involved: new Map(), partial: false };
    const host = this.deps.host();
    const note = (agentId: string) => {
      if (state.involved.has(agentId) || agentId.startsWith("cli:")) return;
      const rec = this.deps.agent(agentId);
      if (rec) state.involved.set(agentId, { address: rec.address, managed: !!rec.toolFeatures?.includes(ORDER_START_FEATURE), local: rec.host === host });
    };
    for (const order of this.deps.openOrders()) {
      if (taskKey(order.task ?? order) === key && order.from.host === host) state.open.add(taskKey(order));
    }
    for (const meta of this.deps.openThreads()) {
      if (meta.task && taskKey(meta.task) === key && meta.orderHost && meta.orderHost !== host) state.remote.set(taskKey(meta), meta.orderHost);
    }
    let level = [record.threadId];
    const seen = new Set(level);
    for (let depth = 0; level.length && depth <= MAX_ORDER_DEPTH; depth++) {
      const next: string[] = [];
      for (const threadId of level) {
        const meta = this.deps.thread(threadId);
        if (meta) {
          for (const env of this.deps.readEvents(meta.file)) {
            // The root Thread's later turns are other tasks.
            if (depth === 0 && env.orderId !== record.orderId) continue;
            const ev = env.event;
            if (ev.type === "order.delivered") note(ev.agentId);
            if ((ev.type === "order.created" || ev.type === "order.replaced") && ev.order.from.id) note(ev.order.from.id);
          }
          if (depth > 0 && isOpenStatus(meta.status) && meta.orderHost && meta.orderHost !== host) state.remote.set(taskKey(meta), meta.orderHost);
        }
        const children = this.deps.listByParent(threadId, MAX_CHILDREN);
        if (children.length >= MAX_CHILDREN) state.partial = true;
        for (const child of children) if (!seen.has(child.threadId)) { seen.add(child.threadId); next.push(child.threadId); }
      }
      level = next;
    }
    if (level.length) state.partial = true;
    this.states.set(key, state);
    return state;
  }

  view(record: TaskStopRecord, now = Date.now()): TaskStopView {
    const key = taskKey(record);
    const state = this.states.get(key) ?? this.prime(record);
    const reasons: TaskStopReason[] = [];
    let pending = false;
    for (const s of this.sessions.values()) {
      let held = 0;
      for (const g of s.grants.values()) if (g.key === key) held++;
      if (!held) continue;
      pending = true;
      reasons.push(s.peer ? { code: "finishing", who: s.address, count: held } : { code: "disconnected", who: s.address });
    }
    if (now < this.watchUntil) {
      for (const [agentId, address] of this.restartWatch) {
        if (state.involved.has(agentId)) { pending = true; reasons.push({ code: "not_reconnected", who: address }); }
      }
    }
    if (state.open.size) { pending = true; reasons.push({ code: "cancelling", count: state.open.size }); }
    const hosts = new Set(state.remote.values());
    for (const host of hosts) reasons.push({ code: "elsewhere", host });
    let outside = 0;
    for (const a of state.involved.values()) {
      if (a.managed || !a.local) continue;
      outside++;
      reasons.push({ code: "outside", who: a.address });
    }
    if (state.partial) reasons.push({ code: "partial" });
    const unconfirmable = hosts.size > 0 || outside > 0 || state.partial;
    const stateName: TaskStopView["state"] = !pending && !unconfirmable ? "stopped"
      : pending && !unconfirmable && now - record.requestedAt < STOP_CONFIRM_MS ? "stopping" : "unconfirmed";
    return { threadId: record.threadId, orderId: record.orderId, requestedAt: record.requestedAt, state: stateName, reasons };
  }
}
