import type { LogMode, ThreadEnvelope, ThreadMeta } from "@cafe/protocol";
import { Peer, type SyncReply } from "@cafe/protocol/peer";
import { LogSender, type LogSenderDeps } from "../../packages/daemon/src/links/sender.ts";
import type { ApplyContext } from "../../packages/daemon/src/links/receiver.ts";
import type { RecordOutcome } from "../../packages/daemon/src/record-outcome.ts";
import type { Store } from "../../packages/daemon/src/store.ts";

/**
 * #319 v16 stage 2: Store-level fixtures for log shipping — envelopes written straight into a Store,
 * a `LogSender` over it, and a fake link that records what the sender put on the wire.
 */

let n = 0;
/** A creation of Thread `threadId` by `host`. */
export function created(threadId: string, host: string, at = 1): ThreadEnvelope {
  return {
    eventId: `${threadId}-created`, threadId, orderId: `${threadId}-o`, host, at,
    event: { type: "order.created", order: { orderId: `${threadId}-o`, threadId, kind: "order", from: { id: "cli:1", address: `cli@${host}`, host }, body: "q", createdAt: at, chain: [], depth: 0, history: [], turn: 1 } },
  } as unknown as ThreadEnvelope;
}

/** A reply in Thread `threadId` written by `host`. */
export function replied(threadId: string, host: string, text = "a", at = 2): ThreadEnvelope {
  return {
    eventId: `${threadId}-r${++n}`, threadId, orderId: `${threadId}-o`, host, at,
    event: { type: "order.replied", agentId: "w", text, final: false },
  } as unknown as ThreadEnvelope;
}

/** A minimal Thread row for `threadId`, created by `host` (so `deleteThreads` and `threads.exists` see it). */
export function threadMeta(store: Store, threadId: string, host: string): ThreadMeta {
  return {
    threadId, orderId: `${threadId}-o`, kind: "order", channel: "default", from: { id: "cli:1", address: `cli@${host}`, host }, targets: [], mode: "unicast",
    status: "done", summary: "q", summaryTurn: 1, createdAt: 1, file: store.threadFile(threadId, 1), turns: 1, replies: [], declines: [],
  } as unknown as ThreadMeta;
}

/** Write events, each `[thread, env]`, in one transaction (one commit). */
export function commit(store: Store, ...envs: ThreadEnvelope[]): void {
  store.transaction(() => {
    for (const env of envs) store.appendEvent(store.threadFile(env.threadId, 1), env);
  });
}

/** A link's wire: the frames a `Peer` sent, decoded. */
export function wire(): { peer: Peer; frames: () => any[]; clear: () => void } {
  const sent: string[] = [];
  const peer = new Peer({ send: (data) => { sent.push(data); }, close: () => {} });
  return { peer, frames: () => sent.map((f) => JSON.parse(f)), clear: () => { sent.length = 0; } };
}

/** Ask `sender` for a page as `peer` would; the decoded answer. */
export function page(sender: LogSender, peer: Peer, params: { mode: LogMode; after: number; gen?: number; id?: string; epoch?: { n: number; run: string }; includeOwnOrigin?: true }): any {
  let out: any;
  const reply = ((result: unknown) => { out = result; }) as SyncReply;
  reply.raw = (json) => { out = JSON.parse(json); };
  reply.error = (code, message) => { out = { error: code, message }; };
  sender.handlePage(peer, { gen: 0, ...params }, reply);
  return out;
}

/** A sender over `store` for this Host's keys. */
export function sender(store: Store, self: readonly [string, string], extra: Partial<LogSenderDeps> = {}): LogSender {
  return new LogSender({ store, selfKeys: () => self, ...extra });
}

/** The positions of a page's or a frame's entries. */
export const positions = (x: { entries?: Array<{ pos: number }> }) => (x.entries ?? []).map((e) => e.pos);

