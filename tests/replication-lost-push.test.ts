import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { stringify } from "yaml";
import { describe, expect, it } from "vitest";
import type { ThreadEnvelope } from "@cafe/protocol";
import { FAST, barista, customer, identity, startDaemon, tempDir, untilClosed, useCleanup, waitFor } from "./helpers.ts";
import { enrollTestChild } from "./tls-helpers.ts";
import { Replication } from "../packages/daemon/src/replication.ts";
import { SCHEMA_VERSION } from "../packages/daemon/src/store.ts";
import { openStore } from "./harness/store.ts";
import { toSchemaV5 } from "./harness/old-schema.ts";

/**
 * Round 97 (#319 v13 D1–D3): a push lost on a link that stays up. The receiver cannot see a missing
 * *last* event — nothing after it reveals the gap — so the positions are compared once per retry tick
 * for the Threads that saw activity (a child's own writes, or the Root's hint of what it pushed). The
 * replication lag that never went idle used to cover this by accident, at a cost that grew with
 * history; these tests pin the deliberate mechanism.
 */
const cleanup = useCleanup();
const timing = { ...FAST, linkConnectTimeoutMs: 300, linkIdleMs: 60_000 };

type Notifier = { notifyBatched(method: string, item: string): void };
/** Drop the first pushed event of `type` on this link (protocol 4: an item of `thread/events`). */
function dropFirst(peer: Notifier, type: string): { dropped: () => boolean } {
  const push = peer.notifyBatched.bind(peer);
  let done = false;
  peer.notifyBatched = (method, item) => {
    const env = JSON.parse(item) as ThreadEnvelope;
    if (!done && method === "thread/events" && env?.event?.type === type) { done = true; return; }
    push(method, item);
  };
  return { dropped: () => done };
}

async function plaintextNetwork(t: typeof timing = timing) {
  const root = await startDaemon("root", { mode: "root", timing: t });
  cleanup.push(root.stop);
  const a = await startDaemon("pc1", { config: { root: root.addr }, timing: t });
  cleanup.push(a.stop);
  const b = await startDaemon("pc2", { config: { root: root.addr }, timing: t });
  cleanup.push(b.stop);
  await waitFor(() => a.daemon.rootOnline && b.daemon.rootOnline);
  const worker = await barista(b.addr, identity("worker"));
  cleanup.push(() => worker.client.close());
  await waitFor(() => a.daemon.registry.all().some((r) => r.name === "worker"));
  return { root, a, b };
}

describe("a push lost on a live link is recovered (#319 v13 D1)", () => {
  it("child → Root: the Root gets the owner's close it never received", async () => {
    const { root, a } = await plaintextNetwork();
    const lost = dropFirst((a.daemon as unknown as { uplink: Notifier }).uplink, "order.closed");
    const c = await customer(a.addr);
    cleanup.push(() => c.close());
    const res = await c.ask({ body: "lose the close", to: "worker" });
    await untilClosed(c, res.threadId, res.orderId);
    expect(lost.dropped()).toBe(true);
    await waitFor(() => root.daemon.thread(res.threadId)?.meta.status === "done", 8000);
  }, 30_000);

  it("Root → child: the target Host gets the close the Root relayed and lost", async () => {
    const { root, a, b } = await plaintextNetwork();
    const toB = (root.daemon as unknown as { children: Map<string, Notifier> }).children.get("pc2")!;
    const lost = dropFirst(toB, "order.closed");
    const c = await customer(a.addr);
    cleanup.push(() => c.close());
    const res = await c.ask({ body: "lose the relay", to: "worker" });
    await untilClosed(c, res.threadId, res.orderId);
    await waitFor(() => lost.dropped(), 3000);
    await waitFor(() => b.daemon.thread(res.threadId)?.meta.status === "done", 8000);
  }, 30_000);

  // Round 97: a reply that reaches the owner by a position pull (its push was lost or late) must feed
  // the owner's tracking, or the Order never closes — the stress flake that exposed `skipTrack: true`.
  it("closes the Order when the owner gets the answer by a pull, not a push", async () => {
    // Deadlines longer than a retry tick or two: the answer arrives by the next position exchange.
    const { root, a } = await plaintextNetwork({ ...timing, ackTimeoutMs: 10_000, heartbeatIntervalMs: 3_000 });
    const toA = (root.daemon as unknown as { children: Map<string, Notifier> }).children.get("pc1")!;
    const lost = dropFirst(toA, "order.replied");
    const c = await customer(a.addr);
    cleanup.push(() => c.close());
    const res = await c.ask({ body: "answer by pull", to: "worker" });
    await untilClosed(c, res.threadId, res.orderId, 10_000);
    expect(lost.dropped()).toBe(true);
    expect(a.daemon.thread(res.threadId)?.meta.status).toBe("done");
  }, 30_000);

  it("the Root hints each child, once per tick, which Threads it pushed to it", async () => {
    const { root, a, b } = await plaintextNetwork();
    const hinted: string[] = [];
    const internal = b.daemon as unknown as { replicationTouched: Set<string> };
    const add = internal.replicationTouched.add.bind(internal.replicationTouched);
    const c = await customer(a.addr);
    cleanup.push(() => c.close());
    const res = await c.ask({ body: "hint me", to: "worker" });
    await untilClosed(c, res.threadId, res.orderId);
    // After pc2's own writes were compared, only a hint can put the Thread back on its list.
    await waitFor(() => !internal.replicationTouched.has(res.threadId), 5000);
    internal.replicationTouched.add = (id: string) => { hinted.push(id); return add(id); };
    (root.daemon as unknown as { replicationHints: Map<string, Set<string>> }).replicationHints.set("pc2", new Set([res.threadId]));
    await waitFor(() => hinted.includes(res.threadId), 5000);
  }, 30_000);
});

