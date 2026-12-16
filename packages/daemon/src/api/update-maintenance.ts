import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { MAX_DRAIN_MS } from "@cafe/protocol";
import { RpcError } from "@cafe/protocol/peer";
import { isLoopback, readJsonObject, send } from "./http.ts";
import { decodeMaintenanceJson, newMaintenanceNonce as newToken, parseMaintenanceInstanceRequest, type MaintenanceProofs, type MaintenanceWitness } from "./update-maintenance-auth.ts";

export const UPDATE_MAINTENANCE_PATH = "/api/maintenance/v1/";
export const AUTHENTICATED_MAINTENANCE_PATH = "/api/maintenance/v2/";
const RESPONSE_BUDGET_MS = 5_000;
// Reserve part of the fixed overhead for the drain reply and stop request even at a late begin.
const BEGIN_WINDOW_MS = 2_000;
const OFFER_WINDOW_MS = 5_000;
const BODY_LIMIT_BYTES = 4_096;
const BODY_WINDOW_MS = 2_000;

export interface DrainResult {
  waitedMs: number;
  openThreads: number;
  retryable: string[];
}

type Operator = string | MaintenanceProofs;
interface Session {
  attemptId: string;
  offer: string;
  operator: Operator;
  grant: string;
  timeoutMs: number;
  beginBy: number;
  deadline: number;
  drain?: { abort: AbortController; result: Promise<DrainResult | undefined> };
  receipt?: string;
}

const invalidProof = () => new RpcError("operator_required", "a current local maintenance proof is required");
const shutdownCommitted = () => new RpcError("conflict", "daemon shutdown is already committed");

/** Read only a small, unencoded JSON frame, with an absolute (not idle) deadline. */
async function readAuthenticatedRequest(req: IncomingMessage, res: ServerResponse): Promise<unknown> {
  const tooLarge = () => new RpcError("body_too_large", "maintenance request exceeds 4096 bytes");
  const timedOut = () => new RpcError("bad_request", "maintenance request body timed out");
  const deadline = performance.now() + BODY_WINDOW_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    if (req.headers["content-type"]?.toLowerCase() !== "application/json" || req.headers["content-encoding"] !== undefined) {
      throw new RpcError("bad_request", "maintenance requests require unencoded application/json");
    }
    if (Number(req.headers["content-length"]) > BODY_LIMIT_BYTES) throw tooLarge();
    const read = async () => {
      const chunks: Buffer[] = [];
      let bytes = 0;
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        if (performance.now() >= deadline) throw timedOut();
        const buffer = chunk as Buffer;
        bytes += buffer.length;
        if (bytes > BODY_LIMIT_BYTES) throw tooLarge();
        chunks.push(buffer);
      }
      if (performance.now() >= deadline) throw timedOut();
      try {
        return decodeMaintenanceJson(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks, bytes)));
      } catch {
        throw new RpcError("bad_request", "invalid maintenance JSON body");
      }
    };
    return await Promise.race([read(), new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(timedOut()), BODY_WINDOW_MS);
    })]);
  } catch (error) {
    // Do not keep an incomplete or invalid frame's connection alive for a second request.
    res.setHeader("connection", "close");
    if (error instanceof RpcError) throw error;
    throw new RpcError("bad_request", "could not read maintenance request body");
  } finally {
    clearTimeout(timer);
  }
}

/** The one in-memory owner of a cooperative update on this daemon incarnation. */
export class UpdateMaintenance {
  private readonly witness: Omit<MaintenanceWitness, "version">;
  private readonly authenticatedWitness: MaintenanceWitness;
  private readonly verifyOperator: (key: string) => boolean;
  private readonly waitForDrain: (timeoutMs: number, deadline: number, signal: AbortSignal) => Promise<DrainResult>;
  private readonly currentProofs: () => MaintenanceProofs | undefined;
  private legacyOffer = newToken();
  private pendingOffer?: { token: string; expiresAt: number };
  private session?: Session;
  private stopping?: "manual" | "cooperative";

  constructor(
    homeId: string,
    version: string,
    verifyOperator: (key: string) => boolean,
    waitForDrain: (timeoutMs: number, deadline: number, signal: AbortSignal) => Promise<DrainResult>,
    currentProofs: () => MaintenanceProofs | undefined,
  ) {
    this.witness = { pid: process.pid, homeId, incarnation: newToken() };
    this.authenticatedWitness = { ...this.witness, version };
    this.verifyOperator = verifyOperator;
    this.waitForDrain = waitForDrain;
    this.currentProofs = currentProofs;
  }

