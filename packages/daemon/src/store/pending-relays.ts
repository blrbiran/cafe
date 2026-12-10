import type { RelayRefItem } from "@cafe/protocol";
import type { SqliteDb } from "./core.ts";

/**
 * #319 v18 §3.F (protocol 7): a relayed target whose creation/assignment rows this Host has not
 * applied yet. The Root-mediated relay frame names those rows instead of carrying them, so a frame
 * can arrive before the log page that holds them (a reconnect, a slow link). The target waits here
 * and is replayed when the event that completes the proof is committed.
 *
 * Not a `ThreadEnvelope` table: a relay target is a delivery command, not an event, and its replay
 * calls `deliver`, not `recordEvent`. Fail-closed at a generous cap like `pending_events`; an
 * overflow is logged and the target's ack/deadline will surface the failure rather than silently
 * dropping a proof.
 */
export const PENDING_RELAYS_MAX = 20_000;

export interface PendingRelay extends RelayRefItem {
  stagedAt: number;
  /** The authenticated Host that sent the frame (TLS links); absent on a plaintext link. */
  senderHostId?: string;
}

export class PendingRelays {
  private readonly db: SqliteDb;
  /** Whether the table is known to be empty (round-94 pattern: almost every event pays no query). */
  private empty: boolean | undefined;

  constructor(db: SqliteDb) {
    this.db = db;
  }

  invalidate(): void {
    this.empty = undefined;
  }

  isEmpty(): boolean {
    this.empty ??= !(this.db.prepare("SELECT EXISTS(SELECT 1 FROM pending_relays) AS n").get() as { n: number }).n;
    return this.empty;
  }

  /** Stage one item (idempotent by assignment: a resent frame replaces the earlier copy). */
  stage(item: RelayRefItem, senderHostId?: string, now = Date.now()): boolean {
    if (this.isEmpty()) this.empty = false;
    const count = (this.db.prepare("SELECT COUNT(*) AS n FROM pending_relays").get() as { n: number }).n;
    const existing = this.db.prepare("SELECT 1 FROM pending_relays WHERE assignment_id = ?").get(item.assignmentId);
    if (!existing && count >= PENDING_RELAYS_MAX) return false;
    this.db.prepare(`INSERT INTO pending_relays(
        assignment_id, thread_id, order_id, agent_id, target_host_id, owner_host_id,
        order_created_event_id, assignment_event_id, deadline_at, body, history, staged_at, sender_host_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(assignment_id) DO UPDATE SET
        thread_id = excluded.thread_id, order_id = excluded.order_id, agent_id = excluded.agent_id,
        target_host_id = excluded.target_host_id, owner_host_id = excluded.owner_host_id,
        order_created_event_id = excluded.order_created_event_id, assignment_event_id = excluded.assignment_event_id,
        deadline_at = excluded.deadline_at, body = excluded.body, history = excluded.history,
        staged_at = excluded.staged_at, sender_host_id = excluded.sender_host_id`).run(
      item.assignmentId, item.threadId, item.orderId, item.agentId, item.targetHostId, item.ownerHostId,
      item.orderCreatedEventId, item.assignmentEventId, item.deadlineAt ?? null, item.body ?? null,
      item.history ? JSON.stringify(item.history) : null, now, senderHostId ?? null,
    );
    return true;
  }

  /** The items that wait for something in this Thread/Order, oldest first. */
  takeFor(threadId: string, orderId: string): PendingRelay[] {
    if (this.isEmpty()) return [];
    const rows = this.db.prepare("SELECT * FROM pending_relays WHERE thread_id = ? AND order_id = ? ORDER BY staged_at, assignment_id").all(threadId, orderId) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      threadId: String(row.thread_id), orderId: String(row.order_id), agentId: String(row.agent_id),
      assignmentId: String(row.assignment_id), targetHostId: String(row.target_host_id),
      ownerHostId: String(row.owner_host_id),
      orderCreatedEventId: String(row.order_created_event_id), assignmentEventId: String(row.assignment_event_id),
      ...(row.deadline_at !== null ? { deadlineAt: Number(row.deadline_at) } : {}),
      ...(row.body !== null ? { body: String(row.body) } : {}),
      ...(row.history !== null ? { history: JSON.parse(String(row.history)) } : {}),
      stagedAt: Number(row.staged_at),
      ...(row.sender_host_id !== null ? { senderHostId: String(row.sender_host_id) } : {}),
    }));
  }

  remove(assignmentId: string): void {
    this.db.prepare("DELETE FROM pending_relays WHERE assignment_id = ?").run(assignmentId);
    this.empty = undefined;
  }

  /**
   * #319 v18 §3.F: drop staged relays that have waited longer than `maxAgeMs` (the same 7-day bound
   * as `pending_events`). A proof that never arrives must not fill the fail-closed cap forever.
   */
  expire(now: number, maxAgeMs = 7 * 24 * 3600_000): number {
    if (this.isEmpty()) return 0;
    const removed = Number(this.db.prepare("DELETE FROM pending_relays WHERE staged_at < ?").run(now - maxAgeMs).changes);
    if (removed) this.empty = undefined;
    return removed;
  }

  /** On-demand depth and the oldest staging timestamp among the queued items. */
  backlog(): { count: number; oldestStagedAt?: number } {
    if (this.isEmpty()) return { count: 0 };
    const row = this.db.prepare("SELECT COUNT(*) AS count, MIN(staged_at) AS oldest FROM pending_relays").get() as { count: number; oldest: number | null };
    return { count: row.count, ...(row.oldest === null ? {} : { oldestStagedAt: row.oldest }) };
  }
}