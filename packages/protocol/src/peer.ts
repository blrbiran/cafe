import type { Frame, Response } from "./index.ts";
import { isNotification, isRequest, isResponse } from "./index.ts";

/** Minimal socket surface shared by `ws` (Node) and browser WebSocket adapters. */
export interface FrameSocket {
  send(data: string): void;
  close(): void;
}

export class RpcError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

type Handler = (params: any, peer: Peer) => unknown | Promise<unknown>;

/** Holds outbound frames while `held()`; `defer` queues one send to run, in order, when it opens. */
export interface OutboundGate {
  held(): boolean;
  defer(send: () => void): void;
}

/**
 * Symmetric request/response/notification endpoint over one socket.
 * Feed inbound text frames to `receive()`; call `closed()` when the socket closes.
 */
export class Peer {
  private nextId = 1;
  private pending = new Map<number | string, { resolve: (v: any) => void; reject: (e: Error) => void; timer?: ReturnType<typeof setTimeout> }>();
  private handlers = new Map<string, Handler>();
  private fallback?: (method: string, params: any, peer: Peer) => unknown | Promise<unknown>;
  /** Free-form slot for connection state (kind, agentId, host...). */
  meta: Record<string, any> = {};
  /** Optional outbound gate (a daemon's group commit); unset on clients. */
  gate?: OutboundGate;
  #hostIdentity?: Readonly<{ hostId: string; keyFingerprint: string }>;
  get hostIdentity() { return this.#hostIdentity; }
  bindHostIdentity(identity: { hostId: string; keyFingerprint: string }): void {
    if (this.#hostIdentity) throw new RpcError("bad_identity", "Host identity already bound");
    this.#hostIdentity = Object.freeze({ ...identity });
  }
  isClosed = false;
  private socket: FrameSocket;

  constructor(socket: FrameSocket) {
    this.socket = socket;
  }

  on(method: string, handler: Handler): this {
    this.handlers.set(method, handler);
    return this;
  }

  onAny(handler: (method: string, params: any, peer: Peer) => unknown | Promise<unknown>): this {
    this.fallback = handler;
    return this;
  }

  request<R = any>(method: string, params: unknown = {}, timeoutMs = 30_000): Promise<R> {
    if (this.isClosed) return Promise.reject(new RpcError("closed", "connection closed"));
    const id = this.nextId++;
    return new Promise<R>((resolve, reject) => {
      const timer = timeoutMs > 0 ? setTimeout(() => {
        this.pending.delete(id);
        reject(new RpcError("timeout", `${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs) : undefined;
      this.pending.set(id, { resolve, reject, timer });
      this.write({ id, method, params });
    });
  }

  /**
   * `encodedParams`, when given, is `JSON.stringify(params)` computed once by a caller that sends the
   * same notification to many peers (#319 v9: one event to N tabs used to be encoded N times). The
   * frame is byte-identical to the one `write` would build.
   */
  notify(method: string, params: unknown = {}, encodedParams?: string): void {
    if (this.isClosed) return;
    if (encodedParams === undefined) return this.write({ method, params });
    this.send(`{"method":${JSON.stringify(method)},"params":${encodedParams}}`);
  }

  /**
   * Round 98 (#319 v14 §3.C′): an item of a batched notification. Items queued in one turn of the
   * event loop (one group commit publishes its events synchronously) leave as one frame
   * `{"method", "params": {"events": [...]}}`. Any other frame to this peer flushes the batch first,
   * so the order of frames on the link is the order they were produced in.
   */
  notifyBatched(method: string, encodedItem: string): void {
    if (this.isClosed) return;
    if (this.batch && this.batch.method !== method) this.flushBatch();
    if (!this.batch) {
      this.batch = { method, items: [] };
      queueMicrotask(() => this.flushBatch());
    }
    this.batch.items.push(encodedItem);
  }

  private batch?: { method: string; items: string[] };

  private flushBatch(): void {
    const batch = this.batch;
    if (!batch) return;
    this.batch = undefined;
    this.transmit(`{"method":${JSON.stringify(batch.method)},"params":{"events":[${batch.items.join(",")}]}}`);
  }

  async receive(raw: string): Promise<void> {
    if (this.isClosed) return;
    let frame: Frame;
    try {
      frame = JSON.parse(raw);
    } catch {
      return;
    }
    if (isResponse(frame)) {
      const p = this.pending.get(frame.id);
      if (!p) return;
      this.pending.delete(frame.id);
      if (p.timer) clearTimeout(p.timer);
      if ("error" in frame) p.reject(new RpcError(frame.error.code, frame.error.message));
      else p.resolve(frame.result);
      return;
    }
    const handler = this.handlers.get(frame.method);
    const run = handler ? () => handler(frame.params, this) : this.fallback ? () => this.fallback!(frame.method, frame.params, this) : undefined;
    if (isRequest(frame)) {
      if (!run) return this.respond({ id: frame.id, error: { code: "unknown_method", message: frame.method } });
      try {
        const result = await run();
        this.respond({ id: frame.id, result: result ?? null });
      } catch (err) {
        const e = err as Error & { code?: string };
        this.respond({ id: frame.id, error: { code: e.code ?? "error", message: e.message } });
      }
    } else if (isNotification(frame) && run) {
      try {
        await run();
      } catch {
        // notifications have no reply channel
      }
    }
  }

  closed(): void {
    if (this.isClosed) return;
    this.isClosed = true;
    for (const p of this.pending.values()) {
      if (p.timer) clearTimeout(p.timer);
      p.reject(new RpcError("closed", "connection closed"));
    }
    this.pending.clear();
  }

  close(): void {
    this.socket.close();
    this.closed();
  }

  private respond(r: Response): void {
    if (!this.isClosed) this.write(r);
  }

  private write(f: Frame): void {
    this.send(JSON.stringify(f));
  }

  /**
   * Every frame leaves through here. A daemon sets `gate` so that nothing reflecting a write leaves
   * the process before that write's group commits (#319 group commit); frames held by the gate are
   * sent in order once it opens.
   */
  private send(data: string): void {
    this.flushBatch();
    this.transmit(data);
  }

  private transmit(data: string): void {
    if (this.gate?.held()) {
      this.gate.defer(() => this.sendNow(data));
      return;
    }
    this.sendNow(data);
  }

  private sendNow(data: string): void {
    if (this.isClosed) return;
    try {
      this.socket.send(data);
    } catch {
      this.closed();
    }
  }
}
