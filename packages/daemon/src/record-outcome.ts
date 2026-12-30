import { RpcCodes, RpcError } from "@cafe/protocol/peer";
import { InvariantError, PendingFull, StorageConflict } from "./store/errors.ts";

/**
 * #319 v16 §3.4: what applying one event received over a Host link (or a pull) came to.
 * - `stored`: written to `events`.
 * - `staged`: written to `pending_events` (its TLS evidence has not arrived; ADR-0009).
 * - `consumed`: a deterministic, legitimate skip (already held, not allowed after the close, a
 *   heartbeat or a disposition skip).
 * - `rejected`: a deterministic refusal, counted per code (`replication.skipped{code}`).
 * A retryable failure is a throw, never an outcome.
 */
export type RecordOutcome =
  | { kind: "stored" }
  | { kind: "staged" }
  | { kind: "consumed" }
  | { kind: "rejected"; code: string }
  /**
   * §4.5 (rev.8, rev.9 CRIT-A): a log entry on `fromRoot`/`fromChildPlain` in a Thread this Host does
   * not have (or is repairing): nothing written, not seen; the receiver's position stops before it
   * and the Thread's history is fetched first (`log/prior`).
   */
  | { kind: "orphan" };

/** The daemon is stopping: a link must retry the event later, never count it as applied. */
export class Stopped extends Error {
  readonly code = "stopped";
  constructor() {
    super("the daemon is stopping");
    this.name = "Stopped";
  }
}

/** A timer already ruled, but its journal write must finish before we consume a racing frame. */
export class OrderVerdictPending extends RpcError {
  constructor() { super("not_ready", "the prior Order verdict has not been recorded"); }
}

/**
 * The `RpcError` codes `writeRecordedEvent` throws when the event itself fails a deterministic
 * check: a later delivery of the same event fails the same way. A code not listed here is retried
 * (and only later skipped as poison); `tests/record-classify.test.ts` keeps this list complete.
 */
export const VALIDATION_CODES: ReadonlySet<string> = new Set(["bad_identity", "bad_assignment", "bad_request"]);

/** How a Host link treats a failure to apply one event (§3.4's table). */
export type FailureClass =
  | { kind: "rejected"; code: string }
  /** `poison`: may be skipped after repeated failures (stage 2); never for storage, stop or wiring. */
  | { kind: "retry"; reason: string; poison: boolean };

/**
 * #319 v16 §3.4 (rev.2 I3, rev.3 M2): classify a throw from applying a received event. `towardRoot`
 * is a child → Root link (the Root receiving): there a full pending table holds the link; the other
 * way it is a counted rejection.
 */
export function classifyRecordFailure(error: unknown, towardRoot: boolean): FailureClass {
  if (error instanceof RpcError && VALIDATION_CODES.has(error.code)) return { kind: "rejected", code: error.code };
  if (error instanceof StorageConflict) return { kind: "rejected", code: error.code };
  if (error instanceof PendingFull) return towardRoot ? { kind: "retry", reason: "pending_full", poison: false } : { kind: "rejected", code: "pending_full" };
  if (error instanceof OrderVerdictPending) return { kind: "retry", reason: "order_verdict_pending", poison: false };
  if (error instanceof Stopped) return { kind: "retry", reason: "stopped", poison: false };
  if (error instanceof InvariantError) return { kind: "retry", reason: `invariant:${error.code}`, poison: false };
  if (isStorageFailure(error)) return { kind: "retry", reason: "storage", poison: false };
  // `closed` is a link failure (every in-flight request on a dropped link), not an outcome.
  if (error instanceof RpcError) return { kind: "retry", reason: `rpc:${error.code}`, poison: error.code !== RpcCodes.closed };
  return { kind: "retry", reason: "error", poison: true };
}

/** SQLITE_BUSY, SQLITE_LOCKED, SQLITE_IOERR*, SQLITE_FULL: the store, not the event. */
function isStorageFailure(error: unknown): boolean {
  const errcode = (error as { errcode?: unknown })?.errcode;
  if (typeof errcode !== "number") return false;
  const primary = errcode & 0xff;
  return primary === 5 || primary === 6 || primary === 10 || primary === 13;
}
