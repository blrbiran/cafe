import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { stringify } from "yaml";
import { describe, expect, it, vi } from "vitest";
import type { ThreadEnvelope } from "@cafe/protocol";
import { FAST, barista, customer, identity, startDaemon, tempDir, untilClosed, useCleanup, waitFor } from "./helpers.ts";
import { enrollTestChild } from "./tls-helpers.ts";
import { Replication } from "../packages/daemon/src/replication.ts";
import { LogReceiver } from "../packages/daemon/src/links/receiver.ts";
import { SCHEMA_VERSION } from "../packages/daemon/src/store.ts";
import { openStore } from "./harness/store.ts";
import { toSchemaV5 } from "./harness/old-schema.ts";
import { commit, created, memoryLink, replied, sender, storeApply } from "./harness/log.ts";

/**
 * #319 v16 §4.6, N8 (rewritten for protocol 5): a log position moves only past an event that came to
 * an outcome (stored, staged, consumed, rejected). An event whose apply fails retryably holds the
 * position before it; the link pages from there after the retry delay and the event lands — the
 * Order closes on every Host. Only the "other" class is skipped, after five failures in a row by
 * eventId; storage failures never are. (Protocol 4's lost-push recovery — the position exchange and
 * the Root's hints — is gone with the pull path: a frame is lost only with its connection, and a new
 * connection pages from the position.)
 */
const cleanup = useCleanup();
const timing = { ...FAST, linkConnectTimeoutMs: 300, linkIdleMs: 60_000 };

type Recording = { recordEvent(env: ThreadEnvelope, opts?: { received?: boolean }): unknown };
/** The first received event of `type` on this daemon fails once, retryably (an unclassified error). */
function failOnce(daemon: unknown, type: string): { failed: () => boolean } {
  const d = daemon as Recording;
  const original = d.recordEvent.bind(d);
  let done = false;
  vi.spyOn(d, "recordEvent").mockImplementation((env, opts) => {
    if (!done && opts?.received && env?.event?.type === type) {
      done = true;
      throw new Error(`injected failure applying ${type}`);
    }
    return original(env, opts);
  });
  return { failed: () => done };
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

describe("an event that fails to apply holds the position until it lands (#319 v16 §4.6, N8)", () => {
  it("child → Root: the Root gets the owner's close after its first apply failed", async () => {
    const { root, a } = await plaintextNetwork();
    const failing = failOnce(root.daemon, "order.closed");
    const c = await customer(a.addr);
    cleanup.push(() => c.close());
    const res = await c.ask({ body: "fail the close once", to: "worker" });
    await untilClosed(c, res.threadId, res.orderId);
    await waitFor(() => failing.failed(), 5000);
    await waitFor(() => root.daemon.thread(res.threadId)?.meta.status === "done", 8000);
    expect(root.daemon.replicationHealth().stalled.pc1).toBeGreaterThan(0);
  }, 30_000);

  it("Root → child: the target Host gets the close the Root relayed after its first apply failed", async () => {
    const { a, b } = await plaintextNetwork();
    const failing = failOnce(b.daemon, "order.closed");
    const c = await customer(a.addr);
    cleanup.push(() => c.close());
    const res = await c.ask({ body: "fail the relay once", to: "worker" });
    await untilClosed(c, res.threadId, res.orderId);
    await waitFor(() => failing.failed(), 5000);
    await waitFor(() => b.daemon.thread(res.threadId)?.meta.status === "done", 8000);
  }, 30_000);

  it("closes the Order when the owner's first apply of the answer failed and the retried page brought it", async () => {
    const { a } = await plaintextNetwork({ ...timing, ackTimeoutMs: 10_000, heartbeatIntervalMs: 3_000 });
    const failing = failOnce(a.daemon, "order.replied");
    const c = await customer(a.addr);
    cleanup.push(() => c.close());
    const res = await c.ask({ body: "answer on the retry", to: "worker" });
    await untilClosed(c, res.threadId, res.orderId, 10_000);
    expect(failing.failed()).toBe(true);
    expect(a.daemon.thread(res.threadId)?.meta.status).toBe("done");
  }, 30_000);

  it("only the other class is skipped as poison, after five failures in a row; a storage failure holds the link", async () => {
    const run = async (kind: "other" | "storage") => {
      const root = openStore(tempDir(cleanup, "cafe-n8-root-"), { host: "root" });
      root.prepareThreadHosts(true);
      const child = openStore(tempDir(cleanup, "cafe-n8-child-"), { host: "c1" });
      cleanup.push(() => root.close(), () => child.close());
      commit(root, created("T", "c1"), replied("T", "root", "bad"), replied("T", "root", "after"));
      const apply = storeApply(child);
      let attempts = 0;
      const skipped: string[] = [];
      const link = memoryLink();
      const s = sender(root, ["root", "root"]);
      link.a.handleSync("log/page", (params, _p, reply) => s.handlePage(link.a, params, reply));
      const r = new LogReceiver({
        store: child, retryMs: 10, skipped: (code) => skipped.push(code),
        apply: (env) => {
          if ((env.event as { text?: string }).text === "bad") { attempts++; throw new Error("bad event"); }
          return apply(env);
        },
        classify: () => (kind === "other" ? { kind: "retry", reason: "error", poison: true } : { kind: "retry", reason: "storage", poison: false }),
      });
      cleanup.push(() => { r.stop(); link.a.closed(); });
      s.attach(link.a, "fromRoot", ["c1", "c1"]);
      const recv = r.attach(link.b, "root", "fromRoot");
      return { recv, attempts: () => attempts, skipped, child };
    };
    const other = await run("other");
    await waitFor(() => other.recv.state === "live");
    expect(other.attempts()).toBe(5);
    expect(other.skipped).toEqual(["poison"]);
    expect(other.child.readEvents(other.child.threadFile("T", 1)).map((e) => (e.event as { text?: string }).text)).toEqual([undefined, "after"]);
    const storage = await run("storage");
    await waitFor(() => storage.attempts() >= 8);
    expect(storage.recv.state).toBe("paging");
    expect(storage.skipped).toEqual([]);
  }, 30_000);
});

describe("TLS: a child's event that failed to apply on the Root lands on the retry (#319 v16 §4.6)", () => {
  it("recovers without a reconnect", async () => {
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
    const failing = failOnce(root.daemon, "order.closed");
    const c = await customer(child.addr);
    cleanup.push(() => c.close());
    const res = await c.ask({ body: "fail the close over TLS once", to: "tlsworker" });
    await untilClosed(c, res.threadId, res.orderId);
    await waitFor(() => failing.failed(), 5000);
    await waitFor(() => root.daemon.thread(res.threadId)?.meta.status === "done", 8000);
    await waitFor(() => root.daemon.replicationHealth().links.inbound.every((l) => l.state === "live" && !l.stalled), 8000);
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
