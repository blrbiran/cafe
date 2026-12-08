import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import type { Attachment, CreateOrderParams } from "@cafe/protocol";
import { RpcError } from "@cafe/protocol/peer";
import { join } from "node:path";
import { CafeClient, keepAlive } from "@cafe/protocol/client";
import { managedAgentResumeStore } from "@cafe/protocol/cafe-file";
import { FAST, barista, customer, identity, startDaemon, untilClosed, waitFor } from "./helpers.ts";
import { startEnrolledChild } from "./tls-helpers.ts";

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

const timing = { ...FAST, ackTimeoutMs: 2000, linkConnectTimeoutMs: 1500, linkIdleMs: 60_000 };

async function stagedUpload(addr: string): Promise<Attachment> {
  const res = await fetch(`http://${addr}/api/artifacts?name=notes.txt&mime=text%2Fplain`, { method: "POST", body: "验证附件" });
  expect(res.status).toBe(200);
  return (await res.json() as { attachment: Attachment }).attachment;
}

async function durableWorker(daemon: Awaited<ReturnType<typeof startDaemon>>) {
  const client = new CafeClient({ daemon: daemon.addr, resumeStore: managedAgentResumeStore(join(daemon.home, "agent-identities", "strict-worker.json")) });
  cleanup.push(() => client.close());
  client.onOrder((h) => {
    const stop = keepAlive(h, FAST.heartbeatIntervalMs);
    void h.ack().then(() => h.reply(`worker says: ${h.order.body}`)).catch(() => {}).finally(stop);
  });
  const rec = await client.connect(identity("worker"));
  return { client, rec: rec! };
}

