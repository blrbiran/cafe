import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Methods, type OrderAssignment, type ThreadEnvelope } from "@cafe/protocol";
import { Peer, RpcError } from "@cafe/protocol/peer";
import { Store } from "../packages/daemon/src/store.ts";
import { barista, customer, identity, startDaemon } from "./helpers.ts";

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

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
    daemon.daemon.on("thread", ({ event }) => { if (event.type === "order.assigned") published = true; });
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
      const created = events.find((env) => env.orderId === order.orderId && env.event.type === "order.created")!;
      const assigned = events.find((env) => env.orderId === order.orderId && env.event.type === "order.assigned");
      expect(assigned).toBeDefined();
      expect(assigned!.event).toMatchObject({
        type: "order.assigned",
        assignment: {
          assignmentId: expect.any(String),
          targetAgentId: agentId,
          targetHostId: expect.any(String),
          bodyHash: expect.stringMatching(/^[a-f0-9]{64}$/),
        },
      });
      expect(assigned!.event).not.toHaveProperty("assignment.body");
      expect(assigned!.event).not.toHaveProperty("assignment.history");
      const routed = events.find((env) => env.orderId === order.orderId && env.event.type === "order.routed");
      expect((routed?.event as any)?.deadlineAt).toBe(order.createdAt + 60_000);
      expect((assigned!.event as any).assignment.deadlineAt).toBe(order.createdAt + 60_000);
      expect((proof.assignment as any).deadlineAt).toBe(order.createdAt + 60_000);
      expect(assigned!.eventId).toBe(proof.assignmentEventId);
      expect(proof).toMatchObject({
        assignment: (assigned!.event as Extract<ThreadEnvelope["event"], { type: "order.assigned" }>).assignment,
        ownerHostId: expect.any(String),
        orderCreatedEventId: created.eventId,
        assignmentEventId: assigned!.eventId,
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
  it.each(["unwritten", "complete", "torn"] as const)("reconciles %s assignment append failures without false dispatch", async (mode) => {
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
    app.on("thread", (env) => { if (env.event.type === "order.assigned") published.push(env.eventId); });
    let attempt!: { file: string; env: ThreadEnvelope; before: Buffer; suffix: string };
    const spy = vi.spyOn(app.store, "appendEvent").mockImplementation((file, env) => {
      if (env.event.type !== "order.assigned") return append(file, env);
      // Round 93 group commit: the Thread's earlier events reach the journal when their group commits,
      // after this call. The file-level fault is therefore injected right after that commit (a
      // microtask queued behind it): the writer died while appending the assignment line.
      const fault = (suffix: string) => queueMicrotask(() => {
        attempt = { file, env, before: existsSync(file) ? readFileSync(file) : Buffer.alloc(0), suffix };
        if (suffix) appendFileSync(file, suffix);
      });
      if (mode === "complete") {
        // The row is written, then the call fails inside the event's savepoint: rolled back (Round 93).
        append(file, env);
        fault("");
        throw new Error("assignment append fault");
      }
      const line = JSON.stringify(env);
      fault(mode === "torn" ? line.slice(0, -3) : "");
      throw new Error("assignment append fault");
    });
    try {
      await expect(caller.ask({ body: "write the parser", to: "worker" })).rejects.toThrow("assignment append fault");
    } finally {
      spy.mockRestore();
    }
    const { file, env, before, suffix } = attempt;
    if (env.event.type !== "order.assigned") throw new Error("expected the attempted assignment");
    const id = env.event.assignment.assignmentId;
    expect(app.store.ownerDelivery.get("assignment", id, env.threadId)).toMatchObject({ body: "write the parser" });
    // Round 85: reading the Thread imports the file, and importing a torn tail terminates it with one
    // separator LF. Compare the bytes the test wrote as a prefix rather than exact equality.
    const written = Buffer.concat([before, Buffer.from(suffix)]);
    const sameOrTerminated = (now: Buffer) =>
      now.length === written.length || (now.length === written.length + 1 && now[now.length - 1] === 0x0a && now.subarray(0, written.length).equals(written));
    expect(readFileSync(file).subarray(0, Math.min(readFileSync(file).length, written.length)).length).toBeGreaterThan(0);
    expect(sameOrTerminated(readFileSync(file))).toBe(true);
    expect(arm).not.toHaveBeenCalled();
    expect(deliver).not.toHaveBeenCalled();
    expect(published).toEqual([]);
    if (mode === "complete") {
      // Round 93 (events/journal core §3.4): the append and everything after it are one transaction,
      // so a fault after a complete append rolls the event back — nothing reached the file and
      // nothing was published. It is the "unwritten" case now, and is retried under a fresh id.
      expect(suffix).toBe("");
      expect(app.store.findEventById(file, env.eventId)).toBeUndefined();
    }
    // Round 93 group commit: the file fault lands after the failed call returned, so the read that
    // used to import it inside the call happens here (reading a Thread imports its file, Round 85).
    app.thread(env.threadId);
    internal.dispatch(internal.tracking.get(env.orderId), worker.rec.agentId);
    // Round 85: the SQLite transaction is the commit point, so the arms collapse. Round 93: `complete`
    // throws inside the event's one transaction, so it rolled back and is retried like `unwritten`; a torn or unterminated file is a
    // fault injected *around* the store (the event never committed) and is simply retried. Either
    // way exactly one assignment survives, and the dispatcher never sends one it cannot prove.
    {
      const assignments = app.thread(env.threadId)!.events.filter(({ event }) => event.type === "order.assigned");
      expect(assignments).toHaveLength(1);
      expect(deliver).toHaveBeenCalledOnce();
      expect(deliver.mock.calls[0]?.[2]).toMatchObject({ assignmentEventId: assignments[0]!.eventId });
      // Round 85: "complete" and "no-newline" both put a full, parseable line in the file, and the
      // import accepts a final line without its terminator — so both are found and keep the original
      // id. "unwritten" and "torn" leave nothing the import can read as an envelope, so those arms
      // are retried under a fresh id.
      expect(assignments[0]!.eventId).not.toBe(env.eventId);
    }
  });

  it.each(["unchanged", "rebound", "closed"] as const)("revalidates assignment after preflight (%s)", async (mode) => {
    const daemon = await startDaemon("assignment-preflight", { mode: "root" });
    cleanup.push(daemon.stop);
    const worker = await barista(daemon.addr, identity("worker"));
    cleanup.push(() => worker.client.close());
    const caller = await customer(daemon.addr);
    cleanup.push(() => caller.close());
    const app = daemon.daemon;
    const internal = app as any;
    type Preflight = { ready: true; features: string[] };
    let release!: (value: Preflight) => void;
    const preflight = new Promise<Preflight>((resolve) => { release = resolve; });
    vi.spyOn(internal, "assignmentRelayMode").mockReturnValue("strict");
    vi.spyOn(internal, "preflightAssignmentRoute").mockReturnValue(preflight);
    const writePrivate = vi.spyOn(app.store.ownerDelivery, "put");
    const arm = vi.spyOn(internal.orders, "armAck");
    const deliver = vi.spyOn(internal, "deliver").mockImplementation(() => {});
    const ref = await caller.ask({ to: "worker", body: "assignment after preflight" });
    expect(writePrivate).not.toHaveBeenCalled();
    if (mode === "rebound") vi.spyOn(internal, "assignmentTargetHostId").mockReturnValue("changed-host-identity");
    if (mode === "closed") await caller.cancel(ref.threadId, ref.orderId);
    const loadFullMeta = vi.spyOn(app.store.threads, "get");
    release({ ready: true, features: [] });
    await new Promise<void>((done) => setImmediate(done));
    if (mode === "unchanged") expect(loadFullMeta.mock.calls).toHaveLength(0);
    const assigned = app.thread(ref.threadId)!.events.filter(({ event }) => event.type === "order.assigned");
    expect(assigned).toHaveLength(mode === "unchanged" ? 1 : 0);
    expect(writePrivate).toHaveBeenCalledTimes(mode === "unchanged" ? 1 : 0);
    expect(arm).toHaveBeenCalledTimes(mode === "unchanged" ? 1 : 0);
    expect(deliver).toHaveBeenCalledTimes(mode === "unchanged" ? 1 : 0);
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
      if (env.event.type === "order.assigned") {
        const { assignment } = env.event;
        const origin = new Peer({ send() {}, close() {} });
        origin.meta.host = env.host;
        origin.bindHostIdentity({ hostId: assignment.targetHostId, keyFingerprint: "fixture" });
        app.recordEvent({ ...env, eventId: "recipient-rejected-assignment", eventHostId: assignment.targetHostId, event: {
          type: "order.dispatch-failed", agentId: assignment.targetAgentId, assignmentId: assignment.assignmentId, reason: "fixture recipient refused the dispatch",
        } }, { from: origin });
        expect(app.store.pending.list(env.threadId).map(({ eventId }) => eventId)).toContain("recipient-rejected-assignment");
      }
      return append(file, env);
    });
    const ref = await caller.ask({ to: "worker", body: "assignment with pending failure" });
    expect(app.thread(ref.threadId)!.events.map(({ event }) => event.type)).toEqual([
      "order.created", "order.routed", "order.assigned", "order.dispatch-failed", "order.failed", "order.closed",
    ]);
    expect(app.store.pending.list(ref.threadId)).toEqual([]);
    expect(deliver).not.toHaveBeenCalled();
  });

  it("rejects reuse of an assignment ID for a different target payload", () => {
    const home = mkdtempSync(join(tmpdir(), "cafe-assignment-conflict-"));
    cleanup.push(() => rmSync(home, { recursive: true, force: true }));
    const store = new Store(home);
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
