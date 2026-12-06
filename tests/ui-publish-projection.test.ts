import { afterEach, describe, expect, it, vi } from "vitest";
import { once } from "node:events";
import WebSocket from "ws";
import { Methods, PROTOCOL_VERSION, type ThreadEnvelope, type ThreadMeta } from "@cafe/protocol";
import { Peer } from "@cafe/protocol/peer";
import { barista, customer, identity, startDaemon, untilClosed, waitFor } from "./helpers.ts";

/**
 * #319 track 2.5: one publication derives the UI view once, not once per connected browser.
 * `withClarificationState` reads the journal (answeredClarification / parentCancelled); the
 * per-connection loop used to pay that read N times for N tabs. The count is the deterministic
 * gate — no latency claim.
 */
const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
  vi.restoreAllMocks();
});

async function uiPeer(addr: string) {
  const ws = new WebSocket(`ws://${addr}/ws`);
  const peer = new Peer(ws);
  cleanup.push(() => ws.terminate());
  ws.on("message", (data) => void peer.receive(data.toString()));
  ws.on("close", () => peer.closed());
  await once(ws, "open");
  const frames: Array<{ env: ThreadEnvelope; meta?: ThreadMeta }> = [];
  peer.on(Methods.threadEvent, (p) => { frames.push(p as { env: ThreadEnvelope; meta?: ThreadMeta }); });
  await peer.request(Methods.initialize, { protocolVersion: PROTOCOL_VERSION, kind: "ui" });
  return { peer, frames };
}

describe("one UI projection per publication", () => {
  it("derives the clarification view once for three connected tabs", async () => {
    const d = await startDaemon("ui-proj", { mode: "root" });
    cleanup.push(d.stop);
    const b = await barista(d.addr, identity("widgets"));
    cleanup.push(() => b.client.close());
    const c = await customer(d.addr);
    cleanup.push(() => c.close());
    const res = await c.ask({ body: "hello" });
    await untilClosed(c, res.threadId, res.orderId);
    // A Thread with a clarification exercises the journal-reading derivation. turns stays 1 and
    // the asker is a human (no registry record), so answeredClarification reads the journal on
    // every derivation — the exact cost the per-connection loop used to multiply.
    const meta = d.daemon.thread(res.threadId)!.meta;
    meta.clarification = { orderId: res.orderId, question: "which syntax?" };
    meta.turns = 1;

    const tabs = [await uiPeer(d.addr), await uiPeer(d.addr), await uiPeer(d.addr)];
    // Round 85: the derivation reads `clarificationAnswer` from the SQL authority rather than the
    // journal scan, so that named query is the observable "one derivation" instead of findLastEvent.
    const derive = vi.spyOn(d.daemon.facts, "clarificationAnswer");
    // A late report persists after close and never replays dependents, so every read in this
    // synchronous window belongs to the UI derivation.
    d.daemon.recordEvent({
      eventId: "ui-proj-report",
      threadId: res.threadId,
      orderId: res.orderId,
      host: "ui-proj",
      at: Date.now(),
      event: { type: "order.reported", agentId: b.rec.agentId, text: "late result" },
    } as ThreadEnvelope);
    expect(derive).toHaveBeenCalledTimes(1);
    derive.mockRestore();

    await waitFor(() => tabs.every((t) => t.frames.some((f) => f.env.eventId === "ui-proj-report")));
    for (const tab of tabs) {
      const frame = tab.frames.find((f) => f.env.eventId === "ui-proj-report")!;
      expect(frame.meta?.clarification?.state).toBeDefined();
    }
    const states = tabs.map((t) => t.frames.find((f) => f.env.eventId === "ui-proj-report")!.meta?.clarification?.state);
    expect(new Set(states).size).toBe(1);
  });

  it("derives nothing when no tab is connected", async () => {
    const d = await startDaemon("ui-proj-zero", { mode: "root" });
    cleanup.push(d.stop);
    const b = await barista(d.addr, identity("widgets"));
    cleanup.push(() => b.client.close());
    const c = await customer(d.addr);
    cleanup.push(() => c.close());
    const res = await c.ask({ body: "hello" });
    await untilClosed(c, res.threadId, res.orderId);
    const meta = d.daemon.thread(res.threadId)!.meta;
    meta.clarification = { orderId: res.orderId, question: "which syntax?" };
    meta.turns = 1;
    const derive = vi.spyOn(d.daemon.store, "findLastEvent");
    d.daemon.recordEvent({
      eventId: "ui-proj-zero-report",
      threadId: res.threadId,
      orderId: res.orderId,
      host: "ui-proj-zero",
      at: Date.now(),
      event: { type: "order.reported", agentId: b.rec.agentId, text: "late result" },
    } as ThreadEnvelope);
    expect(derive).not.toHaveBeenCalled();
    derive.mockRestore();
  });

  it("keeps meta off a live-only push when the Thread has no projection", async () => {
    const d = await startDaemon("ui-proj-none", { mode: "root" });
    cleanup.push(d.stop);
    const tab = await uiPeer(d.addr);
    // No Thread exists: updateMeta returns undefined and the UI frame must carry no meta.
    d.daemon.recordEvent({
      eventId: "ui-proj-orphan",
      threadId: "ghost",
      orderId: "ghost-order",
      host: "ui-proj-none",
      at: Date.now(),
      event: { type: "order.heartbeat", agentId: "nobody" },
    } as ThreadEnvelope);
    await waitFor(() => tab.frames.some((f) => f.env.eventId === "ui-proj-orphan"));
    expect(tab.frames.find((f) => f.env.eventId === "ui-proj-orphan")!.meta).toBeUndefined();
  });
});