describe("fixture-gated assignment relay", () => {
  it("keeps strict capabilities out of normal daemons and exposes them only to fixtures", async () => {
    const normal = await startDaemon("relay-normal");
    cleanup.push(normal.stop);
    expect(normal.daemon.features()).not.toContain("assignment-relay-v1");
    expect(normal.daemon.features()).not.toContain("assignment-receipt-v1");

    const fixture = await startDaemon("relay-fixture", { assignmentRelayFixture: true });
    cleanup.push(fixture.stop);
    expect(fixture.daemon.features()).toContain("assignment-relay-v1");
    expect(fixture.daemon.features()).not.toContain("assignment-receipt-v1");
  });

  it.each([false, true])("fails unsupported strict delivery before committing an assignment (capable Host: %s)", async (hostSupportsRelay) => {
    const root = await startDaemon("relay-incompatible-root", { config: { mode: "root", security: { mode: "tls", tls: { port: 0 } } }, assignmentRelayFixture: true, timing });
    cleanup.push(root.stop);
    const child = await startEnrolledChild(root, "relay-incompatible-child", { timing, assignmentRelayFixture: hostSupportsRelay });
    cleanup.push(child.stop);
    await waitFor(() => root.daemon.daemons().some((daemon) => daemon.host === "relay-incompatible-child" && daemon.online));
    let deliveries = 0;
    const worker = await barista(child.addr, identity("worker"), async () => { deliveries += 1; });
    cleanup.push(() => worker.client.close());
    await waitFor(() => root.daemon.registry.all().some((agent) => agent.agentId === worker.rec.agentId));

    const caller = await customer(root.addr);
    cleanup.push(() => caller.close());
    const result = await caller.ask({ body: "must not downgrade", to: "worker" });
    const events = await untilClosed(caller, result.threadId, result.orderId);
    expect(events.find((event) => event.orderId === result.orderId && event.event.type === "order.assigned")).toBeUndefined();
    const reason = hostSupportsRelay ? "durable assignment receipts" : "strict assignment relay";
    expect(events.some((event) => event.orderId === result.orderId && event.event.type === "order.failed" && event.event.reason.includes(reason))).toBe(true);
    expect(deliveries).toBe(0);
  });

  it("uses acknowledged strict relay through the Root and records the assignment mode", async () => {
    const root = await startDaemon("relay-root", { config: { mode: "root", security: { mode: "tls", tls: { port: 0 } } }, assignmentRelayFixture: true, timing });
    cleanup.push(root.stop);
    const child = await startEnrolledChild(root, "relay-child", { assignmentRelayFixture: true, timing });
    cleanup.push(child.stop);
    await waitFor(() => root.daemon.daemons().some((daemon) => daemon.host === "relay-child" && daemon.online));
    const worker = await durableWorker(child);
    await waitFor(() => root.daemon.registry.all().some((agent) => agent.agentId === worker.rec.agentId));

    const caller = await customer(root.addr);
    cleanup.push(() => caller.close());
    const result = await caller.ask({ body: "strict root delivery", to: "worker" });
    const events = await untilClosed(caller, result.threadId, result.orderId);
    const assigned = events.find((event) => event.orderId === result.orderId && event.event.type === "order.assigned");
    expect(assigned?.event).toMatchObject({ type: "order.assigned", assignment: { relayMode: "strict" } });
    expect(events.some((event) => event.event.type === "order.replied" && event.event.text === "worker says: strict root delivery")).toBe(true);
  });

  it("records a relay timeout despite a durable recipient and Agent ACK when the child response is lost", async () => {
    const root = await startDaemon("relay-loss-root", { mode: "root", bind: "127.0.0.1",
      config: { security: { mode: "tls", tls: { port: 0 } } }, assignmentRelayFixture: true, timing: { ...timing, ackTimeoutMs: 4000 } });
    cleanup.push(root.stop);
    const child = await startEnrolledChild(root, "relay-loss-child", { assignmentRelayFixture: true, timing });
    cleanup.push(child.stop);
    const worker = new CafeClient({ daemon: child.addr, resumeStore: managedAgentResumeStore(join(child.home, "loss-worker.json")) });
    cleanup.push(() => worker.close());
    let receivedOrder: string | undefined;
    let stops: (() => void) | undefined;
    worker.onOrder((h) => {
      receivedOrder = h.order.orderId;
      stops = keepAlive(h, FAST.heartbeatIntervalMs);
      void h.ack().catch(() => {});
    });
    cleanup.push(() => stops?.());
    const rec = (await worker.connect(identity("worker")))!;
    await waitFor(() => root.daemon.registry.all().some((agent) => agent.agentId === rec.agentId));

    type RelayResponse = { result?: { accepted?: boolean; assignmentId?: string } };
    const uplink = (child.daemon as unknown as { uplink?: { respond: (r: RelayResponse) => void } }).uplink;
    expect(uplink).toBeDefined();
    const respond = uplink!.respond.bind(uplink);
    const suppressed: string[] = [];
    const drop = vi.spyOn(uplink!, "respond").mockImplementation((frame) => {
      const result = frame.result;
      if (result?.accepted === true && result.assignmentId) suppressed.push(result.assignmentId);
      else respond(frame);
    });
    const caller = await customer(root.addr);
    cleanup.push(() => caller.close());
    try {
      const result = await caller.ask({ body: "relay response loss control", to: "worker" });
      const events = await untilClosed(caller, result.threadId, result.orderId);
      const assigned = events.find((e) => e.event.type === "order.assigned");
      if (assigned?.event.type !== "order.assigned") throw new Error("assignment was not recorded");
      const assignmentId = assigned.event.assignment.assignmentId;
      expect(suppressed).toEqual([assignmentId]);
      expect(receivedOrder).toBe(result.orderId);
      expect(child.daemon.store.getRecipientAssignment(assignmentId)).toMatchObject({ orderId: result.orderId, targetAgentId: rec.agentId });
      expect(child.daemon.store.getRecipientAssignmentReceipt(assignmentId)).toMatchObject({ assignmentId, agentId: rec.agentId });
      expect(child.daemon.thread(result.threadId)?.events.filter(({ eventId }) => eventId === assigned.eventId)).toHaveLength(1);
      const ack = events.findIndex((e) => e.event.type === "order.acked" && e.event.agentId === rec.agentId);
      const failed = events.findIndex((e) => e.event.type === "order.failed" && e.event.reason === "assignment/relay timed out after 4000ms");
      expect(ack, JSON.stringify(events.map(({ event }) => event))).toBeGreaterThanOrEqual(0);
      expect(failed, JSON.stringify(events.map(({ event }) => event))).toBeGreaterThan(ack);
    } finally {
      drop.mockRestore();
      stops?.();
    }
  });

  it("keeps the original Order active when strict replacement cannot use the new Agent", async () => {
    const root = await startDaemon("relay-replacement", { config: { mode: "root", security: { mode: "tls", tls: { port: 0 } } }, assignmentRelayFixture: true, timing });
    cleanup.push(root.stop);
    const worker = new CafeClient({ daemon: root.addr, resumeStore: managedAgentResumeStore(join(root.home, "agent-identities", "held-worker.json")) });
    cleanup.push(() => worker.close());
    worker.onOrder((h) => { void h.ack().catch(() => {}); });
    await worker.connect(identity("original-worker"));
    const incompatible = await barista(root.addr, identity("legacy-worker"));
    cleanup.push(() => incompatible.client.close());
    const caller = await customer(root.addr);
    cleanup.push(() => caller.close());
    const first = await caller.ask({ body: "hold the original Order", to: "original-worker" });
    await waitFor(() => root.daemon.thread(first.threadId)?.meta.status === "working");
    const attachment = await stagedUpload(root.addr);
    const privateWrites = vi.spyOn(root.daemon.store, "putOwnerDeliveryData");
    await expect(caller.ask({ body: "try a replacement", threadId: first.threadId, replaceOrderId: first.orderId, to: "legacy-worker", attachments: [attachment] }))
      .rejects.toMatchObject({ code: "unsupported_capability" });
    expect(root.daemon.thread(first.threadId)?.meta).toMatchObject({ orderId: first.orderId, status: "working" });
    expect(root.daemon.thread(first.threadId)?.events.some(({ event }) => event.type === "order.replaced")).toBe(false);
    expect(root.daemon.store.artifacts.get(attachment.id)?.threadId).toBeUndefined();
    expect(readFileSync(root.daemon.artifacts.path(attachment), "utf8")).toBe("验证附件");
    expect(privateWrites).not.toHaveBeenCalled();
  });

  it.each(["stable", "upload claimed", "target moved", "prior closed", "drained"] as const)("revalidates a prepared replacement after strict preflight: %s", async (scenario) => {
    const root = await startDaemon("held-replacement", { config: { mode: "root", security: { mode: "tls", tls: { port: 0 } } }, assignmentRelayFixture: true, timing });
    cleanup.push(root.stop);
    const original = new CafeClient({ daemon: root.addr, resumeStore: managedAgentResumeStore(join(root.home, "agent-identities", "original.json")) });
    cleanup.push(() => original.close());
    original.onOrder((h) => { void h.ack().catch(() => {}); });
    await original.connect(identity("original-worker"));
    const worker = await durableWorker(root);
    const ownerKey = "d".repeat(64);
    const headers = { "content-type": "application/json", "x-cafe-order-owner": ownerKey };
    const post = async (p: Partial<CreateOrderParams> & { body: string }) => {
      const res = await fetch(`http://${root.addr}/api/orders`, { method: "POST", headers, body: JSON.stringify(p) });
      const body = await res.json() as { orderId: string; threadId: string; error: string; message: string };
      if (!res.ok) throw new RpcError(body.error, body.message);
      return body;
    };
    const first = await post({ body: "old round", to: "original-worker" });
    await waitFor(() => root.daemon.thread(first.threadId)?.meta.status === "working");
    const attachment = await stagedUpload(root.addr);

    type Preflight = (p: { orderId: string; agentId: string }) => Promise<{ ready: true; features: string[] }>;
    const internal = root.daemon as unknown as { preflightAssignmentRoute: Preflight; deliver: (...args: unknown[]) => void };
    const preflight = internal.preflightAssignmentRoute.bind(internal);
    let openGate!: () => void;
    const gate = new Promise<void>((resolve) => { openGate = resolve; });
    let attemptedId: string | undefined;
    const hold = vi.spyOn(internal, "preflightAssignmentRoute").mockImplementation(async (params) => {
      const ready = await preflight(params);
      if (params.agentId === worker.rec.agentId && !attemptedId) {
        attemptedId = params.orderId;
        await gate;
      }
      return ready;
    });
    const privateWrites = vi.spyOn(root.daemon.store, "putOwnerDeliveryData");
    const ownerWrites = vi.spyOn(root.daemon.store, "setKv");
    const deliver = vi.spyOn(internal, "deliver");
    let publishedBeforeDelivery = false;
    root.daemon.on("thread", ({ event }) => {
      if (event.type === "order.replaced") publishedBeforeDelivery = deliver.mock.calls.length === 0;
    });
    const pending = post({ body: "new round", threadId: first.threadId, replaceOrderId: first.orderId, to: "worker", attachments: [attachment] });
    void pending.catch(() => {});
    let claimant: string | undefined;
    try {
      await waitFor(() => attemptedId !== undefined);
      expect(root.daemon.thread(first.threadId)?.meta.orderId).toBe(first.orderId);
      const before = root.daemon.store.artifacts.get(attachment.id)?.threadId;
      const earlyPrivate = privateWrites.mock.calls.length;
      const earlyOwner = ownerWrites.mock.calls.some(([key]) => key === `cancel-owner:${attemptedId}`);
      if (scenario === "upload claimed") {
        claimant = (await post({ body: "claim upload", to: "original-worker", attachments: [attachment] })).threadId;
      } else if (scenario === "target moved") {
        root.daemon.registry.upsert([{ ...worker.rec, host: "unbound-host" }]);
      } else if (scenario === "prior closed") {
        const res = await fetch(`http://${root.addr}/api/threads/${first.threadId}/cancel`, { method: "POST", headers, body: JSON.stringify({ orderId: first.orderId }) });
        expect(res.status).toBe(200);
        await res.text();
      } else if (scenario === "drained") {
        await root.daemon.drain(0);
      }
      expect(before).toBeUndefined();
      expect(earlyPrivate).toBe(0);
      expect(earlyOwner).toBe(false);
    } finally {
      openGate();
    }
    try {
      if (scenario === "stable") {
        const next = await pending;
        await waitFor(() => root.daemon.closingEvent(next.threadId, next.orderId) !== undefined);
        const events = root.daemon.thread(next.threadId)!.events;
        const replaced = events.find((env) => env.orderId === next.orderId && env.event.type === "order.replaced");
        expect(replaced?.event).toMatchObject({ previousOrderId: first.orderId, order: { attachments: [attachment] } });
        expect(root.daemon.closingEvent(first.threadId, first.orderId)).toMatchObject({ eventId: `${replaced!.eventId}:previous`, event: { status: "cancelled" } });
        expect(events).toContainEqual(expect.objectContaining({ orderId: next.orderId, event: expect.objectContaining({ type: "order.replied", text: "worker says: new round" }) }));
        expect(root.daemon.store.artifacts.get(attachment.id)?.threadId).toBe(first.threadId);
        expect(publishedBeforeDelivery).toBe(true);
      } else {
        const code = { "upload claimed": "bad_request", "target moved": "assignment_unavailable", "prior closed": "stale_order", drained: "daemon_draining" }[scenario];
        await expect(pending).rejects.toMatchObject({ code });
        expect(root.daemon.thread(first.threadId)?.meta.orderId).toBe(first.orderId);
        expect(root.daemon.store.artifacts.get(attachment.id)?.threadId).toBe(claimant);
        expect(ownerWrites.mock.calls.some(([key]) => key === `cancel-owner:${attemptedId}`)).toBe(false);
      }
    } finally {
      hold.mockRestore();
    }
  });

  it("uses acknowledged strict relay over an authenticated direct route", async () => {
    const root = await startDaemon("direct-root", { config: { mode: "root", security: { mode: "tls", tls: { port: 0 } } }, assignmentRelayFixture: true, timing });
    cleanup.push(root.stop);
    const source = await startEnrolledChild(root, "direct-source", { assignmentRelayFixture: true, timing });
    cleanup.push(source.stop);
    const recipient = await startEnrolledChild(root, "direct-recipient", { assignmentRelayFixture: true, timing });
    cleanup.push(recipient.stop);
    await waitFor(() => source.daemon.rootOnline && recipient.daemon.rootOnline);
    const worker = await durableWorker(recipient);
    await waitFor(() => source.daemon.registry.all().some((agent) => agent.agentId === worker.rec.agentId));
    await waitFor(() => (source.daemon as any).peerUrls.has("direct-recipient"));
    await root.stop();
    await waitFor(() => !source.daemon.rootOnline);

    const caller = await customer(source.addr);
    cleanup.push(() => caller.close());
    const result = await caller.ask({ body: "strict direct delivery", to: "worker" });
    const events = await untilClosed(caller, result.threadId, result.orderId);
    const assigned = events.find((event) => event.orderId === result.orderId && event.event.type === "order.assigned");
    expect(assigned?.event).toMatchObject({ type: "order.assigned", assignment: { relayMode: "strict" } });
    expect(events.some((event) => event.event.type === "order.replied" && event.event.text === "worker says: strict direct delivery")).toBe(true);
  });
});
