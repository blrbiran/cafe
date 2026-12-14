import { envelopeJson } from "./wire.ts";
import type { ServerResponse } from "node:http";
import type { ThreadEnvelope } from "@cafe/protocol";

interface SseWriterOptions {
  /** How many bytes may wait for `drain` before the connection is declared too slow. */
  maxQueuedBytes?: number;
  /** How many frames may wait for `drain` before the connection is declared too slow. */
  maxQueuedFrames?: number;
  /** How long an accepted final frame may wait for a slow socket before the response is ended. */
  endTimeoutMs?: number;
}

export interface SseWriter {
  /** Write an already-serialized SSE frame (must end with a blank line). */
  writeFrame(frame: string): boolean;
  writeEvent(env: ThreadEnvelope, opts?: { id?: boolean; event?: string }): boolean;
  writeComment(text: string): void;
  /** End once every accepted frame has been written; no frames are accepted after this. */
  endAfterDrain(): void;
  /** Resolves when the response can accept another frame, or the writer is unusable. */
  drain(): Promise<void>;
  close(): void;
  queuedBytes(): number;
  queuedFrames(): number;
  /** Whether the existing queue plus a caller's held frames fits the connection budget. */
  fitsQueue(additionalBytes: number, additionalFrames: number): boolean;
  overflowed(): boolean;
}

const DEFAULT_MAX_QUEUED_BYTES = 256 * 1024;
const DEFAULT_MAX_QUEUED_FRAMES = 1_000;
const DEFAULT_END_TIMEOUT_MS = 5_000;
const SLOW_CONSUMER_GAP = 'event: gap\ndata: {"reason":"slow_consumer"}\n\n';

/**
 * One SSE connection's bounded writer. `res.write()` returning false means Node accepted the
 * chunk but its buffer is full: stop writing until `drain`, and bound everything we hold. A
 * consumer that cannot keep up is disconnected with an explicit gap; UI consumers reconnect and
 * re-read from a snapshot/cursor, and CLI/Connector consumers keep their own retry policy.
 */
export function createSseWriter(res: ServerResponse, opts: SseWriterOptions = {}): SseWriter {
  const maxBytes = Math.max(0, opts.maxQueuedBytes ?? DEFAULT_MAX_QUEUED_BYTES);
  const maxFrames = Math.max(1, opts.maxQueuedFrames ?? DEFAULT_MAX_QUEUED_FRAMES);
  const endTimeoutMs = Math.max(1, opts.endTimeoutMs ?? DEFAULT_END_TIMEOUT_MS);
  const queue: string[] = [];
  let bytes = 0;
  let blocked = false;
  let closed = false;
  let overflow = false;
  let endRequested = false;
  let endTimer: ReturnType<typeof setTimeout> | undefined;
  const waiters: Array<() => void> = [];

  const unusable = (): boolean => closed || overflow || res.writableEnded || res.destroyed;

  const wake = (): void => {
    if (!unusable() && (blocked || queue.length)) return;
    for (const resolve of waiters.splice(0)) resolve();
  };

  const clearEndTimer = (): void => {
    if (endTimer === undefined) return;
    clearTimeout(endTimer);
    endTimer = undefined;
  };

  const maybeEnd = (): void => {
    if (!endRequested || blocked || queue.length || res.writableEnded || res.destroyed) return;
    clearEndTimer();
    try {
      res.end();
    } catch {
      // Already destroyed.
    }
    close();
  };

  const close = (): void => {
    if (closed) return;
    closed = true;
    clearEndTimer();
    queue.length = 0;
    bytes = 0;
    res.off("drain", onDrain);
    wake();
  };

  const overflowNow = (): void => {
    if (overflow) return;
    overflow = true;
    queue.length = 0;
    bytes = 0;
    // The socket is congested, so this last small frame is best-effort (it may still be buffered).
    try {
      if (!res.writableEnded && !res.destroyed) res.write(SLOW_CONSUMER_GAP);
    } catch {
      // The client is already gone; ending below is still the right bounded outcome.
    }
    try {
      if (!res.writableEnded) res.end();
    } catch {
      // Already destroyed.
    }
    close();
  };

  const fitsQueue = (size: number, frames: number) => bytes + size <= maxBytes && queue.length + frames <= maxFrames;
  const enqueue = (frame: string): boolean => {
    const size = Buffer.byteLength(frame);
    if (!fitsQueue(size, 1)) {
      overflowNow();
      return false;
    }
    queue.push(frame);
    bytes += size;
    return true;
  };

  function onDrain(): void {
    if (unusable()) return;
    blocked = false;
    while (queue.length && !unusable()) {
      const frame = queue.shift()!;
      bytes -= Buffer.byteLength(frame);
      try {
        if (!res.write(frame)) {
          blocked = true;
          break;
        }
      } catch {
        close();
        return;
      }
    }
    if (!queue.length && !blocked) bytes = 0;
    wake();
    maybeEnd();
  }

  const send = (frame: string): boolean => {
    if (unusable() || endRequested) return false;
    if (blocked) return enqueue(frame);
    try {
      if (!res.write(frame)) blocked = true;
      return true;
    } catch {
      close();
      return false;
    }
  };

  res.on("drain", onDrain);

  return {
    writeFrame: send,
    writeEvent(env, eventOpts = {}) {
      const prefix = `${eventOpts.event ? `event: ${eventOpts.event}\n` : ""}${eventOpts.id ? `id: ${env.eventId}\n` : ""}`;
      return send(`${prefix}data: ${envelopeJson(env)}\n\n`);
    },
    writeComment(text) {
      send(`: ${text}\n\n`);
    },
    endAfterDrain() {
      if (endRequested) return;
      endRequested = true;
      maybeEnd();
      if (closed || res.writableEnded || res.destroyed) return;
      // A socket that never drains must not keep the response open forever; the accepted frames had
      // their chance to flush.
      endTimer = setTimeout(() => {
        clearEndTimer();
        try {
          if (!res.writableEnded) res.end();
        } catch {
          // Already destroyed.
        }
        close();
      }, endTimeoutMs);
      endTimer.unref?.();
    },
    drain() {
      if (unusable() || (!blocked && !queue.length)) return Promise.resolve();
      return new Promise<void>((resolve) => { waiters.push(resolve); });
    },
    close,
    queuedBytes: () => bytes,
    queuedFrames: () => queue.length,
    fitsQueue,
    overflowed: () => overflow,
  };
}
