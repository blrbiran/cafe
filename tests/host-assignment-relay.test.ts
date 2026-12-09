import { appendFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { eventAssignments, Methods, type OrderAssignment, type ThreadEnvelope } from "@cafe/protocol";
import { Peer, RpcError } from "@cafe/protocol/peer";
import { barista, customer, identity, startDaemon, useCleanup, tempDir, waitFor } from "./helpers.ts";
import { openStore } from "./harness/store.ts";

const cleanup = useCleanup();

describe("canonical Order assignments", () => {
  it("stages a valid owner route and close until its original creation is durable", async () => {
    const receiver = await startDaemon("owner-events", { mode: "root" });
    cleanup.push(receiver.stop);
    const peer = new Peer({ send() {}, close() {} });
    peer.meta.host = "owner";
    peer.bindHostIdentity({ hostId: "owner-host-id", keyFingerprint: "fixture" });
    const routed = envelope({ type: "order.routed", decision: { targets: [], mode: "unicast", reason: "fixture", router: "rules", candidates: [] } }, "routed");
    const closed = envelope({ type: "order.closed", status: "failed" }, "closed");
    receiver.daemon.recordEvent(routed, { from: peer });
    receiver.daemon.recordEvent(closed, { from: peer });
    expect(receiver.daemon.store.pending.list("thread-1").map((env) => env.eventId)).toEqual(expect.arrayContaining(["routed", "closed"]));
    const created = envelope({ type: "order.created", order: {
      orderId: "order-1", threadId: "thread-1", kind: "order", from: { id: "requester", address: "requester", host: "owner" },
      createdAt: 100, body: "check the parser", chain: [], depth: 0, history: [], turn: 1,
    } }, "created");
    receiver.daemon.recordEvent(created, { from: peer });
    const thread = receiver.daemon.thread("thread-1");
    expect(thread?.events.map((event) => event.eventId)).toEqual(["created", "routed", "closed"]);
    expect(thread?.meta.status).toBe("failed");
    expect(receiver.daemon.store.pending.list("thread-1")).toEqual([]);
  });
  it.each([undefined, "delivery-1"])("retains an authenticated recipient failure for its exact assignment (%s)", async (assignmentId) => {
    const receiver = await startDaemon("recipient-failure", { mode: "root" });
    cleanup.push(receiver.stop);
    const owner = new Peer({ send() {}, close() {} });
    owner.meta.host = "owner";
    owner.bindHostIdentity({ hostId: "owner-host-id", keyFingerprint: "owner-fixture" });
    const target = new Peer({ send() {}, close() {} });
    target.meta.host = "target";
    target.bindHostIdentity({ hostId: "target-host-id", keyFingerprint: "target-fixture" });
    receiver.daemon.recordEvent(envelope({ type: "order.created", order: {
      orderId: "order-1", threadId: "thread-1", kind: "order", from: { id: "requester", address: "requester", host: "owner" },
      createdAt: 100, body: "check the parser", chain: [], depth: 0, history: [], turn: 1,
    } }, "created"), { from: owner });
    receiver.daemon.recordEvent(envelope({ type: "order.assigned", assignment: {
      assignmentId: "delivery-1", targetAgentId: "worker", targetHostId: "target-host-id", bodyHash: "a".repeat(64),
    } }), { from: owner });
    receiver.daemon.recordEvent({ ...envelope({ type: "order.failed", agentId: "worker", assignmentId, reason: "attachment unavailable" }, "failure"),
      host: "target", eventHostId: "target-host-id" }, { from: target });
    expect(receiver.daemon.thread("thread-1")?.events.at(-1)?.event).toMatchObject({ type: "order.failed", agentId: "worker" });
  });

  it("does not install a relay proof when the owner cannot prove the assignment is active", async () => {
    const daemon = await startDaemon("assignment-relay-status", { mode: "root" });
    cleanup.push(daemon.stop);
    const order: any = {
      orderId: "order-stale",
      threadId: "thread-stale",
      kind: "order",
      from: { id: "cli:owner", address: "owner", host: "remote-owner" },
      body: "stale task",
      createdAt: 100,
      chain: [],
      depth: 0,
      turn: 1,
      history: [],
    };
    const assignment = {
      assignmentId: "assignment-stale",
      targetAgentId: "agent-local",
      targetHostId: daemon.daemon.hostId,
      bodyHash: "a".repeat(64),
      deadlineAt: 1000,
    };
    const creation: any = {
      eventId: "event-created",
      threadId: order.threadId,
      orderId: order.orderId,
      host: "remote-owner",
      eventHostId: "owner-host-id",
      at: 100,
      event: { type: "order.created", order },
    };
    const assignmentEvent: any = {
      eventId: "event-assigned",
      threadId: order.threadId,
      orderId: order.orderId,
      host: "remote-owner",
      eventHostId: "owner-host-id",
      at: 101,
      event: { type: "order.assigned", assignment },
    };
    const request = vi.fn().mockResolvedValue({ active: false });
    const from: any = { request, hostIdentity: { hostId: "owner-host-id" }, meta: { host: "remote-owner" } };
    const recordRelayProof = (daemon.daemon as any).recordRelayProof.bind(daemon.daemon);

    const result = recordRelayProof({ assignment, ownerHostId: "owner-host-id", creation, assignmentEvent }, from);
    expect(result).toBeInstanceOf(Promise);
    await expect(result).rejects.toMatchObject({ code: "stale_order" });
    expect(request).toHaveBeenCalledWith(Methods.assignmentStatus, {
      threadId: order.threadId,
      orderId: order.orderId,
      assignmentId: assignment.assignmentId,
      targetHostId: assignment.targetHostId,
      deadlineAt: assignment.deadlineAt,
    }, 1500);
    expect(daemon.daemon.store.threads.get(order.threadId)).toBeUndefined();
  });

  it("keeps relayed proof pending when owner authority is unavailable", async () => {
    const daemon = await startDaemon("assignment-relay-pending", { mode: "root" });
    cleanup.push(daemon.stop);
    const assignment = {
      assignmentId: "assignment-pending",
      targetAgentId: "agent-local",
      targetHostId: daemon.daemon.hostId,
      bodyHash: "b".repeat(64),
      deadlineAt: 1000,
    };
    const order = {
      orderId: "order-pending", threadId: "thread-pending", kind: "order",
      from: { id: "cli:owner", address: "owner", host: "remote-owner" }, body: "pending task",
      createdAt: 100, chain: [], depth: 0, turn: 1, history: [],
    };
    const creation: any = { eventId: "created-pending", threadId: order.threadId, orderId: order.orderId, host: "remote-owner", at: 100, event: { type: "order.created", order } };
    const assignmentEvent: any = { eventId: "assigned-pending", threadId: order.threadId, orderId: order.orderId, host: "remote-owner", at: 101, event: { type: "order.assigned", assignment } };
    const from: any = { request: vi.fn().mockRejectedValue(new RpcError("assignment_pending", "owner proof unavailable")) };

    await expect(Promise.resolve((daemon.daemon as any).recordRelayProof({ assignment, ownerHostId: "owner-host-id", creation, assignmentEvent }, from)))
      .rejects.toMatchObject({ code: "assignment_pending" });
    expect(daemon.daemon.store.threads.get(order.threadId)).toBeUndefined();
  });

  it("journals the target assignment before handing it to delivery with canonical event references", async () => {
    const daemon = await startDaemon("assignment-owner", { mode: "root" });
    cleanup.push(daemon.stop);
    const worker = await barista(daemon.addr, identity("worker"));
    cleanup.push(() => worker.client.close());
    const caller = await customer(daemon.addr);
    cleanup.push(() => caller.close());

    let delivered = false;
    let published = false;
    daemon.daemon.on("thread", ({ event }) => { if (eventAssignments(event).length) published = true; });
    const internal = daemon.daemon as any;
    // Round 89 (#319 v6 P1.5): the ack lease is armed by the Order shell, so the seam this test
    // observes moved from the daemon to `daemon.orders`. The ordering it asserts is unchanged.
    const arm = internal.orders.armAck.bind(internal.orders);
    vi.spyOn(internal.orders, "armAck").mockImplementation((...args: any[]) => {
      expect(published).toBe(true);
      arm(...args);
    });
    vi.spyOn(internal, "deliver").mockImplementation((...args: any[]) => {
      const [order, agentId, proof] = args;
      const events = daemon.daemon.thread(order.threadId)!.events;
      // v14 L9: a route known at creation (`to:`) is carried by `order.created` with its assignment.
      const created = events.find((env) => env.orderId === order.orderId && env.event.type === "order.created")!;
      expect(events.some((env) => env.event.type === "order.routed" || env.event.type === "order.assigned")).toBe(false);
      const [assignment] = eventAssignments(created.event);
      expect(assignment).toMatchObject({
        assignmentId: expect.any(String),
        targetAgentId: agentId,
        targetHostId: expect.any(String),
        bodyHash: expect.stringMatching(/^[a-f0-9]{64}$/),
      });
      expect(assignment).not.toHaveProperty("body");
      expect(assignment).not.toHaveProperty("history");
      expect((created.event as any).deadlineAt).toBe(order.createdAt + 60_000);
      expect(assignment!.deadlineAt).toBe(order.createdAt + 60_000);
      expect((proof.assignment as any).deadlineAt).toBe(order.createdAt + 60_000);
      expect(proof).toMatchObject({
        assignment,
        ownerHostId: expect.any(String),
        orderCreatedEventId: created.eventId,
        assignmentEventId: created.eventId,
      });
      delivered = true;
    });

    const result = await caller.ask({ body: "write the parser", to: "worker", deadlineMs: 60_000 });
    expect(result.decision.targets).toEqual([worker.rec.agentId]);
    expect(delivered).toBe(true);
  });

  // Round 93 group commit: the export writes only committed rows, so this daemon can no longer leave a
  // complete line for an assignment its authority rolled back; the old "no-newline" arm (a parseable
  // unterminated line of an uncommitted event) is the "complete" arm now. A foreign writer adding such
  // a line after the retry is imported like any external append (handoff, Round 93).
  // v14 L9: the initial assignment is written by the creation itself, so a fault while appending it
  // fails the request as a whole: nothing committed, nothing published or delivered, no tracking left
  // behind, and a retry creates the Order once. (Later assignments still use `order.assigned`.)
  it.each(["unwritten", "complete", "torn"] as const)("reconciles %s creation append failures without false dispatch", async (mode) => {
    const daemon = await startDaemon("assignment-retry", { mode: "root" });
    cleanup.push(daemon.stop);
    const worker = await barista(daemon.addr, identity("worker"));
    cleanup.push(() => worker.client.close());
    const caller = await customer(daemon.addr);
    cleanup.push(() => caller.close());
    const app = daemon.daemon;
    const internal = app as any;
    const append = app.store.appendEvent.bind(app.store);
    const arm = vi.spyOn(internal.orders, "armAck");
    const deliver = vi.spyOn(internal, "deliver");
    const published: string[] = [];
    app.on("thread", (env) => { published.push(env.eventId); });
    let attempt!: ThreadEnvelope;
    const spy = vi.spyOn(app.store, "appendEvent").mockImplementation((file, env) => {
      if (env.event.type !== "order.created") return append(file, env);
      attempt = env;
      if (mode === "complete") append(file, env);
      if (mode === "torn") queueMicrotask(() => appendFileSync(file, JSON.stringify(env).slice(0, -3)));
      throw new Error("creation append fault");
    });
    try {
      await expect(caller.ask({ body: "write the parser", to: "worker" })).rejects.toThrow("creation append fault");
    } finally {
      spy.mockRestore();
    }
    expect(eventAssignments(attempt.event)).toHaveLength(1);
    expect(app.thread(attempt.threadId)?.events ?? []).toEqual([]);
    expect(internal.tracking.has(attempt.orderId)).toBe(false);
    expect(arm).not.toHaveBeenCalled();
    expect(deliver).not.toHaveBeenCalled();
    expect(published).toEqual([]);

    const retried = await caller.ask({ body: "write the parser", to: "worker" });
    await waitFor(() => deliver.mock.calls.length === 1);
    const creations = app.thread(retried.threadId)!.events.filter(({ event }) => event.type === "order.created");
    expect(creations).toHaveLength(1);
    expect(deliver.mock.calls[0]?.[2]).toMatchObject({ assignmentEventId: creations[0]!.eventId });
  });

  it("does not deliver an assignment rejected during its dependent-event replay", async () => {
    const daemon = await startDaemon("assignment-replay", { mode: "root" });
    cleanup.push(daemon.stop);
    const worker = await barista(daemon.addr, identity("worker"));
    cleanup.push(() => worker.client.close());
    const caller = await customer(daemon.addr);
    cleanup.push(() => caller.close());
    const app = daemon.daemon;
    const deliver = vi.spyOn(app as any, "deliver");
    const append = app.store.appendEvent.bind(app.store);
    vi.spyOn(app.store, "appendEvent").mockImplementation((file, env) => {
      const [assignment] = eventAssignments(env.event);
      if (assignment) {
        const origin = new Peer({ send() {}, close() {} });
        origin.meta.host = env.host;
        origin.bindHostIdentity({ hostId: assignment.targetHostId, keyFingerprint: "fixture" });
        (app as any).writeRecordedEvent({ ...env, eventId: "recipient-rejected-assignment", eventHostId: assignment.targetHostId, event: {
          type: "order.dispatch-failed", agentId: assignment.targetAgentId, assignmentId: assignment.assignmentId, reason: "fixture recipient refused the dispatch",
        } }, { from: origin });
        expect(app.store.pending.list(env.threadId).map(({ eventId }) => eventId)).toContain("recipient-rejected-assignment");
      }
      return append(file, env);
    });
    const ref = await caller.ask({ to: "worker", body: "assignment with pending failure" });
    expect(app.thread(ref.threadId)!.events.map(({ event }) => event.type)).toEqual([
      "order.created", "order.dispatch-failed", "order.failed", "order.closed",
    ]);
    expect(app.store.pending.list(ref.threadId)).toEqual([]);
    expect(deliver).not.toHaveBeenCalled();
  });

  it("rejects reuse of an assignment ID for a different target payload", () => {
    const home = tempDir(cleanup, "cafe-assignment-conflict-");
    const store = openStore(home);
    const file = store.threadFile("thread-1", 100);
    const assignment: OrderAssignment = {
      assignmentId: "assignment-1",
      targetAgentId: "agent-1",
      targetHostId: "host-1",
      body: "do the task",
      history: [],
      bodyHash: "a".repeat(64),
    };
    store.appendEvent(file, envelope({ type: "order.assigned", assignment }));

    expect(() => store.appendEvent(file, envelope({
      type: "order.assigned",
      assignment: { ...assignment, targetAgentId: "agent-2", body: "different task", bodyHash: "b".repeat(64) },
    }, "assigned-conflict"))).toThrow(/assignment.*conflict/i);
  });
});

function envelope(event: ThreadEnvelope["event"], eventId = "assigned-1"): ThreadEnvelope {
  return {
    eventId,
    threadId: "thread-1",
    orderId: "order-1",
    host: "owner",
    eventHostId: "owner-host-id",
    at: 100,
    event,
  };
}

// Round 97 (#319 v13 §3.7, review #17): an assignment whose payload equals the Order stores nothing
// private; a redispatch (recovery, a retry) rebuilds it from the Order and the body hash admits it.
describe("redispatch rebuilds an unstored owner payload", () => {
  it("delivers the same Order again, checked by its body hash", async () => {
    const d = await startDaemon("redispatch", { mode: "root" });
    try {
      const worker = await barista(d.addr, identity("worker"), async () => { /* never answers */ });
      const c = await customer(d.addr);
      try {
        const res = await c.ask({ body: "rebuild me", to: "worker" });
        const internal = d.daemon as unknown as {
          tracking: Map<string, { assignments: Map<string, { assignment: { assignmentId: string } }> }>;
          dispatch(t: unknown, agentId: string): void;
          deliver(order: { body: string }, agentId: string, proof: unknown): void;
          orderInput(t: unknown, input: { kind: string; command?: string }): void;
        };
        await waitFor(() => internal.tracking.get(res.orderId)?.assignments.has(worker.rec.agentId) === true);
        const t = internal.tracking.get(res.orderId)!;
        const id = t.assignments.get(worker.rec.agentId)!.assignment.assignmentId;
        expect(d.daemon.store.ownerDelivery.get("assignment", id, res.threadId)).toBeUndefined();
        const delivered: string[] = [];
        const failed: string[] = [];
        const deliver = vi.spyOn(internal, "deliver").mockImplementation((order) => { delivered.push(order.body); });
        const input = vi.spyOn(internal, "orderInput");
        try {
          internal.dispatch(t, worker.rec.agentId);
          for (const [, arg] of input.mock.calls) if ((arg as { command?: string }).command === "fail-target") failed.push("fail");
        } finally {
          deliver.mockRestore();
          input.mockRestore();
        }
        expect(failed).toEqual([]);
        expect(delivered).toEqual(["rebuild me"]);
      } finally {
        c.close();
        worker.client.close();
      }
    } finally {
      await d.stop();
    }
  });
});
