import { existsSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { ThreadMeta } from "@cafe/protocol";
import { tempDir, useCleanup } from "./helpers.ts";
import { runDaemon } from "../packages/daemon/src/index.ts";
import { SCHEMA_VERSION, Store } from "../packages/daemon/src/store.ts";
import { acquireWriterLease } from "../packages/daemon/src/writer-lease.ts";
import { openStore } from "./harness/store.ts";

/**
 * Round 170: the schema only moves forward. The daemon brings every Home to SCHEMA_VERSION on open
 * (13 and 14 were lazy fences and are no-op steps now); a database above it is refused.
 */
const cleanup = useCleanup();

const version = (home: string): number => {
  const db = new DatabaseSync(join(home, "cafe.db"));
  try {
    return (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
  } finally {
    db.close();
  }
};

const from = { id: "cli:t", address: "cli@h", host: "h" };

function homeWithThread(prefix: string): { home: string; file: string } {
  const home = tempDir(cleanup, prefix);
  const store = openStore(home);
  const file = store.threadFile("t", 100);
  const meta: ThreadMeta = {
    threadId: "t", orderId: "o", kind: "order", from, origin: "human", targets: [], status: "routing", summary: "t", summaryTurn: 1,
    createdAt: 100, file, turns: 1, replies: [], declines: [],
  };
  store.putThread(meta);
  store.close();
  return { home, file };
}

const setVersion = (home: string, v: number) => {
  const db = new DatabaseSync(join(home, "cafe.db"));
  try { db.exec(`PRAGMA user_version = ${v}`); } finally { db.close(); }
};

describe("forward-only schema (Round 170)", () => {
  it("opens a fresh Home at SCHEMA_VERSION", () => {
    expect(SCHEMA_VERSION).toBe(14);
    const home = tempDir(cleanup, "cafe-schema-fresh-");
    openStore(home).close();
    expect(version(home)).toBe(SCHEMA_VERSION);
  });

  it.each([12, 13])("brings a Home at %i to SCHEMA_VERSION on the daemon's open and calls it migrated", (at) => {
    const { home } = homeWithThread(`cafe-schema-${at}-`);
    setVersion(home, at);
    const store = openStore(home);
    try {
      expect(store.schemaStatus()).toMatchObject({ version: SCHEMA_VERSION, from: at, migrated: true, target: SCHEMA_VERSION });
    } finally {
      store.close();
    }
  });

  it("leaves the version alone for a migrate:false Store past step 4", () => {
    const { home } = homeWithThread("cafe-schema-shared-");
    setVersion(home, 12);
    const store = new Store(home, { migrate: false });
    try {
      expect(store.schemaStatus()).toMatchObject({ version: 12, target: 4 });
    } finally {
      store.close();
    }
    expect(version(home)).toBe(12);
  });

  it("refuses a schema above the ceiling with the unchanged message", () => {
    const home = tempDir(cleanup, "cafe-schema-above-");
    openStore(home).close();
    setVersion(home, SCHEMA_VERSION + 1);
    expect(() => openStore(home)).toThrow(/newer than this cafe/);
  });
});

describe("stop-era state maps (#410/#401)", () => {
  const record = { threadId: "t", orderId: "o", requestedAt: 1, requestedBy: "cli:t", operationId: "op" };

  it("keeps the first stop record", () => {
    const { home } = homeWithThread("cafe-stop-first-");
    const store = openStore(home);
    try {
      expect(store.recordTaskStop("t\u0000o", record)).toEqual(record);
      expect(store.recordTaskStop("t\u0000o", { ...record, operationId: "other" })).toEqual(record);
    } finally {
      store.close();
    }
    const again = openStore(home);
    try { expect(again.taskStops()).toEqual({ "t\u0000o": record }); } finally { again.close(); }
  });

  it("stops a task through a Store that never created the stop table", () => {
    const { home } = homeWithThread("cafe-stop-old-");
    const db = new DatabaseSync(join(home, "cafe.db"));
    try { db.exec("DROP TABLE IF EXISTS state_task_stops"); } finally { db.close(); }
    const store = new Store(home, { migrate: false });
    try {
      expect(store.taskStops()).toEqual({});
      store.markTaskStopApplied("t\u0000o");
      expect(store.recordTaskStop("t\u0000o", record)).toEqual(record);
      expect(store.taskStops()).toEqual({ "t\u0000o": record });
    } finally {
      store.close();
    }
  });

  it("reads and writes withdrawals through a Store that never created their tables", () => {
    const { home } = homeWithThread("cafe-withdraw-old-");
    const db = new DatabaseSync(join(home, "cafe.db"));
    try { db.exec("DROP TABLE IF EXISTS state_withdrawn_orders; DROP TABLE IF EXISTS state_withdrawal_outbox"); } finally { db.close(); }
    const store = new Store(home, { migrate: false });
    try {
      expect(store.withdrawnOrders()).toEqual({});
      expect(store.withdrawalOutbox()).toEqual([]);
      store.withdrawalDelivered("T", "h");
      store.durably(() => store.queueWithdrawal({ threadId: "T", orderIds: ["o"], hosts: ["h"], queuedAt: 1 }));
      expect(store.withdrawalOutbox()).toEqual([{ threadId: "T", orderIds: ["o"], hosts: ["h"], queuedAt: 1 }]);
      store.recordWithdrawn([{ key: "h\u0000T\u0000o", record: { host: "h", at: 1 } }]);
      expect(store.withdrawnOrders()).toEqual({ "h\u0000T\u0000o": { host: "h", at: 1 } });
      store.withdrawalDelivered("T", "h");
      expect(store.withdrawalOutbox()).toEqual([]);
    } finally {
      store.close();
    }
  });

  it("creates a missing state map on the daemon's open", () => {
    const home = tempDir(cleanup, "cafe-state-open-");
    openStore(home).close();
    const raw = new Store(home, { migrate: false });
    (raw as unknown as { db: { exec(sql: string): void } }).db.exec("DROP TABLE IF EXISTS state_task_stops");
    raw.close();
    const store = openStore(home);
    try {
      expect(store.taskStops()).toEqual({});
      store.recordTaskStop("t\0o", { threadId: "t", orderId: "o", requestedAt: 1, requestedBy: "me", operationId: "op" });
      expect(Object.keys(store.taskStops())).toEqual(["t\0o"]);
    } finally {
      store.close();
    }
  });
});

// A synthetic candidate floor proves the writer gate itself (a database above SCHEMA_VERSION is refused).
describe("exact-stop writer gate evidence (#399)", () => {
  it("rejects the predecessor only after atomic promotion", async () => {
    const { home } = homeWithThread("cafe-stop-writer-");
    writeFileSync(join(home, "config.yml"), "host: h\nmode: root\ndiscovery: false\nsecurity:\n  mode: plaintext\n");
    const path = join(home, "cafe.db");
    const hint = "fixture:unfenced-stop";
    const intent = "fixture:fenced-stop";
    const pair = { threadId: "t", orderId: "o" };
    const floor = SCHEMA_VERSION + 1; // Synthetic candidate; current source is the predecessor.
    const prior = SCHEMA_VERSION;
    const opts = { home, bind: "127.0.0.1", port: 0, noSupervisor: true, log: () => {} };
    // Each call has a fresh committed read snapshot. No reads of the writer's uncommitted group.
    function disk() {
      const reader = new DatabaseSync(path, { readOnly: true });
      try {
        return {
          version: reader.prepare("PRAGMA user_version").get()?.user_version,
          hint: reader.prepare("SELECT value FROM kv WHERE key = ?").get(hint)?.value,
          intent: reader.prepare("SELECT value FROM kv WHERE key = ?").get(intent)?.value,
          events: reader.prepare("SELECT event_id, json FROM events ORDER BY event_id").all(),
        };
      } finally {
        reader.close();
      }
    }
    async function withWriter(fn: (store: Store) => void) {
      const active = await runDaemon(opts);
      try {
        expect(active.server.port).toBeGreaterThan(0);
        fn(active.daemon.store);
      } finally {
        await active.stop();
      }
    }
    function promote(store: Store, before: ReturnType<typeof disk>, abort = false) {
      const writer = (store as unknown as { db: DatabaseSync }).db;
      store.durably(() => {
        store.setKv(intent, pair);
        writer.exec(`PRAGMA user_version = ${floor}`);
        expect(writer.prepare("PRAGMA user_version").get()?.user_version).toBe(floor);
        expect(store.getKv(intent)).toEqual(pair);
        expect(disk()).toEqual(before);
        if (abort) throw new Error("abort candidate floor and intent together");
      });
    }

    await withWriter((store) => {
      store.durably(() => store.setKv(hint, pair));
    });
    expect(disk()).toMatchObject({ version: prior, hint: JSON.stringify(pair), intent: undefined });
    // Merely writing a marker does not exclude a predecessor. It can still open and run.
    await withWriter((store) => {
      const before = disk();
      expect(() => promote(store, before, true)).toThrow("abort candidate floor and intent together");
      expect(disk()).toEqual(before);
    });
    // Rollback preserved the earlier floor. Only the committed pair changes the next startup.
    await withWriter((store) => {
      promote(store, disk());
      expect(disk()).toMatchObject({ version: floor, intent: JSON.stringify(pair) });
    });
    const committed = disk();
    expect(committed).toMatchObject({ version: floor, intent: JSON.stringify(pair) });
    await expect(runDaemon(opts).then(async (unexpected) => unexpected.stop())).rejects.toThrow(/newer than this cafe/);
    expect(() => new Store(home, { migrate: false }).close()).toThrow(/newer than this cafe/);
    expect(disk()).toEqual(committed);
    expect(existsSync(join(home, "daemon.lock"))).toBe(false);
    const release = acquireWriterLease(home);
    try { expect(release).toBeTypeOf("function"); } finally { release?.(); }
  });
});

describe("schema status of a new database", () => {
  it("does not call creating a database a migration, but still calls a pre-ladder v0 home one", () => {
    const fresh = tempDir(cleanup, "cafe-fresh-");
    const store = openStore(fresh);
    try {
      expect(store.schemaStatus()).toMatchObject({ version: SCHEMA_VERSION, from: 0, migrated: false });
    } finally {
      store.close();
    }
    const old = tempDir(cleanup, "cafe-v0-");
    const db = new DatabaseSync(join(old, "cafe.db"));
    db.exec("CREATE TABLE legacy_marker (x INTEGER)");
    db.close();
    const upgraded = openStore(old);
    try {
      expect(upgraded.schemaStatus()).toMatchObject({ version: SCHEMA_VERSION, from: 0, migrated: true });
    } finally {
      upgraded.close();
    }
  });
});
