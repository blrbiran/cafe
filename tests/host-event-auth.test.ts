import { describe, expect, it } from "vitest";
import type { ThreadEnvelope } from "@cafe/protocol";
import type { Peer } from "@cafe/protocol/peer";
import { startDaemon } from "./helpers.ts";

/**
 * #223: an authenticated peer must not be able to publish an Agent result for
 * another Host by omitting the assignment ID. The legacy form is only accepted
 * when the receiving daemon can supply the exact delivery record.
 */
describe("authenticated Host event authority", () => {
  const hostId = "01JAAAAAAAAAAAAAAAAAAAAAAA";
  const peer = {
    meta: { kind: "peer", host: "other-host" },
    hostIdentity: { hostId },
    isClosed: false,
  } as unknown as Peer;

  const reply = (overrides: Partial<ThreadEnvelope> = {}, event: Record<string, unknown> = {}): ThreadEnvelope => ({
    eventId: "forged-reply",
    threadId: "thread-auth",
    orderId: "order-auth",
    host: "other-host",
    eventHostId: hostId,
    actor: { kind: "agent", principalId: "agent-1" },
    at: 1,
    event: { type: "order.replied", agentId: "agent-1", text: "forged result", final: true, ...event },
    ...overrides,
  });

  it("rejects a peer reply with no recorded assignment", async () => {
    const d = await startDaemon("host-event-auth", { mode: "root" });
    try {
      expect(() => d.daemon.recordEvent(reply(), { from: peer })).toThrowError(/recorded assignment/);
      expect(d.daemon.thread("thread-auth")).toBeUndefined();
    } finally {
      await d.stop();
    }
  });

  it("rejects a reply attributed to a different authenticated Host", async () => {
    const d = await startDaemon("host-event-auth-host", { mode: "root" });
    try {
      expect(() => d.daemon.recordEvent(reply({ eventHostId: "01JBBBBBBBBBBBBBBBBBBBBBBB" }), { from: peer }))
        .toThrowError(/authenticated Host/);
    } finally {
      await d.stop();
    }
  });

  it("stages a peer reply whose assignment has not arrived instead of accepting it", async () => {
    const d = await startDaemon("host-event-auth-pending", { mode: "root" });
    try {
      const published: string[] = [];
      d.daemon.on("thread", ({ eventId }) => published.push(eventId));
      const env = reply({}, { assignmentId: "assignment-not-yet-known" });
      const heartbeat: ThreadEnvelope = { ...env, eventId: "unproven-heartbeat", event: {
        type: "order.heartbeat", agentId: "agent-1", assignmentId: "assignment-not-yet-known",
      } };
      expect(() => d.daemon.recordEvent(heartbeat, { from: peer })).not.toThrow();
      expect(() => d.daemon.recordEvent(env, { from: peer })).not.toThrow();
      expect(published).toEqual([]);
      expect(d.daemon.store.listPendingEvents("thread-auth").map(({ eventId }) => eventId)).toEqual(["forged-reply"]);
      expect(d.daemon.thread("thread-auth")).toBeUndefined();
    } finally {
      await d.stop();
    }
  });
});
