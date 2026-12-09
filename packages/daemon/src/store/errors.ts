/**
 * #319 v16 §3.1/§3.4: a wiring invariant of this Host's own code was broken (an event inserted with no
 * log open, an epoch opened inside a transaction body, a publication inside an open transaction).
 * The fault is in the code, not in the event: a Host link retries it and never skips it as poison.
 */
export class InvariantError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "InvariantError";
    this.code = code;
  }
}

/**
 * #319 v16 §3.4 (rev.3 M2): a deterministic conflict with what this Host already stores — an
 * assignment id or event id that names other content, a pending event that can never be valid.
 * Retrying cannot succeed, so a Host link rejects the event with `code` and moves on.
 */
export class StorageConflict extends Error {
  readonly code: "assignment_conflict" | "event_conflict" | "pending_invalid";
  constructor(code: StorageConflict["code"], message: string) {
    super(message);
    this.name = "StorageConflict";
    this.code = code;
  }
}

/** #319 v16 §3.4: the pending-event table is at its bound (never evicted). */
export class PendingFull extends Error {
  readonly code = "pending_full";
  constructor(message: string) {
    super(message);
    this.name = "PendingFull";
  }
}
