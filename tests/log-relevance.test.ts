import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { ThreadEnvelope } from "@cafe/protocol";
import type { Peer } from "@cafe/protocol/peer";
import { barista, customer, FAST, identity, startDaemon, tempDir, untilClosed, useCleanup, waitFor } from "./helpers.ts";
import { restartableRoot, rootChild } from "./harness/pair.ts";
import { startEnrolledChild } from "./tls-helpers.ts";

/**
 * #319 v16 §3.2, §3.3, stage 2 (protocol 5): relevance comes from durable data only. Stored events
 * reach other Hosts through the log; `thread/events` on a Host link carries live-only heartbeats, and
 * a Root sends them to the children the Thread's `thread_hosts` names — no registry, creator or parent
 * fan-out (rev.7 M4). N21: after a Root restart, before any Agent registers, a child still gets its
 * Thread's heartbeats. N36: one frame per child link whatever key named it. N42: a received event the
 * Host holds already is consumed before its source is judged.
 */
const cleanup = useCleanup();

type Internal = {
  children: Map<string, Peer>;
  childByHostId: Map<string, Peer>;
  heartbeatToChildren(env: ThreadEnvelope, wire: string, from?: Peer): void;
  recordEvent(env: ThreadEnvelope, opts?: unknown): void;
  applyReceived(env: ThreadEnvelope, opts: unknown, peerName?: string): { kind: string; code?: string };
  metas: Map<string, { targets: string[]; from: { host: string } }>;
};

const probe = (threadId: string, eventId: string): ThreadEnvelope => ({
  eventId, threadId, orderId: "probe", host: "root", at: Date.now(),
  event: { type: "order.heartbeat", agentId: "nobody" },
} as unknown as ThreadEnvelope);
const beat = (d: Internal, env: ThreadEnvelope) => d.heartbeatToChildren(env, JSON.stringify(env));

type Db = { db: { prepare(sql: string): { run(...a: unknown[]): unknown } } };

async function answered(rootAddr: string, child: Awaited<ReturnType<typeof startDaemon>>, name: string) {
  const worker = await barista(child.addr, identity(name));
  cleanup.push(() => worker.client.close());
  const c = await customer(rootAddr);
  cleanup.push(() => c.close());
  await waitFor(() => child.daemon.registry.all().some((r) => r.name === name), 10_000);
  const ref = await c.ask({ body: `relevance ${name}`, to: name });
  await untilClosed(c, ref.threadId, ref.orderId);
  return { ref, worker };
}

