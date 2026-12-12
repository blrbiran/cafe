import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import type { ThreadEnvelope, ThreadMeta } from "@cafe/protocol";
import { OPEN_SCHEMA_VERSION, SCHEMA_VERSION, Store } from "../packages/daemon/src/store.ts";
import { startDaemon, tempDir } from "./helpers.ts";
import { openStore, originsOf } from "./harness/store.ts";
import { toSchemaV5 } from "./harness/old-schema.ts";

/**
 * #319 v16 §3.7, stage 2 step 1: schema v6. `log_received` and `thread_repairs` exist, closed epochs
 * have `log_epochs.hi`, `origin_seq_max` and its half of the insert trigger are gone, the protocol-4
 * kv keys go; only the leased Store migrates; the tombstone snapshot and a Root's backfill re-run read
 * `events` (N43, N45's migration part).
 */
const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

const EPOCH = { size: 1000, margin: 10 };
const ev = (threadId: string, origin: string, seq: number, type = "order.replied"): ThreadEnvelope => ({
  eventId: `${threadId}-${origin}-${seq}`, threadId, orderId: `${threadId}-o`, host: origin, at: seq, originHost: origin, originSeq: seq,
  event: type === "order.created"
    ? { type, order: { orderId: `${threadId}-o`, threadId, kind: "order", from: { id: "cli:1", address: `cli@${origin}`, host: origin }, body: "q", createdAt: 1, chain: [], depth: 0, history: [], turn: 1 } }
    : { type, agentId: "w", text: `${seq}`, final: false },
} as unknown as ThreadEnvelope);
const meta = (store: Store, threadId: string): ThreadMeta => ({
  threadId, orderId: `${threadId}-o`, kind: "order", channel: "default", from: { id: "cli:1", address: "cli@c", host: "c" }, targets: [], mode: "unicast",
  status: "done", summary: "q", summaryTurn: 1, createdAt: 1, file: store.threadFile(threadId, 1), turns: 1, replies: [], declines: [],
} as unknown as ThreadMeta);

const query = <T>(home: string, sql: string): T[] => {
  const db = new DatabaseSync(join(home, "cafe.db"));
  try {
    return db.prepare(sql).all() as T[];
  } finally {
    db.close();
  }
};
const version = (home: string) => query<{ user_version: number }>(home, "PRAGMA user_version")[0]!.user_version;
const tables = (home: string) => query<{ name: string }>(home, "SELECT name FROM sqlite_master WHERE type = 'table'").map((t) => t.name);
const trigger = (home: string) => query<{ sql: string }>(home, "SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'events_totals_ai'")[0]?.sql;
const his = (home: string) => query<{ n: number; hi: number | null }>(home, "SELECT n, hi FROM log_epochs ORDER BY n");

/**
 * A v5 home whose log ran four times: 3, 2, 1 and 0 rows (epochs 1–4 at rowids 1000…, 2000…, 3000…),
 * with the protocol-4 kv keys set. The newest row of epoch 2 is deleted, so its `hi` is the surviving
 * maximum (all a migration can know).
 */
function v5Home(): string {
  const home = tempDir(cleanups, "cafe-v6-");
  let seq = 0;
  for (const rows of [3, 2, 1, 0]) {
    const store = openStore(home, { epoch: EPOCH, host: "root" });
    const file = store.threadFile("T", 1);
    if (!store.threads.exists("T")) store.putThread(meta(store, "T"));
    for (let i = 0; i < rows; i++) store.appendEvent(file, ev("T", "c", ++seq, seq === 1 ? "order.created" : "order.replied"));
    store.close();
  }
  const db = new DatabaseSync(join(home, "cafe.db"));
  db.exec("DELETE FROM events WHERE rowid = 2001");
  db.close();
  toSchemaV5(home, `INSERT INTO kv(key, value) VALUES ('replicationDirty', '["T"]'), ('backfill', '["T"]');`);
  return home;
}

