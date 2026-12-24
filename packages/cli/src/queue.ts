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
 *   - `take()`: remove the next entry and stop its heartbeat (the caller's `run` starts its own);
 *   - `cancel(orderId)`: drop a still-queued entry and stop its heartbeat, returning whether it was
 *     there (the caller aborts/kills whatever is currently running);
 *   - `drain(reason)`: stop the heartbeats and hand back every queued Order nobody can come back for.
 *
 * It deliberately does NOT schedule, dispatch, watch idle gates or decide `markDispatched` timing.
 */

export interface QueuedOrder {
  readonly h: OrderHandle;
  /** Stop the heartbeat this entry started when it was enqueued. Idempotent by contract of `keepAlive`. */
  stopBeat: () => void;
}

export class OrderQueue {
  private readonly entries: QueuedOrder[] = [];
  private readonly log: (message: string) => void;

  constructor(log: (message: string) => void = () => {}) {
    this.log = log;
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
    const entry: QueuedOrder = { h, stopBeat: keepAlive(h) };
    this.entries.push(entry);
    return entry;
  }

  /** The next queued entry, or undefined. Its heartbeat is stopped: the caller's run owns one now. */
  take(): QueuedOrder | undefined {
    const next = this.entries.shift();
    next?.stopBeat();
    return next;
  }

  /** Drop a still-queued Order by id. Returns true when it was queued (so the caller may abort a run). */
  cancel(orderId: string): boolean {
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
    await Promise.all(this.entries.splice(0).map(async ({ h, stopBeat }) => {
      stopBeat();
      if (h.markDispatched) return;
      await h.decline(reason, { unavailable: true, started: false }).catch((err) => {
        this.log(`cannot decline ${h.order.orderId} on shutdown: ${(err as Error).message}`);
      });
    }));
  }
}
