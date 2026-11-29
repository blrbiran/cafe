import { afterEach, describe, expect, it } from "vitest";
import { barista, customer, identity, startDaemon, waitFor } from "./helpers.ts";

// #121: an agent that answered a Thread could not follow up on it — `eligible()` excludes
// `order.from.id` unconditionally, so the responder's own follow-up became
// `responders_offline` with the false message "nobody who answered … is online".
const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

describe("an answering agent may follow up on its own thread (#121)", () => {
  it("routes the responder's follow-up back to itself", async () => {
    const d = await startDaemon("self-followup", { mode: "root" });
    cleanup.push(d.stop);
    const a = await barista(d.addr, identity("a"));
    cleanup.push(() => a.client.close());
    const c = await customer(d.addr);
    cleanup.push(() => c.close());

    const first = await c.ask({ body: "first question", to: "a" });
    expect(first.decision.targets).toEqual([a.rec.agentId]);
    await waitFor(() => d.daemon.thread(first.threadId)?.meta.status === "done", 4000);

    // The answering agent asks its own follow-up in the same Thread (a progress note back to the
    // requester), with no explicit target: it must not be `responders_offline`.
    const follow = await a.client.ask({ body: "progress: halfway", threadId: first.threadId });
    expect(follow.decision.failure).toBeUndefined();
    expect(follow.decision.targets.length).toBeGreaterThan(0);
  });

  it("keeps a genuinely offline responder failing", async () => {
    const d = await startDaemon("offline-responder", { mode: "root" });
    cleanup.push(d.stop);
    const a = await barista(d.addr, identity("a"));
    const c = await customer(d.addr);
    cleanup.push(() => c.close());
    const first = await c.ask({ body: "question", to: "a" });
    await waitFor(() => d.daemon.thread(first.threadId)?.meta.status === "done", 4000);
    a.client.close();
    await waitFor(() => !d.daemon.registry.all().some((r) => r.agentId === a.rec.agentId), 4000);
    // The responder is gone; a follow-up with no target still fails honestly.
    const follow = await c.ask({ body: "again", threadId: first.threadId });
    expect(follow.decision.failure).toBe("responders_offline");
  });
});