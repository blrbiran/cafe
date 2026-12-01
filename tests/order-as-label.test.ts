import { afterEach, describe, expect, it } from "vitest";
import { barista, identity, startDaemon, waitFor } from "./helpers.ts";

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });

// #149: `as` is a free-text label for a non-Agent caller (a connector's user name, "web", "mcp"). It
// was pasted verbatim into `from.address`, so `as: "orch#1"` produced `orch#1@<host>` — exactly an
// Agent address, with no "unverified" mark anywhere (Bridge prompts and the Web show it as is).
// A label must never look like an Agent address.
describe("order `as` label (#149)", () => {
  it("never produces an Agent-shaped from.address", async () => {
    const d = await startDaemon("as-label", { mode: "root" });
    cleanup.push(d.stop);
    const w = await barista(d.addr, identity("worker"), async (h) => { await h.ack(); await h.reply("ok"); });
    cleanup.push(() => w.client.close());
    const post = (as: string) => fetch(`http://${d.addr}/api/orders`, {
      method: "POST", headers: { "x-cafe-order-owner": "b".repeat(64) }, body: JSON.stringify({ body: "hi", to: "worker", as }),
    }).then((r) => r.json() as Promise<{ threadId: string }>);
    const forged = await post("orch#1");
    const discord = await post("discord:bob#1234");
    const atSign = await post("orch#1@other-host");
    await waitFor(() => [forged, discord, atSign].every((o) => !!d.daemon.thread(o.threadId)));
    const addr = (o: { threadId: string }) => d.daemon.thread(o.threadId)!.meta.from.address;
    for (const o of [forged, discord, atSign]) expect(addr(o)).not.toMatch(/#\d+@/);
    expect(addr(forged)).toBe(`orch_1@${d.daemon.host}`);
    expect(addr(discord)).toBe(`discord:bob_1234@${d.daemon.host}`);
    expect(addr(atSign).split("@")).toHaveLength(2);
  });
});
