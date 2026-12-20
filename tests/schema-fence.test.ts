import { existsSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Order, RoutingDecision, ThreadMeta } from "@cafe/protocol";
import { tempDir, useCleanup } from "./helpers.ts";
import { runDaemon } from "../packages/daemon/src/index.ts";
import { OPEN_SCHEMA_VERSION, SCHEMA_VERSION, Store, TASK_STOP_SCHEMA } from "../packages/daemon/src/store.ts";

const COLLECTION = 13;
import { acquireWriterLease } from "../packages/daemon/src/writer-lease.ts";
import { openStore } from "./harness/store.ts";

/**
 * #332: a Home that commits a local-collection policy is raised to schema 13 in the same
 * transaction, so an older release (ceiling 12) refuses to open it. A Home that never commits one
 * stays at 12 and remains reversible.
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
const order: Order = { orderId: "o", threadId: "t", kind: "order", channel: "default", from, origin: "human", body: "q", chain: [], depth: 0, createdAt: 100, turn: 1, history: [] };
const policy = { version: "local-collection-v1" as const, graceMs: 40 };
const decision: RoutingDecision = { targets: ["a", "b"], mode: "multicast", reason: "two", router: "rules", candidates: [], fanout: 2 };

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

describe("local collection schema fence (#332)", () => {
  it("opens a fresh Home at the ladder target, not the readable ceiling", () => {
    expect(OPEN_SCHEMA_VERSION).toBe(12);
    expect(SCHEMA_VERSION).toBe(TASK_STOP_SCHEMA);
    expect(TASK_STOP_SCHEMA).toBe(14);
    const home = tempDir(cleanup, "cafe-fence-fresh-");
    openStore(home).close();
    expect(version(home)).toBe(OPEN_SCHEMA_VERSION);
  });

  it.each([
    ["order.created", { type: "order.created", order, decision, collectionPolicy: policy }],
    ["order.routed", { type: "order.routed", decision, collectionPolicy: policy }],
  ] as const)("raises %s that carries a policy", (prefix, event) => {
    const { home, file } = homeWithThread(`cafe-fence-${prefix}-`);
    const store = openStore(home);
    try {
      expect(version(home)).toBe(OPEN_SCHEMA_VERSION);
      store.appendEvent(file, { threadId: "t", orderId: "o", host: "h", eventId: `e-${prefix}`, at: 200, event: event as never });
    } finally {
      store.close();
    }
    expect(version(home)).toBe(COLLECTION);
    // The fenced Home still opens (the ladder has nothing above 12 to run).
    const again = openStore(home);
    try {
      expect(again.schemaStatus()).toMatchObject({ version: COLLECTION, target: OPEN_SCHEMA_VERSION, migrated: false });
    } finally {
      again.close();
    }
  });

  it("raises a replacement that commits a policy too", () => {
    const { home, file } = homeWithThread("cafe-fence-replaced-");
    const store = openStore(home);
    try {
      store.appendEvent(file, {
        threadId: "t", orderId: "o", host: "h", eventId: "e-replaced", at: 200,
        event: { type: "order.replaced", previousOrderId: "o0", order, decision, assignments: [], collectionPolicy: policy },
      });
    } finally {
      store.close();
    }
    expect(version(home)).toBe(COLLECTION);
  });

  it("does not raise a plain event or a malformed policy marker", () => {
    const { home, file } = homeWithThread("cafe-fence-bystander-");
    const store = openStore(home);
    try {
      store.appendEvent(file, { threadId: "t", orderId: "o", host: "h", eventId: "e-plain", at: 200, event: { type: "order.created", order, decision } });
      store.appendEvent(file, {
        threadId: "t", orderId: "o", host: "h", eventId: "e-bad", at: 210,
        event: { type: "order.created", order, decision, collectionPolicy: { version: "local-collection-v2", graceMs: 40 } } as never,
      });
      store.appendEvent(file, {
        threadId: "t", orderId: "o", host: "h", eventId: "e-negative", at: 220,
        event: { type: "order.created", order, decision, deadlineAt: 300, collectionPolicy: { version: "local-collection-v1", graceMs: -1 } },
      });
    } finally {
      store.close();
    }
    expect(version(home)).toBe(OPEN_SCHEMA_VERSION);
  });

  it("keeps 12 when the transaction rolls back, and raises once on retry", () => {
    const { home, file } = homeWithThread("cafe-fence-rollback-");
    const store = openStore(home);
    try {
      expect(() => store.transaction(() => {
        store.appendEvent(file, { threadId: "t", orderId: "o", host: "h", eventId: "e-rollback", at: 200, event: { type: "order.created", order, decision, collectionPolicy: policy } });
        throw new Error("abort after the policy row");
      })).toThrow(/abort/);
      expect(version(home)).toBe(OPEN_SCHEMA_VERSION);
      expect(store.readEvents(file)).toHaveLength(0);
      store.appendEvent(file, { threadId: "t", orderId: "o", host: "h", eventId: "e-commit", at: 300, event: { type: "order.created", order, decision, collectionPolicy: policy } });
    } finally {
      store.close();
    }
    expect(version(home)).toBe(COLLECTION);
  });

  it("refuses a schema above the ceiling with the unchanged message", () => {
    const home = tempDir(cleanup, "cafe-fence-above-");
    openStore(home).close();
    const db = new DatabaseSync(join(home, "cafe.db"));
    try { db.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`); } finally { db.close(); }
    expect(() => openStore(home)).toThrow(/newer than this cafe/);
  });

  it("lets a migrate:false Store read a fenced Home without running a step", () => {
    const { home } = homeWithThread("cafe-fence-shared-");
    const db = new DatabaseSync(join(home, "cafe.db"));
    try { db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`); } finally { db.close(); }
    const store = new Store(home, { migrate: false });
    try {
      expect(store.schemaStatus()).toMatchObject({ version: SCHEMA_VERSION, target: 4 });
    } finally {
      store.close();
    }
  });
});

describe("task stop schema fence (#410)", () => {
  const record = { threadId: "t", orderId: "o", requestedAt: 1, requestedBy: "cli:t", operationId: "op" };

  it("raises the floor with the first stop only, and keeps the first record", () => {
    const { home } = homeWithThread("cafe-fence-stop-");
    const store = openStore(home);
    try {
      expect(version(home)).toBe(OPEN_SCHEMA_VERSION);
      expect(store.recordTaskStop("t\u0000o", record)).toEqual(record);
      expect(store.recordTaskStop("t\u0000o", { ...record, operationId: "other" })).toEqual(record);
    } finally {
      store.close();
    }
    expect(version(home)).toBe(TASK_STOP_SCHEMA);
    const again = openStore(home);
    try { expect(again.taskStops()).toEqual({ "t\u0000o": record }); } finally { again.close(); }
  });

  it("opens and stops a task on a Home created before the stop table existed", () => {
    const { home } = homeWithThread("cafe-fence-stop-old-");
    const db = new DatabaseSync(join(home, "cafe.db"));
    try { db.exec("DROP TABLE IF EXISTS state_task_stops"); } finally { db.close(); }
    const store = openStore(home);
    try {
      expect(store.taskStops()).toEqual({});
      store.markTaskStopApplied("t\u0000o");
      expect(store.recordTaskStop("t\u0000o", record)).toEqual(record);
      expect(store.taskStops()).toEqual({ "t\u0000o": record });
    } finally {
      store.close();
    }
  });

  it("reads and writes withdrawals on a Home created before their tables existed", () => {
    const { home } = homeWithThread("cafe-fence-withdraw-old-");
    const db = new DatabaseSync(join(home, "cafe.db"));
    try { db.exec("DROP TABLE IF EXISTS state_withdrawn_orders; DROP TABLE IF EXISTS state_withdrawal_outbox; PRAGMA user_version = 12"); } finally { db.close(); }
    const store = openStore(home);
    try {
      expect(store.withdrawnOrders()).toEqual({});
      expect(store.withdrawalOutbox()).toEqual([]);
      store.withdrawalDelivered("T", "h");
      // An outbox row alone does not raise the writer floor: an ordinary delete keeps a downgrade possible.
      store.durably(() => store.queueWithdrawal({ threadId: "T", orderIds: ["o"], hosts: ["h"], queuedAt: 1 }));
      expect(store.withdrawalOutbox()).toEqual([{ threadId: "T", orderIds: ["o"], hosts: ["h"], queuedAt: 1 }]);
      expect(version(home)).toBe(12);
      store.recordWithdrawn([{ key: "h\u0000T\u0000o", record: { host: "h", at: 1 } }]);
      expect(store.withdrawnOrders()).toEqual({ "h\u0000T\u0000o": { host: "h", at: 1 } });
      store.withdrawalDelivered("T", "h");
      expect(store.withdrawalOutbox()).toEqual([]);
    } finally {
      store.close();
    }
    expect(version(home)).toBe(TASK_STOP_SCHEMA);
  });

  it("keeps the floor when the stop transaction rolls back", () => {
    const { home } = homeWithThread("cafe-fence-stop-rollback-");
    const store = openStore(home);
    try {
      // Fail right after the floor is raised, inside the stop's own transaction.
      const db = (store as unknown as { db: { exec(sql: string): void } }).db;
      const exec = db.exec.bind(db);
      db.exec = (sql: string) => { exec(sql); if (sql.startsWith("PRAGMA user_version")) throw new Error("abort after the floor"); };
      try {
        expect(() => store.recordTaskStop("t\u0000o", record)).toThrow(/abort after the floor/);
      } finally {
        db.exec = exec;
      }
      expect(store.taskStops()).toEqual({});
    } finally {
      store.close();
    }
    expect(version(home)).toBe(OPEN_SCHEMA_VERSION);
  });
});

// The synthetic candidate floor proves the writer gate itself; the real stop floor is above.
describe("exact-stop writer gate evidence (#399)", () => {
  it.each([false, true])("rejects the predecessor only after atomic promotion (existing collection: %s)", async (collection) => {
    const { home, file } = homeWithThread("cafe-stop-writer-");
    writeFileSync(join(home, "config.yml"), "host: h\nmode: root\ndiscovery: false\nsecurity:\n  mode: plaintext\n");
    const path = join(home, "cafe.db");
    const hint = "fixture:unfenced-stop";
    const intent = "fixture:fenced-stop";
    const pair = { threadId: "t", orderId: "o" };
    const floor = SCHEMA_VERSION + 1; // Synthetic candidate; current source is the predecessor.
    const prior = collection ? 13 : 12;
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
          collection: reader.prepare("SELECT event_id FROM events WHERE json_extract(json, '$.event.collectionPolicy.version') IS NOT NULL ORDER BY event_id").all().map((row) => row.event_id),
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
      if (collection) {
        store.ensureLogOpen();
        store.appendEvent(file, {
          threadId: "t", orderId: "o", host: "h", at: 100, eventId: "fixture-collection",
          event: { type: "order.created", order, decision, collectionPolicy: policy },
        });
      }
      store.durably(() => store.setKv(hint, pair));
    });
    expect(disk()).toMatchObject({ version: prior, hint: JSON.stringify(pair), intent: undefined, collection: collection ? ["fixture-collection"] : [] });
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
    expect(committed).toMatchObject({ version: floor, intent: JSON.stringify(pair), collection: collection ? ["fixture-collection"] : [] });
    await expect(runDaemon(opts).then(async (unexpected) => unexpected.stop())).rejects.toThrow(/newer than this cafe/);
    expect(() => new Store(home, { migrate: false }).close()).toThrow(/newer than this cafe/);
    expect(disk()).toEqual(committed);
    expect(existsSync(join(home, "daemon.lock"))).toBe(false);
    const release = acquireWriterLease(home);
    try { expect(release).toBeTypeOf("function"); } finally { release?.(); }
  });
});

// Round 164: `cafe daemon status` said "migrated from v0" on a brand-new Home.
describe("schema status of a new database", () => {
  it("does not call creating a database a migration, but still calls a pre-ladder v0 home one", () => {
    const fresh = tempDir(cleanup, "cafe-fresh-");
    const store = openStore(fresh);
    try {
      expect(store.schemaStatus()).toMatchObject({ version: OPEN_SCHEMA_VERSION, from: 0, migrated: false });
    } finally {
      store.close();
    }
    const old = tempDir(cleanup, "cafe-v0-");
    const db = new DatabaseSync(join(old, "cafe.db"));
    db.exec("CREATE TABLE legacy_marker (x INTEGER)");
    db.close();
    const upgraded = openStore(old);
    try {
      expect(upgraded.schemaStatus()).toMatchObject({ version: OPEN_SCHEMA_VERSION, from: 0, migrated: true });
    } finally {
      upgraded.close();
    }
  });
});

// Round 167 review: the daemon now creates missing state maps on every open. On an existing Home that
// creates the stop-era tables empty, without the writer floor; the first stop still raises it.
describe("a missing stop-era table created on open keeps its fence", () => {
  it("opens with an empty task_stops below the floor; the first stop raises it", () => {
    const home = tempDir(cleanup, "cafe-fence-open-");
    openStore(home).close();
    const raw = new Store(home, { migrate: false });
    (raw as unknown as { db: { exec(sql: string): void } }).db.exec("DROP TABLE IF EXISTS state_task_stops");
    raw.close();
    const store = openStore(home);
    try {
      expect(store.taskStops()).toEqual({});
      expect(version(home)).toBe(OPEN_SCHEMA_VERSION);
      store.recordTaskStop("t\0o", { threadId: "t", orderId: "o", requestedAt: 1, requestedBy: "me", operationId: "op" });
    } finally {
      store.close();
    }
    expect(version(home)).toBe(TASK_STOP_SCHEMA);
  });
});
