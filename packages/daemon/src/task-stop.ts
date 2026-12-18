import { isOpenStatus, MAX_ORDER_DEPTH, ORDER_START_FEATURE, type AgentRecord, type Order, type TaskGrant, type TaskRef, type TaskStopView, type ThreadEnvelope, type ThreadMeta } from "@cafe/protocol";
import type { Peer } from "@cafe/protocol/peer";
import type { TaskStopRecord } from "./store.ts";

/** #410: the key of a task root (its Thread and Order). */
export function taskKey(root: { threadId: string; orderId: string }): string {
  return `${root.threadId}\u0000${root.orderId}`;
}

/** How long a stop may still read "stopping" before it reads "not confirmed". */
export const STOP_CONFIRM_MS = 30_000;
/** A session seen this recently before a restart may still be running after it. */
const RESTART_WATCH_MS = 10 * 60_000;
const MAX_CHILDREN = 1_000;

type Grant = { threadId: string; orderId: string; key?: string };
type Session = { agentId: string; address: string; peer?: Peer; grants: Map<string, Grant> };

export type TaskStopDeps = {
  host(): string;
  stops: ReadonlyMap<string, TaskStopRecord>;
  /** The Order this Home created, by exact pair (never a replicated copy). */
  localOrder(threadId: string, orderId: string): Order | undefined;
  openOrders(): Iterable<Order>;
  listByParent(threadId: string, limit: number): ThreadMeta[];
  thread(threadId: string): ThreadMeta | undefined;
  readEvents(file: string): ThreadEnvelope[];
  agent(agentId: string): AgentRecord | undefined;
};

/**
 * #410: the runtime half of a task stop. Managed sessions ask before every start and wake; their
 * grants live here, in memory, per Agent (a dropped connection keeps its grants until the session
 * re-announces). A daemon restart loses them, so sessions alive before it are watched until they
 * re-announce. Only the stop row is durable.
 */
export class TaskStopControl {
  private sessions = new Map<string, Session>();
  private restartWatch = new Map<string, string>();
  private views = new Map<string, { at: number; view: TaskStopView }>();

  private readonly deps: TaskStopDeps;

  constructor(deps: TaskStopDeps) {
    this.deps = deps;
  }

  /** Sessions alive at the last registry save before this daemon started. */
  watchRestart(records: readonly AgentRecord[], now = Date.now()): void {
    for (const r of records) {
      if (r.host === this.deps.host() && r.status !== "offline" && r.lastSeenAt > now - RESTART_WATCH_MS && r.toolFeatures?.includes(ORDER_START_FEATURE)) {
        this.restartWatch.set(r.agentId, r.address);
      }
    }
  }

  private keyOf(threadId: string, orderId: string): string | undefined {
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
    if (key) this.views.delete(key);
    return { granted: true };
  }

  settled(agentId: string, grantIds: readonly string[]): void {
    const s = this.sessions.get(agentId);
    if (!s) return;
    for (const id of grantIds) {
      const key = s.grants.get(id)?.key;
      s.grants.delete(id);
      if (key) this.views.delete(key);
    }
  }

  /** `task/grants`: a (re)registered session's unsettled grants. Returns those of stopped tasks. */
  announce(agentId: string, address: string, peer: Peer, grants: readonly TaskGrant[]): string[] {
    this.restartWatch.delete(agentId);
    for (const [id, watched] of this.restartWatch) if (watched === address) this.restartWatch.delete(id);
    const s = this.session(agentId, address, peer);
    s.grants.clear();
    const stopped: string[] = [];
    for (const grant of grants) {
      const key = this.keyOf(grant.threadId, grant.orderId);
      s.grants.set(grant.grantId, { threadId: grant.threadId, orderId: grant.orderId, ...(key ? { key } : {}) });
      if (key && this.deps.stops.has(key)) stopped.push(grant.grantId);
    }
    this.views.clear();
    return stopped;
  }

