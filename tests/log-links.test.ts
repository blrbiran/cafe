import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import type { ThreadEnvelope, ThreadMeta } from "@cafe/protocol";
import type { Store } from "../packages/daemon/src/store.ts";
import { tempDir } from "./helpers.ts";
import { openStore } from "./harness/store.ts";

/**
 * #319 v16 §3.7: the rows log shipping keeps — `log_received`, `thread_repairs`, `log_epochs.hi` — and
 * what a deletion leaves of a Thread (N43).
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
describe("a deleted Thread and a re-run backfill (#319 v16 §3.3, §3.5)", () => {
  it("N43: the tombstone snapshot reads events; the deletion takes the Thread's repair marks with it", () => {
    const home = tempDir(cleanups, "cafe-links-tomb-");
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
    const home = tempDir(cleanups, "cafe-links-backfill-");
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

describe("log shipping rows (#319 v16 §3.7, §4.4, §4.5)", () => {
  it("log_received: one row per (peer, mode), the current log id's", () => {
    const home = tempDir(cleanups, "cafe-links-received-");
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
    const home = tempDir(cleanups, "cafe-links-repairs-");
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
    const home = tempDir(cleanups, "cafe-links-hi-");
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
