import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { EVENTS_TOTALS_AI_V5 } from "../../packages/daemon/src/store.ts";

/**
 * #319 v16 §3.7: put a home this release created (schema 6+) back to schema 5 as the previous
 * release left it — no `log_received`/`thread_repairs`, no `log_epochs.hi`, and `origin_seq_max`
 * with its half of the insert trigger, built from `events` the way `rebuildEventTotalsIfNeeded`
 * built it. #319 v17 §3.C: schema v8 dropped `events_totals`, so the step recreates the table the
 * v5 trigger writes to (a v5 home had it). The home must be closed. `sql` runs last, before the
 * version is set.
 */
export function toSchemaV5(home: string, sql = ""): void {
  const db = new DatabaseSync(join(home, "cafe.db"));
  try {
    db.exec(`
      DROP TABLE IF EXISTS log_received;
      DROP TABLE IF EXISTS thread_repairs;
      ALTER TABLE log_epochs DROP COLUMN hi;
      CREATE TABLE IF NOT EXISTS events_totals (thread_id TEXT PRIMARY KEY, n INTEGER NOT NULL,
        chars INTEGER NOT NULL, creations INTEGER NOT NULL) WITHOUT ROWID;
      INSERT INTO events_totals(thread_id, n, chars, creations)
        SELECT thread_id, COUNT(*), COALESCE(SUM(LENGTH(json)), 0),
               SUM(CASE WHEN type IN ('order.created','order.replaced') THEN 1 ELSE 0 END)
        FROM events GROUP BY thread_id;
      CREATE TABLE origin_seq_max (thread_id TEXT NOT NULL, origin_host TEXT NOT NULL, max_seq INTEGER NOT NULL,
        applied INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (thread_id, origin_host)) WITHOUT ROWID;
      INSERT INTO origin_seq_max(thread_id, origin_host, max_seq, applied)
        SELECT thread_id, origin_host, MAX(origin_seq), CASE WHEN COUNT(*) = MAX(origin_seq) THEN MAX(origin_seq) ELSE 0 END
        FROM events WHERE origin_host IS NOT NULL AND origin_seq IS NOT NULL GROUP BY thread_id, origin_host;
      DROP TRIGGER IF EXISTS events_totals_ai;
      ${EVENTS_TOTALS_AI_V5}
      ${sql}
      PRAGMA user_version = 5;
    `);
  } finally {
    db.close();
  }
}
