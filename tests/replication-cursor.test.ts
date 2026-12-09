import { describe, expect, it } from "vitest";
import { join } from "node:path";
import { stringify } from "yaml";
import { writeFileSync } from "node:fs";
import { FAST, barista, customer, identity, startDaemon, untilClosed, waitFor, useCleanup, tempDir } from "./helpers.ts";
import { restartableRoot } from "./harness/pair.ts";

/**
 * Round 89 (#319 v6 P2.2), rewritten for protocol 5 (#319 v16 §4.4, §4.8): catching up by the log
 * position, both directions, and its negative controls.
 *
 * Completion is event-id **set equality** between the two Hosts for the Thread — not "no lag", which
 * an empty history also satisfies. Every case here writes while a link is down and asserts both the
 * equality and that at least one event crossed. (The idle case lives in `log-idle.test.ts`, N15.)
 */

const cleanup = useCleanup();

const timing = { ...FAST, linkConnectTimeoutMs: 300, linkIdleMs: 60_000 };

type Holding = { daemon: { thread(id: string): { events: Array<{ eventId: string }> } | undefined } };
const held = (d: Holding, threadId: string) => (d.daemon.thread(threadId)?.events ?? []).map((e) => e.eventId).sort();
const sameEvents = (a: Holding, b: Holding, threadId: string) => JSON.stringify(held(a, threadId)) === JSON.stringify(held(b, threadId));

async function network() {
  // A plaintext Root that can be stopped and restarted on the same home and port.
  const root = await restartableRoot({ timing });
  cleanup.push(root.close);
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
    await waitFor(() => root.current().daemon.thread(res.threadId)?.meta.status === "done", 3000);
    await waitFor(() => sameEvents(b, root.current(), res.threadId), 3000);

    // Record what pc2 held before it stopped: a stopped Store cannot be read.
    const before = held(b, res.threadId);
    await b.stop();
    // The Root writes to the Thread while pc2 is away.
    const follow = await c.ask({ body: "a follow-up while pc2 is away", threadId: res.threadId });
    await untilClosed(c, res.threadId, follow.orderId);
    expect(before.length).toBeGreaterThan(0);

    const again = await startDaemon("pc2", { home: homes.pc2, config: { root: root.addr }, timing });
    cleanup.push(again.stop);
    await waitFor(() => again.daemon.rootOnline, 5000);
    await waitFor(() => sameEvents(again, root.current(), res.threadId), 8000);
    expect(held(again, res.threadId).length).toBeGreaterThan(before.length);
    expect(again.daemon.thread(res.threadId)?.meta.turns).toBe(2);
  }, 30_000);

  it("child→Root: events written during a Root outage reach the Root, event for event", async () => {
    const { root, a } = await network();
    await root.stop();
    await waitFor(() => !a.daemon.rootOnline, 3000);
    const c = await customer(a.addr);
    cleanup.push(() => c.close());
    const res = await c.ask({ body: "written while the root was down", to: "worker" });
    await untilClosed(c, res.threadId, res.orderId);
    // Nothing is marked: the Root reads the child's log from the position it holds (§4.10).
    expect(a.daemon.store.getKv("replicationDirty")).toBeUndefined();
    const childEvents = held(a, res.threadId);

    await root.restart();
    await waitFor(() => a.daemon.rootOnline, 5000);
    await waitFor(() => sameEvents(root.current(), a, res.threadId), 8000).catch(() => {
      throw new Error(`events differ: child ${JSON.stringify(childEvents)} root ${JSON.stringify(held(root.current(), res.threadId))}`);
    });
    // Something crossed, not just "both empty".
    expect(childEvents.length).toBeGreaterThan(0);
    await waitFor(() => root.current().daemon.thread(res.threadId)?.meta.status === "done", 3000);
  }, 30_000);

  it("is idempotent: paging the same rows again (a reset to 0) does not duplicate events", async () => {
    const { root, a } = await network();
    await root.stop();
    await waitFor(() => !a.daemon.rootOnline, 3000);
    const c = await customer(a.addr);
    cleanup.push(() => c.close());
    const res = await c.ask({ body: "idempotence", to: "worker" });
    await untilClosed(c, res.threadId, res.orderId);
    await root.restart();
    await waitFor(() => a.daemon.rootOnline, 5000);
    await waitFor(() => root.current().daemon.thread(res.threadId)?.meta.status === "done" && sameEvents(root.current(), a, res.threadId), 8000);
    const ids = root.current().daemon.thread(res.threadId)!.events.map(({ eventId }) => eventId);
    expect(new Set(ids).size).toBe(ids.length);
    // Page the child's whole log again — a second catch-up must be a no-op, not a duplicate.
    const rootIn = root.current().daemon.logReceiver;
    // The Root may already hold every row through pc2 (a plaintext child ships other origins' rows
    // too) while its own paging of pc1 is still in flight: wait for that position, do not assume it.
    await waitFor(() => (rootIn.all().find((r) => r.peer === "pc1")?.pos ?? 0) > 0, 5000);
    const record = rootIn.all().find((r) => r.peer === "pc1")!;
    rootIn.armOwnOrigin();
    await waitFor(() => !record.ownOrigin && record.pos > 0, 5000);
    const after = root.current().daemon.thread(res.threadId)!.events.map(({ eventId }) => eventId);
    expect(after).toEqual(ids);
  }, 30_000);
});