  private liveSession(now = performance.now()): Session | undefined {
    const session = this.session;
    if (session && now >= (session.drain ? session.deadline : session.beginBy)) this.invalidateSession();
    return this.session;
  }

  private invalidateSession(): void {
    const session = this.session;
    this.session = undefined;
    session?.drain?.abort.abort();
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

  assertRotationAllowed(): void {
    if (this.stopping === "cooperative") throw shutdownCommitted();
  }

  operatorGenerationChanged(): void {
    this.invalidateSession();
    this.pendingOffer = undefined;
    this.legacyOffer = newToken();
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
      const session = this.liveSession();
      return send(res, 200, { ...this.witness, offer: typeof session?.operator === "string" ? session.offer : this.legacyOffer });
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
    if (action === "prepare") {
      const { attemptId, timeoutMs } = body;
      if (typeof attemptId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(attemptId)) {
        throw new RpcError("bad_request", "a valid update attempt ID is required");
      }
      if (typeof timeoutMs !== "number" || !Number.isSafeInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > MAX_DRAIN_MS) {
        throw new RpcError("bad_request", `timeoutMs must be an integer from 0 to ${MAX_DRAIN_MS} milliseconds`);
      }
      return send(res, 200, { ...this.witness, ...this.prepare(attemptId, timeoutMs, body.offer, operator) });
    }
    const session = this.requireGrant(body, operator);
    if (action === "drain") {
      const result = await this.startDrain(session);
      this.authorize(req);
      return send(res, 200, { ...this.witness, attemptId: session.attemptId, ...this.finishDrain(session, result) });
    }
    this.requireReceipt(session, body.receipt);
    this.commitCooperativeStop(session);
    return send(res, 200, { ok: true, ...this.witness, attemptId: session.attemptId });
  }

  async handleAuthenticated(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    res.setHeader("cache-control", "no-store");
    if (!isLoopback(req)) throw invalidProof();
    const action = url.pathname.slice(AUTHENTICATED_MAINTENANCE_PATH.length);
    const proofs = this.currentProofs();
    if (!proofs) throw invalidProof();
    const witness = this.authenticatedWitness;
    if (action === "instance" && req.method === "GET") {
      if (req.headers["transfer-encoding"] !== undefined || Number(req.headers["content-length"] ?? "0") !== 0) {
        res.setHeader("connection", "close");
        throw new RpcError("bad_request", "maintenance instance requests do not take a body");
      }
      const nonce = /^\?nonce=([0-9a-f]{64})$/.exec(url.search)?.[1];
      const request = parseMaintenanceInstanceRequest({
        version: 2, direction: "request", method: "GET", operation: "instance", nonce, witness: null, payload: {},
      });
      if (!request) throw new RpcError("bad_request", "a single maintenance challenge nonce is required");
      const now = performance.now();
      // A probe does not reserve the daemon. Repeated probes share this fixed, unused offer;
      // only the matching live attempt can use a consumed offer again.
      const session = this.liveSession(now);
      const offer = session?.operator === proofs ? session.offer : this.issueOffer(now);
      return send(res, 200, proofs.signResponse(request, {
        version: 2, direction: "response", method: "GET", operation: "instance", nonce: request.nonce, witness, payload: { offer },
      }));
    }
    if (req.method !== "POST" || (action !== "prepare" && action !== "drain" && action !== "stop")) {
      return send(res, 404, { error: "not_found" });
    }
    if (url.search) throw new RpcError("bad_request", "maintenance mutations do not take query parameters");
    const frame = await readAuthenticatedRequest(req, res);
    if (this.currentProofs() !== proofs) throw invalidProof();
    const request = proofs.verifyRequest(frame, action, witness);
    if (!request) throw invalidProof();
    const context = { version: 2, direction: "response", method: "POST", nonce: request.nonce, witness } as const;
    if (request.operation === "prepare") {
      const { attemptId, timeoutMs, offer } = request.payload;
      const result = this.prepare(attemptId, timeoutMs, offer, proofs);
      return send(res, 200, proofs.signResponse(request, { ...context, operation: "prepare", payload: { offer, ...result } }));
    }
    const session = this.requireGrant(request.payload, proofs);
    if (request.operation === "drain") {
      const result = await this.startDrain(session);
      if (this.currentProofs() !== proofs) throw invalidProof();
      return send(res, 200, proofs.signResponse(request, {
        ...context, operation: "drain", payload: { ...request.payload, ...this.finishDrain(session, result) },
      }));
    }
    this.requireReceipt(session, request.payload.receipt);
    // Verify, sign and commit in one synchronous transition. Signing failure cannot stop the daemon,
    // while a lost reply after commit must not undo or repeat the transition.
    const signed = proofs.signResponse(request, { ...context, operation: "stop", payload: { ...request.payload, ok: true } });
    if (this.stopping !== "cooperative") this.commitCooperativeStop(session);
    return send(res, 200, signed);
  }

  private issueOffer(now: number): string {
    if (!this.pendingOffer || this.pendingOffer.expiresAt <= now) {
      this.pendingOffer = { token: newToken(), expiresAt: now + OFFER_WINDOW_MS };
    }
    return this.pendingOffer.token;
  }

  private prepare(attemptId: string, timeoutMs: number, offer: unknown, operator: Operator) {
    if (this.stopping) throw shutdownCommitted();
    const now = performance.now();
    let session = this.liveSession(now);
    if (session) {
      if (offer !== session.offer || attemptId !== session.attemptId || timeoutMs !== session.timeoutMs || operator !== session.operator) {
        throw new RpcError("conflict", "another update attempt owns daemon maintenance");
      }
    } else {
      const legacy = typeof operator === "string";
      const pending = this.pendingOffer;
      const current = legacy ? this.legacyOffer : pending && now < pending.expiresAt ? pending.token : undefined;
      if (!current || offer !== current) throw new RpcError("conflict", "the update preflight is stale");
      const beginBy = now + BEGIN_WINDOW_MS;
      const deadline = now + RESPONSE_BUDGET_MS + timeoutMs;
      // A delayed prepare using a consumed offer cannot recreate a grant after expiry.
      if (legacy) this.legacyOffer = newToken();
      else this.pendingOffer = undefined;
      session = this.session = { attemptId, offer: current, operator, grant: newToken(), timeoutMs, beginBy, deadline };
    }
    return {
      attemptId, grant: session.grant, timeoutMs,
      beginWithinMs: Math.max(0, Math.floor(session.beginBy - now)),
      expiresInMs: Math.floor(session.deadline - now),
    };
  }

  private requireGrant(body: { grant?: unknown; attemptId?: unknown; offer?: unknown }, operator: Operator): Session {
    const session = this.liveSession();
    if (!session || body.grant !== session.grant || body.attemptId !== session.attemptId || operator !== session.operator ||
        (typeof operator !== "string" && body.offer !== session.offer)) {
      throw new RpcError("conflict", "no matching live update grant");
    }
    return session;
  }

  private startDrain(session: Session): Promise<DrainResult | undefined> {
    if (this.liveSession() !== session) throw new RpcError("conflict", "the update grant expired before drain");
    if (!session.drain) {
      const abort = new AbortController();
      const result = this.waitForDrain(session.timeoutMs, session.deadline, abort.signal).catch((error) => {
        if (!abort.signal.aborted) throw error;
        // The request handler rechecks the generation and grant before sending anything.
        return undefined;
      });
      session.drain = { abort, result };
    }
    return session.drain.result;
  }

  private finishDrain(session: Session, result: DrainResult | undefined): DrainResult & { receipt: string } {
    if (!result || this.liveSession() !== session) throw new RpcError("conflict", "the update grant ended before the drain reply");
    return { ...result, receipt: session.receipt ??= newToken() };
  }

  private requireReceipt(session: Session, receipt: unknown): void {
    if (!session.receipt || receipt !== session.receipt || performance.now() >= session.deadline) {
      throw new RpcError("conflict", "a completed live drain receipt is required to stop this daemon");
    }
  }

  private commitCooperativeStop(session: Session): void {
    this.stopping = "cooperative";
    // Only v2 can re-read the committed result until this same session expires or the process exits.
    if (typeof session.operator === "string") this.invalidateSession();
    setTimeout(() => process.kill(this.witness.pid, "SIGTERM"), 50);
  }
}