  /** The connection is gone; its grants stay until the session re-announces. */
  disconnected(peer: Peer): void {
    for (const s of this.sessions.values()) if (s.peer === peer) s.peer = undefined;
    this.views.clear();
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

  invalidate(key?: string): void {
    if (key) this.views.delete(key); else this.views.clear();
  }

  view(record: TaskStopRecord, now = Date.now()): TaskStopView {
    const key = taskKey(record);
    const cached = this.views.get(key);
    if (cached && now - cached.at < 2_000) return cached.view;
    const view = this.compute(record, key, now);
    this.views.set(key, { at: now, view });
    return view;
  }

  private compute(record: TaskStopRecord, key: string, now: number): TaskStopView {
    const reasons: string[] = [];
    let pending = false;
    const elsewhere = new Set<string>();
    const outside = new Set<string>();
    const involved = new Set<string>();
    let open = 0;
    for (const order of this.deps.openOrders()) {
      if (taskKey(order.task ?? order) !== key) continue;
      if (order.from.host === this.deps.host()) open++;
      else elsewhere.add(order.from.host);
    }
    // The task's linked Threads from the root (indexed, bounded by the Order depth limit): who was
    // given or created its work, and any open legacy child or copy owned by another Home.
    let partial = false;
    let level = [record.threadId];
    const seen = new Set<string>(level);
    for (let depth = 0; level.length && depth <= MAX_ORDER_DEPTH; depth++) {
      const next: string[] = [];
      for (const threadId of level) {
        const meta = this.deps.thread(threadId);
        if (meta) {
          for (const env of this.deps.readEvents(meta.file)) {
            const ev = env.event;
            if (ev.type === "order.delivered") involved.add(ev.agentId);
            if ((ev.type === "order.created" || ev.type === "order.replaced") && !ev.order.from.id.startsWith("cli:")) involved.add(ev.order.from.id);
          }
          if (depth > 0 && isOpenStatus(meta.status) && meta.orderHost && meta.orderHost !== this.deps.host()) {
            elsewhere.add(meta.orderHost);
          }
        }
        const children = this.deps.listByParent(threadId, MAX_CHILDREN);
        if (children.length >= MAX_CHILDREN) partial = true;
        for (const child of children) if (!seen.has(child.threadId)) { seen.add(child.threadId); next.push(child.threadId); }
      }
      level = next;
    }
    if (level.length) partial = true;
    for (const agentId of involved) {
      const rec = this.deps.agent(agentId);
      if (rec && rec.host === this.deps.host() && rec.toolFeatures?.includes(ORDER_START_FEATURE)) continue;
      if (rec && rec.host !== this.deps.host()) elsewhere.add(rec.host);
      else outside.add(rec?.address ?? agentId);
    }
    for (const s of this.sessions.values()) {
      const held = [...s.grants.values()].filter((g) => g.key === key).length;
      if (!held) continue;
      pending = true;
      reasons.push(s.peer ? `${s.address} is still finishing ${held === 1 ? "a run" : `${held} runs`} of this task` : `${s.address} disconnected while working on this task`);
    }
    for (const [agentId, address] of this.restartWatch) {
      if (involved.has(agentId)) { pending = true; reasons.push(`${address} has not reconnected since Cafe restarted`); }
    }
    if (open) { pending = true; reasons.push(`${open} Order${open === 1 ? " is" : "s are"} still being cancelled`); }
    for (const host of elsewhere) reasons.push(`work on Host ${host} cannot be confirmed from here`);
    for (const address of outside) reasons.push(`${address} cannot confirm it stopped (an older Cafe extension or another kind of agent)`);
    if (partial) reasons.push("the task is larger than Cafe checks at once");
    const unconfirmable = elsewhere.size > 0 || outside.size > 0 || partial;
    const state: TaskStopView["state"] = !pending && !unconfirmable ? "stopped"
      : pending && !unconfirmable && now - record.requestedAt < STOP_CONFIRM_MS ? "stopping" : "unconfirmed";
    return { threadId: record.threadId, orderId: record.orderId, requestedAt: record.requestedAt, state, reasons };
  }
}
