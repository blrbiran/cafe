import { afterEach, describe, expect, it } from "vitest";
import { keepAlive } from "@cafe/protocol/client";
import { FAST, barista, customer, identity, startDaemon, waitFor } from "./helpers.ts";

// #130: `activeThreadId` was one field. With two Orders in flight the later one overwrote the
// earlier, and cancelling the "current" one left the agent busy with no pointer at all. An agent now
// keeps the set of Orders it is actually working on.
const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

const current = async (addr: string, agentId: string): Promise<string[] | undefined> =>
  ((await (await fetch(`http://${addr}/api/agents`)).json()) as Array<{ agentId: string; currentThreads?: string[] }>)
    .find((a) => a.agentId === agentId)?.currentThreads;

describe("an agent's current Threads (#130)", () => {
  it("keeps both Threads when two Orders are in flight, and drops each as it ends", async () => {
    const d = await startDaemon("active-many", { mode: "root", timing: { ...FAST, graceMs: 60 } });
    cleanup.push(d.stop);
    const releases: Array<() => void> = [];
    const dev = await barista(d.addr, identity("dev"), async (h) => {
      const stop = keepAlive(h, FAST.heartbeatIntervalMs);
      await h.ack();
      await new Promise<void>((resolve) => releases.push(resolve));
      await h.reply("ok");
      stop();
    });
    cleanup.push(() => dev.client.close());
    const c = await customer(d.addr);
    cleanup.push(() => c.close());

    const pending = Promise.all([c.ask({ body: "first", to: "dev" }), c.ask({ body: "second", to: "dev" })]);
    await waitFor(async () => (await current(d.addr, dev.rec.agentId))?.length === 2, 8000);
    const both = (await current(d.addr, dev.rec.agentId))!;
    expect(both).toHaveLength(2);

    releases[0]!();
    await waitFor(async () => (await current(d.addr, dev.rec.agentId))?.length === 1, 8000);
    const one = (await current(d.addr, dev.rec.agentId))!;
    expect(one).toHaveLength(1);
    expect(both).toContain(one[0]);

    releases[1]!();
    await pending;
    // The field is omitted once nothing is active, so "cleared" is undefined rather than [].
    await waitFor(async () => (await current(d.addr, dev.rec.agentId)) === undefined, 8000);
  });
});