describe("schema v6 (#319 v16 §3.7)", () => {
  it("migrates a v5 home: new tables, hi for every closed epoch, no origin_seq_max, no protocol-4 kv keys", () => {
    const home = v5Home();
    expect(version(home)).toBe(5);
    expect(tables(home)).toContain("origin_seq_max");
    expect(trigger(home)).toMatch(/origin_seq_max/);
    const store = new Store(home, { migrate: true, host: "root", epoch: EPOCH });
    cleanups.push(() => store.close());
    expect(version(home)).toBe(OPEN_SCHEMA_VERSION);
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(6);
    expect(tables(home)).toEqual(expect.arrayContaining(["log_received", "thread_repairs", "log_epochs"]));
    expect(tables(home)).not.toContain("origin_seq_max");
    // #319 v17 §3.C (schema v8): the per-event totals trigger is gone entirely.
    expect(trigger(home)).toBeUndefined();
    expect(tables(home)).not.toContain("events_totals");
    expect(query<{ name: string; pk: number; notnull: number }>(home, "PRAGMA table_info(log_received)").map((c) => [c.name, c.pk, c.notnull])).toEqual([
      ["peer", 1, 1], ["log_id", 2, 1], ["mode", 3, 1], ["epoch_n", 0, 0], ["epoch_run", 0, 0], ["pos", 0, 1], ["prior_cursor", 0, 0], ["own_origin", 0, 1],
    ]);
    expect(query<{ name: string; pk: number }>(home, "PRAGMA table_info(thread_repairs)").map((c) => [c.name, c.pk])).toEqual([
      ["thread_id", 1], ["peer", 2], ["mode", 3], ["started_at", 0],
    ]);
    // Closed epochs (below the newest, 4) get their highest surviving rowid; the newest and pre-v5 n = 0 stay NULL.
    expect(his(home)).toEqual([{ n: 1, hi: 1002 }, { n: 2, hi: 2000 }, { n: 3, hi: 3000 }, { n: 4, hi: null }]);
    expect(store.epochHi(1)).toBe(1002);
    expect(store.epochHi(4)).toBeUndefined();
    expect(store.getKv("replicationDirty")).toBeUndefined();
    expect(store.getKv("backfill")).toBeUndefined();

    // The v5 trigger was dropped with the table (schema v8); an append still reaches `events`.
    store.armLog();
    store.ensureLogOpen();
    store.appendEvent(store.threadFile("T", 1), ev("T", "c", 7));
    expect(originsOf(store, "T")).toEqual([{ originHost: "c", maxSeq: 7 }]);
  });

  it("the hi backfill never lowers a recorded hi (rows deleted since it was recorded)", () => {
    const home = v5Home();
    const db = new DatabaseSync(join(home, "cafe.db"));
    db.exec("ALTER TABLE log_epochs ADD COLUMN hi INTEGER");
    db.exec("UPDATE log_epochs SET hi = 2001 WHERE n = 2");
    db.close();
    const store = new Store(home, { migrate: true, host: "root", epoch: EPOCH });
    cleanups.push(() => store.close());
    expect(his(home)).toEqual([{ n: 1, hi: 1002 }, { n: 2, hi: 2001 }, { n: 3, hi: 3000 }, { n: 4, hi: null }]);
  });

  // Project rule (Round 96): a startup migration is proven by starting a daemon on a home with the old data.
  it("a daemon started on a v5 home migrates it and keeps its Threads", async () => {
    const home = v5Home();
    const d = await startDaemon("root", { home });
    try {
      expect(version(home)).toBe(OPEN_SCHEMA_VERSION);
      expect(tables(home)).not.toContain("origin_seq_max");
      expect(d.daemon.store.threads.exists("T")).toBe(true);
      expect(d.daemon.store.getKv("replicationDirty")).toBeUndefined();
    } finally {
      await d.stop();
    }
  });

  it("only the leased Store migrates: a CLI's Store leaves a v5 home at 5 with its tables", () => {
    const home = v5Home();
    const cli = new Store(home, { migrate: false });
    expect(cli.threads.exists("T")).toBe(true);
    cli.close();
    expect(version(home)).toBe(5);
    expect(tables(home)).toContain("origin_seq_max");
    expect(tables(home)).not.toContain("log_received");
    expect(query(home, "SELECT key FROM kv WHERE key = 'replicationDirty'")).toHaveLength(1);
    // A non-leased Store opens a v6 home as it is.
    new Store(home, { migrate: true, epoch: EPOCH }).close();
    const again = new Store(home, { migrate: false });
    expect(again.threads.exists("T")).toBe(true);
    again.close();
    expect(version(home)).toBe(OPEN_SCHEMA_VERSION);
    expect(tables(home)).not.toContain("origin_seq_max");
  });

  it("re-opening is idempotent, and the step itself runs again without harm", () => {
    const home = v5Home();
    new Store(home, { migrate: true, epoch: EPOCH }).close();
    const before = his(home);
    new Store(home, { migrate: true, epoch: EPOCH }).close();
    expect(his(home)).toEqual(before);
    // A home put back to 5 by hand (tables kept) runs the step again: same result, no error.
    const db = new DatabaseSync(join(home, "cafe.db"));
    db.exec("PRAGMA user_version = 5");
    db.close();
    const store = new Store(home, { migrate: true, epoch: EPOCH });
    cleanups.push(() => store.close());
    expect(version(home)).toBe(OPEN_SCHEMA_VERSION);
    expect(his(home)).toEqual(before);
    expect(tables(home)).not.toContain("origin_seq_max");
  });

  it("N43: the tombstone snapshot reads events; the deletion takes the Thread's repair marks with it", () => {
    const home = tempDir(cleanups, "cafe-v6-tomb-");
    const store = openStore(home, { host: "root" });
    cleanups.push(() => store.close());
    store.putThread(meta(store, "T"));
    const file = store.threadFile("T", 1);
    store.appendEvent(file, ev("T", "c", 1, "order.created"));
    store.appendEvent(file, ev("T", "c", 2));
    store.appendEvent(file, ev("T", "d", 4));
    store.transaction(() => {
      store.threadRepairs.add("T", "root-peer", "fromRoot", 10);
      store.threadRepairs.add("U", "root-peer", "fromRoot", 10);
    });
    store.deleteThreads([store.threads.get("T")!]);
    expect(query(home, "SELECT origin_host AS o, max_seq AS n FROM deleted_threads ORDER BY o")).toEqual([{ o: "", n: 0 }, { o: "c", n: 2 }, { o: "d", n: 4 }]);
    expect(store.threadRepairs.all().map((r) => r.threadId)).toEqual(["U"]);
  });

  it("a Root's backfill re-run reads the origins from events", () => {
    const home = tempDir(cleanups, "cafe-v6-backfill-");
    const store = openStore(home, { host: "root" });
    cleanups.push(() => store.close());
    store.putThread(meta(store, "T"));
    const file = store.threadFile("T", 1);
    store.appendEvent(file, ev("T", "c", 1, "order.created"));
    store.appendEvent(file, ev("T", "root", 1));
    store.prepareThreadHosts(false);
    store.prepareThreadHosts(true);
    expect(query(home, "SELECT thread_id AS t, host AS h, since FROM thread_hosts")).toEqual([{ t: "T", h: "c", since: 0 }]);
  });
});

