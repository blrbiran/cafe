import { createHash, randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { MAX_DRAIN_MS } from "@cafe/protocol";
import { RpcError } from "@cafe/protocol/peer";
import { isLoopback, readJsonObject, send } from "./http.ts";

export const UPDATE_MAINTENANCE_PATH = "/api/maintenance/v1/";
const RESPONSE_BUDGET_MS = 5_000;
// Reserve part of the fixed overhead for the drain reply and stop request even at a late begin.
const BEGIN_WINDOW_MS = 2_000;
const newToken = () => randomBytes(32).toString("hex");

type Body = Record<string, unknown>;
export interface DrainResult {
  waitedMs: number;
  openThreads: number;
  retryable: string[];
}

interface Session {
  attemptId: string;
  offer: string;
  operator: string;
  grant: string;
  timeoutMs: number;
  beginBy: number;
  deadline: number;
  drain?: Promise<DrainResult>;
  receipt?: string;
}

/** The one in-memory owner of a cooperative update on this daemon incarnation. */
export class UpdateMaintenance {
  private readonly witness: { pid: number; homeId: string; incarnation: string };
  private readonly verifyOperator: (key: string) => boolean;
  private readonly waitForDrain: (timeoutMs: number, deadline: number) => Promise<DrainResult>;
  private offer = newToken();
  private session?: Session;
  private stopping?: "manual" | "cooperative";

  constructor(
    homeId: string,
    verifyOperator: (key: string) => boolean,
    waitForDrain: (timeoutMs: number, deadline: number) => Promise<DrainResult>,
  ) {
    this.witness = { pid: process.pid, homeId, incarnation: newToken() };
    this.verifyOperator = verifyOperator;
    this.waitForDrain = waitForDrain;
  }

  private liveSession(now?: number): Session | undefined {
    const session = this.session;
    if (session && (now ?? performance.now()) >= (session.drain ? session.deadline : session.beginBy)) this.session = undefined;
    return this.session;
  }

  get isDraining(): boolean {
    return this.stopping === "cooperative" || this.liveSession()?.drain !== undefined;
  }

  assertManualAllowed(): void {
    if (this.stopping === "cooperative" || this.liveSession()) {
      throw new RpcError("conflict", "a cooperative update owns daemon maintenance");
    }
  }

  commitManualStop(): void {
    this.assertManualAllowed();
    this.stopping = "manual";
  }

  private authorize(req: IncomingMessage): string {
    const key = req.headers["x-cafe-operator-key"];
    if (!isLoopback(req) || typeof key !== "string" || !this.verifyOperator(key)) {
      throw new RpcError("operator_required", "update maintenance requires the local operator credential");
    }
    return key;
  }

  async handle(req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
    res.setHeader("cache-control", "no-store");
    const action = path.slice(UPDATE_MAINTENANCE_PATH.length);
    if (action === "instance" && req.method === "GET") {
      this.authorize(req);
      return send(res, 200, { ...this.witness, offer: this.liveSession()?.offer ?? this.offer });
    }
    if (req.method !== "POST" || (action !== "prepare" && action !== "drain" && action !== "stop")) {
      return send(res, 404, { error: "not_found" });
    }
    this.authorize(req);
    const body = await readJsonObject(req);
    // The operator may have changed while the request body was in flight.
    const operator = createHash("sha256").update(this.authorize(req)).digest("hex");
    if (body.pid !== this.witness.pid || body.homeId !== this.witness.homeId || body.incarnation !== this.witness.incarnation) {
      throw new RpcError("conflict", "the daemon instance or Home changed before maintenance");
    }
    if (action === "prepare") return send(res, 200, this.prepare(body, operator));
    const session = this.liveSession();
    if (!session || body.grant !== session.grant || body.attemptId !== session.attemptId || operator !== session.operator) {
      throw new RpcError("conflict", "no matching live update grant");
    }
    if (action === "drain") return this.drain(req, res, session);
    if (!session.receipt || body.receipt !== session.receipt || performance.now() >= session.deadline) {
      throw new RpcError("conflict", "a completed live drain receipt is required to stop this daemon");
    }
    // Commit synchronously. Even a lost HTTP reply must leave admission closed and stop the process.
    this.stopping = "cooperative";
    this.session = undefined;
    setTimeout(() => process.kill(this.witness.pid, "SIGTERM"), 50);
    return send(res, 200, { ok: true, ...this.witness, attemptId: session.attemptId });
  }

  private prepare(body: Body, operator: string) {
    const { attemptId, timeoutMs } = body;
    if (typeof attemptId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(attemptId)) {
      throw new RpcError("bad_request", "a valid update attempt ID is required");
    }
    if (typeof timeoutMs !== "number" || !Number.isSafeInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > MAX_DRAIN_MS) {
      throw new RpcError("bad_request", `timeoutMs must be an integer from 0 to ${MAX_DRAIN_MS} milliseconds`);
    }
    if (this.stopping) throw new RpcError("conflict", "daemon shutdown is already committed");
    const now = performance.now();
    let session = this.liveSession(now);
    if (session) {
      if (body.offer !== session.offer || attemptId !== session.attemptId || timeoutMs !== session.timeoutMs || operator !== session.operator) {
        throw new RpcError("conflict", "another update attempt owns daemon maintenance");
      }
    } else {
      if (body.offer !== this.offer) throw new RpcError("conflict", "the update preflight is stale");
      const beginBy = now + BEGIN_WINDOW_MS;
      const deadline = now + RESPONSE_BUDGET_MS + timeoutMs;
      session = this.session = { attemptId, offer: this.offer, operator, grant: newToken(), timeoutMs, beginBy, deadline };
      // A delayed prepare using a consumed offer cannot recreate a grant after expiry.
      this.offer = newToken();
    }
    return {
      ...this.witness, attemptId, grant: session.grant, timeoutMs,
      beginWithinMs: Math.max(0, Math.floor(session.beginBy - now)),
      expiresInMs: Math.floor(session.deadline - now),
    };
  }

  private async drain(req: IncomingMessage, res: ServerResponse, session: Session): Promise<void> {
    if (this.liveSession() !== session) throw new RpcError("conflict", "the update grant expired before drain");
    session.drain ??= this.waitForDrain(session.timeoutMs, session.deadline);
    const result = await session.drain;
    this.authorize(req);
    if (this.liveSession() !== session) throw new RpcError("conflict", "the update grant ended before the drain reply");
    session.receipt ??= newToken();
    return send(res, 200, { ...this.witness, attemptId: session.attemptId, receipt: session.receipt, ...result });
  }
}
