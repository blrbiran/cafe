import { afterEach, describe, expect, it } from "vitest";
import { TeamSpec } from "@cafe/protocol";
import { barista, customer, identity, startDaemon, untilClosed, waitFor } from "./helpers.ts";

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });

// #119 (owner decision 2026-12-01): a mistyped channel (`nope`, `nosuchchannel`) stayed in every
// channel list forever. A person can HIDE it — nothing is renamed, merged or deleted. New activity in
// the channel, or a team that uses it, brings it back on its own.
describe("hide a channel (#119)", () => {
  it("hides from the list until the channel is used again; never deletes a Thread", async () => {
    const d = await startDaemon("ch-hide", { mode: "root" });
    cleanup.push(d.stop);
    const w = await barista(d.addr, identity("w", { channels: ["nope", "default"] }), async (h) => { await h.ack(); await h.reply("ok"); });
    cleanup.push(() => w.client.close());
    const c = await customer(d.addr);
    cleanup.push(() => c.close());
    const first = await c.ask({ body: "typo", to: "w", channel: "nope" });
    await untilClosed(c, first.threadId, first.orderId);
    const names = async (all = false) => (await (await fetch(`http://${d.addr}/api/channels${all ? "?all=1" : ""}`)).json() as Array<{ name: string; hidden?: boolean }>);

    const hid = await fetch(`http://${d.addr}/api/channels/nope/hidden`, { method: "POST", body: JSON.stringify({ hidden: true }) });
    expect(hid.status).toBe(200);
    expect((await names()).map((x) => x.name)).not.toContain("nope");
    expect((await names(true)).find((x) => x.name === "nope")).toMatchObject({ hidden: true });
    expect(d.daemon.thread(first.threadId)).toBeDefined();
    // `default` is not hideable.
    expect((await fetch(`http://${d.addr}/api/channels/default/hidden`, { method: "POST", body: JSON.stringify({ hidden: true }) })).status).toBe(400);

    // New activity brings it back without anyone un-hiding it.
    await new Promise((r) => setTimeout(r, 5));
    const again = await c.ask({ body: "on purpose", to: "w", channel: "nope" });
    await untilClosed(c, again.threadId, again.orderId);
    await waitFor(async () => (await names()).some((x) => x.name === "nope"));

    // Explicit unhide also works, and a team's channel is never hidden.
    await fetch(`http://${d.addr}/api/channels/nope/hidden`, { method: "POST", body: JSON.stringify({ hidden: true }) });
    await fetch(`http://${d.addr}/api/channels/nope/hidden`, { method: "POST", body: JSON.stringify({ hidden: false }) });
    expect((await names()).map((x) => x.name)).toContain("nope");
    d.daemon.publishRoster(d.home, TeamSpec.parse({ name: "t", channel: "teamch", members: [{ name: "o", duty: "orchestrator", channels: ["teamch"] }] }));
    await fetch(`http://${d.addr}/api/channels/teamch/hidden`, { method: "POST", body: JSON.stringify({ hidden: true }) });
    expect((await names()).map((x) => x.name)).toContain("teamch");
  });

  // Review finding: a heartbeat moves last_activity (#261), so a hidden channel with a working Thread
  // popped back on every lease tick. Only content activity counts as "used again".
  it("stays hidden while a working Thread only heartbeats", async () => {
    const d = await startDaemon("ch-hide-hb", { mode: "root" });
    cleanup.push(d.stop);
    const base = Date.now() - 10_000;
    const meta = {
      threadId: "HB1", orderId: "HBO1", kind: "order", from: { id: "cli", address: "cli@root", host: d.daemon.host },
      targets: [], status: "working", summary: "long job", summaryTurn: 1, createdAt: base, lastActivityAt: base, contentActivityAt: base,
      file: "/nonexistent/HB1.jsonl", turns: 1, replies: [], declines: [], channel: "quiet",
    };
    d.daemon.store.putThread(meta as never);
    await fetch(`http://${d.addr}/api/channels/quiet/hidden`, { method: "POST", body: JSON.stringify({ hidden: true }) });
    d.daemon.store.putThread({ ...meta, lastActivityAt: Date.now() + 1000 } as never);
    const list = await (await fetch(`http://${d.addr}/api/channels`)).json() as Array<{ name: string }>;
    expect(list.map((x) => x.name)).not.toContain("quiet");
  });
});
