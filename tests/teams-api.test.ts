import { describe, expect, it, vi } from "vitest";
import { TeamSpec, type ThreadMeta } from "@cafe/protocol";
import { FAST, barista, customer, identity, startDaemon, waitFor, useCleanup } from "./helpers.ts";

const cleanup = useCleanup();

const member = (name: string, duty: string, extra = {}) =>
  identity(name, { team: "myteam", teamChannel: "myteam", member: name, duty, channels: ["myteam"], ...extra });

const publishedTeam = TeamSpec.parse({
  name: "myteam",
  channel: "myteam",
  members: [{ name: "orch", duty: "orchestrator" }, { name: "dev", duty: "developer" }, { name: "watch", duty: "monitor", observer: true }],
});

describe("team records and team addressing", () => {
  it("reads channel outcomes once per list while keeping each channel's own counts", async () => {
    const d = await startDaemon("tm-outcomes", { mode: "root" });
    cleanup.push(d.stop);
    for (const [name, channel] of [["first", "shared"], ["second", "shared"], ["third", "empty"]] as const) {
      d.daemon.publishRoster(d.home, TeamSpec.parse({ name, channel, members: [{ name: "orch", duty: "orchestrator" }] }));
    }
    const put = (id: string, channel: string, status: ThreadMeta["status"]) => {
      d.daemon.store.putThread({
        threadId: id, orderId: `order-${id}`, kind: "order", channel, status,
        from: { id: "cli:test", address: `cli@${d.daemon.host}`, host: d.daemon.host },
        targets: [], summary: id, summaryTurn: 1, createdAt: 1, file: `${d.home}/${id}.jsonl`, turns: 1, replies: [], declines: [],
      });
    };
    put("a", "shared", "done");
    put("b", "shared", "cancelled");
    put("c", "shared", "failed");
    put("d", "history", "failed");
    put("e", "history", "failed");
    const aggregate = vi.spyOn(d.daemon.store.threads, "channelOutcomes");
    const get = async (path: string) => {
      aggregate.mockClear();
      const response = await fetch(`http://${d.addr}/api/${path}`);
      expect(response.status).toBe(200);
      return await response.json() as Record<string, unknown>[];
    };
    const teams = await get("teams");
    expect(teams.map(({ team, channel, doneThreads, failedThreads }) => [team, channel, doneThreads, failedThreads])).toEqual([
      ["first", "shared", 2, 1], ["second", "shared", 2, 1], ["third", "empty", undefined, undefined],
    ]);
    const teamAggregates = aggregate.mock.calls.length;
    const channels = await get("channels");
    expect(channels).toEqual([
      { name: "empty", threads: 0, teams: [{ team: "third", host: d.daemon.host }] },
      { name: "history", threads: 2, lastActivityAt: 1, failedThreads: 2, doneThreads: 0, teams: [] },
      { name: "shared", threads: 3, lastActivityAt: 1, failedThreads: 1, doneThreads: 2, conflict: true,
        teams: [{ team: "first", host: d.daemon.host }, { team: "second", host: d.daemon.host }] },
    ]);
    const channelAggregates = aggregate.mock.calls.length;
    put("f", "history", "done");
    expect((await get("channels")).find(({ name }) => name === "history")).toMatchObject({ doneThreads: 1, failedThreads: 2 });
    expect([teamAggregates, channelAggregates]).toEqual([1, 1]);
  });

  it("lists the roster with online members and routes to the orchestrator", async () => {
    const d = await startDaemon("tm1", { mode: "root", timing: { ...FAST, graceMs: 60 } });
    cleanup.push(d.stop);
    d.daemon.publishRoster(d.home, publishedTeam);
    const orch = await barista(d.addr, member("orch", "orchestrator"));
    cleanup.push(() => orch.client.close());
    const dev = await barista(d.addr, member("dev", "developer"));
    cleanup.push(() => dev.client.close());
    const watch = await barista(d.addr, member("watch", "monitor", { observer: true }));
    cleanup.push(() => watch.client.close());
    const c = await customer(d.addr);
    cleanup.push(() => c.close());

    await waitFor(() => d.daemon.teams().length === 1 && d.daemon.teams()[0]!.roster.length === 3, 5000);
    const teams = (await (await fetch(`http://${d.addr}/api/teams`)).json()) as { team: string; channel: string; online: number; total: number; roster: { name: string; status?: string }[] }[];
    expect(teams).toHaveLength(1);
    expect(teams[0]).toMatchObject({ team: "myteam", channel: "myteam", online: 3, total: 3 });
    expect(teams[0]!.roster.map((m) => m.name).sort()).toEqual(["dev", "orch", "watch"]);

    const routed = await c.ask({ body: "plan the work", to: "myteam" });
    expect(routed.decision).toMatchObject({ targets: [orch.rec.agentId], mode: "unicast" });

    const qualified = await c.ask({ body: "plan again", to: "myteam@tm1" });
    expect(qualified.decision.targets).toEqual([orch.rec.agentId]);
  });

  // #264: `team remove` was not idempotent for a tombstone (it reported not_found), and nothing could
  // ever purge a tombstone: `front door` style dead teams stayed in teams.json forever with no CLI or
  // Web way to clear them. Removing twice must succeed; `team prune` clears only safe tombstones.
  it("treats a repeated remove as an idempotent success and prunes tombstones (#264)", async () => {
    const d = await startDaemon("tm-purge", { mode: "root", timing: { ...FAST, graceMs: 60 } });
    cleanup.push(d.stop);
    d.daemon.publishRoster(d.home, publishedTeam);
    const authed = { authorization: "Bearer t0k" };
    const del = (team: string) => fetch(`http://${d.addr}/api/teams?team=${team}&host=${d.daemon.host}`, { method: "DELETE", headers: authed });

    const first = await del("myteam");
    expect(first.status).toBe(200);
    expect((await first.json() as { removed: number }).removed).toBe(1);

    // Repeat: exit 0, "already removed", the file is byte-identical.
    const again = await del("myteam");
    expect(again.status).toBe(200);
    expect(await again.json()).toMatchObject({ ok: true, removed: 0, alreadyRemoved: true });

    // A tombstone with no open Thread and no rosterOwner may be purged.
    const prune = await fetch(`http://${d.addr}/api/teams/prune`, { method: "POST", headers: { ...authed, "content-type": "application/json" }, body: JSON.stringify({ dryRun: true }) });
    expect(prune.status).toBe(200);
    const dry = (await prune.json()) as { wouldPurge: string[] };
    expect(dry.wouldPurge).toContain("myteam");
    const real = await fetch(`http://${d.addr}/api/teams/prune`, { method: "POST", headers: { ...authed, "content-type": "application/json" }, body: "{}" });
    expect(real.status).toBe(200);
    expect((await real.json() as { purged: string[] }).purged).toContain("myteam");
    expect(d.daemon.teams()).toHaveLength(0);
  });

  // #270: a rosterOwner pin left behind by an older build kept a tombstone forever: `remove` said
  // "already removed" without releasing it, and `prune` refused because of it.
  it("releases a leftover pin on a repeated remove, and prunes past a pin to a missing directory (#270)", async () => {
    const d = await startDaemon("tm-pin", { mode: "root", timing: { ...FAST, graceMs: 60 } });
    cleanup.push(d.stop);
    d.daemon.publishRoster(d.home, publishedTeam);
    const store = (d.daemon as any).store;
    const authed = { authorization: "Bearer t0k" };
    const del = () => fetch(`http://${d.addr}/api/teams?team=myteam&host=${d.daemon.host}`, { method: "DELETE", headers: authed });
    expect((await (await del()).json() as { removed: number }).removed).toBe(1);
    // An older build left the pin behind (to a directory that still exists).
    const pinKey = `${d.daemon.host}/myteam/myteam`;
    store.setKv("rosterOwners", { ...(store.getKv("rosterOwners") ?? {}), [pinKey]: d.home });
    const kept = d.daemon.pruneTeams({ dryRun: true });
    expect(kept.wouldPurge).toEqual([]);
    expect(kept.skipped[0]?.reason).toMatch(/cafe team remove myteam/);
    // The same person action releases it, idempotently, and then prune clears the tombstone.
    const again = await (await del()).json() as { alreadyRemoved?: boolean; releasedPins?: number };
    expect(again).toMatchObject({ alreadyRemoved: true, releasedPins: 1 });
    expect(await (await del()).json()).toMatchObject({ alreadyRemoved: true, removed: 0 });
    expect(store.getKv("rosterOwners")?.[pinKey]).toBeUndefined();
    expect(d.daemon.pruneTeams({ dryRun: true }).wouldPurge).toContain("myteam");

    // A pin whose directory is gone is stale: prune releases it and clears the tombstone itself.
    store.setKv("rosterOwners", { ...(store.getKv("rosterOwners") ?? {}), [pinKey]: `${d.home}/gone-${Date.now()}` });
    const real = d.daemon.pruneTeams();
    expect(real.purged).toContain("myteam");
    expect(store.getKv("rosterOwners")?.[pinKey]).toBeUndefined();
    expect(d.daemon.teams()).toHaveLength(0);
  });

  it("keeps a tombstone whose channel still has an open Thread (#264)", async () => {
    const d = await startDaemon("tm-prune-open", { mode: "root", timing: { ...FAST, graceMs: 60 } });
    cleanup.push(d.stop);
    d.daemon.publishRoster(d.home, publishedTeam);
    // A worker that acknowledges but never answers keeps one Thread `working` in the team channel.
    const quiet = await barista(d.addr, identity("quiet", { channels: ["myteam"] }), async (h) => { await h.ack(); });
    cleanup.push(() => quiet.client.close());
    const c = await customer(d.addr);
    cleanup.push(() => c.close());
    d.daemon.removeTeam("myteam");
    await c.ask({ body: "still running", to: quiet.rec.address, channel: "myteam", deadlineMs: 60_000 });
    const r = d.daemon.pruneTeams({ dryRun: true });
    expect(r.wouldPurge).toEqual([]);
    expect(r.skipped[0]?.reason).toMatch(/open Thread/);
  });

  it("keeps a tombstone whose open Thread is older than the newest 200 of its channel (#317)", async () => {
    const d = await startDaemon("tm-prune-deep", { mode: "root", timing: { ...FAST, graceMs: 60 } });
    cleanup.push(d.stop);
    d.daemon.publishRoster(d.home, publishedTeam);
    const quiet = await barista(d.addr, identity("quiet", { channels: ["myteam"] }), async (h) => { await h.ack(); });
    cleanup.push(() => quiet.client.close());
    const c = await customer(d.addr);
    cleanup.push(() => c.close());
    d.daemon.removeTeam("myteam");
    const old = await c.ask({ body: "still running", to: quiet.rec.address, channel: "myteam", deadlineMs: 60_000 });
    const start = Date.now() + 1;
    for (let i = 0; i < 201; i++) {
      d.daemon.store.putThread({
        threadId: `NEWER${String(i).padStart(4, "0")}`, orderId: `NO${i}`, kind: "order", channel: "myteam",
        from: { id: "cli:x", address: "cli@tm-prune-deep", host: "tm-prune-deep" },
        targets: [], status: "done", summary: "done", summaryTurn: 1, createdAt: start + i, lastActivityAt: start + i,
        file: `/nonexistent/NEWER${i}.jsonl`, turns: 1, replies: [], declines: [],
      } as never);
    }
    expect(d.daemon.store.threads.list(200, { channel: "myteam" }).some((m) => m.threadId === old.threadId)).toBe(false);
    const r = d.daemon.pruneTeams({ dryRun: true });
    expect(r.wouldPurge).toEqual([]);
    expect(r.skipped[0]?.reason).toMatch(/open Thread/);
  });

  it("fails honestly when the orchestrator is offline (never multicasts the team)", async () => {
    const d = await startDaemon("tm2", { mode: "root", timing: { ...FAST, graceMs: 60 } });
    cleanup.push(d.stop);
    d.daemon.publishRoster(d.home, publishedTeam);
    const orch = await barista(d.addr, member("orch", "orchestrator"));
    const dev = await barista(d.addr, member("dev", "developer"));
    cleanup.push(() => dev.client.close());
    const c = await customer(d.addr);
    cleanup.push(() => c.close());
    await waitFor(() => d.daemon.teams().length === 1, 5000);
    orch.client.close();
    await waitFor(() => d.daemon.registry.get(orch.rec.agentId) === undefined, 5000);

    const routed = await c.ask({ body: "who is left?", to: "myteam" });
    expect(routed.decision).toMatchObject({ targets: [], failure: "team_offline" });
  });

  it("names an unknown team instead of a generic no-barista failure", async () => {
    const d = await startDaemon("tm3", { mode: "root", timing: { ...FAST, graceMs: 60 } });
    cleanup.push(d.stop);
    const c = await customer(d.addr);
    cleanup.push(() => c.close());
    // Round 166: with nobody online at all, a name cannot be told from a stopped agent; say nobody is online.
    const empty = await c.ask({ body: "hello?", to: "nope" });
    expect(empty.decision).toMatchObject({ targets: [], failure: "no_online_barista", reason: "no agent is online, so nobody can take nope" });
    const b = await barista(d.addr, identity("billing"));
    cleanup.push(() => b.client.close());
    const res = await c.ask({ body: "hello?", to: "nope" });
    expect(res.decision).toMatchObject({ targets: [], failure: "unknown_team" });
  });
});