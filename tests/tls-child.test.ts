import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { eventAssignments } from "@cafe/protocol";
import { Peer, RpcError } from "@cafe/protocol/peer";
import { CafeClient, type OrderHandle } from "@cafe/protocol/client";
import { managedAgentResumeStore } from "@cafe/protocol/cafe-file";
import { FAST, barista, customer, identity, startDaemon, untilClosed, waitFor, useCleanup } from "./helpers.ts";
import { enrollTestChild } from "./tls-helpers.ts";

/**
 * A TLS child Daemon reaching a TLS Root over `wss://` (v4-6). In its own file: the child adds the
 * Root's CA to the process-wide trust store, which would otherwise make other TLS tests in the same
 * worker pass for the wrong reason.
 */

const cleanup = useCleanup();

describe("a TLS child daemon reaches a TLS Root", () => {
  it.each([false, true])("relays a child question to a Root Barista (assignment fanout interrupted: %s)", async (interrupted) => {
    const rootHome = mkdtempSync(join(tmpdir(), "cafe-tls-root-"));
    const childHome = mkdtempSync(join(tmpdir(), "cafe-tls-child-"));
    cleanup.push(() => rmSync(rootHome, { recursive: true, force: true }), () => rmSync(childHome, { recursive: true, force: true }));

    // "check syntax" below can close by its heartbeat lease (the held worker acks and stops beating),
    // and then this test waits for that lease: a short one, but not SHORT's 600 ms.
    const timing = { ...FAST, heartbeatIntervalMs: 500 };
    const root = await startDaemon("tlsroot", { home: rootHome, mode: "root", timing, config: { security: { mode: "tls", tls: { port: 0 } } } });
    cleanup.push(root.stop);
    // Enrollment installs the Root's CA plus this child's identity certificate and pinned Root ID.
    const enrolled = await enrollTestChild(root, root.daemon.hostId, childHome, "tlschild");
    const child = await startDaemon("tlschild", {
      timing,
      home: childHome,
      config: { root: `127.0.0.1:${root.server.tlsPort}`, security: { mode: "tls", tls: { port: 0, caFingerprint: enrolled.caFingerprint, rootHostId: enrolled.rootHostId } } },
    });
    cleanup.push(child.stop);

    await waitFor(() => child.daemon.rootOnline, 10_000);
    const b = await barista(root.addr, identity("tlsbilling", { tags: ["invoice"] }));
    cleanup.push(() => b.client.close());
    const c = await customer(child.addr);
    cleanup.push(() => c.close());
    const request = { body: "the invoice total is wrong", to: "tlsbilling" };
    if (interrupted) {
      // v14 L9: the assignment is written by the creation; a fault there fails the request whole, and
      // nothing of it reaches the Root. The retry below is the one Order.
      const append = child.daemon.store.appendEvent.bind(child.daemon.store);
      const write = vi.spyOn(child.daemon.store, "appendEvent").mockImplementation((file, env) => {
        const count = append(file, env);
        if (eventAssignments(env.event).length) throw new Error("simulated interruption after assignment append");
        return count;
      });
      try {
        await expect(c.ask(request)).rejects.toThrow("simulated interruption after assignment append");
      } finally {
        write.mockRestore();
      }
    }
    const res = await c.ask(request);
    const events = await untilClosed(c, res.threadId, res.orderId);
    const created = events.find((e) => e.event.type === "order.created");
    const reply = events.find((e) => e.event.type === "order.replied");
    const assigned = child.daemon.thread(res.threadId)?.events.flatMap(({ event }) => eventAssignments(event))[0];
    if (!assigned) throw new Error("missing canonical assignment");
    const ack = events.find(({ event }) => event.type === "order.acked");
    expect(ack?.event).toMatchObject({ assignmentId: assigned.assignmentId });
    expect(reply?.event).toMatchObject({ assignmentId: assigned.assignmentId, awaitingOwner: true });
    const decision = events.find(({ event }) => event.type === "order.final-accepted");
    expect(decision).toMatchObject({
      eventHostId: child.daemon.hostId,
      event: { replyEventId: reply?.eventId, assignmentId: assigned.assignmentId, agentId: b.rec.agentId },
    });
    expect(created?.eventHostId).toBe(child.daemon.hostId);
    expect(reply).toMatchObject({ eventHostId: root.daemon.hostId, actor: { kind: "agent", principalId: b.rec.agentId }, event: { agentId: b.rec.agentId } });
    let manual: OrderHandle | undefined;
    const held = await barista(root.addr, identity("held-worker"), async (handle) => {
      manual = handle;
      await handle.ack();
    });
    cleanup.push(() => held.client.close());
    const contested = await c.ask({ body: "check competing results", to: "held-worker" });
    await waitFor(() => !!manual && child.daemon.thread(contested.threadId)?.meta.status === "working");
    const uplink = (child.daemon as unknown as { uplink: Peer }).uplink;
    // Protocol 5 (#319 v16): stored events travel the log only. Hold the log frames from the first one
    // that carries the override or the close, and every frame after it (in order), so the Root sees no
    // gap meanwhile.
    const enqueue = uplink.enqueueAfterCommit.bind(uplink);
    const heldFrames: string[] = [];
    const holdLog = vi.spyOn(uplink, "enqueueAfterCommit").mockImplementation((data) => {
      if (!heldFrames.length && !(data.includes(contested.orderId) && /"type":"order\.(overridden|closed)"/.test(data))) return enqueue(data);
      heldFrames.push(data);
    });
    try {
      child.daemon.replyAs(contested.threadId, { orderId: contested.orderId, agent: held.rec.address, text: "operator result" });
      await manual!.reply("late Agent result");
    } finally {
      holdLog.mockRestore();
    }
    expect(heldFrames.length).toBeGreaterThan(0);
    expect(root.daemon.thread(contested.threadId)?.meta.replies).toEqual([]);
    for (const frame of heldFrames) (uplink as unknown as { sendNow(data: string): void }).sendNow(frame);
    await waitFor(() => root.daemon.thread(contested.threadId)?.meta.status === "done");
    for (const d of [root, child]) {
      expect(d.daemon.thread(contested.threadId)?.meta.replies.map(({ text }) => text)).toEqual(["operator result"]);
      expect(d.daemon.store.agents.outcomes(0).filter((entry) => entry.agentId === held.rec.agentId && entry.kind === "answered")).toEqual([]);
    }

    if (!interrupted) {
      // The issuing child closes a request while the Pi on the Root has not yet seen that log frame.
      const prev = process.env.CAFE_HEADLESS;
      process.env.CAFE_HEADLESS = "1";
      let run: OrderHandle | undefined;
      const pi = await barista(root.addr, identity("slow-pi", { agent: "pi" }), async (h) => { await h.ack(); if (await h.begin()) run = h; }).finally(() => {
        if (prev === undefined) delete process.env.CAFE_HEADLESS; else process.env.CAFE_HEADLESS = prev;
      });
      cleanup.push(() => pi.client.close());
      const timed = await c.ask({ body: "absolute deadline", to: "slow-pi", deadlineMs: 1_200 });
      await waitFor(() => !!run && !!child.daemon.thread(timed.threadId)?.events.some((e) => e.event.type === "order.started"));
      const withheld: string[] = [];
      const holdExpiry = vi.spyOn(uplink, "enqueueAfterCommit").mockImplementation((data) => {
        if (!withheld.length && !(data.includes(timed.orderId) && /"type":"order\.(failed|closed)"/.test(data))) return enqueue(data);
        withheld.push(data);
      });
      try {
        const expiry = await untilClosed(c, timed.threadId, timed.orderId);
        expect(expiry.some((e) => e.event.type === "order.failed" && e.event.reason === "deadline")).toBe(true);
        expect(withheld.length).toBeGreaterThan(0);
        await run!.reply("expired Pi text");
        const history = () => child.daemon.thread(timed.threadId)!.events;
        await waitFor(() => history().some((e) => e.event.type === "order.replied" && e.event.awaitingOwner === true));
        expect(history()).not.toContainEqual(expect.objectContaining({ event: expect.objectContaining({ type: "order.final-accepted" }) }));
      } finally {
        holdExpiry.mockRestore();
        for (const frame of withheld) (uplink as unknown as { sendNow(data: string): void }).sendNow(frame);
      }
    }

    const durable = new CafeClient({ daemon: root.addr, resumeStore: managedAgentResumeStore(join(rootHome, "agent-identities", "receipt.json")) });
    cleanup.push(() => durable.close());
    let executions = 0;
    durable.onOrder((h) => {
      executions++;
      void h.ack().then(() => h.reply("receipt checkpoint recovered")).catch(() => {});
    });
    await durable.connect(identity("receipt-worker"));
    const ownerStatus = child.daemon as unknown as { answerAssignmentStatus(...args: unknown[]): Promise<{ active: boolean }> };
    const answerStatus = ownerStatus.answerAssignmentStatus.bind(ownerStatus);
    let statusChecks = 0;
    const status = vi.spyOn(ownerStatus, "answerAssignmentStatus").mockImplementation(async (...args) => {
      if (++statusChecks === 2) throw new RpcError("assignment_pending", "simulated temporary owner status failure");
      return answerStatus(...args);
    });
    try {
      const queued = await c.ask({ body: "check the receipt", to: "receipt-worker", deadlineMs: 3000 });
      const result = await untilClosed(c, queued.threadId, queued.orderId);
      // r51: one full-suite run at load ~55 saw no delivery here (not reproduced in 18 parallel runs);
      // if it recurs, the message says how the Order closed instead of a bare length mismatch.
      const why = JSON.stringify({ types: result.map(({ event }) => event.type), closed: result.find(({ event }) => event.type === "order.closed")?.event, failed: result.find(({ event }) => event.type === "order.failed")?.event, statusChecks });
      expect(result.filter(({ event }) => event.type === "order.delivered"), why).toHaveLength(1);
      expect(result.find(({ event }) => event.type === "order.final-accepted")?.event).toMatchObject({ text: "receipt checkpoint recovered" });
      expect(executions).toBe(1);
    } finally {
      status.mockRestore();
    }

    const owner = "c".repeat(64);
    const parent = await child.daemon.createOrder({ kind: "order", body: "check syntax", to: "held-worker" }, undefined, owner);
    await waitFor(() => child.daemon.thread(parent.threadId)?.meta.status === "working");
    const question = await held.client.ask({ body: "Check older syntax too?", escalate: true, parentOrderId: parent.orderId, parentThreadId: parent.threadId });
    await waitFor(() => !!child.daemon.closingEvent(question.threadId, question.orderId));
    const answer = await child.daemon.answerClarification(parent.threadId, question.threadId, { clarificationOrderId: question.orderId, text: "yes" }, owner);
    await waitFor(() => root.daemon.thread(question.threadId)?.events.some((env) => env.orderId === answer.orderId && env.event.type === "order.delivered") ?? false);
    const publication = root.daemon.thread(question.threadId)?.events.find((env) => env.orderId === answer.orderId && env.event.type === "order.created");
    const peerRequest = Peer.prototype.request;
    // An older registered Agent client omits the assignment field on its own local reply RPC.
    const legacyAgent = vi.spyOn(Peer.prototype, "request").mockImplementation(function (this: Peer, method, params, timeoutMs) {
      if (method === "order/reply") {
        const { assignmentId: _omitted, ...rest } = params as { assignmentId?: string };
        return peerRequest.call(this, method, rest, timeoutMs);
      }
      return peerRequest.call(this, method, params, timeoutMs);
    });
    try {
      await manual!.reply("syntax checked");
    } finally {
      legacyAgent.mockRestore();
    }
    await waitFor(() => !!root.daemon.closingEvent(parent.threadId, parent.orderId));
    await held.client.report({ threadId: parent.threadId, orderId: parent.orderId, text: "Syntax review complete." });
    // #265: the report is recorded asynchronously; read the journal once it is there, not before.
    await waitFor(() => child.daemon.thread(parent.threadId)?.events.some(({ event }) => event.type === "order.reported") ?? false);
    const parentEvents = child.daemon.thread(parent.threadId)?.events ?? [];
    const delivery = parentEvents.find(({ event }) => event.type === "order.delivered" && event.agentId === held.rec.agentId)?.event;
    expect(delivery?.type).toBe("order.delivered");
    expect(parentEvents.find(({ event }) => event.type === "order.reported")?.event).toMatchObject({
      agentId: held.rec.agentId,
      assignmentId: delivery?.type === "order.delivered" ? delivery.assignmentId : undefined,
    });
    expect(publication).toMatchObject({
      eventHostId: child.daemon.hostId,
      actor: { kind: "human" },
      event: { order: { parentOwnerAttestation: {
        parentOrderId: parent.orderId,
        parentThreadId: parent.threadId,
        clarificationOrderId: question.orderId,
        recipientAgentId: held.rec.agentId,
        recipientHostId: root.daemon.hostId,
        parentAssignmentId: expect.any(String),
      } } },
    });
  }, 40_000);
});