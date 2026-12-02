import { afterEach, describe, expect, it } from "vitest";
import { TeamSpec } from "@cafe/protocol";
import { barista, identity, startDaemon, waitFor } from "./helpers.ts";

// v4-23 (#278): `cafe ask --channel nosuchchan72 "…"` failed routing but still wrote a failed Thread
// into the typo channel, so the channel list and the Web rail kept a junk channel. An Order that
// can reach no one never creates a channel.
const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

const post = async (addr: string, body: Record<string, unknown>) => {
  const res = await fetch(`http://${addr}/api/orders`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-cafe-order-owner": "c".repeat(64) },
    body: JSON.stringify({ body: "hello", ...body }),
  });
  return { status: res.status, json: await res.json() as any };
};

describe("an Order that reaches no one creates no channel (v4-23)", () => {
  it("refuses a fresh Order to a new channel before writing anything, and keeps the upload", async () => {
    const d = await startDaemon("v423", { mode: "root" });
    cleanup.push(d.stop);
    const helper = await barista(d.addr, identity("helper", { channels: ["teamlab"] }), async (h) => { await h.ack(); await h.reply("ok"); });
    cleanup.push(() => helper.client.close());
    const before = d.daemon.channels({ all: true }).map((c) => c.name);

    const up = await fetch(`http://${d.addr}/api/artifacts?name=a.txt&mime=text/plain`, { method: "POST", body: "payload" }).then((r) => r.json()) as { attachment: unknown };
    const typo = await post(d.addr, { channel: "teamlbb", attachments: [up.attachment] });
    expect(typo.status).toBe(400);
    expect(typo.json.error).toBe("no_channel_members");
    expect(typo.json.message).toContain("channel #teamlbb does not exist, so nothing was created");
    expect(typo.json.message).toContain("did you mean #teamlab?");
    // An unknown `to:` in a new channel: same, with the routing code kept.
    const unknown = await post(d.addr, { channel: "brandnew", to: "nobody-here" });
    expect(unknown.status).toBe(400);
    expect(unknown.json.error).toBe("unknown_team");
    expect(d.daemon.channels({ all: true }).map((c) => c.name)).toEqual(before);

    // The corrected retry still has its attachment (nothing was moved into a Thread that never existed).
    const fixed = await post(d.addr, { channel: "teamlab", attachments: [up.attachment] });
    expect(fixed.status, JSON.stringify(fixed.json)).toBe(200);
    expect(fixed.json.decision.targets).toEqual([helper.rec.agentId]);
  });

  it("still creates a new channel when the Order reaches someone, and keeps default and existing channels as before", async () => {
    const d = await startDaemon("v423b", { mode: "root" });
    cleanup.push(d.stop);
    // An empty network: the first question to #default is accepted (recorded as a failed Thread).
    const first = await post(d.addr, { channel: "default" });
    expect(first.status).toBe(200);
    expect(first.json.decision.targets).toEqual([]);

    const helper = await barista(d.addr, identity("helper"), async (h) => { await h.ack(); await h.reply("ok"); });
    cleanup.push(() => helper.client.close());
    const reached = await post(d.addr, { channel: "fresh", to: "helper" });
    expect(reached.status, JSON.stringify(reached.json)).toBe(200);
    await waitFor(() => d.daemon.channels().some((c) => c.name === "fresh"), 5000);

    // An existing channel with nobody eligible: the failed Thread is the person's history, as before.
    const again = await post(d.addr, { channel: "fresh" });
    expect(again.status).toBe(200);
    expect(again.json.decision.targets).toEqual([]);
  });

  // Code review: reusing the pre-routed decision must not move a named new channel to the target's
  // team channel (the CLI had just said "this Order creates it").
  it("keeps a named new channel when the explicit target is a team member", async () => {
    const d = await startDaemon("v423c", { mode: "root" });
    cleanup.push(d.stop);
    d.daemon.publishRoster(d.home, TeamSpec.parse({ name: "lab", channel: "lab", members: [{ name: "orch", duty: "orchestrator" }, { name: "rev", duty: "reviewer" }] }));
    const rev = await barista(d.addr, identity("rev", { team: "lab", teamChannel: "lab", member: "rev", duty: "reviewer", channels: ["lab"] }), async (h) => { await h.ack(); await h.reply("ok"); });
    cleanup.push(() => rev.client.close());
    const r = await post(d.addr, { channel: "side", to: "rev" });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(d.daemon.thread(r.json.threadId)?.meta.channel).toBe("side");
  });
});
