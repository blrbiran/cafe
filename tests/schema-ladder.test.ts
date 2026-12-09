import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { tempDir, useCleanup } from "./helpers.ts";
import { SCHEMA_VERSION, Store } from "../packages/daemon/src/store.ts";

const cleanup = useCleanup();

const indexExists = (home: string, name: string): boolean => {
  const db = new DatabaseSync(join(home, "cafe.db"));
  try {
    return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?").get(name);
  } finally {
    db.close();
  }
};

const raw = (home: string, sql: string): void => {
  const db = new DatabaseSync(join(home, "cafe.db"));
  try { db.exec(sql); } finally { db.close(); }
};

describe("schema ladder (#319 v14 §3.F)", () => {
  it("records the version on a new home and skips every step on the next open", () => {
    const home = tempDir(cleanup, "cafe-ladder-");
    new Store(home).close();
    const db = new DatabaseSync(join(home, "cafe.db"));
    expect((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(SCHEMA_VERSION);
    db.close();

    // A step that ran would recreate this index; at the top version nothing runs.
    raw(home, "DROP INDEX threads_created_id");
    new Store(home).close();
    expect(indexExists(home, "threads_created_id")).toBe(false);
  });

  it("upgrades a home below the version through its idempotent steps", () => {
    const home = tempDir(cleanup, "cafe-ladder-old-");
    new Store(home).close();
    raw(home, "DROP INDEX threads_created_id; PRAGMA user_version = 0");
    new Store(home).close();
    expect(indexExists(home, "threads_created_id")).toBe(true);
  });

  it("refuses a database written by a newer cafe", () => {
    const home = tempDir(cleanup, "cafe-ladder-new-");
    new Store(home).close();
    raw(home, `PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
    expect(() => new Store(home)).toThrow(/newer than this cafe/);
  });

  it("folds the pull cursor into the reached position at version 2 (review #16)", () => {
    const home = tempDir(cleanup, "cafe-ladder-v2-");
    new Store(home).close();
    raw(home, `
      CREATE TABLE replication_cursor (thread_id TEXT NOT NULL, origin_host TEXT NOT NULL, seq INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (thread_id, origin_host)) WITHOUT ROWID;
      INSERT INTO origin_seq_max(thread_id, origin_host, max_seq, applied) VALUES ('t', 'held', 5, 3);
      INSERT INTO replication_cursor VALUES ('t', 'held', 4, 1), ('t', 'skipped', 7, 1);
      INSERT INTO kv(key, value) VALUES ('teamRosterCas', '{}');
      PRAGMA user_version = 1;
    `);
    const store = new Store(home);
    try {
      expect(store.replication.reachedOf("t").sort((a, b) => a.originHost.localeCompare(b.originHost))).toEqual([
        { originHost: "held", seq: 5 }, { originHost: "skipped", seq: 7 },
      ]);
      expect(store.replication.position("t", "held")).toBe(4);
      expect(store.replication.lag()).toEqual([{ threadId: "t", originHost: "held", behind: 1 }]);
      expect(store.getKv("teamRosterCas")).toBeUndefined();
    } finally {
      store.close();
    }
    const db = new DatabaseSync(join(home, "cafe.db"));
    expect(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'replication_cursor'").get()).toBeUndefined();
    db.close();
  });

  it("writes a position only when it moves", () => {
    const home = tempDir(cleanup, "cafe-ladder-advance-");
    const store = new Store(home);
    try {
      store.replication.advance("t", "o", 3);
      const changes = () => (store as unknown as { db: DatabaseSync }).db.prepare("SELECT total_changes() AS n").get() as { n: number };
      const before = changes().n;
      store.replication.advance("t", "o", 2);
      store.replication.advance("t", "o", 3);
      expect(changes().n).toBe(before);
      store.replication.advance("t", "o", 4);
      expect(store.replication.position("t", "o")).toBe(4);
    } finally {
      store.close();
    }
  });
});
