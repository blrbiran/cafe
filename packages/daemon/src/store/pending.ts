import { isDeepStrictEqual } from "node:util";
import type { ThreadEnvelope } from "@cafe/protocol";
import type { SqliteDb } from "./core.ts";

/**
 * Round 92 (#319 v9 C): authenticated events that arrived before the Order or assignment they depend
 * on (`pending_events`). This is the causal buffer for live fan-out and direct links (ADR-0009):
 * cursor replication fills gaps but cannot order events across origins, so this table stays.
 * `tests/causal-reorder.test.ts` is its gate. Fail-closed at capacity: evicting a receipt could let
 * a replay inject accepted work twice.
 */
export interface MissingEventAuthority {
  kind: "order" | "assignment" | "delivery" | "reply";
  id: string;
}

const PENDING_EVENTS_MAX = 5000;

export class PendingEvents {
  private readonly db: SqliteDb;
  /**
   * Round 94 (v10 A5): whether the table is known to be empty (undefined: not known). Almost always
   * empty, while every recorded event asked it twice. A stage makes it non-empty at once (if that
   * write rolls back, "non-empty" only costs a query); a remove and any ROLLBACK forget it
   * (`invalidate`), so a cached "empty" never outlives rows a rollback brings back.
   */
  private empty: boolean | undefined;

  constructor(db: SqliteDb) {
    this.db = db;
  }

  /** Forget what is known about emptiness (on a remove, and on every ROLLBACK of the Store). */
  invalidate(): void {
    this.empty = undefined;
  }

  private isEmpty(): boolean {
    this.empty ??= !(this.db.prepare("SELECT EXISTS(SELECT 1 FROM pending_events) AS n").get() as { n: number }).n;
    return this.empty;
  }

  /** The preconditions a staged event must meet (checked before the transaction opens). */
  validate(env: ThreadEnvelope, missing: MissingEventAuthority): void {
    if (!env.eventHostId) throw new Error("pending event must have an authenticated eventHostId");
    if (!missing.id) throw new Error("pending event requires a missing authority id");
  }

  /** Insert or refresh one staged event. Statements only: `Store.stagePendingEvent` owns the transaction. */
  stage(env: ThreadEnvelope, missing: MissingEventAuthority): void {
    const eventJson = JSON.stringify(env);
    const existing = this.db.prepare("SELECT event_json FROM pending_events WHERE event_id = ?").get(env.eventId) as { event_json: string } | undefined;
    if (existing) {
      if (existing.event_json !== eventJson && !isDeepStrictEqual(JSON.parse(existing.event_json), JSON.parse(eventJson))) {
        throw new Error(`pending event id conflict: ${env.eventId}`);
      }
      this.db.prepare("UPDATE pending_events SET missing_authority = ? WHERE event_id = ?").run(JSON.stringify(missing), env.eventId);
      return;
    }
    this.empty = false;
    const count = (this.db.prepare("SELECT COUNT(*) AS n FROM pending_events").get() as { n: number }).n;
    if (count >= PENDING_EVENTS_MAX) throw new Error(`pending event journal is full (${PENDING_EVENTS_MAX})`);
    this.db.prepare(
      "INSERT INTO pending_events(event_id, thread_id, order_id, missing_authority, event_json, at) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(env.eventId, env.threadId, env.orderId, JSON.stringify(missing), eventJson, env.at);
  }

  /** Pending events are returned oldest-first so dependencies can be applied in journal order. */
  list(threadId?: string): ThreadEnvelope[] {
    if (this.isEmpty()) return [];
    const rows = threadId
      ? this.db.prepare("SELECT event_json FROM pending_events WHERE thread_id = ? ORDER BY at, event_id").all(threadId) as { event_json: string }[]
      : this.db.prepare("SELECT event_json FROM pending_events ORDER BY at, event_id").all() as { event_json: string }[];
    return rows.map((row) => JSON.parse(row.event_json) as ThreadEnvelope);
  }

  /** Threads holding an event that waits for one of `ids` (an event, an Order or an assignment ID). */
  dependentThreads(ids: readonly string[]): string[] {
    if (this.isEmpty() || !ids.length) return [];
    const rows = this.db.prepare(`SELECT DISTINCT thread_id FROM pending_events
      WHERE json_extract(missing_authority, '$.id') IN (SELECT value FROM json_each(?))`)
      .all(JSON.stringify(ids)) as { thread_id: string }[];
    return rows.map((row) => row.thread_id);
  }

  remove(eventId: string): void {
    this.db.prepare("DELETE FROM pending_events WHERE event_id = ?").run(eventId);
    this.empty = undefined;
  }
}
