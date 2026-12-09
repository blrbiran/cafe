import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import type { ThreadEnvelope, ThreadMeta } from "@cafe/protocol";
import { Replication, type PageFetcher } from "../packages/daemon/src/replication.ts";
import type { RecordOutcome } from "../packages/daemon/src/record-outcome.ts";
import type { Store } from "../packages/daemon/src/store.ts";
import { barista, customer, identity, startDaemon, tempDir, untilClosed, useCleanup } from "./helpers.ts";
import { openStore } from "./harness/store.ts";

/**
 * #319 v16 §3.5 and §4.6, stage 1: tombstones record a deleted Thread's positions (N13); they refuse
 * only what the deletion covered, so a later follow-up rebuilds the Thread (N26); a rebuilt Thread
 * numbers this Host's events above the snapshot and is seeded so it does not lag forever, while a
 * remote origin's position comes only from what arrives (N30); pulls write no position for an absent
 * Thread, do not re-fetch what they judged (I-1) and do not move past a same-page orphan (I-2);
 * an unknown Thread's events older than the horizon are refused (N14, orphan_expired part).
 */
const cleanup = useCleanup();
const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

const HOME_HOST = "me";
const ev = (threadId: string, eventId: string, host: string, at: number, originSeq?: number, event?: unknown): ThreadEnvelope => ({
  eventId, threadId, orderId: `${threadId}-o`, host, at,
  ...(originSeq === undefined ? {} : { originHost: host, originSeq }),
  event: event ?? { type: "order.replied", agentId: "w", text: eventId, final: false },
} as unknown as ThreadEnvelope);
const creation = (threadId: string, host: string, at: number, originSeq?: number) => ev(threadId, `${threadId}-created-${at}`, host, at, originSeq, {
  type: "order.created", order: { orderId: `${threadId}-o`, threadId, kind: "order", from: { id: "cli:1", address: `cli@${host}`, host }, body: "q", createdAt: at, chain: [], depth: 0, history: [], turn: 1 },
});
const meta = (store: Store, threadId: string, host: string): ThreadMeta => ({
  threadId, orderId: `${threadId}-o`, kind: "order", channel: "default", from: { id: "cli:1", address: `cli@${host}`, host }, targets: [], mode: "unicast",
  status: "done", summary: "q", summaryTurn: 1, createdAt: 1, file: store.threadFile(threadId, 1), turns: 1, replies: [], declines: [],
} as unknown as ThreadMeta);

/** A daemon-like apply on a bare Store: held, tombstone, orphan, then append (the order `writeRecordedEvent` checks in). */
function applier(store: Store) {
  return (env: ThreadEnvelope): RecordOutcome => {
    if (store.replication.holds(env.eventId)) return { kind: "consumed" };
    if (store.tombstoned(env)) return { kind: "rejected", code: "tombstoned" };
    const creating = env.event.type === "order.created";
    if (!creating && !store.threads.exists(env.threadId)) return { kind: "rejected", code: "orphan" };
    if (creating && !store.threads.exists(env.threadId)) store.putThread(meta(store, env.threadId, env.host));
    store.appendEvent(store.threadFile(env.threadId, 1), structuredClone(env));
    return { kind: "stored" };
  };
}

function tombstones(home: string) {
  const db = new DatabaseSync(join(home, "cafe.db"));
  try {
    return db.prepare("SELECT thread_id AS t, origin_host AS o, max_seq AS n FROM deleted_threads ORDER BY t, o").all();
  } finally {
    db.close();
  }
}

function deletedStore(): { home: string; store: Store; deletedAt: number } {
  const home = tempDir(cleanups, "cafe-tomb-");
  const store = openStore(home, { host: HOME_HOST });
  cleanups.push(() => store.close());
  store.putThread(meta(store, "T", HOME_HOST));
  const file = store.threadFile("T", 1);
  store.appendEvent(file, creation("T", HOME_HOST, 1));
  store.appendEvent(file, ev("T", "mine-2", HOME_HOST, 2));
  store.appendEvent(file, ev("T", "mine-3", HOME_HOST, 3));
  store.appendEvent(file, ev("T", "theirs-1", "c", 4, 1));
  store.appendEvent(file, ev("T", "theirs-2", "c", 5, 2));
  store.threadHosts.enabled = true;
  store.deleteThreads([store.threads.get("T")!]);
  return { home, store, deletedAt: Date.now() };
}