describe("TLS: the Root pulls a child's events by its hostId (#319 v13 D2)", () => {
  it("recovers a lost child push without a reconnect", async () => {
    const rootHome = mkdtempSync(join(tmpdir(), "cafe-tls-lost-root-"));
    const childHome = mkdtempSync(join(tmpdir(), "cafe-tls-lost-child-"));
    cleanup.push(() => rmSync(rootHome, { recursive: true, force: true }), () => rmSync(childHome, { recursive: true, force: true }));
    const root = await startDaemon("tlsroot", { home: rootHome, mode: "root", timing, config: { security: { mode: "tls", tls: { port: 0 } } } });
    cleanup.push(root.stop);
    const enrolled = await enrollTestChild(root, root.daemon.hostId, childHome, "tlschild");
    const child = await startDaemon("tlschild", {
      timing: { ...timing, ackTimeoutMs: 10_000 },
      home: childHome,
      config: { root: `127.0.0.1:${root.server.tlsPort}`, security: { mode: "tls", tls: { port: 0, caFingerprint: enrolled.caFingerprint, rootHostId: enrolled.rootHostId } } },
    });
    cleanup.push(child.stop);
    await waitFor(() => child.daemon.rootOnline, 10_000);
    const b = await barista(root.addr, identity("tlsworker"));
    cleanup.push(() => b.client.close());
    const lost = dropFirst((child.daemon as unknown as { uplink: Notifier }).uplink, "order.closed");
    const c = await customer(child.addr);
    cleanup.push(() => c.close());
    const res = await c.ask({ body: "lose the close over TLS", to: "tlsworker" });
    await untilClosed(c, res.threadId, res.orderId);
    expect(lost.dropped()).toBe(true);
    await waitFor(() => root.daemon.thread(res.threadId)?.meta.status === "done", 8000);
    await waitFor(() => root.daemon.store.replication.lag().length === 0 && child.daemon.store.replication.lag().length === 0, 8000);
  }, 40_000);
});

describe("a pull applies only the serving Host's own origin when asked to (#319 v13 D3)", () => {
  it("drops an event of another origin carried in a page", async () => {
    const home = tempDir(cleanup, "cafe-d3-");
    writeFileSync(join(home, "config.yml"), stringify({ host: "r" }));
    const store = openStore(home);
    cleanup.push(() => store.close());
    const applied: string[] = [];
    const replication = new Replication({ store, fetch: async () => ({ events: [], done: true }), apply: (env) => { applied.push(env.eventId); return { kind: "stored" }; }, log: () => {} });
    const env = (eventId: string, originHost: string, originSeq: number): ThreadEnvelope => ({
      eventId, threadId: "t", orderId: "o", host: originHost, at: originSeq, originHost, originSeq,
      event: { type: "order.replied", agentId: "w", text: eventId, final: false },
    } as ThreadEnvelope);
    const page = [env("own-1", "child", 1), env("forged-1", "elsewhere", 1)];
    await replication.pullThreads(
      [{ threadId: "t", origins: [{ originHost: "child", maxSeq: 1 }, { originHost: "elsewhere", maxSeq: 1 }] }],
      async ({ originHost }) => ({ events: originHost === "child" ? page : [], done: true }),
      undefined,
      { onlyOrigins: new Set(["child"]) },
    );
    expect(applied).toEqual(["own-1"]);
  });
});

