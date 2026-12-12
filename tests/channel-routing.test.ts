import { describe, expect, it } from "vitest";
import { TeamSpec } from "@cafe/protocol";
import { runCafe } from "./cli-runner.ts";
import { FAST, barista, customer, identity, startDaemon, waitFor, useCleanup } from "./helpers.ts";

const cleanup = useCleanup();

describe("channel routing (v4-11)", () => {
  it("keeps default and team broadcast pools apart", async () => {
    const d = await startDaemon("ch1", { mode: "root", timing: { ...FAST, graceMs: 60 } });
    cleanup.push(d.stop);
    const def = await barista(d.addr, identity("def"));
    cleanup.push(() => def.client.close());
    const teamA = await barista(d.addr, identity("teamA", { channels: ["team"] }));
    cleanup.push(() => teamA.client.close());
    const teamB = await barista(d.addr, identity("teamB", { channels: ["team"] }));
    cleanup.push(() => teamB.client.close());
    const watch = await barista(d.addr, identity("watch", { channels: ["default"], observer: true }));
    cleanup.push(() => watch.client.close());
    const c = await customer(d.addr);
    cleanup.push(() => c.close());

    const defBroadcast = await c.ask({ body: "hello all", broadcast: true });
    expect(defBroadcast.decision.targets).toEqual([def.rec.agentId]);

    const teamBroadcast = await teamA.client.ask({ body: "team hello", broadcast: true });
    expect(teamBroadcast.decision.targets).toEqual([teamB.rec.agentId]);

    const explicit = await c.ask({ body: "direct", to: "teamA" });
    expect(explicit.decision.targets).toEqual([teamA.rec.agentId]);
  });

  it("defaults a registered Agent's fresh Order to its home channel", async () => {
    const d = await startDaemon("ch2", { mode: "root", timing: { ...FAST, graceMs: 60 } });
    cleanup.push(d.stop);
    const teamA = await barista(d.addr, identity("teamA", { channels: ["team", "default"] }));
    cleanup.push(() => teamA.client.close());
    const teamB = await barista(d.addr, identity("teamB", { channels: ["team"] }));
    cleanup.push(() => teamB.client.close());

    const res = await teamA.client.ask({ body: "question", to: "teamB" });
    await waitFor(() => d.daemon.thread(res.threadId) !== undefined, 5000);
    expect(d.daemon.thread(res.threadId)!.meta.channel).toBe("team");
  });

  it("rejects a follow-up that names another channel", async () => {
    const d = await startDaemon("ch3", { mode: "root", timing: { ...FAST, graceMs: 60 } });
    cleanup.push(d.stop);
    const teamA = await barista(d.addr, identity("teamA", { channels: ["team"] }));
    cleanup.push(() => teamA.client.close());
    const c = await customer(d.addr);
    cleanup.push(() => c.close());
    const first = await c.ask({ body: "in team", to: "teamA", channel: "team" });
    await expect(c.ask({ body: "wrong channel", threadId: first.threadId, channel: "default" })).rejects.toMatchObject({ code: "channel_mismatch" });
  });

  it("names an empty channel instead of a generic no-barista failure", async () => {
    const d = await startDaemon("ch4", { mode: "root", timing: { ...FAST, graceMs: 60 } });
    cleanup.push(d.stop);
    const def = await barista(d.addr, identity("def"));
    cleanup.push(() => def.client.close());
    const c = await customer(d.addr);
    cleanup.push(() => c.close());
    // v4-23: a channel that does not exist yet is refused before anything is written; the code still
    // names the empty scope.
    await expect(c.ask({ body: "anyone here?", channel: "empty" })).rejects.toMatchObject({ code: "no_channel_members" });
    // An existing channel nobody is eligible in records the failed Order and names the scope.
    const member = await barista(d.addr, identity("ghost", { channels: ["empty"], observer: true }));
    cleanup.push(() => member.client.close());
    const res = await c.ask({ body: "anyone here?", channel: "empty" });
    expect(res.decision).toMatchObject({ targets: [], failure: "no_channel_members" });
    expect(res.decision.reason).toContain("#empty");
    expect(res.decision.reason).toContain("--channel default");
    const broadcast = await c.ask({ body: "anyone here?", channel: "empty", broadcast: true });
    expect(broadcast.decision).toMatchObject({ targets: [], failure: "no_channel_members", mode: "broadcast" });
    expect(broadcast.decision.reason).toContain("--channel default");
  });

  it("suggests only visible channels where a fresh question can reach someone", async () => {
    const d = await startDaemon("ch-alternatives", { mode: "root" });
    cleanup.push(d.stop);
    d.daemon.publishRoster(d.home, TeamSpec.parse({ name: "lab", channel: "lab", members: [{ name: "lead", duty: "orchestrator" }] }));
    d.daemon.publishRoster(d.home, TeamSpec.parse({ name: "blocked", channel: "blocked", members: [{ name: "absent", duty: "orchestrator" }, { name: "worker" }] }));
    const lead = await barista(d.addr, identity("lead", { team: "lab", teamChannel: "lab", member: "lead", channels: ["lab"] }));
    const worker = await barista(d.addr, identity("worker", { team: "blocked", teamChannel: "blocked", member: "worker", channels: ["blocked"] }));
    const hidden = await barista(d.addr, identity("hidden", { channels: ["hidden"] }));
    const watcher = await barista(d.addr, identity("watcher", { channels: ["observer-only"], observer: true }));
    for (const b of [lead, worker, hidden, watcher]) cleanup.push(() => b.client.close());
    d.daemon.setChannelHidden("hidden", true);
    const c = await customer(d.addr);
    cleanup.push(() => c.close());

    const failed = await runCafe(["ask", "anyone here?"], { addr: d.addr, home: d.home });
    expect(failed.status).toBe(1);
    expect(failed.stderr).toContain("no_channel_members");
    expect(failed.stderr).toContain("#default");
    expect(failed.stderr).toContain("#lab");
    expect(failed.stderr).toContain("--channel lab");
    expect(failed.stderr).not.toMatch(/#(?:blocked|hidden|observer-only)\b/);
    const retry = await c.ask({ body: "anyone here?", channel: "lab" });
    expect(retry.decision.targets).toEqual([lead.rec.agentId]);
  });

  it("does not suggest a channel change for an existing conversation", async () => {
    const d = await startDaemon("ch-existing-scope", { mode: "root" });
    cleanup.push(d.stop);
    const alternate = await barista(d.addr, identity("elsewhere", { channels: ["other"] }));
    cleanup.push(() => alternate.client.close());
    const scoped = await barista(d.addr, identity("scoped", { channels: ["here"] }));
    cleanup.push(() => scoped.client.close());
    const c = await customer(d.addr);
    cleanup.push(() => c.close());
    const first = await c.ask({ body: "first question", channel: "here" });
    await waitFor(() => !!d.daemon.closingEvent(first.threadId, first.orderId));
    scoped.client.close();
    await waitFor(() => !d.daemon.registry.get(scoped.rec.agentId) || d.daemon.registry.get(scoped.rec.agentId)?.status === "offline");
    const follow = await c.ask({ body: "private follow-up", threadId: first.threadId, broadcast: true });
    expect(follow.decision).toMatchObject({ targets: [], failure: "no_channel_members" });
    expect(follow.decision.reason).not.toContain("--channel other");
  });

  it("calls an entirely empty network no_online_barista", async () => {
    const d = await startDaemon("ch5", { mode: "root", timing: { ...FAST, graceMs: 60 } });
    cleanup.push(d.stop);
    const c = await customer(d.addr);
    cleanup.push(() => c.close());
    const res = await c.ask({ body: "anyone?" });
    expect(res.decision).toMatchObject({ targets: [], failure: "no_online_barista" });
  });
});