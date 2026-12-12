import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import type { ThreadEnvelope, ThreadMeta } from "@cafe/protocol";
import { OPEN_SCHEMA_VERSION, Store } from "../packages/daemon/src/store.ts";
import { tempDir } from "./helpers.ts";
import { openStore } from "./harness/store.ts";
import { toSchemaV5 } from "./harness/old-schema.ts";

/**
 * #319 v16 §3.6, stage 1: schema v5. The `thread_hosts` backfill from a v4 home's three sources
 * (origins, assignment targets, the parent Order's Host; hostIds where bound; never this Host), the
 * `threadHostsComplete` flag a child drops and a Root re-earns (N35).
 */
const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

const env = (threadId: string, host: string, i: number, event: unknown, eventHostId?: string): ThreadEnvelope => ({
  // Another Host's events arrive with their origin position (this Host numbers only its own).
  eventId: `${threadId}-${i}`, threadId, orderId: `${threadId}-o`, host, at: i, event, originHost: eventHostId ?? host, originSeq: i,
  ...(eventHostId ? { eventHostId } : {}),
} as unknown as ThreadEnvelope);
const creation = (threadId: string, host: string, eventHostId?: string) => env(threadId, host, 1, {
  type: "order.created", order: { orderId: `${threadId}-o`, threadId, kind: "order", from: { id: "cli:1", address: `cli@${host}`, host }, body: "q", createdAt: 1, chain: [], depth: 0, history: [], turn: 1 },
}, eventHostId);
const meta = (threadId: string, host: string, parent?: { threadId: string; orderId: string }): ThreadMeta => ({
  threadId, orderId: `${threadId}-o`, kind: "order", channel: "default", from: { id: "cli:1", address: `cli@${host}`, host },
  targets: [], mode: "unicast", status: "done", summary: "q", summaryTurn: 1, createdAt: 1, file: "", turns: 1, replies: [], declines: [],
  ...(parent ? { parentThreadId: parent.threadId, parentOrderId: parent.orderId } : {}),
} as unknown as ThreadMeta);

/** A home with history, put back to schema 4 as the previous release left it. */
function v4Home(): string {
  const home = tempDir(cleanups, "cafe-v5-");
  const store = openStore(home, { host: "root" });
  const put = (m: ThreadMeta) => store.putThread({ ...m, file: store.threadFile(m.threadId, 1) });
  put(meta("T1", "c1"));
  store.appendEvent(store.threadFile("T1", 1), creation("T1", "c1"));
  store.appendEvent(store.threadFile("T1", 1), env("T1", "c1", 2, {
    type: "order.assigned", assignment: { assignmentId: "as-1", targetAgentId: "agent:w", targetHostId: "c2", deadlineAt: 10 },
  }));
  store.appendEvent(store.threadFile("T1", 1), env("T1", "root", 3, { type: "order.closed", status: "done" }));
  put(meta("P", "p-host"));
  store.appendEvent(store.threadFile("P", 1), creation("P", "p-host", "hid-p"));
  put(meta("T2", "c3", { threadId: "P", orderId: "P-o" }));
  store.appendEvent(store.threadFile("T2", 1), creation("T2", "c3"));
  store.setKv("replicationDirty", ["T1"]);
  store.close();
  // Back to 5 first (origin_seq_max and its trigger half, no v6 tables), then to 4.
  toSchemaV5(home);
  const raw = new DatabaseSync(join(home, "cafe.db"));
  // A v4 home never had epochs: its rowids are small.
  raw.exec(`UPDATE events SET rowid = rowid - 4294967295; DROP TABLE thread_hosts; DROP TABLE log_epochs; DELETE FROM kv WHERE key IN ('threadHostsComplete', 'logId'); PRAGMA user_version = 4;
    INSERT INTO host_identities(host_id, host, key_fingerprint, state, revision, record_json) VALUES ('hid-c1', 'c1', 'fp-c1', 'enrolled', 1, '{}');
    INSERT INTO host_identities(host_id, host, key_fingerprint, state, revision, record_json) VALUES ('hid-root', 'root', 'fp-root', 'enrolled', 1, '{}');`);
  raw.close();
  return home;
}

const rows = (home: string) => {
  const db = new DatabaseSync(join(home, "cafe.db"));
  try {
    return (db.prepare("SELECT thread_id || ':' || host || ':' || since AS r FROM thread_hosts ORDER BY thread_id, host").all() as Array<{ r: string }>).map((x) => x.r);
  } finally {
    db.close();
  }
};

