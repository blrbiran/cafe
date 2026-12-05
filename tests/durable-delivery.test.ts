import { afterEach, describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { RpcError } from "@cafe/protocol/peer";
import type { OrderAssignmentDelivery } from "@cafe/protocol";
import { CafeClient, type OrderHandle } from "@cafe/protocol/client";
import { managedAgentResumeStore } from "@cafe/protocol/cafe-file";
import { FAST, customer, identity, startDaemon, waitFor } from "./helpers.ts";
import { startEnrolledChild } from "./tls-helpers.ts";

/**
 * K1b C first slice (fixture-gated). The obligation exists before the assignment is appended; the
 * receiver enqueues by assignment ID, so a retried `order/relay-durable` returns the same applied
 * events and never runs the Order twice. A production Home gains no table and no handler.
 */

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

const timing = { ...FAST, ackTimeoutMs: 2000, linkConnectTimeoutMs: 1500, linkIdleMs: 60_000 };

const hasTable = (home: string, table: string) => {
  const db = new DatabaseSync(join(home, "cafe.db"));
  try {
    return (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).some((r) => r.name === table);
  } finally { db.close(); }
};

describe("durable delivery obligation (K1b C, fixture)", () => {
  it("keeps the table and feature out of a production daemon", async () => {
    const root = await startDaemon("durable-prod", { config: { mode: "root", security: { mode: "tls", tls: { port: 0 } } }, timing });
    cleanups.push(root.stop);
    expect(root.daemon.features()).not.toContain("host-delivery-v1");
    expect(hasTable(root.home, "outbound_deliveries")).toBe(false);
  });

  it("fails the target before the append when the obligation table is full", async () => {
    const root = await startDaemon("durable-full", { config: { mode: "root", security: { mode: "tls", tls: { port: 0 } } }, assignmentRelayFixture: true, deliveryFixture: true, timing });
    cleanups.push(root.stop);
    const child = await startEnrolledChild(root, "durable-full-child", { assignmentRelayFixture: true, deliveryFixture: true, timing });
    cleanups.push(child.stop);
    const workerClient = new CafeClient({ daemon: child.addr, resumeStore: managedAgentResumeStore(join(child.home, "agent-identities", "full-worker.json")) });
    cleanups.push(() => workerClient.close());
    let delivered = 0;
    workerClient.onOrder((h: OrderHandle) => { delivered += 1; void h.ack().then(() => h.reply("ok")).catch(() => {}); });
    await workerClient.connect(identity("full-worker"));
    await waitFor(() => root.daemon.registry.all().some((agent) => agent.name === "full-worker"), 8000);

    // Stand in for a full table: the limit is enforced by count.
    const store = root.daemon.store as unknown as { db: import("node:sqlite").DatabaseSync };
    const now = Date.now();
    const insert = store.db.prepare(`INSERT INTO outbound_deliveries(obligation_id, target_host_id, order_id, thread_id, assignment_id, event_ids_json, payload_json, created_at, attempts)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)`);
    store.db.exec("BEGIN");
    for (let i = 0; i < 5000; i++) insert.run(`o${i}`, "host", "order", "thread", `a${i}`, "[]", "{}", now);
    store.db.exec("COMMIT");

    const caller = await customer(root.addr);
    cleanups.push(() => caller.close());
    const result = await caller.ask({ body: "must be refused before append", to: "full-worker" });
    await waitFor(() => !!root.daemon.thread(result.threadId)?.events.some(({ event }) =>
      event.type === "order.failed" && event.reason.includes("cannot reserve durable delivery")), 8000);
    // No assignment reached the receiver and no delivery happened.
    expect(delivered).toBe(0);
    expect(root.daemon.store.countOutboundDeliveries()).toBe(5000);
  });

  it("retries the same assignment through the receiver without running it twice", async () => {
    const root = await startDaemon("durable-root", { config: { mode: "root", security: { mode: "tls", tls: { port: 0 } } }, assignmentRelayFixture: true, deliveryFixture: true, timing });
    cleanups.push(root.stop);
    const child = await startEnrolledChild(root, "durable-child", { assignmentRelayFixture: true, deliveryFixture: true, timing });
    cleanups.push(child.stop);
    await waitFor(() => root.daemon.daemons().some((daemon) => daemon.host === "durable-child" && daemon.online), 8000);
    expect(root.daemon.features()).toContain("host-delivery-v1");
    expect(hasTable(root.home, "outbound_deliveries")).toBe(true);

    // A durable worker registers with a resume store, so the fixture's strict path accepts it.
    const workerClient = new CafeClient({ daemon: child.addr, resumeStore: managedAgentResumeStore(join(child.home, "agent-identities", "durable-worker.json")) });
    cleanups.push(() => workerClient.close());
    workerClient.onOrder((h: OrderHandle) => { void h.ack().then(() => h.reply("ok")).catch(() => {}); });
    await workerClient.connect(identity("durable-worker"));

    // Hold the receiver's handoff so the sender's request is genuinely in flight when we inspect it.
    let held = 0;
    let releases = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    type Transfer = (order: { body: string }, agentId: string, proof: OrderAssignmentDelivery, from?: boolean) => Promise<string[]>;
    const internals = child.daemon as unknown as { performStrictTransfer: Transfer };
    const original: Transfer = internals.performStrictTransfer.bind(child.daemon);
    internals.performStrictTransfer = async (order, agentId, proof, from) => {
      if (order.body === "durable retry" && held === 0) { held += 1; await gate; releases += 1; }
      return original(order, agentId, proof, from);
    };
    cleanups.push(() => { internals.performStrictTransfer = original; });

    const caller = await customer(root.addr);
    cleanups.push(() => caller.close());
    const result = await caller.ask({ body: "durable retry", to: "durable-worker" });
    await waitFor(() => held === 1, 8000);

    // Count actual deliveries to the Agent, not just journal rows: a retried relay must not hand
    // the same Order to the runtime a second time.
    type Notify = (order: { orderId: string }, agentId: string, peer: unknown, assignment: unknown) => void;
    const notifyInternals = child.daemon as unknown as { notifyLocal: Notify };
    const realNotify = notifyInternals.notifyLocal.bind(child.daemon);
    let deliveries = 0;
    notifyInternals.notifyLocal = (order, agentId, peer, assignment) => {
      if (order.orderId === result.orderId) deliveries += 1;
      realNotify(order, agentId, peer, assignment);
    };
    cleanups.push(() => { notifyInternals.notifyLocal = realNotify; });

    // The sender has an outstanding obligation for this exact assignment, with both event IDs.
    await waitFor(() => root.daemon.store.listOutboundDeliveries().some((row) => row.orderId === result.orderId), 8000);
    const row = root.daemon.store.listOutboundDeliveries().find((r) => r.orderId === result.orderId)!;
    expect(row.eventIds).toHaveLength(2);
    expect(row.targetHostId).toBe(child.daemon.hostId);

    // Re-send the same payload directly: the receiver must answer with the same applied list and
    // must not schedule the Order again.
    const payload = JSON.parse(row.payloadJson) as { order: { threadId: string }; agentId: string; assignment: OrderAssignmentDelivery };
    const childPeer = (root.daemon as unknown as { children: Map<string, { meta: { host?: string } }> }).children.get("durable-child")! as unknown as import("@cafe/protocol/peer").Peer;
    const again = await childPeer.request<{ applied: string[] }>("order/relay-durable", payload, 4000);
    expect(again.applied).toEqual(row.eventIds);
    expect(held).toBe(1);
    expect(deliveries).toBe(0); // the first transfer is still held

    release();
    await waitFor(() => releases === 1, 8000);
    await waitFor(() => deliveries === 1, 8000);
    await new Promise((r) => setTimeout(r, 100));
    expect(deliveries).toBe(1);
    await waitFor(() => !root.daemon.store.getOutboundDelivery(row.assignmentId), 8000);
  }, 30_000);
});