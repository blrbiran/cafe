import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import type { ThreadEnvelope } from "@cafe/protocol";
import { InvariantError, Store } from "../packages/daemon/src/store.ts";
import { tempDir } from "./helpers.ts";
import { openStore, originsOf } from "./harness/store.ts";
import { restartableRoot } from "./harness/pair.ts";
import { threadMeta } from "./harness/log.ts";

/**
 * #319 v16 §3.1, stage 1 of log shipping: the event log's rowids are monotonic across crashes and
 * runs. N1 (no rowid an earlier opening handed out is handed out again, even one lost with a WAL
 * tail), N2 (one insert helper, explicit rowids) and N24 (only the armed daemon Store opens the log,
 * on demand, and the edges of epochs and epoch numbers).
 */
const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

const created = (threadId: string, orderId = `${threadId}-o`): ThreadEnvelope => ({
  eventId: `${orderId}-created`, threadId, orderId, host: "h1", at: 1,
  event: { type: "order.created", order: { orderId, threadId, kind: "order", from: { id: "cli:1", address: "cli@h1", host: "h1" }, body: "q", createdAt: 1, chain: [], depth: 0, history: [], turn: 1 } },
} as unknown as ThreadEnvelope);
const replied = (threadId: string, i: number): ThreadEnvelope => ({
  eventId: `${threadId}-r${i}`, threadId, orderId: `${threadId}-o`, host: "h1", at: i + 1,
  event: { type: "order.replied", agentId: "a", text: `answer ${i}`, final: false },
} as unknown as ThreadEnvelope);

const rowids = (home: string): number[] => {
  const db = new DatabaseSync(join(home, "cafe.db"));
  try {
    return (db.prepare("SELECT rowid AS r FROM events ORDER BY rowid").all() as Array<{ r: number }>).map((row) => row.r);
  } finally {
    db.close();
  }
};
const epochs = (home: string): Array<{ n: number; run: string }> => {
  const db = new DatabaseSync(join(home, "cafe.db"));
  try {
    return db.prepare("SELECT n, run FROM log_epochs ORDER BY n").all() as Array<{ n: number; run: string }>;
  } finally {
    db.close();
  }
};
const EPOCH = 2 ** 32;

