import type { core, ZodType } from "zod";
import type { Frame, Response } from "./index.ts";
import { isNotification, isRequest, isResponse } from "./index.ts";
import { validationFailure } from "./validation-failure.ts";

/** Minimal socket surface shared by `ws` (Node) and browser WebSocket adapters. */
export interface FrameSocket {
  send(data: string): void;
  close(): void;
}

/** Wire codes that drive shared link and assignment decisions. Other codes remain extensible. */
export const RpcCodes = {
  assignmentPending: "assignment_pending",
  timeout: "timeout",
  closed: "closed",
} as const;

export class RpcError extends Error {
  readonly code: string;
  /** #391: structured validation detail, carried on the wire when the error frame has it. */
  readonly issues?: unknown;
  constructor(code: string, message: string, issues?: unknown) {
    super(message);
    this.code = code;
    if (issues !== undefined) this.issues = issues;
  }
}

export function invalidInput(errors: readonly core.$ZodIssue[], schema?: ZodType): RpcError {
  const { message, issues } = validationFailure(errors, schema);
  return new RpcError("bad_request", message, issues);
}

type Handler = (params: any, peer: Peer) => unknown | Promise<unknown>;

/**
 * #319 v16 §4.4 (rev.2 MINOR 1): how a synchronous handler answers. Call it (once) with the result, or
 * `raw` with the result already encoded as JSON (a page of stored event rows is not decoded and
 * encoded again). Later calls do nothing.
 */
export interface SyncReply {
  (result: unknown): void;
  raw(json: string): void;
  error(code: string, message: string, issues?: unknown): void;
}
type SyncHandler = (params: any, peer: Peer, reply: SyncReply) => void;
type SyncCallback = (error: RpcError | undefined, result?: any) => void;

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
  private syncHandlers = new Map<string, SyncHandler>();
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

  /**
   * #319 v16 §4.4 (rev.2 MINOR 1): a request handler that answers without an `await` between the
   * request and its response, so the state it switches (a log sender going live) and the response
   * happen in one synchronous step — no group-commit microtask can slip a frame in between. The
   * handler may also keep `reply` and answer later (it then owns that ordering).
   */
  handleSync(method: string, handler: SyncHandler): this {
    this.syncHandlers.set(method, handler);
    return this;
  }

  onAny(handler: (method: string, params: any, peer: Peer) => unknown | Promise<unknown>): this {
    this.fallback = handler;
    return this;
  }

  request<R = any>(method: string, params: unknown = {}, timeoutMs = 30_000): Promise<R> {
    if (this.isClosed) return Promise.reject(new RpcError(RpcCodes.closed, "connection closed"));
    const id = this.nextId++;
    return new Promise<R>((resolve, reject) => {
      const timer = timeoutMs > 0 ? setTimeout(() => {
        this.pending.delete(id);
        reject(new RpcError(RpcCodes.timeout, `${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs) : undefined;
      this.pending.set(id, { resolve, reject, timer });
      this.write({ id, method, params });
    });
  }

  /**
   * #319 v16 §4.4: a request whose response is handed to `callback` inside `receive()`, in the order
   * frames arrive — not in a promise continuation, which would run after later frames of the same
   * socket message batch. Errors (an error response, `timeout`, `closed`) reach the same callback.
   */
  requestSync(method: string, params: unknown, callback: SyncCallback, timeoutMs = 30_000): void {
    if (this.isClosed) return callback(new RpcError(RpcCodes.closed, "connection closed"));
    const id = this.nextId++;
    let done = false;
    const once: SyncCallback = (error, result) => {
      if (done) return;
      done = true;
      callback(error, result);
    };
    const timer = timeoutMs > 0 ? setTimeout(() => {
      this.pending.delete(id);
      once(new RpcError(RpcCodes.timeout, `${method} timed out after ${timeoutMs}ms`));
    }, timeoutMs) : undefined;
    this.pending.set(id, { resolve: (result) => once(undefined, result), reject: (error) => once(error as RpcError), timer });
    this.write({ id, method, params });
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

  /** `refusal`: answer a request with this error instead of running it; a notification is dropped. */
  async receive(raw: string, refusal?: RpcError): Promise<void> {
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
      if ("error" in frame) p.reject(new RpcError(frame.error.code, frame.error.message, frame.error.issues));
      else p.resolve(frame.result);
      return;
    }
    if (isRequest(frame)) {
      const sync = this.syncHandlers.get(frame.method);
      if (sync) return this.receiveSync(sync, frame.id, frame.params);
    }
    if (refusal) {
      if (isRequest(frame)) this.respond({ id: frame.id, error: { code: refusal.code, message: refusal.message } });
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
        const issues = e instanceof RpcError ? e.issues : undefined;
        this.respond({ id: frame.id, error: { code: e.code ?? "error", message: e.message, ...(issues !== undefined ? { issues } : {}) } });
      }
    } else if (isNotification(frame) && run) {
      try {
        await run();
      } catch {
        // notifications have no reply channel
      }
    }
  }

  private receiveSync(handler: SyncHandler, id: number | string, params: unknown): void {
    let answered = false;
    const reply = ((result: unknown) => {
      if (answered) return;
      answered = true;
      this.respond({ id, result: result ?? null });
    }) as SyncReply;
    reply.raw = (json: string) => {
      if (answered) return;
      answered = true;
      if (!this.isClosed) this.send(`{"id":${JSON.stringify(id)},"result":${json}}`);
    };
    reply.error = (code: string, message: string, issues?: unknown) => {
      if (answered) return;
      answered = true;
      this.respond({ id, error: { code, message, ...(issues !== undefined ? { issues } : {}) } });
    };
    try {
      handler(params, this, reply);
    } catch (err) {
      const e = err as Error & { code?: string };
      reply.error(e.code ?? "error", e.message, e instanceof RpcError ? e.issues : undefined);
    }
  }

  /**
   * #319 v16 §3.2 (rev.3 MINOR 7): queue `data` behind every frame the open group's gate holds, from the
   * commit hook — which runs after `grouped` is cleared, so `held()` already says no and `send` would
   * jump the queue. A batch still pending goes first: its items were produced before this frame. Both
   * are deferred whatever `held()` says; the daemon releases the queue right after.
   */
  enqueueAfterCommit(data: string): void {
    if (this.isClosed) return;
    const gate = this.gate;
    if (!gate) return this.send(data);
    const batch = this.batch;
    if (batch) {
      this.batch = undefined;
      const encoded = `{"method":${JSON.stringify(batch.method)},"params":{"events":[${batch.items.join(",")}]}}`;
      gate.defer(() => this.sendNow(encoded));
    }
    gate.defer(() => this.sendNow(data));
  }

  closed(): void {
    if (this.isClosed) return;
    this.isClosed = true;
    for (const p of this.pending.values()) {
      if (p.timer) clearTimeout(p.timer);
      p.reject(new RpcError(RpcCodes.closed, "connection closed"));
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
