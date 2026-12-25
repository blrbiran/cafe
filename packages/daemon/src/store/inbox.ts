import type { OrderAssignment } from "@cafe/protocol";
import type { SqliteDb } from "./core.ts";

/**
 * Round 91 (#319 v8 C): the recipient-side assignment inbox, split out of the `Store` monolith.
 *
 * This is the second domain slice (after `search.ts`). It is deliberately the one with the fewest
 * cross-domain reads: the inbox only needs its own two tables, one `kv` fence, and a transaction.
 * That makes it a safe place to establish the transaction-ownership rule the review asked for:
 * **only the composition root opens a transaction; a domain method may run inside one the caller
 * owns, but never opens its own.** `inbox.ts` therefore exposes the un-transactioned primitives and
 * lets `Store` wrap the two public entry points that need atomicity.
 *
 * `Store` keeps same-name methods so callers (and tests) do not change.
 */

export interface RecipientAssignmentRecord extends OrderAssignment {
  orderId: string;
  threadId: string;
  receivedAt: number;
  /** Absolute owner-issued deadline; legacy rows without one are retained safely. */
  deadlineAt?: number;
}

export interface RecipientAssignmentReceipt {
  assignmentId: string;
  agentId: string;
  acceptedAt: number;
}

/** How many rows the inbox may hold; the owner's retries are bounded by this. */
export const RECIPIENT_ASSIGNMENTS_MAX = 5000;
/** Reclaim only after the owner's deadline plus this allowance for a peer's clock skew. */
export const RECIPIENT_ASSIGNMENT_CLOCK_SKEW_MS = 5 * 60_000;

/** The `kv` key holding the greatest reclaimed deadline, so a re-insert before it is refused. */
const RECLAIM_FENCE = "recipientInboxReclaimedThrough";

/** The two `kv` operations the inbox needs; `Store` supplies its own. */
export interface InboxKv {
  get<T>(key: string): T | undefined;
  set(key: string, value: unknown): void;
}

export class RecipientInbox {
  private readonly db: SqliteDb;
  private readonly kv: InboxKv;

  constructor(db: SqliteDb, kv: InboxKv) {
    this.db = db;
    this.kv = kv;
  }

  /** Remove only rows whose owner-issued deadline is safely in the past. Legacy rows have no expiry. */
  removeExpired(expiredBy: number): number {
    const rows = this.db.prepare("SELECT assignment_id, expires_at FROM recipient_assignments WHERE expires_at IS NOT NULL AND expires_at <= ?")
      .all(expiredBy) as { assignment_id: string; expires_at: number }[];
    if (!rows.length) return 0;
    // Keep the fence in the same transaction as the deletion so a wall-clock rollback cannot make a
    // reclaimed assignment eligible for reinsertion.
    const fencedThrough = this.kv.get<number>(RECLAIM_FENCE) ?? 0;
    this.kv.set(RECLAIM_FENCE, Math.max(fencedThrough, ...rows.map(({ expires_at }) => expires_at)));
    const delReceipt = this.db.prepare("DELETE FROM recipient_assignment_receipts WHERE assignment_id = ?");
    const delAssignment = this.db.prepare("DELETE FROM recipient_assignments WHERE assignment_id = ?");
    for (const { assignment_id } of rows) {
      delReceipt.run(assignment_id);
      delAssignment.run(assignment_id);
    }
    return rows.length;
  }

  /** The fence a caller compares a deadline against before inserting. */
  fence(): number {
    return this.kv.get<number>(RECLAIM_FENCE) ?? 0;
  }

  count(): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM recipient_assignments").get() as { n: number }).n;
  }

  get(assignmentId: string): RecipientAssignmentRecord | undefined {
    const row = this.db.prepare("SELECT record_json FROM recipient_assignments WHERE assignment_id = ?")
      .get(assignmentId) as { record_json: string } | undefined;
    return row ? JSON.parse(row.record_json) as RecipientAssignmentRecord : undefined;
  }

  /** Validate and insert one assignment; the caller owns the transaction and the re-check. */
  insert(record: RecipientAssignmentRecord): void {
    if (!record.assignmentId || !record.orderId || !record.threadId || !record.targetAgentId || !record.targetHostId || !record.bodyHash) {
      throw new Error("recipient assignment requires exact IDs and body hash");
    }
    this.db.prepare(`
      INSERT INTO recipient_assignments(assignment_id, order_id, thread_id, target_agent_id, target_host_id, record_json, received_at, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(record.assignmentId, record.orderId, record.threadId, record.targetAgentId, record.targetHostId, JSON.stringify(record), record.receivedAt, record.deadlineAt ?? null);
  }

  expiresBefore(assignmentId: string, at: number): boolean {
    return !!this.db.prepare("SELECT 1 FROM recipient_assignments WHERE assignment_id = ? AND expires_at < ?").get(assignmentId, at);
  }

  /** #552: keep a row whose Order waits longer than the deadline it was routed with. */
  keepUntil(assignmentId: string, expiresAt: number): void {
    this.db.prepare("UPDATE recipient_assignments SET expires_at = ? WHERE assignment_id = ? AND expires_at < ?").run(expiresAt, assignmentId, expiresAt);
  }

  getReceipt(assignmentId: string): RecipientAssignmentReceipt | undefined {
    const row = this.db.prepare("SELECT record_json FROM recipient_assignment_receipts WHERE assignment_id = ?")
      .get(assignmentId) as { record_json: string } | undefined;
    return row ? JSON.parse(row.record_json) as RecipientAssignmentReceipt : undefined;
  }

  /** Insert one receipt; the caller owns the transaction and the assignment lookup. */
  insertReceipt(receipt: RecipientAssignmentReceipt): void {
    this.db.prepare(`
      INSERT INTO recipient_assignment_receipts(assignment_id, agent_id, accepted_at, record_json)
      VALUES (?, ?, ?, ?)
    `).run(receipt.assignmentId, receipt.agentId, receipt.acceptedAt, JSON.stringify(receipt));
  }
}