describe("schema v6 accessors (#319 v16 §3.7, §4.4, §4.5)", () => {
  it("log_received: one row per (peer, mode), the current log id's", () => {
    const home = tempDir(cleanups, "cafe-v6-received-");
    const store = openStore(home);
    cleanups.push(() => store.close());
    const row = { peer: "p", logId: "L1", mode: "fromRoot" as const, epochN: null, epochRun: null, pos: 0, priorCursor: null, ownOrigin: false };
    store.transaction(() => store.logReceived.put(row));
    store.transaction(() => store.logReceived.put({ ...row, mode: "fromChildPlain", pos: 5 }));
    store.transaction(() => store.logReceived.put({ ...row, epochN: 3, epochRun: "r", pos: 3000, priorCursor: "c", ownOrigin: true }));
    expect(store.logReceived.all()).toEqual([
      { ...row, mode: "fromChildPlain", pos: 5 },
      { ...row, epochN: 3, epochRun: "r", pos: 3000, priorCursor: "c", ownOrigin: true },
    ]);
    // A new log id for (p, fromRoot) replaces the old one's row; the other mode keeps its own.
    store.transaction(() => store.logReceived.put({ ...row, logId: "L2", pos: 7 }));
    expect(store.logReceived.all().map((r) => [r.logId, r.mode, r.pos])).toEqual([["L1", "fromChildPlain", 5], ["L2", "fromRoot", 7]]);
  });

  it("thread_repairs: insert once, delete one or a Thread's, list, expire by start time", () => {
    const home = tempDir(cleanups, "cafe-v6-repairs-");
    const store = openStore(home);
    cleanups.push(() => store.close());
    store.transaction(() => {
      expect(store.threadRepairs.add("T", "p", "fromRoot", 100)).toBe(true);
      expect(store.threadRepairs.add("T", "p", "fromRoot", 200)).toBe(false);
      store.threadRepairs.add("T", "q", "fromChildPlain", 300);
      store.threadRepairs.add("U", "p", "fromRoot", 400);
    });
    expect(store.threadRepairs.count()).toBe(3);
    expect(store.threadRepairs.all()).toEqual([
      { threadId: "T", peer: "p", mode: "fromRoot", startedAt: 100 },
      { threadId: "T", peer: "q", mode: "fromChildPlain", startedAt: 300 },
      { threadId: "U", peer: "p", mode: "fromRoot", startedAt: 400 },
    ]);
    expect(store.transaction(() => store.threadRepairs.remove("T", "q", "fromChildPlain"))).toBe(true);
    expect(store.transaction(() => store.threadRepairs.remove("T", "q", "fromChildPlain"))).toBe(false);
    expect(store.transaction(() => store.threadRepairs.expire(400))).toEqual([{ threadId: "T", peer: "p", mode: "fromRoot", startedAt: 100 }]);
    expect(store.threadRepairs.all().map((r) => r.threadId)).toEqual(["U"]);
    expect(store.transaction(() => store.threadRepairs.removeThread("U"))).toBe(1);
    expect(store.threadRepairs.count()).toBe(0);
  });

  it("log_epochs.hi: raised, never lowered", () => {
    const home = tempDir(cleanups, "cafe-v6-hi-");
    const store = openStore(home, { epoch: EPOCH });
    cleanups.push(() => store.close());
    expect(store.epochHi(1)).toBeUndefined();
    store.transaction(() => store.raiseEpochHi(1, 1005));
    store.transaction(() => store.raiseEpochHi(1, 1003));
    expect(store.epochHi(1)).toBe(1005);
    // An epoch with no row is not invented.
    store.transaction(() => store.raiseEpochHi(9, 9000));
    expect(store.epochHi(9)).toBeUndefined();
  });
});
