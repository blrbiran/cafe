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

  constructor(db: SqliteDb) {
    this.db = db;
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
    const count = (this.db.prepare("SELECT COUNT(*) AS n FROM pending_events").get() as { n: number }).n;
    if (count >= PENDING_EVENTS_MAX) throw new Error(`pending event journal is full (${PENDING_EVENTS_MAX})`);
    this.db.prepare(
      "INSERT INTO pending_events(event_id, thread_id, order_id, missing_authority, event_json, at) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(env.eventId, env.threadId, env.orderId, JSON.stringify(missing), eventJson, env.at);
  }

  /** Pending events are returned oldest-first so dependencies can be applied in journal order. */
  list(threadId?: string): ThreadEnvelope[] {
    const rows = threadId
      ? this.db.prepare("SELECT event_json FROM pending_events WHERE thread_id = ? ORDER BY at, event_id").all(threadId) as { event_json: string }[]
      : this.db.prepare("SELECT event_json FROM pending_events ORDER BY at, event_id").all() as { event_json: string }[];
    return rows.map((row) => JSON.parse(row.event_json) as ThreadEnvelope);
  }

  dependentThreads(eventId: string, orderId: string, assignmentId?: string): string[] {
    const rows = this.db.prepare(`SELECT DISTINCT thread_id FROM pending_events
      WHERE json_extract(missing_authority, '$.id') IN (?, ?, ?)`)
      .all(eventId, orderId, assignmentId ?? null) as { thread_id: string }[];
    return rows.map((row) => row.thread_id);
  }

  remove(eventId: string): void {
    this.db.prepare("DELETE FROM pending_events WHERE event_id = ?").run(eventId);
  }
}
