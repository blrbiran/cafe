import { describe, expect, it } from "vitest";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { TeamSpec } from "@cafe/protocol";
import { runCafe } from "./cli-runner.ts";
import { FAST, barista, customer, identity, startDaemon, tempDir, untilClosed, waitFor, useCleanup } from "./helpers.ts";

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

  it("routes equally matched work to whichever member is not waiting for input (#333)", async () => {
    const d = await startDaemon("ch-availability", { mode: "root" });
    cleanup.push(d.stop);
    const c = await customer(d.addr);
    cleanup.push(() => c.close());
    const peers = await Promise.all(["alpha", "beta"].map((name) => barista(d.addr, identity(name, { description: "billing ledger reconciliation" }))));
    for (const b of peers) cleanup.push(() => b.client.close());
    for (const [i, waiting] of peers.entries()) {
      const available = peers[1 - i]!;
      await waiting.client.setWaitingFor({ kind: "select", since: Date.now() });
      const order = await c.ask({ body: "billing ledger reconciliation" });
      expect(order.decision.targets).toEqual([available.rec.agentId]);
      expect(order.decision.whyNot).toContainEqual({ agentId: waiting.rec.agentId, reason: "waiting for input" });
      const events = await untilClosed(c, order.threadId, order.orderId);
      expect(events).toContainEqual(expect.objectContaining({ event: expect.objectContaining({ type: "order.replied", agentId: available.rec.agentId }) }));
      await waiting.client.setWaitingFor(undefined);
    }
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
    // Round 120 (#333): name the reachable channels; the caller picks the retry, not the daemon.
    expect(res.decision.alternatives).toEqual(["default"]);
    expect(res.decision.reason).not.toContain("Retry with");
    const broadcast = await c.ask({ body: "anyone here?", channel: "empty", broadcast: true });
    expect(broadcast.decision).toMatchObject({ targets: [], failure: "no_channel_members", mode: "broadcast" });
    expect(broadcast.decision.alternatives).toEqual(["default"]);
  });

  it("suggests only visible channels where a fresh question can reach someone", async () => {
    const d = await startDaemon("ch-alternatives", { mode: "root" });
    cleanup.push(d.stop);
    d.daemon.publishRoster(d.home, TeamSpec.parse({ name: "lab", channel: "lab", members: [{ name: "lead", duty: "orchestrator" }] }));
    d.daemon.publishRoster(d.home, TeamSpec.parse({ name: "blocked", channel: "blocked", members: [{ name: "absent", duty: "orchestrator" }, { name: "worker" }] }));
    const lead = await barista(d.addr, identity("lead", { team: "lab", teamChannel: "lab", member: "lead", channels: ["lab"] }));
    const worker = await barista(d.addr, identity("worker", { team: "blocked", teamChannel: "blocked", member: "worker", channels: ["blocked"] }));
    const peer = await barista(d.addr, identity("peer", { channels: ["peer-loop"] }));
    const hidden = await barista(d.addr, identity("hidden", { channels: ["hidden"] }));
    const watcher = await barista(d.addr, identity("watcher", { channels: ["observer-only"], observer: true }));
    for (const b of [lead, worker, peer, hidden, watcher]) cleanup.push(() => b.client.close());
    d.daemon.setChannelHidden("hidden", true);
    const c = await customer(d.addr);
    cleanup.push(() => c.close());

    const dir = tempDir(cleanup, "cafe-roster-");
    writeFileSync(join(dir, ".cafe"), "name: unrelated\nteam:\n  channel: lab\n  members:\n    - name: other\n      duty: orchestrator\n");
    const cliOpts = { addr: d.addr, home: d.home, cwd: dir };
    const failed = await runCafe(["ask", "anyone here?"], cliOpts);
    expect(failed.status).toBe(1);
    // Round 171 (walkthrough P3-1): text reads as a sentence; the code stays in --json (below).
    expect(failed.stderr).not.toContain("no_channel_members:");
    expect(failed.stderr).toContain("#default");
    expect(failed.stderr).toContain("#lab, #peer-loop");
    expect(failed.stderr.match(/#(?:lab|peer-loop)\b/g)).toHaveLength(2);
    expect(failed.stderr).toContain("cafe ask --channel <name>");
    expect(failed.stderr).not.toMatch(/--channel (?:lab|peer-loop)|#(?:blocked|hidden|observer-only)\b/);
    const json = await runCafe(["--json", "ask", "anyone here?"], cliOpts);
    expect(json.status).toBe(1);
    expect(json.stderr).toBe("");
    expect(JSON.parse(json.stdout)).toMatchObject({ error: "no_channel_members", issues: { alternatives: ["lab", "peer-loop"] } });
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
describe("channel suggestions follow the caller's own team (#333)", () => {
  it("lists the caller's roster channel first, not alphabetically", async () => {
    const d = await startDaemon("ch-prefer", { mode: "root" });
    cleanup.push(d.stop);
    const dir = tempDir(cleanup, "cafe-prefer-");
    const copy = tempDir(cleanup, "cafe-prefer-copy-");
    const roster = "name: lab\nteam:\n  channel: lab\n  members:\n    - name: lead\n      duty: orchestrator\n";
    for (const path of [dir, copy]) writeFileSync(join(path, ".cafe"), roster);
    d.daemon.publishRoster(dir, TeamSpec.parse({ name: "lab", channel: "lab", members: [{ name: "lead", duty: "orchestrator" }, { name: "worker" }] }));
    const lead = await barista(d.addr, identity("lead", { team: "lab", teamChannel: "lab", member: "lead", channels: ["lab"] }));
    const worker = await barista(d.addr, identity("worker", { team: "lab", teamChannel: "lab", member: "worker", channels: ["lab"] }));
    const other = ["aaa", "aab", "aac", "aad", "aae", "aaf"];
    const peer = await barista(d.addr, identity("peer", { channels: other }));
    for (const b of [lead, worker, peer]) cleanup.push(() => b.client.close());
    const ask = async (cwd: string, ...args: string[]) => {
      const res = await runCafe(["--json", "ask", ...args, "anyone here?"], { addr: d.addr, home: d.home, cwd });
      expect(res.status).toBe(1);
      const failure = JSON.parse(res.stdout);
      expect(failure).toMatchObject({ error: "no_channel_members", message: expect.stringContaining("#default") });
      return failure.issues.alternatives;
    };
    expect(await ask(dir, "--channel", "default")).toEqual(["lab", ...other.slice(0, 4)]);
    expect(await ask(dir, "--broadcast")).toEqual(["lab", ...other.slice(0, 4)]);
    const list = await fetch(`http://${d.addr}/api/threads`).then((res) => res.json()) as Array<{ threadId: string }>;
    expect(list).toHaveLength(2);
    for (const { threadId } of list) {
      const events = d.daemon.thread(threadId)!.events;
      const route = events.flatMap(({ event }) => event.type === "order.created" || event.type === "order.routed" ? [event.decision] : [])
        .find((decision) => decision?.alternatives);
      expect(route?.alternatives).toEqual(other.slice(0, 5));
      expect(route?.targets).toEqual([]);
    }
    // An explicit endpoint can still ask, but a different Home does not receive our local hint.
    const foreignHome = await runCafe(["--json", "ask", "anyone here?"], { addr: d.addr, home: copy, cwd: dir });
    expect(foreignHome.status).toBe(1);
    expect(JSON.parse(foreignHome.stdout).issues.alternatives).toEqual(other.slice(0, 5));
    // An identical .cafe elsewhere is not the authoritative local directory.
    expect(await ask(copy)).toEqual(other.slice(0, 5));
    // The original directory with a different team on disk does not advertise the saved team either.
    writeFileSync(join(dir, ".cafe"), roster.replace("name: lab", "name: new-lab"));
    expect(await ask(dir)).toEqual(other.slice(0, 5));
    writeFileSync(join(dir, ".cafe"), roster);
    lead.client.close();
    await waitFor(() => (d.daemon.registry.get(lead.rec.agentId)?.status ?? "offline") === "offline");
    expect(await ask(dir)).toEqual(other.slice(0, 5));
  });

  // Round 198 (#569): where a question goes when nobody names a channel.
  it("puts a person's question where the agent works, and an agent's own where the asker works", async () => {
    const cleanup = useCleanup();
    const d = await startDaemon("ch-home", { mode: "root" });
    cleanup.push(d.stop);
    const orch = await barista(d.addr, identity("orch", { team: "lab", teamChannel: "lab", member: "orch", channels: ["ops", "lab"] }));
    const solo = await barista(d.addr, identity("solo"));
    const peer = await barista(d.addr, identity("peer", { channels: ["peers", "ops"] }));
    const c = await customer(d.addr);
    cleanup.push(() => c.close(), ...[orch, solo, peer].map((b) => () => b.client.close()));
    const channelOf = async (ask: Promise<{ threadId: string }>) => d.daemon.thread((await ask).threadId)!.meta.channel ?? "default";
    const to = { orch: orch.rec.address, solo: solo.rec.address, peer: peer.rec.address };
    expect(await channelOf(c.ask({ body: "q", to: to.orch }))).toBe("lab");
    expect(await channelOf(c.ask({ body: "q", to: to.solo }))).toBe("default");
    expect(await channelOf(c.ask({ body: "q", to: to.peer }))).toBe("peers");
    expect(await channelOf(c.ask({ body: "q", to: to.peer, channel: "ops" }))).toBe("ops");
    // The asker's home channel is the first of `channels`; an outside agent does not move it.
    expect(await channelOf(orch.client.ask({ body: "q", to: to.solo }))).toBe("ops");
    expect(await channelOf(solo.client.ask({ body: "q", to: to.peer }))).toBe("default");
    expect(await channelOf(solo.client.ask({ body: "q", to: to.orch }))).toBe("lab");
    // The same when it asks with `cafe ask` in its shell, and never for an ID nobody has.
    const shell = (id: string) => d.daemon.createOrder({ body: "q", to: to.peer, origin: "agent", via: { id, address: "x@y" } } as never, undefined, "a".repeat(64));
    expect(await channelOf(shell(orch.rec.agentId))).toBe("ops");
    expect(await channelOf(shell("discord-user"))).toBe("peers");
  });

  it("stays neutral without roster context", async () => {
    const cleanup = useCleanup();
    const d = await startDaemon("ch-neutral", { mode: "root" });
    cleanup.push(d.stop);
    const peer = await barista(d.addr, identity("peer", { channels: ["aaa-peer"] }));
    cleanup.push(() => peer.client.close());
    const c = await customer(d.addr);
    cleanup.push(() => c.close());
    const res = await c.ask({ body: "anyone here?" });
    expect(res.decision.alternatives).toEqual(["aaa-peer"]);
  });
});
