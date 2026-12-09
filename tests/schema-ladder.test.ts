import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Order, ThreadMeta } from "@cafe/protocol";
import { tempDir, useCleanup } from "./helpers.ts";
import { SCHEMA_VERSION, Store } from "../packages/daemon/src/store.ts";
import { openStore } from "./harness/store.ts";
import { toSchemaV5 } from "./harness/old-schema.ts";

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

const version = (home: string): number => {
  const db = new DatabaseSync(join(home, "cafe.db"));
  try {
    return (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
  } finally {
    db.close();
  }
};

/**
 * A home at version 3 with one closed Thread whose row predates `finalReplyAt` and `finalReport`: its
 * events hold a final reply and a report, its row neither (`appendEvent` writes no row). `sql` runs
 * before the version is set back.
 */
const oldHome = (prefix: string, sql = "", more?: (store: Store, meta: ThreadMeta) => void): string => {
  const home = tempDir(cleanup, prefix);
  const store = openStore(home);
  const from = { id: "cli:t", address: "cli@h", host: "h" };
  const file = store.threadFile("t", 100);
  const meta: ThreadMeta = {
    threadId: "t", orderId: "o", kind: "order", from, origin: "human", targets: [], status: "done", summary: "t", summaryTurn: 1,
    createdAt: 100, closedAt: 500, file, turns: 1, replies: [{ agentId: "agent:a", address: "a@h", text: "answer", at: 300 }], declines: [],
    reportedOrderId: "o",
  };
  const order: Order = { orderId: "o", threadId: "t", kind: "order", channel: "default", from, origin: "human", body: "t", chain: [], depth: 0, createdAt: 100, turn: 1, history: [] };
  const env = { threadId: "t", orderId: "o", host: "h" };
  store.putThread(meta);
  store.appendEvent(file, { ...env, eventId: "e1", at: 100, event: { type: "order.created", order } });
  store.appendEvent(file, { ...env, eventId: "e2", at: 300, event: { type: "order.replied", agentId: "agent:a", text: "answer", final: true } });
  store.appendEvent(file, { ...env, eventId: "e3", at: 400, event: { type: "order.reported", agentId: "agent:a", text: "the report" } });
  store.appendEvent(file, { ...env, eventId: "e4", at: 500, event: { type: "order.closed", status: "done" } });
  more?.(store, meta);
  store.close();
  raw(home, `${sql} PRAGMA user_version = 3;`);
  return home;
};

describe("schema ladder (#319 v14 §3.F)", () => {
  it("records the version on a new home and skips every step on the next open", () => {
    const home = tempDir(cleanup, "cafe-ladder-");
    openStore(home).close();
    const db = new DatabaseSync(join(home, "cafe.db"));
    expect((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(SCHEMA_VERSION);
    db.close();

    // A step that ran would recreate this index; at the top version nothing runs.
    raw(home, "DROP INDEX threads_created_id");
    openStore(home).close();
    expect(indexExists(home, "threads_created_id")).toBe(false);
  });

  it("upgrades a home below the version through its idempotent steps", () => {
    const home = tempDir(cleanup, "cafe-ladder-old-");
    openStore(home).close();
    raw(home, "DROP INDEX threads_created_id; PRAGMA user_version = 0");
    openStore(home).close();
    expect(indexExists(home, "threads_created_id")).toBe(true);
  });

  it("refuses a database written by a newer cafe", () => {
    const home = tempDir(cleanup, "cafe-ladder-new-");
    openStore(home).close();
    raw(home, `PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
    expect(() => openStore(home)).toThrow(/newer than this cafe/);
  });

  it("folds the pull cursor away at version 2 (review #16); version 6 then drops the positions table", () => {
    const home = tempDir(cleanup, "cafe-ladder-v2-");
    openStore(home).close();
    toSchemaV5(home, `
      CREATE TABLE replication_cursor (thread_id TEXT NOT NULL, origin_host TEXT NOT NULL, seq INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (thread_id, origin_host)) WITHOUT ROWID;
      INSERT INTO origin_seq_max(thread_id, origin_host, max_seq, applied) VALUES ('t', 'held', 5, 3);
      INSERT INTO replication_cursor VALUES ('t', 'held', 4, 1), ('t', 'skipped', 7, 1);
      INSERT INTO kv(key, value) VALUES ('teamRosterCas', '{}');
    `);
    raw(home, "PRAGMA user_version = 1");
    const store = openStore(home);
    try {
      expect(store.getKv("teamRosterCas")).toBeUndefined();
      // #319 v16 §3.7: no positions survive v6; nothing lags (stage 2 measures lag per link).
      expect(store.replication.reachedOf("t")).toEqual([]);
      expect(store.replication.lag()).toEqual([]);
    } finally {
      store.close();
    }
    const db = new DatabaseSync(join(home, "cafe.db"));
    expect(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'replication_cursor'").get()).toBeUndefined();
    expect(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'origin_seq_max'").get()).toBeUndefined();
    db.close();
  });

  it("repairs a version-3 home's rows that predate finalReplyAt/finalReport once, at version 4", () => {
    const home = oldHome("cafe-ladder-v4-");
    const store = openStore(home);
    try {
      expect(store.upgradeRepairs).toEqual({ finalReplyAt: 1, finalReport: 1, failed: 0 });
      expect(store.threads.get("t")).toMatchObject({ finalReplyAt: 300, finalReport: { orderId: "o", agentId: "agent:a", address: "a@h", text: "the report", at: 400 } });
      // Nothing appended: the step only writes the row.
      expect(store.readEvents(store.threads.get("t")!.file)).toHaveLength(4);
      // The row loses both fields again; a home at version 4 runs no step, so nothing refills them.
      const { finalReplyAt: _at, finalReport: _report, ...bare } = store.threads.get("t")!;
      store.putThread(bare);
    } finally {
      store.close();
    }
    expect(version(home)).toBe(SCHEMA_VERSION);
    const again = openStore(home);
    try {
      expect(again.upgradeRepairs).toEqual({ finalReplyAt: 0, finalReport: 0, failed: 0 });
      expect(again.threads.get("t")?.finalReplyAt).toBeUndefined();
      expect(again.threads.get("t")?.finalReport).toBeUndefined();
    } finally {
      again.close();
    }
  });

  it("skips a repair the Round 92 kv flag marks finished, and drops the flag", () => {
    const home = oldHome("cafe-ladder-v4-flag-", `INSERT INTO kv(key, value) VALUES ('startupRepairs', '{"finalReplyAt":true,"finalReport":true}');`);
    const store = openStore(home);
    try {
      expect(store.upgradeRepairs).toEqual({ finalReplyAt: 0, finalReport: 0, failed: 0 });
      expect(store.threads.get("t")?.finalReplyAt).toBeUndefined();
      expect(store.threads.get("t")?.finalReport).toBeUndefined();
      expect(store.getKv("startupRepairs")).toBeUndefined();
    } finally {
      store.close();
    }
    expect(version(home)).toBe(SCHEMA_VERSION);

    // A flag that marks only one repair finished: the other one still runs.
    const partial = oldHome("cafe-ladder-v4-partial-", `INSERT INTO kv(key, value) VALUES ('startupRepairs', '{"finalReplyAt":true}');`);
    const opened = openStore(partial);
    try {
      expect(opened.upgradeRepairs).toEqual({ finalReplyAt: 0, finalReport: 1, failed: 0 });
      expect(opened.getKv("startupRepairs")).toBeUndefined();
    } finally {
      opened.close();
    }
  });

  it("skips a row it cannot repair, repairs the rest and still reaches version 4", () => {
    // A second reported row whose `file` names no Thread: reading its journal throws (`not a journal path`).
    const home = oldHome("cafe-ladder-v4-skip-", "",
      (store, meta) => store.putThread({ ...meta, threadId: "bad", createdAt: 200, file: `${store.home}/sessions/` }));
    const logged: string[] = [];
    const store = openStore(home);
    try {
      store.logMessage = (message) => logged.push(message);
      // Both repairs hit the bad row; it is counted and logged once.
      expect(store.upgradeRepairs).toEqual({ finalReplyAt: 1, finalReport: 1, failed: 1 });
      expect(logged.filter((m) => m.includes("skipped repairing Thread bad"))).toHaveLength(1);
      expect(store.threads.get("t")).toMatchObject({ finalReplyAt: 300, finalReport: { text: "the report" } });
      expect(store.threads.get("bad")?.finalReport).toBeUndefined();
    } finally {
      store.close();
    }
    expect(version(home)).toBe(SCHEMA_VERSION);
  });

  it("fails the open and keeps version 3 when a repair's statement fails", () => {
    // The row write fails inside SQLite, as a full disk or an I/O error would.
    const home = oldHome("cafe-ladder-v4-fail-", `
      INSERT INTO kv(key, value) VALUES ('startupRepairs', '{"finalReplyAt":true}');
      CREATE TRIGGER fail_repair BEFORE UPDATE ON threads BEGIN SELECT RAISE(ABORT, 'simulated write failure'); END;
    `);
    expect(() => openStore(home)).toThrow(/simulated write failure/);
    expect(version(home)).toBe(3);
    // Rolled back whole: the flag is still there and no row was repaired.
    const db = new DatabaseSync(join(home, "cafe.db"));
    try {
      expect(db.prepare("SELECT value FROM kv WHERE key = 'startupRepairs'").get()).toEqual({ value: '{"finalReplyAt":true}' });
      const row = db.prepare("SELECT meta FROM threads WHERE thread_id = 't'").get() as { meta: string };
      expect(JSON.parse(row.meta).finalReport).toBeUndefined();
    } finally {
      db.close();
    }
  });

  // v16 step 1 shim, removed in step 5: `advance` is remembered in memory (schema v6 has no table).
  it("writes a position only when it moves", () => {
    const home = tempDir(cleanup, "cafe-ladder-advance-");
    const store = openStore(home);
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