/**
 * Two `Peer`s joined in memory, each frame delivered on the next turn (like a socket). `hold()` keeps
 * frames toward `b` until `release()`, to put a response in flight while the test acts.
 */
export function memoryLink(): { a: Peer; b: Peer; hold(): void; release(): void; toB: () => any[] } {
  let holding = false;
  const queued: string[] = [];
  const seenByB: string[] = [];
  let a!: Peer;
  let b!: Peer;
  const deliver = (to: () => Peer, data: string) => setImmediate(() => void to().receive(data));
  a = new Peer({ send: (data) => { seenByB.push(data); if (holding) queued.push(data); else deliver(() => b, data); }, close: () => { a.closed(); b.closed(); } });
  b = new Peer({ send: (data) => deliver(() => a, data), close: () => { a.closed(); b.closed(); } });
  return {
    a, b,
    hold: () => { holding = true; },
    release: () => { holding = false; for (const data of queued.splice(0)) deliver(() => b, data); },
    toB: () => seenByB.map((f) => JSON.parse(f)),
  };
}

/**
 * A daemon-like apply on a bare Store, in `writeRecordedEvent`'s order: held; the tombstone (not for a
 * join's history joined after the deletion, nor for repair history); the orphan rule on `fromRoot` and
 * `fromChildPlain` (a non-creation in a Thread absent here, or one with a repair mark this connection
 * did not finish); then the write (a creation makes the Thread row).
 */
export function logApply(store: Store, onApply?: (env: ThreadEnvelope) => void) {
  return (env: ThreadEnvelope, _peer?: unknown, ctx?: ApplyContext): RecordOutcome => {
    onApply?.(env);
    if (store.logScan.holds(env.eventId)) return { kind: "consumed" };
    const deletedAt = store.tombstoneAt(env.threadId);
    // #319 v17 §3.A: a person's delete judges every row (a repair's history included); only a
    // retention tombstone has the "history is not judged" shortcut.
    const manual = store.tombstoneReason(env.threadId) === "manual";
    const passes = !manual && (ctx?.history === true || (ctx?.joinAt !== undefined && deletedAt !== undefined && ctx.joinAt > deletedAt));
    if (!passes && store.tombstoned(env)) return { kind: "rejected", code: "tombstoned" };
    const creating = env.event.type === "order.created";
    const exists = store.threads.exists(env.threadId);
    if (!creating && ctx && !ctx.history && ctx.mode !== "fromChildTls" && (!exists || (store.repairMarked(env.threadId) && !ctx.repaired?.has(env.threadId)))) return { kind: "orphan" };
    if (!creating && !exists) return { kind: "rejected", code: "orphan" };
    store.ensureLogOpen();
    store.group(() => {
      if (creating && !exists) store.putThread(threadMeta(store, env.threadId, env.host));
      store.appendEvent(store.threadFile(env.threadId, 1), structuredClone(env));
    });
    return { kind: "stored" };
  };
}

/** `logApply`'s orphan judgment without writing (the receiver's `wouldOrphan`). */
export function logWouldOrphan(store: Store) {
  return (env: ThreadEnvelope, ctx: ApplyContext): boolean => {
    if (store.logScan.holds(env.eventId) || ctx.history || ctx.mode === "fromChildTls" || env.event.type === "order.created") return false;
    if (store.tombstoned(env)) return false;
    return !store.threads.exists(env.threadId) || (store.repairMarked(env.threadId) && !ctx.repaired?.has(env.threadId));
  };
}

/** Apply a received event straight into a Store (the daemon's apply path without its checks). */
export function storeApply(store: Store) {
  return (env: ThreadEnvelope) => {
    if (store.findEventById(store.threadFile(env.threadId, 1), env.eventId)) return { kind: "consumed" as const };
    store.ensureLogOpen();
    store.transaction(() => store.appendEvent(store.threadFile(env.threadId, 1), env));
    return { kind: "stored" as const };
  };
}
