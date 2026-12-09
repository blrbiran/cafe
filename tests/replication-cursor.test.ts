import { describe, expect, it } from "vitest";
import { join } from "node:path";
import { stringify } from "yaml";
import { writeFileSync } from "node:fs";
import { runDaemon, type Running } from "@cafe/daemon";
import { FAST, barista, customer, identity, startDaemon, untilClosed, waitFor, useCleanup, tempDir } from "./helpers.ts";

/**
 * Round 89 (#319 v6 P2.2): replication by position, the three links, and the negative controls.
 *
 * Completion is `(origin_host, origin_seq)` **set equality** with the peer's maxima — not
 * `replicationLag() == 0`, which an empty history also satisfies. Every case here writes while a
 * link is down and asserts both the equality and that at least one event crossed.
 */

const cleanup = useCleanup();

const timing = { ...FAST, linkConnectTimeoutMs: 300, linkIdleMs: 60_000 };

/**
 * The position a Host has *reached* per origin: the higher of the rows it holds and its cursor.
 * A receiver may legitimately skip an event (close-order rule, staged event) yet must still record
 * that it consumed the position, or it would retry it forever.
 */
type Positioned = { daemon: { store: { replication: { originsOf(id: string): Array<{ originHost: string; maxSeq: number }>; reachedOf(id: string): Array<{ originHost: string; seq: number }> } } } };
const positions = (d: Positioned, threadId: string) => {
  const reached = new Map<string, number>();
  for (const { originHost, maxSeq } of d.daemon.store.replication.originsOf(threadId)) reached.set(originHost, maxSeq);
  for (const { originHost, seq } of d.daemon.store.replication.reachedOf(threadId)) reached.set(originHost, Math.max(reached.get(originHost) ?? 0, seq));
  return Object.fromEntries([...reached].sort(([a], [b]) => a.localeCompare(b)));
};

const samePositions = (a: Positioned, b: Positioned, threadId: string) =>
  JSON.stringify(positions(a, threadId)) === JSON.stringify(positions(b, threadId));

/** A plaintext Root that can be stopped and restarted on the same home and port. */
async function restartableRoot() {
  const home = tempDir(cleanup, "cafe-repl-root-");
  writeFileSync(join(home, "config.yml"), stringify({ host: "root", token: "t0k", port: 0, mode: "root", advertise: "127.0.0.1", security: { mode: "plaintext" } }));
  const opts = { home, timing, log: () => {}, noSupervisor: true, webDist: join(home, "none") };
  let r: Running | undefined = await runDaemon(opts);
  const port = r.server.port;
  const root = {
    home,
    addr: `127.0.0.1:${port}`,
    get daemon() { return r!.daemon; },
    async stop() { await r?.stop(); r = undefined; },
    async start() { r = await runDaemon({ ...opts, port }); },
  };
  return root;
}

async function network() {
  const root = await restartableRoot();
  // A home per child that outlives the daemon (the restart tests reuse it); `startDaemon` removes a
  // scratch home it created itself, so these are caller-supplied and cleaned up here.
  const homes: Record<string, string> = {};
  const home = (host: string) => {
    const dir = tempDir(cleanup, `cafe-${host}-`);
    writeFileSync(join(dir, "config.yml"), stringify({ host, port: 0, advertise: "127.0.0.1", root: root.addr, token: "t0k", security: { mode: "plaintext" } }));
    homes[host] = dir;
    return dir;
  };
  const a = await startDaemon("pc1", { home: home("pc1"), config: { root: root.addr }, timing });
  cleanup.push(a.stop);
  const b = await startDaemon("pc2", { home: home("pc2"), config: { root: root.addr }, timing });
  cleanup.push(b.stop);
  await waitFor(() => a.daemon.rootOnline && b.daemon.rootOnline);
  const worker = await barista(b.addr, identity("worker"));
  cleanup.push(() => worker.client.close());
  await waitFor(() => a.daemon.registry.all().some((r) => r.name === "worker"));
  await waitFor(() => a.daemon.linkTable.hasUrl("pc2"));
  return { root, a, b, worker, homes };
}