// Project rule (Round 96): a new startup migration is proven by starting a daemon on a home that
// holds the old data. Here: `origin_seq_max` without `applied`, the old insert trigger, a dense origin
// and an origin with a hole below its maximum. #319 v16 §3.7: the ladder now goes on to schema v6,
// which drops the table again; the positions are derived from `events` (v16 step 1 shim, removed in step 5).
describe("origin applied positions on an old home (#319 v13 D1 migration)", () => {
  it("runs the Round 97 step and then schema v6 when the daemon starts; positions are the gap-free ones", async () => {
    const home = tempDir(cleanup, "cafe-applied-migration-");
    const store = openStore(home);
    const file = store.threadFile("t", 1);
    const ev = (eventId: string, originHost: string, originSeq: number, event: ThreadEnvelope["event"]): ThreadEnvelope =>
      ({ eventId, threadId: "t", orderId: "o", host: originHost, at: originSeq, originHost, originSeq, event } as ThreadEnvelope);
    store.appendEvent(file, ev("c", "dense", 1, { type: "order.created", order: { orderId: "o", threadId: "t", kind: "order", from: { id: "cli:1", address: "cli@dense", host: "dense" }, body: "q", createdAt: 1, chain: [], depth: 0, history: [], turn: 1 } }));
    store.appendEvent(file, ev("r2", "dense", 2, { type: "order.replied", agentId: "w", text: "a", final: false }));
    store.appendEvent(file, ev("h1", "holey", 1, { type: "order.replied", agentId: "w", text: "b", final: false }));
    store.appendEvent(file, ev("h3", "holey", 3, { type: "order.replied", agentId: "w", text: "c", final: false }));
    store.close();
    // Back to schema 5, then to the pre-Round-97 shape.
    toSchemaV5(home, `
      DROP TRIGGER events_totals_ai;
      CREATE TRIGGER events_totals_ai AFTER INSERT ON events BEGIN
        INSERT INTO events_totals(thread_id,n,chars,creations) VALUES (new.thread_id,1,LENGTH(new.json),0)
          ON CONFLICT(thread_id) DO UPDATE SET n=n+1, chars=chars+LENGTH(new.json);
        INSERT INTO origin_seq_max(thread_id,origin_host,max_seq) SELECT new.thread_id, new.origin_host, new.origin_seq
          WHERE new.origin_host IS NOT NULL AND new.origin_seq IS NOT NULL
          ON CONFLICT(thread_id,origin_host) DO UPDATE SET max_seq=MAX(origin_seq_max.max_seq, new.origin_seq);
      END;
      ALTER TABLE origin_seq_max DROP COLUMN applied;
      DELETE FROM kv WHERE key = 'originAppliedBuilt';
    `);
    const raw = new DatabaseSync(join(home, "cafe.db"));
    raw.exec("PRAGMA user_version = 0");
    raw.close();

    const d = await startDaemon("migrated", { home });
    cleanup.push(d.stop);
    const check = new DatabaseSync(join(home, "cafe.db"));
    expect(check.prepare("SELECT 1 FROM sqlite_master WHERE name = 'origin_seq_max'").get()).toBeUndefined();
    expect((check.prepare("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(SCHEMA_VERSION);
    check.close();
    expect(d.daemon.store.replication.appliedOf("t")).toEqual(new Map([["dense", 2], ["holey", 1]]));
    // A pushed next position advances it.
    d.daemon.store.ensureLogOpen();
    d.daemon.store.appendEvent(file, ev("r3", "dense", 3, { type: "order.replied", agentId: "w", text: "d", final: false }));
    expect(d.daemon.store.replication.appliedOf("t").get("dense")).toBe(3);
  });
});


// Round 97 (found by the multi-Host stress): a pull that fills a hole starts below rows this Host
// already holds. Re-applying such a row — stored here in another Host's encoding — was an "event ID
// conflict" that aborted the whole pull, so a restarted child never caught up.
describe("a hole-filling pull skips rows already held", () => {
  it("fills the hole and reaches the peer's maximum even when a held row is encoded differently", async () => {
    const home = tempDir(cleanup, "cafe-held-rows-");
    const store = openStore(home);
    cleanup.push(() => store.close());
    const file = store.threadFile("t", 1);
    const ev = (eventId: string, originSeq: number, text: string): ThreadEnvelope => ({
      eventId, threadId: "t", orderId: "o", host: "p", at: originSeq, originHost: "p", originSeq,
      event: { type: "order.replied", agentId: "w", text, final: false },
    } as ThreadEnvelope);
    store.appendEvent(file, ev("e1", 1, "one"));
    store.appendEvent(file, ev("e3", 3, "three, as stored here"));
    // #319 v16 §3.4 (N22): the daemon's apply consumes a held event by one key read before anything
    // else; this harness's apply does the same.
    const replication = new Replication({ store, fetch: async () => ({ events: [], done: true }), apply: (env) => {
      if (store.replication.holds(env.eventId)) return { kind: "consumed" };
      store.appendEvent(file, env);
      return { kind: "stored" };
    }, log: () => {} });
    const page = [ev("e2", 2, "two"), ev("e3", 3, "three, as the peer stores it"), ev("e4", 4, "four")];
    const result = await replication.pullThreads(
      [{ threadId: "t", origins: [{ originHost: "p", maxSeq: 4 }] }],
      async ({ seq }) => ({ events: page.filter((e) => e.originSeq! > seq), done: true, origins: [{ originHost: "p", maxSeq: 4 }] }),
    );
    expect(result.confirmed).toEqual(["t"]);
    expect(store.replication.lag()).toEqual([]);
    expect(store.replication.position("t", "p")).toBe(4);
  });
});