describe("log epochs (#319 v16 §3.1)", () => {
  it("N1: a reopened log never hands out a rowid an earlier opening may have handed out, across two power losses", () => {
    const home = tempDir(cleanups, "cafe-epoch-n1-");
    const lost: number[] = [];
    for (let crash = 1; crash <= 2; crash++) {
      const store = openStore(home);
      const file = store.threadFile(`t${crash}`, 1_700_000_000_000);
      // The epoch's FULL commit is durable: copy the database and its WAL right after it.
      const snapshot = tempDir(cleanups, "cafe-epoch-snap-");
      copyFileSync(join(home, "cafe.db"), join(snapshot, "cafe.db"));
      if (existsSync(join(home, "cafe.db-wal"))) copyFileSync(join(home, "cafe.db-wal"), join(snapshot, "cafe.db-wal"));
      store.appendEvent(file, created(`t${crash}`));
      for (let i = 1; i <= 3; i++) store.appendEvent(file, replied(`t${crash}`, i));
      lost.push(...rowids(home));
      store.close();
      // Power loss: the rows after the epoch commit are gone with the WAL tail.
      for (const f of ["cafe.db", "cafe.db-wal", "cafe.db-shm"]) rmSync(join(home, f), { force: true });
      copyFileSync(join(snapshot, "cafe.db"), join(home, "cafe.db"));
      if (existsSync(join(snapshot, "cafe.db-wal"))) copyFileSync(join(snapshot, "cafe.db-wal"), join(home, "cafe.db-wal"));
      expect(rowids(home)).toEqual([]);
    }
    const store = openStore(home);
    cleanups.push(() => store.close());
    const file = store.threadFile("after", 1_700_000_000_000);
    store.appendEvent(file, created("after"));
    const fresh = rowids(home);
    expect(fresh.length).toBeGreaterThan(0);
    expect(Math.min(...fresh)).toBeGreaterThan(Math.max(...lost));
    expect(epochs(home).map((e) => e.n)).toEqual([1, 2, 3]);
    expect(Math.min(...fresh)).toBe(3 * EPOCH);
  });

  it("N2: appendEvent and importJournal insert at the epoch's explicit rowids, through one statement", () => {
    const home = tempDir(cleanups, "cafe-epoch-n2-");
    const store = openStore(home);
    cleanups.push(() => store.close());
    store.appendEvent(store.threadFile("a", 1_700_000_000_000), created("a"));
    const legacy = join(home, "sessions", "legacy.jsonl");
    mkdirSync(join(home, "sessions"), { recursive: true });
    writeFileSync(legacy, `${JSON.stringify(created("legacy"))}\n`);
    expect(store.importJournal(legacy).imported).toBe(1);
    expect(rowids(home)).toEqual([EPOCH, EPOCH + 1]);
    const source = readFileSync(new URL("../packages/daemon/src/store.ts", import.meta.url), "utf8");
    expect(source.match(/INSERT INTO events\s*\(/g)).toHaveLength(1);
  });

  it("N24: a Store that is not armed cannot open the log or insert an event; it leaves log_epochs alone", () => {
    const home = tempDir(cleanups, "cafe-epoch-unarmed-");
    openStore(home).close();
    const before = epochs(home);
    // The Supervisor's and a Connector's own Store (no writer lease).
    const store = new Store(home, { migrate: false });
    cleanups.push(() => store.close());
    expect(() => store.armLog()).toThrow(InvariantError);
    expect(() => store.ensureLogOpen()).toThrow(/log_not_open|not armed/);
    expect(() => store.appendEvent(store.threadFile("x", 1_700_000_000_000), created("x"))).toThrow(/no log epoch open/);
    expect(epochs(home)).toEqual(before);
    // Armed but never opened: the insert helper refuses too (no silent write into an old epoch).
    const daemonLike = new Store(home, { migrate: true });
    cleanups.push(() => daemonLike.close());
    daemonLike.armLog();
    expect(() => daemonLike.appendEvent(daemonLike.threadFile("y", 1_700_000_000_000), created("y"))).toThrow(/no log epoch open/);
    expect(epochs(home)).toEqual(before);
  });

  it("N24: a daemon that starts and stops ten times without writing an event opens no epoch", async () => {
    const root = await restartableRoot();
    cleanups.push(() => void root.close());
    for (let i = 0; i < 9; i++) await root.restart();
    await root.stop();
    expect(epochs(root.home)).toEqual([]);
    await root.close();
  });

  it("N24: ensureLogOpen inside a transaction body throws, open or not", () => {
    const home = tempDir(cleanups, "cafe-epoch-body-");
    const store = new Store(home, { migrate: true });
    cleanups.push(() => store.close());
    store.armLog();
    expect(() => store.transaction(() => store.ensureLogOpen())).toThrow(/inside a transaction body/);
    store.ensureLogOpen();
    expect(() => store.transaction(() => store.ensureLogOpen())).toThrow(/inside a transaction body/);
    // A savepoint inside a group is a body too.
    expect(() => store.group(() => store.ensureLogOpen())).toThrow(/inside a transaction body/);
    store.commitGroup();
  });

  it("N24: an action run after the group commits may open the epoch; the caller does not open a second one", () => {
    const home = tempDir(cleanups, "cafe-epoch-after-");
    const store = new Store(home, { migrate: true });
    cleanups.push(() => store.close());
    store.armLog();
    const file = store.threadFile("t", 1_700_000_000_000);
    store.group(() => {
      store.setKv("x", 1);
      store.afterCommit(() => {
        store.ensureLogOpen();
        store.appendEvent(file, created("t"));
      });
    });
    // Between two units of the open group: commits it first, and the action has opened the epoch.
    store.ensureLogOpen();
    expect(epochs(home).map((e) => e.n)).toEqual([1]);
    store.appendEvent(file, replied("t", 1));
    expect(rowids(home)).toEqual([EPOCH, EPOCH + 1]);
  });

  it("N24: a failed epoch open puts the connection back to synchronous = NORMAL", () => {
    const home = tempDir(cleanups, "cafe-epoch-sync-");
    new Store(home, { migrate: true }).close();
    const db = new DatabaseSync(join(home, "cafe.db"));
    // A row already in epoch 7: opening epoch 1 must refuse (MAX(rowid) < base fails).
    db.prepare("INSERT INTO events(rowid, event_id, thread_id, order_id, seq, at, host, json) VALUES (?, 'x', 't', 'o', 1, 1, 'h', '{}')").run(7 * EPOCH);
    db.close();
    const store = new Store(home, { migrate: true });
    cleanups.push(() => store.close());
    store.armLog();
    expect(() => store.ensureLogOpen()).toThrow(/epoch's base/);
    expect(store.debugPragma("synchronous")).toBe(1);
  });

  it("N1/N24: a full epoch opens the next one before the next unit; the insert helper never writes past its epoch", () => {
    const home = tempDir(cleanups, "cafe-epoch-full-");
    const store = openStore(home, { epoch: { size: 100, margin: 10 } });
    cleanups.push(() => store.close());
    const file = store.threadFile("t", 1_700_000_000_000);
    store.appendEvent(file, created("t"));
    for (let i = 1; i < 95; i++) {
      store.ensureLogOpen();
      store.appendEvent(file, replied("t", i));
    }
    const all = rowids(home);
    // Epoch 1 holds [100, 191); the unit after rowid 190 starts epoch 2 at 200.
    expect(all.filter((r) => r < 200)).toHaveLength(91);
    expect(all.filter((r) => r >= 200)[0]).toBe(200);
    expect(epochs(home).map((e) => e.n)).toEqual([1, 2]);
    // Without ensureLogOpen, a unit that would write past the epoch is refused.
    const raw = openStore(tempDir(cleanups, "cafe-epoch-past-"), { epoch: { size: 100, margin: 10 } });
    cleanups.push(() => raw.close());
    const rawFile = raw.threadFile("t", 1_700_000_000_000);
    raw.appendEvent(rawFile, created("t"));
    for (let i = 1; i < 99; i++) raw.appendEvent(rawFile, replied("t", i));
    expect(() => raw.appendEvent(rawFile, replied("t", 99))).not.toThrow();
    expect(() => raw.appendEvent(rawFile, replied("t", 100))).toThrow(/past the open epoch/);
  });

  it("N24: epoch numbers near the limit renumber the log at start under a new id; at the limit while running, fail-stop", () => {
    const home = tempDir(cleanups, "cafe-epoch-exhaust-");
    // Limit 20, start reserve 16: a home whose newest epoch is 4 or more renumbers when armed.
    const opts = { epoch: { size: 1000, limit: 20, margin: 10 } };
    const first = openStore(home, opts);
    const file = first.threadFile("t", 1_700_000_000_000);
    first.appendEvent(file, created("t"));
    first.appendEvent(file, replied("t", 1));
    const logId = first.getKv<string>("logId");
    first.setKv("journalMirrorRowid", 1001);
    first.setKv("searchRowid", 1000);
    first.close();
    const db = new DatabaseSync(join(home, "cafe.db"));
    db.prepare("INSERT INTO log_epochs(n, run) VALUES (19, 'r')").run();
    db.prepare("INSERT INTO thread_hosts(thread_id, host, since) VALUES ('t', 'c', 1001)").run();
    db.close();
    const store = new Store(home, { migrate: true, ...opts });
    cleanups.push(() => store.close());
    store.armLog();
    // Rows from 1 in rowid order, one seed epoch row (⌊2 / 1000⌋ = 0), a new log id, watermarks moved.
    expect(rowids(home)).toEqual([1, 2]);
    expect(epochs(home).map((e) => e.n)).toEqual([0]);
    expect(store.getKv<string>("logId")).not.toBe(logId);
    // #319 v16 §3.7 (rev.8 I-6, M-7): the seed epoch has handed out every renumbered rowid; the old id is retired.
    expect(store.epochHi(0)).toBe(2);
    expect(store.getKv<string[]>("retiredLogIds")).toEqual([logId]);
    expect(store.getKv<number>("journalMirrorRowid")).toBe(2);
    expect(store.getKv<number>("searchRowid")).toBe(1);
    // rev.5 M-1: `since` is a rowid too; every receiver starts the new log id from 0.
    const check = new DatabaseSync(join(home, "cafe.db"));
    expect(check.prepare("SELECT since FROM thread_hosts").all()).toEqual([{ since: 0 }]);
    check.close();
    // The first epoch after the rebuild opens (n = n₀ + 1) and does not collide with the renumbered rows.
    store.ensureLogOpen();
    expect(epochs(home).map((e) => e.n)).toEqual([0, 1]);
    store.appendEvent(file, replied("t", 2));
    expect(rowids(home)).toEqual([1, 2, 1000]);
    expect(store.readEvents(file).map((e) => e.eventId)).toEqual(["t-o-created", "t-r1", "t-r2"]);
    expect(originsOf(store, "t")).toEqual([{ originHost: "h1", maxSeq: 3 }]);

    // While running, an epoch number at the limit is fatal: renumbering runs only at start.
    const hot = tempDir(cleanups, "cafe-epoch-hot-");
    const running = new Store(hot, { migrate: true, ...opts });
    cleanups.push(() => running.close());
    running.armLog();
    const raw = new DatabaseSync(join(hot, "cafe.db"));
    raw.prepare("INSERT INTO log_epochs(n, run) VALUES (19, 'r')").run();
    raw.close();
    const fatal: Error[] = [];
    running.onFatal = (e) => fatal.push(e);
    expect(() => running.ensureLogOpen()).toThrow(/past the limit/);
    expect(fatal.map((e) => (e as InvariantError).code)).toEqual(["epoch_exhausted"]);
    expect(running.debugPragma("synchronous")).toBe(1);
  });

  it("N24: every entry point that inserts events opens the log before its unit's first write (table-driven over the source)", () => {
    const daemon = readFileSync(new URL("../packages/daemon/src/daemon.ts", import.meta.url), "utf8");
    const store = readFileSync(new URL("../packages/daemon/src/store.ts", import.meta.url), "utf8");
    // [source, the call that inserts, the writes of the same unit that must come after the open]
    const sites: Array<[string, string, string, RegExp]> = [];
    for (const m of daemon.matchAll(/this\.writeRecordedEvent\(env, \{\}, witness\)/g)) sites.push(["daemon.ts", daemon, `writeRecordedEvent@${m.index}`, /this\.store\.(ownerDelivery\.put|group|transaction|durably)\(/g]);
    // Inside writeRecordedEvent: the replacement's own append and the event's unit.
    for (const m of daemon.matchAll(/this\.appendEvent\(file, env\)|this\.store\.group\(durable\)/g)) sites.push(["daemon.ts", daemon, `insert@${m.index}`, /this\.(appendEvent|store\.group)\(/g]);
    for (const m of store.matchAll(/this\.importPage\(/g)) sites.push(["store.ts", store, `importPage@${m.index}`, /this\.(transaction|group)\(/g]);
    expect(sites.length).toBeGreaterThanOrEqual(4);
    for (const [file, text, site, writes] of sites) {
      const at = Number(site.split("@")[1]);
      // The method the call is in starts at the previous blank-line-separated declaration.
      const start = text.lastIndexOf("\n  }\n", at);
      const body = text.slice(start, at);
      const open = body.lastIndexOf("ensureLogOpen()");
      expect(open, `${file} ${site}: no ensureLogOpen() before the insert`).toBeGreaterThanOrEqual(0);
      // The unit's first write follows the open: every listed write of the method for an entry point
      // whose unit spans the method, none between the open and the insert for one inside it.
      for (const w of body.matchAll(writes)) {
        if (site.startsWith("insert@")) expect(w.index!, `${file} ${site}: ${w[0]} between ensureLogOpen() and the insert`).toBeLessThan(open);
        else expect(w.index!, `${file} ${site}: ${w[0]} before ensureLogOpen()`).toBeGreaterThan(open);
      }
    }
  });
});

/** Replace the home's database with the snapshot (a power loss that kept only what the snapshot has). */
function powerLoss(home: string, snapshot: string): void {
  for (const f of ["cafe.db", "cafe.db-wal", "cafe.db-shm"]) rmSync(join(home, f), { force: true });
  copyFileSync(join(snapshot, "cafe.db"), join(home, "cafe.db"));
  if (existsSync(join(snapshot, "cafe.db-wal"))) copyFileSync(join(snapshot, "cafe.db-wal"), join(home, "cafe.db-wal"));
}
function snapshotOf(home: string): string {
  const snapshot = tempDir(cleanups, "cafe-epoch-hi-snap-");
  copyFileSync(join(home, "cafe.db"), join(snapshot, "cafe.db"));
  if (existsSync(join(home, "cafe.db-wal"))) copyFileSync(join(home, "cafe.db-wal"), join(snapshot, "cafe.db-wal"));
  return snapshot;
}

describe("each epoch's highest handed-out rowid (#319 v16 §4.4 rev.8 I-6, N45)", () => {
  it("a crash after the epoch opened: the next opening records the previous epoch's hi as the highest surviving rowid", () => {
    const home = tempDir(cleanups, "cafe-epoch-hi-crash-");
    const store = openStore(home);
    const file = store.threadFile("t", 1_700_000_000_000);
    store.appendEvent(file, created("t"));
    store.appendEvent(file, replied("t", 1));
    // Two rows survive; two more are lost with the WAL tail.
    const snapshot = snapshotOf(home);
    store.appendEvent(file, replied("t", 2));
    store.appendEvent(file, replied("t", 3));
    store.close();
    powerLoss(home, snapshot);
    const again = openStore(home);
    cleanups.push(() => again.close());
    expect(again.epochHi(1)).toBe(EPOCH + 1);
    expect(again.handedOutHi(1)).toBe(EPOCH + 1);
    // The open epoch's is in memory.
    expect(again.handedOutHi(2)).toBeUndefined();
    again.appendEvent(file, replied("t", 4));
    expect(again.handedOutHi(2)).toBe(2 * EPOCH);
  });

  it("a clean stop records the open epoch's hi; deleting the newest rows and crashing does not lower it", () => {
    const home = tempDir(cleanups, "cafe-epoch-hi-delete-");
    const store = openStore(home);
    store.appendEvent(store.threadFile("keep", 1), created("keep"));
    store.appendEvent(store.threadFile("gone", 1), created("gone"));
    store.close();
    const reader = new Store(home);
    expect(reader.epochHi(1)).toBe(EPOCH + 1);
    reader.close();
    const second = openStore(home);
    second.putThread(threadMeta(second, "gone", "h1"));
    second.appendEvent(second.threadFile("gone", 1), replied("gone", 1));
    second.appendEvent(second.threadFile("gone", 1), replied("gone", 2));
    second.deleteThreads([second.threads.get("gone")!]);
    // A crash after the deletion: no clean stop records anything more.
    const snapshot = snapshotOf(home);
    second.close();
    powerLoss(home, snapshot);
    const third = openStore(home);
    cleanups.push(() => third.close());
    expect(rowids(home).filter((r) => r >= 2 * EPOCH)).toEqual([]);
    expect(third.epochHi(2)).toBe(2 * EPOCH + 1);
    expect(third.epochHi(1)).toBe(EPOCH + 1);
  });

  it("an epoch switch while running records the full epoch's hi", () => {
    const home = tempDir(cleanups, "cafe-epoch-hi-switch-");
    const store = openStore(home, { epoch: { size: 100, margin: 10 } });
    cleanups.push(() => store.close());
    const file = store.threadFile("t", 1_700_000_000_000);
    store.appendEvent(file, created("t"));
    for (let i = 1; i < 95; i++) {
      store.ensureLogOpen();
      store.appendEvent(file, replied("t", i));
    }
    expect(store.epochHi(1)).toBe(190);
    expect(store.handedOutHi(2)).toBe(Math.max(...rowids(home)));
  });
});
