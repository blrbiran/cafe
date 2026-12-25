import { keepAlive, type OrderHandle } from "@cafe/protocol/client";

/**
 * Round 90 (#319 v7 C2): one owner for the parts every in-process runtime shares.
 *
 * `serve`, the bridge (`barista.ts`) and `session-host` each had the same array of
 * `{ h, stopBeat }`, acked on arrival, kept the Order alive while it waited, removed it on cancel and
 * declined the remainder on shutdown. The differences — serve's `concurrency`, barista's one turn at
 * a time, session-host's paused/TUI/injectTimeout — are policy and stay with each caller.
 *
 * This class owns only the storage and the four operations those callers share:
 *   - `enqueue(h)`: `ack()` and start a heartbeat, then hand the entry to the caller's scheduler;
 *   - `next()`: begin the oldest entry with the daemon and hand it over (the caller's `run` starts its own heartbeat);
 *   - `cancel(orderId)`: drop a still-queued entry and stop its heartbeat, returning whether it was
 *     there (the caller aborts/kills whatever is currently running);
 *   - `drain(reason)`: stop the heartbeats and hand back every queued Order nobody can come back for.
 *
 * It deliberately does NOT schedule, watch idle gates or decide `markDispatched` timing. While `next()`
 * is asking, the caller counts its slot as busy: a session that ends or replaces itself must wait for it.
 */

export interface QueuedOrder {
  readonly h: OrderHandle;
  /** Stop the heartbeat this entry started when it was enqueued. Idempotent by contract of `keepAlive`. */
  stopBeat: () => void;
}

const BEGIN_RETRY_MS = 2_000;

export class OrderQueue {
  private readonly entries: QueuedOrder[] = [];
  /** Entries `next()` is asking the daemon about; a cancel or `drain` takes them out as well. */
  private readonly asking = new Set<QueuedOrder>();
  private drains = 0;
  private readonly log: (message: string) => void;
  /** This process is about to be replaced: start nothing more. */
  private readonly leaving: () => boolean;

  constructor(log: (message: string) => void = () => {}, leaving: () => boolean = () => false) {
    this.log = log;
    this.leaving = leaving;
  }

  get length(): number {
    return this.entries.length;
  }

  /**
   * Acknowledge an arriving Order and start its heartbeat, then return the entry. The caller decides
   * when (or whether) to schedule it; a queued Order is acked and alive from this moment.
   */
  enqueue(h: OrderHandle): QueuedOrder {
    void h.ack().catch(() => {});
    // A reconnect delivers an Order that has not started once more.
    const known = [...this.asking, ...this.entries].find((q) => q.h.order.orderId === h.order.orderId);
    if (known) return known;
    const entry: QueuedOrder = { h, stopBeat: keepAlive(h) };
    this.entries.push(entry);
    return entry;
  }

  /**
   * Round 194: the oldest Order that may start now, its start recorded. Undefined when none is left, or
   * the queue was drained or its process is `leaving`. Ended Orders are dropped on the way. Without an
   * answer from the daemon the Order keeps its place and its heartbeat, and is asked about again.
   */
  async next(): Promise<OrderHandle | undefined> {
    const drains = this.drains;
    while (this.drains === drains && !this.leaving()) {
      const entry = this.entries.shift();
      if (!entry) return undefined;
      this.asking.add(entry);
      const verdict = await entry.h.begin().catch(() => undefined);
      if (!this.asking.delete(entry)) continue; // cancelled or drained: whoever took it out ended it
      if (verdict === undefined) {
        this.entries.unshift(entry);
        await new Promise((r) => setTimeout(r, BEGIN_RETRY_MS));
        continue;
      }
      entry.stopBeat();
      if (verdict) return entry.h;
    }
    return undefined;
  }

  /** Drop a still-queued Order by id. Returns true when it was queued (so the caller may abort a run). */
  cancel(orderId: string): boolean {
    for (const entry of this.asking) {
      if (entry.h.order.orderId !== orderId) continue;
      this.asking.delete(entry);
      entry.stopBeat();
      return true;
    }
    const i = this.entries.findIndex((q) => q.h.order.orderId === orderId);
    if (i < 0) return false;
    this.entries.splice(i, 1)[0]!.stopBeat();
    return true;
  }

  /**
   * Shut down: stop every heartbeat and decline with `reason`, except an Order in a durable queue: the
   * next process of this member starts it, and the daemon ends it if the member was stopped. A worker already
   * running is the caller's to stop (serve kills the process, barista aborts, session-host sends a
   * cancel); only the waiters are drained here.
   */
  async drain(reason: string): Promise<void> {
    this.drains++;
    const waiting = [...this.asking, ...this.entries.splice(0)];
    this.asking.clear();
    await Promise.all(waiting.map(async ({ h, stopBeat }) => {
      stopBeat();
      if (h.markDispatched) return;
      await h.decline(reason, { unavailable: true, started: false }).catch((err) => {
        this.log(`cannot decline ${h.order.orderId} on shutdown: ${(err as Error).message}`);
      });
    }));
  }
}
