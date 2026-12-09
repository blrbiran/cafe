import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import type { ThreadEnvelope, ThreadMeta } from "@cafe/protocol";
import { Store } from "../packages/daemon/src/store.ts";
import { tempDir } from "./helpers.ts";
import { openStore } from "./harness/store.ts";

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
  it("backfills thread_hosts on a v4 home from origins, assignment targets and parent Orders, skipping this Host; keeps the dirty set", () => {
    const home = v4Home();
    const store = new Store(home, { migrate: true, host: "root" });
    cleanups.push(() => store.close());
    expect(rows(home)).toEqual(["P:hid-p:0", "T1:c2:0", "T1:hid-c1:0", "T2:c3:0", "T2:hid-p:0"]);
    expect(store.getKv("threadHostsComplete")).toBe(true);
    expect(store.getKv("replicationDirty")).toEqual(["T1"]);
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
});
