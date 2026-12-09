import { describe, expect, it, vi } from "vitest";
import type { ThreadEnvelope } from "@cafe/protocol";
import type { Peer } from "@cafe/protocol/peer";
import { barista, customer, identity, startDaemon, untilClosed, useCleanup, waitFor } from "./helpers.ts";
import { restartableRoot, rootChild } from "./harness/pair.ts";

/**
 * #319 v16 §3.3, stage 1 (protocol 4): a Root's fan-out reads the durable `thread_hosts` united with
 * today's in-memory sources. N21: a child still receives a Thread it takes part in after the Root
 * restarted and before its Agents registered again. N36: never less than before (registry, creator,
 * parent), one frame per child link whatever key named it, and the counters that tell the
 * registry-only cases apart.
 */
const cleanup = useCleanup();

type Internal = {
  children: Map<string, Peer>;
  childByHostId: Map<string, Peer>;
  replicationHints: Map<string, Set<string>>;
  fanOutToChildren(env: ThreadEnvelope, from?: Peer, parentHost?: string): void;
  recordEvent(env: ThreadEnvelope, opts?: unknown): void;
  metas: Map<string, { targets: string[]; from: { host: string } }>;
};

const probe = (threadId: string, eventId: string): ThreadEnvelope => ({
  eventId, threadId, orderId: "probe", host: "root", at: Date.now(),
  event: { type: "order.heartbeat", agentId: "nobody" },
} as unknown as ThreadEnvelope);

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

describe("durable fan-out relevance (#319 v16 §3.3)", () => {
  it("N21: after a Root restart, before any Agent registers, a child still receives its Thread's events", async () => {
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
    expect(root.current().daemon.registry.all().filter((a) => a.name === "rel-worker").every((a) => a.status === "offline")).toBe(true);
    r.metas.delete(ref.threadId);
    for (const a of root.current().daemon.registry.all()) root.current().daemon.registry.remove([a.agentId]);
    const received = vi.spyOn(child.daemon as unknown as Internal, "recordEvent");
    r.fanOutToChildren(probe(ref.threadId, "probe-after-restart"));
    await waitFor(() => received.mock.calls.some(([env]) => env.eventId === "probe-after-restart"), 5_000);
  }, 60_000);

  it("N36: one frame for a child named by hostId and by name; the creator Host without a row; hints keyed by name", async () => {
    const pair = await rootChild();
    cleanup.push(pair.close);
    const r = pair.root.daemon as unknown as Internal;
    await waitFor(() => r.children.has("child"), 10_000);
    const { ref } = await answered(pair.root.addr, pair.child, "dedup-worker");
    const link = r.children.get("child")!;
    // A TLS child is also known by its hostId; its `thread_hosts` row then holds the hostId.
    r.childByHostId.set("hid-child", link);
    const raw = pair.root.daemon.store;
    raw.transaction(() => {
      (raw as unknown as { db: { prepare(sql: string): { run(...a: unknown[]): unknown } } }).db.prepare("DELETE FROM thread_hosts WHERE thread_id = ?").run(ref.threadId);
      (raw as unknown as { db: { prepare(sql: string): { run(...a: unknown[]): unknown } } }).db.prepare("INSERT INTO thread_hosts(thread_id, host, since) VALUES (?, 'hid-child', 0)").run(ref.threadId);
    });
    raw.threadHosts.invalidateAll();
    const sent = vi.spyOn(link, "notifyBatched");
    r.replicationHints.clear();
    r.fanOutToChildren(probe(ref.threadId, "probe-dedup"));
    expect(sent.mock.calls.filter(([method, wire]) => method === "thread/events" && wire.includes("probe-dedup"))).toHaveLength(1);
    expect([...r.replicationHints.keys()]).toEqual(["child"]);

    // No row at all: the registry and the creator still reach it (never less than before).
    raw.transaction(() => (raw as unknown as { db: { prepare(sql: string): { run(...a: unknown[]): unknown } } }).db.prepare("DELETE FROM thread_hosts WHERE thread_id = ?").run(ref.threadId));
    raw.threadHosts.invalidateAll();
    sent.mockClear();
    r.fanOutToChildren(probe(ref.threadId, "probe-no-row"));
    expect(sent.mock.calls.filter(([, wire]) => wire.includes("probe-no-row"))).toHaveLength(1);
    // That target is assigned here and has no row: the counter that flags a gap in the rules.
    expect(pair.root.daemon.replicationHealth().fanout.registryAssignedNoRow).toBeGreaterThan(0);
  }, 60_000);

  it("N36: a target reached through the registry alone counts as registry-only, not as a missing row, until it is assigned", async () => {
    const pair = await rootChild();
    cleanup.push(pair.close);
    const r = pair.root.daemon as unknown as Internal;
    await waitFor(() => r.children.has("child"), 10_000);
    const { worker } = await answered(pair.root.addr, pair.child, "routed-worker");
    const agentId = pair.root.daemon.registry.all().find((a) => a.name === "routed-worker")!.agentId;
    void worker;
    // Routed, not yet assigned: the target's Host is known only to the registry.
    r.metas.set("T-ROUTED", { targets: [agentId], from: { host: "root" } } as never);
    const before = pair.root.daemon.replicationHealth().fanout;
    const sent = vi.spyOn(r.children.get("child")!, "notifyBatched");
    r.fanOutToChildren(probe("T-ROUTED", "probe-routed"));
    expect(sent.mock.calls.filter(([, wire]) => wire.includes("probe-routed"))).toHaveLength(1);
    const after = pair.root.daemon.replicationHealth().fanout;
    expect(after.registryOnly).toBe(before.registryOnly + 1);
    expect(after.registryAssignedNoRow).toBe(before.registryAssignedNoRow);
    r.metas.delete("T-ROUTED");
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
});
