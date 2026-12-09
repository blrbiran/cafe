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