describe("schema v5 (#319 v16 §3.6)", () => {
  it("backfills thread_hosts on a v4 home from origins, assignment targets and parent Orders, skipping this Host", () => {
    const home = v4Home();
    const store = new Store(home, { migrate: true, host: "root" });
    cleanups.push(() => store.close());
    expect(rows(home)).toEqual(["P:hid-p:0", "T1:c2:0", "T1:hid-c1:0", "T2:c3:0", "T2:hid-p:0"]);
    expect(store.getKv("threadHostsComplete")).toBe(true);
    // v5 kept the protocol-4 dirty set; v6, run in the same open, drops it (§3.7).
    expect(store.getKv("replicationDirty")).toBeUndefined();
    expect(store.getKv<string>("logId")).toMatch(/^[0-9a-f]{32}$/);
  });

  it("N35: a home that ran as a child is backfilled again before a Root's first write; a Root restarting twice backfills once", () => {
    const home = v4Home();
    const store = new Store(home, { migrate: true, host: "root" });
    cleanups.push(() => store.close());
    // Started as a child: the flag goes, and the child's events write no rows.
    store.prepareThreadHosts(false);
    expect(store.getKv("threadHostsComplete")).toBeUndefined();
    store.armLog();
    store.ensureLogOpen();
    store.putThread({ ...meta("CH", "c9"), file: store.threadFile("CH", 1) });
    store.appendEvent(store.threadFile("CH", 1), creation("CH", "c9"));
    expect(rows(home).filter((r) => r.startsWith("CH:"))).toEqual([]);
    // Started as a Root: the backfill runs again (before any write of the run) and covers them.
    store.prepareThreadHosts(true);
    expect(rows(home).filter((r) => r.startsWith("CH:"))).toEqual(["CH:c9:0"]);
    expect(store.getKv("threadHostsComplete")).toBe(true);
    // A second Root start with the flag set does not run it: a row removed by hand stays removed.
    const raw = new DatabaseSync(join(home, "cafe.db"));
    raw.exec("DELETE FROM thread_hosts WHERE thread_id = 'CH'");
    raw.close();
    store.prepareThreadHosts(true);
    expect(rows(home).filter((r) => r.startsWith("CH:"))).toEqual([]);
  });

  it("N32: a non-leased Store leaves a v4 home at 4; an old daemon's later events are covered when the daemon migrates", () => {
    const home = v4Home();
    // The CLI or a Connector opens it first: no migration, everything it uses still works.
    const cli = new Store(home, { migrate: false });
    cli.principals.put({ kind: "connector", credentialDigest: "d".repeat(64), principalId: "p-1" });
    cli.close();
    const version = () => {
      const db = new DatabaseSync(join(home, "cafe.db"));
      try {
        return (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
      } finally {
        db.close();
      }
    };
    expect(version()).toBe(4);
    // The old daemon (schema 4) keeps writing: a new Thread with another Host's events.
    const raw = new DatabaseSync(join(home, "cafe.db"));
    raw.prepare(`INSERT INTO events(event_id, thread_id, order_id, seq, at, host, json, origin_host, origin_seq, type)
      VALUES ('late-1', 'LATE', 'LATE-o', 1, 5, 'c7', '{}', 'c7', 1, 'order.replied')`).run();
    raw.close();
    const daemon = new Store(home, { migrate: true, host: "root" });
    cleanups.push(() => daemon.close());
    expect(version()).toBe(OPEN_SCHEMA_VERSION);
    expect(rows(home)).toContain("LATE:c7:0");
    expect(daemon.principals.get("connector", "d".repeat(64))).toBe("p-1");
  });

  it("N32: a new home opened first by the CLI gets every table of schema 4 and stays there", () => {
    const home = tempDir(cleanups, "cafe-v5-fresh-");
    const cli = new Store(home, { migrate: false });
    cli.principals.put({ kind: "connector", credentialDigest: "e".repeat(64), principalId: "p-2" });
    expect(cli.threads.count()).toBe(0);
    cli.close();
    const db = new DatabaseSync(join(home, "cafe.db"));
    try {
      expect((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(4);
      const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((t) => t.name);
      expect(tables).toEqual(expect.arrayContaining(["events", "threads", "kv", "caller_principals", "pending_events", "origin_seq_max"]));
      expect(tables).not.toContain("thread_hosts");
    } finally {
      db.close();
    }
    // A Store of an older release (schema 4) cannot open a migrated home; this one can (4 to 6).
    const daemon = new Store(home, { migrate: true, host: "root" });
    daemon.close();
    const reopened = new Store(home, { migrate: false });
    expect(reopened.principals.get("connector", "e".repeat(64))).toBe("p-2");
    reopened.close();
  });
});

