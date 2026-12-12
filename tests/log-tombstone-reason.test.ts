import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import type { ThreadEnvelope, ThreadMeta } from "@cafe/protocol";
import type { RecordOutcome } from "../packages/daemon/src/record-outcome.ts";
import { OPEN_SCHEMA_VERSION, type Store } from "../packages/daemon/src/store.ts";
import { customer, identity, startDaemon, tempDir, useCleanup } from "./helpers.ts";
import { openStore } from "./harness/store.ts";

/**
 * #319 v17 §3.A (schema v7): a deletion records its reason. A retention prune is a local space
 * decision and another Host's later activity may repair the history back (the v16 rules in
 * log-tombstone/log-orphan still hold). A person's delete is final: rows of the Orders that existed
 * then are refused however late they arrive, the tombstone outlives the retention horizon, and only
 * an Order created after the deletion rebuilds the Thread — with the new content alone.
 */
const cleanup = useCleanup();
const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

const HOME_HOST = "me";
const ev = (threadId: string, eventId: string, host: string, at: number, originSeq?: number, event?: unknown, orderId = `${threadId}-o`): ThreadEnvelope => ({
  eventId, threadId, orderId, host, at,
  ...(originSeq === undefined ? {} : { originHost: host, originSeq }),
  event: event ?? { type: "order.replied", agentId: "w", text: eventId, final: false },
} as unknown as ThreadEnvelope);
const creation = (threadId: string, host: string, at: number, orderId = `${threadId}-o`) => ev(threadId, `${orderId}-created-${at}`, host, at, undefined, {
  type: "order.created", order: { orderId, threadId, kind: "order", from: { id: "cli:1", address: `cli@${host}`, host }, body: "q", createdAt: at, chain: [], depth: 0, history: [], turn: 1 },
}, orderId);
const meta = (store: Store, threadId: string, host: string, orderId = `${threadId}-o`): ThreadMeta => ({
  threadId, orderId, kind: "order", channel: "default", from: { id: "cli:1", address: `cli@${host}`, host }, targets: [], mode: "unicast",
  status: "done", summary: "q", summaryTurn: 1, createdAt: 1, file: store.threadFile(threadId, 1), turns: 1, replies: [], declines: [],
} as unknown as ThreadMeta);

function tombstoneRows(home: string) {
  const db = new DatabaseSync(join(home, "cafe.db"));
  try {
    return db.prepare("SELECT thread_id AS t, origin_host AS o, reason, orders FROM deleted_threads ORDER BY t, o").all() as Array<{ t: string; o: string; reason: string; orders: string | null }>;
  } finally {
    db.close();
  }
}

/** T on this Host: a creation and two replies; `delete` runs the reason under test. */
function deletedStore(reason: "manual" | "retention"): { home: string; store: Store; deletedAt: number } {
  const home = tempDir(cleanups, "cafe-tomb-");
  const store = openStore(home, { host: HOME_HOST });
  cleanups.push(() => store.close());
  store.putThread(meta(store, "T", HOME_HOST));
  const file = store.threadFile("T", 1);
  store.appendEvent(file, creation("T", HOME_HOST, 1));
  store.appendEvent(file, ev("T", "mine-2", HOME_HOST, 2));
  store.deleteThreads([store.threads.get("T")!], reason);
  return { home, store, deletedAt: Date.now() };
}

