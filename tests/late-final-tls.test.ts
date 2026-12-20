import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { orderReplyView } from "@cafe/protocol";
import { FAST, barista, customer, identity, startDaemon, untilClosed, waitFor, useCleanup } from "./helpers.ts";

/**
 * #332 (Round 170): on a TLS network an agent's final waits for the owner's `order.final-accepted`.
 * Before, only a tracked, open Order was accepted, so a member that answered after the grace close
 * had its answer stored and never shown. One rule now: the owner accepts it, open or closed.
 */
const cleanup = useCleanup();

describe("a late final on a TLS network", () => {
  it("is accepted by the owner after the grace close and shown as the member's answer", async () => {
    const home = mkdtempSync(join(tmpdir(), "cafe-late-tls-"));
    cleanup.push(() => rmSync(home, { recursive: true, force: true }));
    const d = await startDaemon("latetls", { home, mode: "root", timing: { ...FAST, graceMs: 60 }, config: { security: { mode: "tls", tls: { port: 0 } } } });
    cleanup.push(d.stop);
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    const fast = await barista(d.addr, identity("fast"), async (h) => { await h.ack(); await h.reply("quick"); });
    cleanup.push(() => fast.client.close());
    const slow = await barista(d.addr, identity("slow"), async (h) => { await h.ack(); await held; await h.reply("late but done"); });
    cleanup.push(() => slow.client.close());
    cleanup.push(() => release());
    const c = await customer(d.addr);
    cleanup.push(() => c.close());

    const res = await c.ask({ body: "anything", broadcast: true });
    await untilClosed(c, res.threadId, res.orderId);
    const file = d.daemon.thread(res.threadId)!.meta.file;
    const events = () => d.daemon.store.readOrderEvents(file, res.orderId);
    // The finals really wait for the owner here (otherwise this test proves nothing).
    expect(events().some(({ event }) => event.type === "order.replied" && event.awaitingOwner)).toBe(true);
    expect(d.daemon.thread(res.threadId)!.meta.targetStates).toContainEqual(expect.objectContaining({ agentId: slow.rec.agentId, state: "unanswered" }));

    release();
    await waitFor(() => events().some(({ event }) => event.type === "order.final-accepted" && event.agentId === slow.rec.agentId), 5000);
    const closeAt = events().findIndex(({ event }) => event.type === "order.closed");
    const acceptedAt = events().findIndex(({ event }) => event.type === "order.final-accepted" && event.agentId === slow.rec.agentId);
    expect(acceptedAt).toBeGreaterThan(closeAt);
    const meta = d.daemon.thread(res.threadId)!.meta;
    expect(meta.replies.find((r) => r.agentId === slow.rec.agentId)).toMatchObject({ text: "late but done", late: true });
    expect(meta.targetStates).toContainEqual(expect.objectContaining({ agentId: slow.rec.agentId, state: "replied" }));
    expect(events().filter(({ event }) => orderReplyView(event)?.final).map(({ event }) => orderReplyView(event)!.text)).toEqual(["quick", "late but done"]);
    expect(d.daemon.hints.current()[`slow@latetls`]?.answered ?? 0).toBeGreaterThan(0);
  });
});
