import { describe, expect, it } from "vitest";
import { FAST, barista, customer, identity, startDaemon, waitFor, useCleanup } from "./helpers.ts";

const cleanup = useCleanup();

// #451 (review): the exact result named an answerer only while it was online; once it left, `/result`
// and `cafe wait --order` lost the address the Thread recorded. One rule now: live, else recorded.
describe("an answerer that went offline keeps its address in the exact result", () => {
  it("names it by the address the Thread recorded", async () => {
    const d = await startDaemon("offline-address", { mode: "root", timing: { ...FAST, graceMs: 60 } });
    cleanup.push(d.stop);
    const dev = await barista(d.addr, identity("gone"), async (h) => { await h.ack(); await h.reply("answer"); });
    const c = await customer(d.addr);
    cleanup.push(() => c.close());
    const asked = await c.ask({ body: "q", to: "gone" }) as { threadId: string; orderId: string };
    const result = async () => (await (await fetch(`http://${d.addr}/api/threads/${asked.threadId}/result?orderId=${asked.orderId}`)).json()) as { replies?: Array<{ address?: string; text: string }> };
    await waitFor(async () => (await result()).replies?.length === 1, 8000);
    await dev.client.close();
    await waitFor(async () => !((await (await fetch(`http://${d.addr}/api/agents`)).json()) as Array<{ agentId: string }>).some((a) => a.agentId === dev.rec.agentId), 8000);
    expect((await result()).replies?.[0]).toMatchObject({ text: "answer", address: expect.stringMatching(/^gone#1@/) });
  });
});