describe("replication by position (#319 v6 P2.2)", () => {
  it("Root→child: a Thread the Root kept writing while a participant child was away is caught up", async () => {
    const { root, a, b, homes } = await network();
    // The Thread is created on pc1 and routed to the worker on pc2, so both are participants.
    const c = await customer(a.addr);
    cleanup.push(() => c.close());
    const res = await c.ask({ body: "long job", to: "worker" });
    await untilClosed(c, res.threadId, res.orderId);
    await waitFor(() => root.daemon.thread(res.threadId)?.meta.status === "done", 3000);
    await waitFor(() => b.daemon.store.replication.originsOf(res.threadId).length === 2, 3000);

    // Record what pc2 held before it stopped: a stopped Store cannot be read.
    const before = positions(b, res.threadId);
    await b.stop();
    // The Root writes to the Thread while pc2 is away.
    const follow = await c.ask({ body: "a follow-up while pc2 is away", threadId: res.threadId });
    await untilClosed(c, res.threadId, follow.orderId);
    expect(Object.values(before).reduce((n, v) => n + v, 0)).toBeGreaterThan(0);

    const again = await startDaemon("pc2", { home: homes.pc2, config: { root: root.addr }, timing });
    cleanup.push(again.stop);
    await waitFor(() => again.daemon.rootOnline, 5000);
    await waitFor(() => samePositions(again, root, res.threadId), 8000);
    expect(again.daemon.thread(res.threadId)?.meta.turns).toBe(2);
  }, 30_000);

  it("child→Root: events written during a Root outage reach the Root with the same positions", async () => {
    const { root, a } = await network();
    await root.stop();
    await waitFor(() => !a.daemon.rootOnline, 3000);
    const c = await customer(a.addr);
    cleanup.push(() => c.close());
    const res = await c.ask({ body: "written while the root was down", to: "worker" });
    await untilClosed(c, res.threadId, res.orderId);
    // The child knows it wrote this Thread while away.
    expect(a.daemon.store.getKv<string[]>("replicationDirty")).toContain(res.threadId);
    const childPositions = positions(a, res.threadId);

    await root.start();
    await waitFor(() => a.daemon.rootOnline, 5000);
    await waitFor(() => samePositions(root, a, res.threadId), 8000).catch(() => {
      throw new Error(`positions differ: child ${JSON.stringify(childPositions)} root ${JSON.stringify(positions(root, res.threadId))}`);
    });
    expect(positions(root, res.threadId)).toEqual(childPositions);
    // Something crossed, not just "both empty".
    expect(Object.values(childPositions).reduce((n, v) => n + v, 0)).toBeGreaterThan(0);
    // The mark is cleared only after the gap drained.
    await waitFor(() => !(a.daemon.store.getKv<string[]>("replicationDirty") ?? []).includes(res.threadId), 3000);
    expect(root.daemon.thread(res.threadId)?.meta.status).toBe("done");
  }, 30_000);

  it("is idempotent: replaying the same pages does not duplicate events", async () => {
    const { root, a } = await network();
    await root.stop();
    await waitFor(() => !a.daemon.rootOnline, 3000);
    const c = await customer(a.addr);
    cleanup.push(() => c.close());
    const res = await c.ask({ body: "idempotence", to: "worker" });
    await untilClosed(c, res.threadId, res.orderId);
    await root.start();
    await waitFor(() => a.daemon.rootOnline, 5000);
    await waitFor(() => samePositions(root, a, res.threadId), 8000);
    const ids = root.daemon.thread(res.threadId)!.events.map(({ eventId }) => eventId);
    expect(new Set(ids).size).toBe(ids.length);
    // Pull again explicitly — a second catch-up must be a no-op, not a duplicate.
    await a.daemon.pullReplication();
    await new Promise((r) => setTimeout(r, 200));
    const after = root.daemon.thread(res.threadId)!.events.map(({ eventId }) => eventId);
    expect(after).toEqual(ids);
  }, 30_000);

  it("advances a cursor only for events it actually applied (negative control)", async () => {
    const { root, a } = await network();
    await root.stop();
    await waitFor(() => !a.daemon.rootOnline, 3000);
    const c = await customer(a.addr);
    cleanup.push(() => c.close());
    const res = await c.ask({ body: "cursor control", to: "worker" });
    await untilClosed(c, res.threadId, res.orderId);
    await root.start();
    await waitFor(() => a.daemon.rootOnline, 5000);
    await waitFor(() => samePositions(root, a, res.threadId), 8000);
    // Nothing existed on the Root before the reconnect, so a cursor at the maximum proves it only
    // advanced by what it applied (it cannot skip ahead of rows it does not have).
    // The cursor ends exactly at the highest position applied, never past it.
    const max = a.daemon.store.replication.originsOf(res.threadId).find(({ originHost }) => originHost === "pc1")?.maxSeq ?? 0;
    expect(root.daemon.store.replication.position(res.threadId, "pc1")).toBe(max);
    expect(root.daemon.store.replication.lag()).toEqual([]);
  }, 30_000);

  // Round 97 (v13 D1): the cursor moved only on a pull, so every Host that wrote or received a pushed
  // event stayed "behind" forever and the 2 s retry pulled empty pages for every such Thread — work
  // that grew with history, not with lag. A live-only Order must leave nothing behind.
  it("goes idle after a live Order: no Host lags and no catch-up page is served", async () => {
    const { root, a, b } = await network();
    const c = await customer(a.addr);
    cleanup.push(() => c.close());
    const res = await c.ask({ body: "live only", to: "worker" });
    await untilClosed(c, res.threadId, res.orderId);
    await waitFor(() => [root, a, b].every((d) => d.daemon.thread(res.threadId)?.meta.status === "done"), 3000);
    await waitFor(() => [root, a, b].every((d) => d.daemon.store.replication.lag().length === 0), 8000).catch(() => {
      throw new Error(`still lagging: ${JSON.stringify([root, a, b].map((d) => d.daemon.store.replication.lag()))}`);
    });
    let served = 0;
    for (const d of [root, a, b]) {
      const daemon = d.daemon as unknown as { eventsSincePage(x: unknown): unknown };
      const original = daemon.eventsSincePage.bind(daemon);
      daemon.eventsSincePage = (x: unknown) => { served++; return original(x); };
    }
    await new Promise((r) => setTimeout(r, 2500));
    expect(served).toBe(0);
  }, 30_000);
});