describe("a deletion's reason (#319 v17 §3.A, schema v7)", () => {
  it("records the reason and, for a person's delete, the Orders that existed", () => {
    const manual = deletedStore("manual");
    expect(tombstoneRows(manual.home).find((r) => r.o === "")).toEqual({ t: "T", o: "", reason: "manual", orders: JSON.stringify(["T-o"]) });
    expect(manual.store.tombstoneReason("T")).toBe("manual");
    const retention = deletedStore("retention");
    expect(tombstoneRows(retention.home).find((r) => r.o === "")).toEqual({ t: "T", o: "", reason: "retention", orders: null });
    expect(retention.store.tombstoneReason("T")).toBe("retention");
  });

  it("a person's delete refuses a row of an Order that existed then however late it arrives", () => {
    const { store, deletedAt } = deletedStore("manual");
    // Written before the deletion, no position (a live row), and after it — all refused.
    expect(store.tombstoned(ev("T", "old", HOME_HOST, 1))).toBe(true);
    expect(store.tombstoned(ev("T", "late", "c", deletedAt + 10_000, 9))).toBe(true);
    // An Order created after the deletion builds a Thread of its own: that row is not refused.
    expect(store.tombstoned(ev("T", "new", "c", deletedAt + 20_000, 1, undefined, "T-o2"))).toBe(false);
  });

  it("a retention prune keeps repairing back: a later row of any Order is stored", () => {
    const { store, deletedAt } = deletedStore("retention");
    expect(store.tombstoned(ev("T", "late", "c", deletedAt + 10_000, 9))).toBe(false);
  });

  it("the retention sweep drops a retention tombstone and never a person's delete", () => {
    const manual = deletedStore("manual");
    expect(manual.store.pruneTombstones(Date.now() + 86_400_000)).toBe(0);
    expect(manual.store.tombstoneReason("T")).toBe("manual");
    const retention = deletedStore("retention");
    expect(retention.store.pruneTombstones(Date.now() + 86_400_000)).toBe(1);
    expect(retention.store.tombstoneAt("T")).toBeUndefined();
  });

  // Review CRITICAL (Round 103): a second delete of a rebuilt Thread used to overwrite the marker —
  // the original Orders left `events`, so they fell out of the set, and a retention prune even
  // downgraded `manual` to `retention`. The old Orders' history then came back.
  it("a second delete of a rebuilt Thread keeps it manual and keeps the Orders deleted before", () => {
    const { store, deletedAt } = deletedStore("manual");
    // A new Order rebuilds the Thread.
    store.putThread(meta(store, "T", HOME_HOST, "T-o2"));
    store.appendEvent(store.threadFile("T", 1), creation("T", HOME_HOST, deletedAt + 1000, "T-o2"));
    // A person deletes again — and later the retention sweep prunes the rebuilt Thread.
    store.deleteThreads([store.threads.get("T")!], "manual");
    expect(store.tombstoneReason("T")).toBe("manual");
    expect(store.tombstoned(ev("T", "late-first", "c", deletedAt + 5000, 1, undefined, "T-o"))).toBe(true);
    store.putThread(meta(store, "T", HOME_HOST, "T-o3"));
    store.appendEvent(store.threadFile("T", 1), creation("T", HOME_HOST, deletedAt + 2000, "T-o3"));
    store.deleteThreads([store.threads.get("T")!]); // the retention sweep
    expect(store.tombstoneReason("T")).toBe("manual");
    expect(store.tombstoned(ev("T", "late-first-2", "c", deletedAt + 6000, 1, undefined, "T-o"))).toBe(true);
    expect(store.tombstoned(ev("T", "late-second", "c", deletedAt + 6000, 2, undefined, "T-o2"))).toBe(true);
  });

  it("a person's delete is durable across a restart (the tombstone is read at arm time)", () => {
    const { home, store, deletedAt } = deletedStore("manual");
    const reopened = openStore(home, { host: HOME_HOST });
    cleanups.push(() => reopened.close());
    reopened.armLog();
    expect(reopened.tombstoneReason("T")).toBe("manual");
    expect(reopened.tombstoned(ev("T", "late", "c", deletedAt + 10_000, 9))).toBe(true);
    void store;
  });

  it("schema v6 → v7 adds the columns with 'retention' for rows that predate them", () => {
    const home = tempDir(cleanups, "cafe-schema7-");
    const store = openStore(home, { host: HOME_HOST });
    cleanups.push(() => store.close());
    store.putThread(meta(store, "T", HOME_HOST));
    store.appendEvent(store.threadFile("T", 1), creation("T", HOME_HOST, 1));
    store.deleteThreads([store.threads.get("T")!]);
    // Put the home back to 6 (the row written by v7 loses its columns to a rebuild of the table).
    const db = new DatabaseSync(join(home, "cafe.db"));
    try {
      db.exec("PRAGMA user_version = 6");
      db.exec("ALTER TABLE deleted_threads DROP COLUMN reason");
      db.exec("ALTER TABLE deleted_threads DROP COLUMN orders");
    } finally { db.close(); }
    store.close();
    const migrated = openStore(home, { host: HOME_HOST });
    cleanups.push(() => migrated.close());
    expect(tombstoneRows(home).find((r) => r.o === "")).toMatchObject({ reason: "retention", orders: null });
    expect(migrated.tombstoneReason("T")).toBe("retention");
    const version = new DatabaseSync(join(home, "cafe.db"));
    try { expect(version.prepare("PRAGMA user_version").get()).toEqual({ user_version: OPEN_SCHEMA_VERSION }); } finally { version.close(); }
  });

  it("a person's delete on the daemon refuses a late row of the deleted Order and rebuilds only on a new Order", async () => {
    const root = await startDaemon("root", { mode: "root" });
    cleanup.push(root.stop);
    const worker = await identity("tomb-worker");
    void worker;
    const c = await customer(root.addr);
    cleanup.push(() => c.close());
    const ref = await c.ask({ body: "unwanted", to: "tomb-worker" });
    // The Root deleted it by hand (the Web/CLI path), not the retention sweep.
    root.daemon.deleteThread(ref.threadId);
    expect(root.daemon.store.tombstoneReason(ref.threadId)).toBe("manual");
    const d = root.daemon as unknown as { applyReceived(env: ThreadEnvelope, opts: object, peer?: string): RecordOutcome };
    const late = ev(ref.threadId, "late-reply", "child", Date.now() + 60_000, 30, { type: "order.replied", agentId: "w", text: "late", final: false }, ref.orderId);
    expect(d.applyReceived(late, {}, "child")).toEqual({ kind: "rejected", code: "tombstoned" });
    expect(root.daemon.thread(ref.threadId)).toBeUndefined();
    // A new Order on the same Thread (created after the deletion) builds it with the new content only.
    const fresh = creation(ref.threadId, "child", Date.now() + 120_000, "new-order");
    expect(d.applyReceived(fresh, {}, "child")).toEqual(expect.objectContaining({ kind: "stored" }));
    expect(root.daemon.thread(ref.threadId)?.meta.orderId).toBe("new-order");
  }, 60_000);
});