describe("durable relevance on Host links (#319 v16 §3.2, §3.3)", () => {
  it("N21: after a Root restart, before any Agent registers, a child still gets its Thread's heartbeats", async () => {
    const root = await restartableRoot();
    cleanup.push(root.close);
    const child = await startDaemon("child", { config: { root: root.addr } });
    cleanup.push(child.stop);
    await waitFor(() => (root.current().daemon as unknown as Internal).children.has("child"), 10_000);
    const { ref, worker } = await answered(root.addr, child, "rel-worker");
    expect(root.current().daemon.store.threadHosts.hostsOf(ref.threadId)).toContain("child");

    worker.client.close();
    await root.restart();
    const r = root.current().daemon as unknown as Internal;
    await waitFor(() => r.children.has("child"), 15_000);
    // The restarted Root knows no Agent and caches no meta for the Thread: only `thread_hosts` names the child.
    r.metas.delete(ref.threadId);
    for (const a of root.current().daemon.registry.all()) root.current().daemon.registry.remove([a.agentId]);
    const received = vi.spyOn(child.daemon as unknown as Internal, "recordEvent");
    beat(r, probe(ref.threadId, "probe-after-restart"));
    await waitFor(() => received.mock.calls.some(([env]) => env.eventId === "probe-after-restart"), 5_000);
  }, 60_000);

  it("N36: one heartbeat frame for a child named by hostId and by name; none without a thread_hosts row", async () => {
    const pair = await rootChild();
    cleanup.push(pair.close);
    const r = pair.root.daemon as unknown as Internal;
    await waitFor(() => r.children.has("child"), 10_000);
    const { ref } = await answered(pair.root.addr, pair.child, "dedup-worker");
    const link = r.children.get("child")!;
    // A TLS child is also known by its hostId; its `thread_hosts` row then holds the hostId.
    r.childByHostId.set("hid-child", link);
    const raw = pair.root.daemon.store;
    const sql = (raw as unknown as Db).db;
    raw.transaction(() => {
      sql.prepare("INSERT OR IGNORE INTO thread_hosts(thread_id, host, since) VALUES (?, 'hid-child', 0)").run(ref.threadId);
    });
    raw.threadHosts.invalidateAll();
    const sent = vi.spyOn(link, "notifyBatched");
    beat(r, probe(ref.threadId, "probe-dedup"));
    expect(sent.mock.calls.filter(([method, wire]) => method === "thread/events" && wire.includes("probe-dedup"))).toHaveLength(1);

    // rev.7 M4: no row, no heartbeat — the target in the registry, the creator and the cached meta
    // no longer reach a child (the log would not send it the Thread's rows either).
    raw.transaction(() => sql.prepare("DELETE FROM thread_hosts WHERE thread_id = ?").run(ref.threadId));
    raw.threadHosts.invalidateAll();
    sent.mockClear();
    beat(r, probe(ref.threadId, "probe-no-row"));
    expect(sent.mock.calls.filter(([, wire]) => wire.includes("probe-no-row"))).toHaveLength(0);
  }, 60_000);

  it("§3.2: stored events never travel `thread/events` on a Host link; the log carries them", async () => {
    const pair = await rootChild();
    cleanup.push(pair.close);
    const r = pair.root.daemon as unknown as Internal;
    await waitFor(() => r.children.has("child") && pair.child.daemon.rootOnline, 10_000);
    const down = vi.spyOn(r.children.get("child")!, "notifyBatched");
    const up = vi.spyOn((pair.child.daemon as unknown as { uplink: Peer }).uplink, "notifyBatched");
    const { ref } = await answered(pair.root.addr, pair.child, "log-worker");
    await waitFor(() => pair.root.daemon.thread(ref.threadId)?.events.length === pair.child.daemon.thread(ref.threadId)?.events.length, 10_000);
    for (const spy of [down, up]) {
      const pushed = spy.mock.calls.filter(([method]) => method === "thread/events").map(([, wire]) => (JSON.parse(wire as string) as ThreadEnvelope).event.type);
      expect(pushed.every((type) => type === "order.heartbeat")).toBe(true);
    }
  }, 60_000);

  it("N36: a reconnect that registers before the old link closes keeps the new link by hostId", async () => {
    const pair = await rootChild();
    cleanup.push(pair.close);
    const r = pair.root.daemon as unknown as Internal & { onPeerClosed(peer: Peer): void };
    await waitFor(() => r.children.has("child"), 10_000);
    const link = r.children.get("child")!;
    // The old link of the same TLS child, already replaced by `link` under both keys.
    const old = { hostIdentity: { hostId: "hid-x" }, meta: { kind: "daemon", host: "child" }, isClosed: true } as unknown as Peer;
    r.childByHostId.set("hid-x", link);
    r.onPeerClosed(old);
    expect(r.childByHostId.get("hid-x")).toBe(link);
    expect(r.children.get("child")).toBe(link);
    // The link's own close removes its entry.
    link.bindHostIdentity({ hostId: "hid-x", keyFingerprint: "fixture" });
    r.onPeerClosed(link);
    expect(r.childByHostId.has("hid-x")).toBe(false);
  }, 60_000);

  it("N42: over TLS, an event the Root holds already is consumed before the link's identity is judged", async () => {
    const temp = tempDir(cleanup, "cafe-rel-tls-");
    const root = await startDaemon("troot", { mode: "root", timing: FAST, home: mkdtempSync(join(temp, "root-")), config: { security: { mode: "tls", tls: { port: 0 } } } });
    cleanup.push(root.stop);
    const child = await startEnrolledChild(root, "tchild", { timing: FAST, home: mkdtempSync(join(temp, "child-")) });
    cleanup.push(child.stop);
    const r = root.daemon as unknown as Internal;
    await waitFor(() => r.children.has("tchild") && child.daemon.rootOnline, 10_000);
    const { ref } = await answered(root.addr, child, "tls-worker");
    // A Root-origin row (its creation): over the child's TLS link its source is not the child.
    const creation = root.daemon.thread(ref.threadId)!.events.find((e) => e.event.type === "order.created")!;
    const link = r.children.get("tchild")!;
    const before = root.daemon.replicationHealth().skipped.bad_identity ?? 0;
    const outcome = r.applyReceived(creation, { from: link, log: { mode: "fromChildTls" } }, "tchild");
    expect(outcome.kind).toBe("consumed");
    expect(root.daemon.replicationHealth().skipped.bad_identity ?? 0).toBe(before);
    // An event it does not hold is still judged by its source.
    const forged = { ...creation, eventId: "forged-event", threadId: ref.threadId };
    expect(r.applyReceived(forged, { from: link, log: { mode: "fromChildTls" } }, "tchild")).toMatchObject({ kind: "rejected", code: "bad_identity" });
  }, 60_000);
});
