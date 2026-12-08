import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import type { ThreadEnvelope } from "@cafe/protocol";
import { Store } from "../packages/daemon/src/store.ts";

// Round 96 (#319 v12 A4): small key-addressed tables are WITHOUT ROWID (one B-tree per write instead
// of the rowid table plus the key's automatic index). A home created before that is rebuilt once.
const TABLES = [
  "events_totals", "origin_seq_max", "thread_participants", "event_assignments", "order_assignments",
  "channel_stats", "search_indexed", "replication_cursor", "agent_sessions", "search_backfilled_threads",
];
const homes: string[] = [];
afterEach(() => { for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true }); });

const created = (threadId: string, n: number): ThreadEnvelope => ({
  eventId: `e-${threadId}-${n}`, threadId, orderId: `o-${threadId}`, host: "h", at: n,
  event: n === 1
    ? { type: "order.created", order: { threadId, orderId: `o-${threadId}`, kind: "order", turn: 1, createdAt: 1, from: { id: "cli:x", host: "h", address: "cli@h" }, body: "q", chain: [], depth: 0, history: [] } }
    : { type: "order.acked", agentId: "a" },
} as ThreadEnvelope);

const schemaOf = (home: string) => {
  const db = new DatabaseSync(join(home, "cafe.db"), { readOnly: true });
  try {
    return Object.fromEntries((db.prepare(`SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name IN (${TABLES.map(() => "?").join(",")})`).all(...TABLES) as Array<{ name: string; sql: string }>).map((r) => [r.name, r.sql]));
  } finally {
    db.close();
  }
};

it("creates the key-addressed tables WITHOUT ROWID", () => {
  const home = mkdtempSync(join(tmpdir(), "cafe-wr-"));
  homes.push(home);
  new Store(home).close();
  const schema = schemaOf(home);
  expect(Object.keys(schema).sort()).toEqual([...TABLES].sort());
  for (const sql of Object.values(schema)) expect(sql).toMatch(/WITHOUT ROWID$/);
});

it("rebuilds an older home's tables once, keeping rows, indexes and the totals triggers", () => {
  const home = mkdtempSync(join(tmpdir(), "cafe-wr-"));
  homes.push(home);
  const first = new Store(home);
  const file = first.threadFile("t1", 1_000);
  first.appendEvent(file, created("t1", 1));
  first.setKv("keep", { a: 1 });
  first.close();

  // Turn every table back into the rowid form an older version created.
  const raw = new DatabaseSync(join(home, "cafe.db"));
  raw.exec("PRAGMA legacy_alter_table = ON");
  for (const [name, sql] of Object.entries(schemaOf(home))) {
    const indexes = (raw.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL").all(name) as Array<{ sql: string }>).map((i) => i.sql);
    raw.exec(`${sql.replace(/\s*WITHOUT ROWID$/, "").replace(/^CREATE TABLE\s+"?\w+"?/, `CREATE TABLE ${name}__old`)}; INSERT INTO ${name}__old SELECT * FROM ${name}; DROP TABLE ${name}; ALTER TABLE ${name}__old RENAME TO ${name};`);
    for (const i of indexes) raw.exec(i);
  }
  raw.exec("INSERT INTO channel_stats(channel) VALUES (NULL)");
  raw.close();
  expect(Object.values(schemaOf(home)).some((sql) => /WITHOUT ROWID$/.test(sql))).toBe(false);

  const logs: string[] = [];
  const store = new Store(home);
  store.logMessage = (m) => logs.push(m);
  // A plain open (a Connector CLI) never rebuilds; the daemon does, under its writer lease.
  expect(Object.values(schemaOf(home)).some((sql) => /WITHOUT ROWID$/.test(sql))).toBe(false);
  store.rebuildWithoutRowid();
  try {
    for (const sql of Object.values(schemaOf(home))) expect(sql).toMatch(/WITHOUT ROWID$/);
    expect(store.getKv("keep")).toEqual({ a: 1 });
    expect(logs.some((m) => /channel_stats rebuilt WITHOUT ROWID .*1 with a NULL key dropped/.test(m))).toBe(true);
    // The triggers on `events` still keep the derived tables exact.
    store.appendEvent(file, created("t1", 2));
    expect(store.eventsMetrics()).toMatchObject({ events: 2, threads: 1 });
    expect(store.replication.originsOf("t1")).toEqual([{ originHost: "h", maxSeq: 2 }]);
    // Indexes of a rebuilt table are back.
    const db = (store as unknown as { db: DatabaseSync }).db;
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'thread_participants_agent'").get()).toBeDefined();
  } finally {
    store.close();
  }
  // A second open has nothing left to rebuild.
  const again = new Store(home);
  const second: string[] = [];
  again.logMessage = (m) => second.push(m);
  again.rebuildWithoutRowid();
  again.close();
  expect(second.filter((m) => /rebuilt WITHOUT ROWID/.test(m))).toEqual([]);
});
