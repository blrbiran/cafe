import { isDeepStrictEqual } from "node:util";
import type { SqliteDb } from "./core.ts";

/**
 * Round 92 (#319 v9 C): the Order owner's private delivery records — per-assignment payloads and
 * per-target variants — that peers must never see. Write-once per id: a retry with the same value is
 * accepted, a different value is a conflict. Statements only.
 */
export class OwnerDeliveryData {
  private readonly db: SqliteDb;

  constructor(db: SqliteDb) {
    this.db = db;
  }

  put(kind: "assignment" | "variants", id: string, threadId: string, value: unknown): void {
    const json = JSON.stringify(value);
    const result = this.db.prepare("INSERT OR IGNORE INTO owner_delivery_data(kind, id, thread_id, value) VALUES (?, ?, ?, ?)")
      .run(kind, id, threadId, json);
    if (result.changes) return;
    const prior = this.db.prepare("SELECT thread_id, value FROM owner_delivery_data WHERE kind = ? AND id = ?")
      .get(kind, id) as { thread_id: string; value: string };
    if (prior.thread_id !== threadId || !isDeepStrictEqual(JSON.parse(prior.value), JSON.parse(json))) {
      throw new Error(`conflicting owner delivery record: ${id}`);
    }
  }

  /** Drop records written for an Order whose creation then failed to commit (they would never be read). */
  remove(kind: "assignment" | "variants", id: string, threadId: string): void {
    this.db.prepare("DELETE FROM owner_delivery_data WHERE kind = ? AND id = ? AND thread_id = ?").run(kind, id, threadId);
  }

  get<T>(kind: "assignment" | "variants", id: string, threadId: string): T | undefined {
    const row = this.db.prepare("SELECT value FROM owner_delivery_data WHERE kind = ? AND id = ? AND thread_id = ?")
      .get(kind, id, threadId) as { value: string } | undefined;
    return row ? JSON.parse(row.value) as T : undefined;
  }
}