describe("tombstones (#319 v16 §3.5)", () => {
  it("N13: a deletion snapshots each origin's position before the positions go, plus its time", () => {
    const { home, store } = deletedStore();
    expect(tombstones(home)).toEqual([{ t: "T", o: "", n: 0 }, { t: "T", o: "c", n: 2 }, { t: "T", o: HOME_HOST, n: 3 }]);
    expect(store.replication.originsOf("T")).toEqual([]);
    expect(store.threadHosts.hostsOf("T").size).toBe(0);
    // Pruned with the retention horizon.
    expect(store.pruneTombstones(Date.now() + 1)).toBe(1);
    expect(tombstones(home)).toEqual([]);
    expect(store.tombstoned(ev("T", "old", "c", 1, 1))).toBe(false);
  });

  it("N26: refuses only events the deletion covered; later ones are stored and rebuild the Thread", () => {
    const { store, deletedAt } = deletedStore();
    // Written by the deletion and within the snapshot: refused.
    expect(store.tombstoned(ev("T", "theirs-2", "c", 5, 2))).toBe(true);
    // Written by the deletion, no position, or an origin the snapshot does not name: refused.
    expect(store.tombstoned(ev("T", "nopos", "c", 5))).toBe(true);
    expect(store.tombstoned(ev("T", "other", "z", 5, 9))).toBe(true);
    // Above the snapshot: stored.
    expect(store.tombstoned(ev("T", "theirs-3", "c", 5, 3))).toBe(false);
    // Written after the deletion: stored whatever its position (an old-version child rebuilding from 1).
    expect(store.tombstoned(ev("T", "rebuilt-1", "c", deletedAt + 10, 1))).toBe(false);
  });

  it("N30: a rebuilt Thread numbers this Host's events above the snapshot and does not lag; remote origins are not seeded", () => {
    const { store, deletedAt } = deletedStore();
    store.putThread(meta(store, "T", HOME_HOST));
    const file = store.threadFile("T", 1);
    // A remote event arrives first: it seeds nothing for this Host's origin.
    store.appendEvent(file, ev("T", "c-rebuilt-3", "c", deletedAt + 1, 3));
    const origins = () => Object.fromEntries(store.replication.originsOf("T").map((o) => [o.originHost, o.maxSeq]));
    expect(origins()).toEqual({ c: 3 });
    // The remote origin's gap below 3 is real until a pull settles it.
    expect(store.replication.lag()).toEqual([{ threadId: "T", originHost: "c", behind: 3 }]);
    // This Host's first event after the rebuild is numbered from the snapshot (k = 3) and seeded.
    const mine = ev("T", "mine-again", HOME_HOST, deletedAt + 2);
    store.appendEvent(file, mine);
    expect(mine.originSeq).toBe(4);
    expect(store.replication.lag().filter((l) => l.originHost === HOME_HOST)).toEqual([]);
    expect(store.replication.position("T", HOME_HOST)).toBe(4);
  });

  it("N30 (rev.5): an old-version child rebuilt from 1 after the Root deleted T; lost pushes are pulled and the Root ends with every row", async () => {
    const { store, deletedAt } = deletedStore();
    const apply = applier(store);
    // The child (no floor) deleted and rebuilt T: new events c:1..c:4, written after the deletion.
    const child = [creation("T", "c", deletedAt + 1, 1), ev("T", "n2", "c", deletedAt + 2, 2), ev("T", "n3", "c", deletedAt + 3, 3), ev("T", "n4", "c", deletedAt + 4, 4)];
    // Pushes: the creation and n4 arrive, n2 and n3 are lost.
    expect(apply(child[0]!)).toEqual({ kind: "stored" });
    expect(apply(child[3]!)).toEqual({ kind: "stored" });
    expect(store.replication.lag()).toEqual([{ threadId: "T", originHost: "c", behind: 3 }]);
    const fetch: PageFetcher = async ({ seq }) => ({ events: child.filter((e) => e.originSeq! > seq), done: true, origins: [{ originHost: "c", maxSeq: 4 }] });
    const replication = new Replication({ store, fetch, apply, log: () => {} });
    await replication.pullThreads([{ threadId: "T", origins: [{ originHost: "c", maxSeq: 4 }] }], fetch, HOME_HOST);
    expect(store.replication.holds("n2") && store.replication.holds("n3")).toBe(true);
    expect(store.replication.lag()).toEqual([]);
  });

  it("N30/I-1: a pull of an absent Thread writes no position, never re-asks the first page, and does not re-fetch in the same run", async () => {
    const { store } = deletedStore();
    const apply = applier(store);
    // 600 events of the child's own origin, all from before the deletion: every one is tombstoned.
    const history = Array.from({ length: 600 }, (_, i) => ev("T", `h${i + 1}`, "c", 1, i + 1));
    const asked: number[] = [];
    const fetch: PageFetcher = async ({ seq, limit }) => {
      asked.push(seq);
      if (asked.length > 10) throw new Error("pull did not converge");
      const rest = history.filter((e) => e.originSeq! > seq);
      return { events: rest.slice(0, limit), done: rest.length <= limit, origins: [{ originHost: "c", maxSeq: 600 }] };
    };
    const replication = new Replication({ store, fetch, apply, log: () => {} });
    await replication.pullThreads([{ threadId: "T", origins: [{ originHost: "c", maxSeq: 600 }] }], fetch, HOME_HOST);
    expect(asked).toEqual([0, 500]);
    expect(store.replication.originsOf("T")).toEqual([]);
    expect(replication.absentReached("T")).toEqual(new Map([["c", 600]]));
    // The next comparison (the Root's `behind`) treats it as reached; a second pull starts past it.
    asked.length = 0;
    await replication.pullThreads([{ threadId: "T", origins: [{ originHost: "c", maxSeq: 600 }] }], fetch, HOME_HOST);
    expect(asked).toEqual([600]);
    // Once the Thread exists again, the entries go.
    store.putThread(meta(store, "T", "c"));
    await replication.pullThreads([{ threadId: "T", origins: [] }], fetch, HOME_HOST);
    expect(replication.absentReached("T").size).toBe(0);
  });

  it("N30/I-2: an orphan ordered before its creation in the same page is fetched again and lands", async () => {
    const home = tempDir(cleanups, "cafe-same-page-");
    const store = openStore(home, { host: HOME_HOST });
    cleanups.push(() => store.close());
    const apply = applier(store);
    // C created the Thread; D's reply carries an earlier time (clock skew) and sorts first.
    const created = creation("U", "c", 100, 1);
    const early = ev("U", "d-reply", "d", 50, 1);
    const later = ev("U", "d-reply-2", "d", 200, 2);
    const fetch: PageFetcher = async ({ originHost, seq }) => {
      const all = originHost === "c" ? [created] : [early, later];
      return { events: all.filter((e) => e.originSeq! > seq), done: true, origins: [{ originHost: "c", maxSeq: 1 }, { originHost: "d", maxSeq: 2 }] };
    };
    const replication = new Replication({ store, fetch, apply, log: () => {} });
    await replication.pullThreads([{ threadId: "U", origins: [{ originHost: "c", maxSeq: 1 }, { originHost: "d", maxSeq: 2 }] }], fetch, HOME_HOST);
    expect(store.replication.holds("d-reply")).toBe(true);
    expect(store.replication.holds("d-reply-2")).toBe(true);
    expect(store.replication.position("U", "d")).toBe(2);
    expect(store.replication.lag()).toEqual([]);
  });

  it("N30: a refused orphan or tombstoned event leaves no position row (daemon path); N14: an unknown Thread's old event is orphan_expired", async () => {
    const root = await startDaemon("root", { mode: "root", config: { retention: { days: 30 } } });
    cleanup.push(root.stop);
    const worker = await barista(root.addr, identity("tomb-worker"));
    cleanup.push(() => worker.client.close());
    const c = await customer(root.addr);
    cleanup.push(() => c.close());
    const ref = await c.ask({ body: "to be deleted", to: "tomb-worker" });
    await untilClosed(c, ref.threadId, ref.orderId);
    const d = root.daemon as unknown as { applyReceived(env: ThreadEnvelope, opts: object, peer?: string): RecordOutcome };
    const events = root.daemon.store.readEvents(root.daemon.thread(ref.threadId)!.meta.file);
    root.daemon.deleteThread(ref.threadId);
    // As after a restart (`seen` empty): a redelivery of the deleted history is refused and resurrects nothing.
    (root.daemon as unknown as { seen: Set<string> }).seen.clear();
    for (const env of events) expect(d.applyReceived(structuredClone(env), {}, "child")).toEqual({ kind: "rejected", code: "tombstoned" });
    expect(root.daemon.store.replication.originsOf(ref.threadId)).toEqual([]);
    expect(root.daemon.thread(ref.threadId)).toBeUndefined();
    // An unknown Thread: a recent orphan is refused as an orphan, an old one as expired; neither leaves a row.
    expect(d.applyReceived(ev("X", "x1", "child", Date.now(), 1), {}, "child")).toEqual({ kind: "rejected", code: "orphan" });
    expect(d.applyReceived(ev("X", "x2", "child", Date.now() - 40 * 24 * 3600_000, 2), {}, "child")).toEqual({ kind: "rejected", code: "orphan_expired" });
    expect(root.daemon.store.replication.originsOf("X")).toEqual([]);
    expect(root.daemon.replicationHealth().skipped).toMatchObject({ tombstoned: events.length, orphan: 1, orphan_expired: 1 });
  }, 60_000);
});
