import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { rosterDriftLines, TeamLaunchSpec, type TeamSpec } from "@cafe/protocol";
import { managedAgentResumeStore, memberLaunchHash, readCafeFile } from "@cafe/protocol/cafe-file";
import { CafeClient } from "@cafe/protocol/client";
import { MemberFiles } from "../packages/daemon/src/proc/member-files.ts";
import { Supervisor } from "../packages/daemon/src/supervisor.ts";
import { rosterDrift } from "../packages/daemon/src/team-drift.ts";
import { FAST, barista, customer, identity, readState, startDaemon, waitFor, writeState } from "./helpers.ts";

/**
 * v4-31 (#298/#301): the running team changes only on `cafe team sync`. A daemon restart brings back
 * the members that ran after the last sync; a `.cafe` that differs (a git checkout rolled it back) is
 * reported, never silently obeyed or merged.
 */
const FAKE_PI = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-pi.mjs");
const cleanup: Array<() => unknown> = [];
const pidfiles: string[] = [];
afterEach(async () => {
  const pids = pidfiles.splice(0).flatMap((file) => existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map(Number) : []);
  while (cleanup.length) await cleanup.pop()!();
  for (const pid of pids) for (const target of [-pid, pid]) try { process.kill(target, "SIGKILL"); } catch {}
  delete process.env.FAKE_PI_PIDFILE;
});

type M = { name: string; duty?: string; mode?: "headless" | "tui"; dir: string; access?: "read-only" | "write"; bin?: string; observer?: boolean; description?: string };
const yaml = (members: M[]) => [
  "name: lab",
  "team:",
  "  channel: lab",
  "  members:",
  ...members.map((m) => `    - ${JSON.stringify({ duty: "developer", mode: "headless", ...m })}`),
  "",
].join("\n");

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cafe-v431-")));
  const home = join(root, "home");
  const roster = join(root, "repo");
  mkdirSync(home);
  for (const d of ["", "dev", "dev2", "obs", "tui"]) mkdirSync(join(roster, d), { recursive: true });
  const pidfile = join(root, "pids.txt");
  pidfiles.push(pidfile);
  process.env.FAKE_PI_PIDFILE = pidfile;
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const write = (members: M[]): TeamSpec => {
    writeFileSync(join(roster, ".cafe"), yaml(members));
    return TeamLaunchSpec.parse(readCafeFile(join(roster, ".cafe")).team) as TeamSpec;
  };
  const make = () => {
    const sup = new Supervisor({ home, daemonAddr: "127.0.0.1:1", piBin: FAKE_PI, extension: "/dev/null", graceMs: 250, trustUnverifiedRuntime: true });
    cleanup.push(() => sup.shutdown());
    return sup;
  };
  return { root, home, roster, write, make, pidfile };
}

const five: M[] = [
  { name: "orch", duty: "orchestrator", mode: "tui", dir: "tui" },
  { name: "mon", duty: "monitor", dir: "obs", access: "write", observer: true, description: "records in notes.md" },
  { name: "dev2", dir: "dev2", access: "write" },
];
const four: M[] = [
  { name: "orch", duty: "orchestrator", mode: "tui", dir: "tui" },
  { name: "mon", duty: "monitor", dir: "obs", access: "read-only", observer: true, bin: "omp", description: "watches" },
];
const running = (sup: Supervisor) => sup.list().map((w) => w.member).sort();

describe("v4-31 restore and sync keep the running team (#298)", () => {
  it("the documented recovery (file rolled back → restart → sync → restart) never loses a wanted member", async () => {
    const { home, roster, write, make } = fixture();
    const team = write(five);
    const first = make();
    first.commitRosterWriteScopes(roster, team);
    first.startTeam(roster, team);
    expect(running(first)).toEqual(["dev2", "mon"]);
    await first.shutdown();

    // A git checkout rolls the file back to an older roster; the daemon restarts.
    write(four);
    const notes: string[] = [];
    const second = make();
    const restored = await second.restore(undefined, (dir, synced) => {
      const drift = rosterDrift(dir, synced);
      return drift.state === "matches" ? undefined : `${dir}: ${rosterDriftLines(drift).join("; ")}`;
    });
    expect(restored.skipped).toEqual([]);
    expect(running(second)).toEqual(["dev2", "mon"]);
    expect(notes.concat(restored.notes).join("\n")).toMatch(/dev2: running, not in the file/);
    expect(restored.notes.join("\n")).toMatch(/mon: access write → read-only in the file/);
    // baristas.json may say anything, even [] (the #298 state): team-sync.json is the record.
    writeState(home, "baristas.json", []);
    await second.shutdown();
    const third = make();
    await third.restore(undefined, () => undefined);
    expect(running(third)).toEqual(["dev2", "mon"]);
  });

  it("sync starts a desired member that has no process, and a member just added; never one a person stopped", async () => {
    const { roster, write, make } = fixture();
    const team = write(five);
    const first = make();
    first.commitRosterWriteScopes(roster, team);
    first.startTeam(roster, team);
    first.personStop(roster, "dev2");
    await first.shutdown();

    const second = make(); // a restart that did not restore (no restore call): mon is wanted, not running
    const next = write([...five, { name: "dev3", dir: "dev", access: "write" }]);
    const result = await second.syncTeam(roster, next);
    // v4-32 (#311): the member newly written to the file starts too.
    expect(result.started.sort()).toEqual(["dev3", "mon"]);
    expect(running(second).sort()).toEqual(["dev3", "mon"]);
  });

  it("a sync that drops a member from the file starts the other wanted members only", async () => {
    const { roster, write, make } = fixture();
    const team = write(five);
    const first = make();
    first.commitRosterWriteScopes(roster, team);
    first.startTeam(roster, team);
    await first.shutdown();
    rmSync(join(roster, "dev2"), { recursive: true, force: true });
    const second = make();
    const result = await second.syncTeam(roster, write([five[0]!, five[1]!]));
    expect(result.started).toEqual(["mon"]);
    expect(result.notStarted).toBeUndefined();
  });

  // Review r57: a finished stop intent (no pending spec) is cleared by restore; the other wanted
  // members of that roster must still come back.
  it("restores the other wanted members after an interrupted safety stop", async () => {
    const { home, roster, write, make } = fixture();
    const team = write(five);
    const first = make();
    first.commitRosterWriteScopes(roster, team);
    first.startTeam(roster, team);
    await first.shutdown();
    const states = readState(home, "team-sync.json");
    const state = states[roster];
    state.stopped = ["dev2"];
    state.intent = { rosterRootId: state.rosterRootId, fromPath: roster, committedHash: state.committedHash, targetHash: "x", phase: "stopping", affectedGroups: [], staleTuiReservationIds: [] };
    writeState(home, "team-sync.json", states);
    const second = make();
    await second.restore(undefined, () => undefined);
    expect(running(second)).toEqual(["mon"]);
  });

  it("a removed team does not come back", async () => {
    const { roster, write, make } = fixture();
    const team = write(five);
    const first = make();
    first.commitRosterWriteScopes(roster, team);
    first.startTeam(roster, team);
    await first.shutdown();
    const second = make();
    await second.restore(undefined, undefined, (spec) => spec.name === "lab");
    expect(running(second)).toEqual([]);
    expect(second.syncedRosters()).toEqual([]);
  });

  it("restore refuses a roster the check rejects (owner, removed) and says why", async () => {
    const { roster, write, make } = fixture();
    const team = write(five);
    const first = make();
    first.commitRosterWriteScopes(roster, team);
    first.startTeam(roster, team);
    await first.shutdown();
    const second = make();
    const result = await second.restore(undefined, () => { throw new Error("team lab was removed"); });
    expect(running(second)).toEqual([]);
    expect(result.skipped.join("\n")).toMatch(/team lab was removed/);
  });
});

describe("v4-31 drift (#301)", () => {
  it("names what the file would change, narrowings first; matches when equal", () => {
    const { roster, write } = fixture();
    const synced = write(five);
    expect(rosterDrift(roster, synced).state).toBe("matches");
    write(four);
    const drift = rosterDrift(roster, synced);
    expect(drift.state).toBe("differs");
    expect(drift.onlyRunning).toEqual(["dev2"]);
    const lines = rosterDriftLines(drift);
    expect(lines).toContain("dev2: running, not in the file (sync would stop it)");
    expect(lines.find((l) => l.startsWith("mon:"))).toMatch(/access write → read-only in the file; .*bin \(none\) → omp in the file; description changed in the file/);
  });

  it("ignores fields computed from disk and member order; never reports an empty difference (#307)", () => {
    const { roster, write } = fixture();
    const synced = write(five);
    const withGitTree = { ...synced, members: synced.members.map((m, i) => (i === 1 ? { ...m, gitTree: true as const } : m)) };
    expect(rosterDrift(roster, withGitTree).state).toBe("matches");
    expect(rosterDrift(roster, { ...synced, members: [...synced.members].reverse() }).state).toBe("matches");
    const odd = { ...synced, members: synced.members.map((m, i) => (i === 0 ? { ...m, later: "x" } : m)) };
    const drift = rosterDrift(roster, odd);
    expect(drift.state).toBe("differs");
    expect(rosterDriftLines(drift)).toEqual(["other settings changed in the file"]);
  });

  it("reports a permission change when a nested directory becomes a worktree (#307)", () => {
    const { roster, write, make } = fixture();
    const synced = write([
      { name: "orch", duty: "orchestrator", mode: "tui", dir: "." },
      { name: "dev2", dir: "dev2" },
    ]);
    const sup = make();
    sup.commitRosterWriteScopes(roster, synced);
    sup.startTeam(roster, synced);

    writeFileSync(join(roster, "dev2", ".git"), "gitdir: fixture\n");
    const next = TeamLaunchSpec.parse(readCafeFile(join(roster, ".cafe")).team);
    expect(sup.planTeamSync(roster, next).restarted).toEqual(["dev2"]);
    const drift = rosterDrift(roster, synced);
    expect(drift.state).toBe("differs");
    expect(drift.changed).toEqual([{ member: "dev2", fields: [{ field: "access", running: "read-only", file: "write" }] }]);
  });

  it("says when the file is missing or cannot be read", () => {
    const { roster, write } = fixture();
    const synced = write(five);
    writeFileSync(join(roster, ".cafe"), "team: [not, a, roster");
    expect(rosterDrift(roster, synced).state).toBe("unreadable");
    rmSync(join(roster, ".cafe"));
    expect(rosterDriftLines(rosterDrift(roster, synced))).toEqual(["the .cafe file is missing"]);
  });
});

describe("v4-31 daemon API and team start", () => {
  async function daemonWithTeam() {
    const fx = fixture();
    const d = await startDaemon("v431", { mode: "root" });
    cleanup.push(d.stop);
    const team = fx.write(five);
    const sup = fx.make();
    d.daemon.supervisor = sup;
    sup.commitRosterWriteScopes(fx.roster, team);
    sup.startTeam(fx.roster, team);
    d.daemon.publishRoster(fx.roster, team);
    return { ...fx, d, sup };
  }

  it("/api/team-rosters reports the running team and how the file differs", async () => {
    const { d, roster, write } = await daemonWithTeam();
    const get = async () => (await (await fetch(`http://${d.addr}/api/team-rosters`)).json()) as any[];
    let [entry] = await get();
    expect(entry).toMatchObject({ rosterDir: roster, team: "lab", channel: "lab", file: { state: "matches" } });
    expect(entry.desired.sort()).toEqual(["dev2", "mon"]);
    write(four);
    [entry] = await get();
    expect(entry.file).toMatchObject({ state: "differs", onlyRunning: ["dev2"] });
    expect(entry.members.map((m: { name: string }) => m.name)).toEqual(["orch", "mon", "dev2"]);
  });

  it("/api/teams tells the Web how a local team's file differs, without paths or error text", async () => {
    const { d, root, write } = await daemonWithTeam();
    const team = async () => ((await (await fetch(`http://${d.addr}/api/teams`)).json()) as any[]).find((t) => t.team === "lab");
    expect((await team()).rosterFile).toMatchObject({ state: "matches" });
    write(four);
    expect((await team()).rosterFile).toMatchObject({ state: "differs", onlyRunning: ["dev2"] });
    writeFileSync(join(root, "repo", ".cafe"), "team: [broken");
    const broken = (await team()).rosterFile;
    expect(broken.state).toBe("unreadable");
    expect(JSON.stringify(broken)).not.toContain(root);
  });

  it("team start refuses while the file differs, and works again once it matches", async () => {
    const { d, roster, write, sup } = await daemonWithTeam();
    sup.personStop(roster, "dev2");
    write(four.concat([{ name: "dev2", dir: "dev2", access: "write" }]));
    const start = () => fetch(`http://${d.addr}/api/team-start`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ rosterDir: roster, members: ["dev2"] }) });
    const refused = await start();
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ error: "team_sync_required", message: expect.stringMatching(/the \.cafe file differs from the running team .*\nnext: cafe team sync --dir /) });
    write(five);
    // The refused start changed nothing; dev2's old process may still be stopping, so retry briefly.
    let ok = await start();
    for (let i = 0; ok.status !== 200 && /still stopping/.test(await ok.clone().text()) && i < 40; i++) {
      await new Promise((r) => setTimeout(r, 100));
      ok = await start();
    }
    expect(ok.status, await ok.clone().text()).toBe(200);
    await waitFor(() => running(sup).includes("dev2"));
  });

  it("stops and starts a team by its published name, checking every member first (#551)", async () => {
    const { d, roster, sup } = await daemonWithTeam();
    const post = async (path: string, body: unknown) => {
      const res = await fetch(`http://${d.addr}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      return { status: res.status, body: await res.json() as any };
    };
    const lab = { team: "lab", channel: "lab" };
    await waitFor(() => running(sup).includes("dev2") && running(sup).includes("mon"));

    expect((await post("/api/team-stop", { ...lab, members: ["dev2", "nobody"] })).status).toBe(400);
    expect(running(sup)).toContain("dev2");
    for (const target of [{}, { team: "lab" }, { ...lab, rosterDir: roster }]) expect((await post("/api/team-stop", target)).status).toBe(400);
    expect((await post("/api/team-stop", { team: "other", channel: "lab" })).status).toBe(404);

    // A stop needs the last sync, not the file.
    const file = readFileSync(join(roster, ".cafe"), "utf8");
    writeFileSync(join(roster, ".cafe"), "team: [broken");
    const stopped = await post("/api/team-stop", lab);
    expect(stopped).toMatchObject({ status: 200, body: { team: "lab", channel: "lab", stopped: 2, stillOnline: [] } });
    expect(stopped.body.members.sort()).toEqual(["dev2", "mon"]);
    expect(JSON.stringify(stopped.body)).not.toContain(roster);
    expect(running(sup)).toEqual([]);
    expect(sup.syncedRosters()[0]!.stopped.sort()).toEqual(["dev2", "mon"]);
    expect(await post("/api/team-stop", lab)).toMatchObject({ status: 200, body: { stopped: 0 } });

    writeFileSync(join(roster, ".cafe"), file);
    await expect.poll(async () => (await post("/api/team-start", lab)).status, { timeout: 5_000 }).toBe(200);
    await waitFor(() => running(sup).includes("dev2") && running(sup).includes("mon"));
    expect(sup.syncedRosters()[0]!.stopped).toEqual([]);
  });

  it("a refused write directory keeps its code through a team start (#506)", async () => {
    const { d, roster } = await daemonWithTeam();
    const team = TeamLaunchSpec.parse({ name: "lab", channel: "lab", members: five.concat([{ name: "dev3", dir: "dev2/inner", access: "write" }]) });
    mkdirSync(join(roster, "dev2", "inner"), { recursive: true });
    expect(() => d.daemon.publishRoster(roster, team)).toThrow(expect.objectContaining({ code: "write_scope_overlap", message: expect.stringContaining("\nnext: ") }));
  });

  it("team start leaves a replaced write directory for explicit sync (#335)", async () => {
    const fx = fixture();
    const d = await startDaemon("v431-replaced-directory", { mode: "root" });
    cleanup.push(d.stop);
    const team = fx.write(five);
    const sup = fx.make();
    d.daemon.supervisor = sup;
    d.daemon.publishRoster(fx.roster, team);
    const original = readState(fx.home, "team-write-scopes.json");
    const cwd = join(fx.roster, "dev2");
    renameSync(cwd, join(fx.roster, "old-dev2"));
    mkdirSync(cwd);

    const post = (route: string, body: object = {}) => fetch(`http://${d.addr}/api/${route}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ rosterDir: fx.roster, ...body }) });
    const refused = await post("team-start", { members: ["dev2"] });
    expect(refused.status).toBe(400);
    expect(await refused.text()).toMatch(/dev2's write directory changed.*cafe team sync/);
    expect(sup.list()).toEqual([]);
    expect(readState(fx.home, "team-write-scopes.json")).toEqual(original);

    const synced = await post("team-sync");
    expect(synced.status, await synced.clone().text()).toBe(200);
    const started = await post("team-start", { members: ["dev2"] });
    expect(started.status, await started.clone().text()).toBe(200);
    expect(running(sup)).toContain("dev2");
  });

  // Review r57: the first one-member start recorded only that member, so the next start read as drift.
  it("starts members one at a time on a roster that was never synced", async () => {
    const fx = fixture();
    const d = await startDaemon("v431-single", { mode: "root" });
    cleanup.push(d.stop);
    fx.write(five);
    const sup = fx.make();
    d.daemon.supervisor = sup;
    const start = (member: string) => fetch(`http://${d.addr}/api/team-start`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ rosterDir: fx.roster, members: [member] }) });
    const one = await start("mon");
    expect(one.status, await one.clone().text()).toBe(200);
    const two = await start("dev2");
    expect(two.status, await two.clone().text()).toBe(200);
    await waitFor(() => running(sup).length === 2);
    expect(sup.syncedRosters()[0]).toMatchObject({ desired: expect.arrayContaining(["mon", "dev2"]) });
    expect(rosterDrift(fx.roster, sup.syncedRosters()[0]!.spec).state).toBe("matches");
  });

  it("removing the team clears what a restart would bring back", async () => {
    const { d, sup, roster } = await daemonWithTeam();
    sup.personStop(roster);
    d.daemon.removeTeam("lab");
    expect(sup.syncedRosters()[0]?.desired ?? []).toEqual([]);
    expect(d.daemon.teamRemoved("lab", "lab")).toBe(true);
  });
});


describe("v4-32 lifecycle", () => {
  it("retains a person's stop across omission while starting the member sync removed", async () => {
    const { roster, write, make } = fixture();
    const sup = make();
    const original = write(five);
    await sup.syncTeam(roster, original);
    expect(running(sup)).toEqual(["dev2", "mon"]);
    sup.personStop(roster, "mon");
    await sup.syncTeam(roster, write([five[0]!]));
    const restored = await sup.syncTeam(roster, write(five));
    expect(restored.started).toEqual(["dev2"]);
    expect(sup.syncedRosters()[0]!.run).toMatchObject({ mon: "stopped", dev2: "running" });
  });

  it("archives an old purged team's saved roster even while its directory still exists", async () => {
    const { home, roster, write, make } = fixture();
    writeState(home, "teams.json", []);
    const d = await startDaemon("v432-purged", { home, mode: "root" });
    cleanup.push(d.stop);
    const spec = write([five[0]!, five[2]!]);
    writeState(home, "team-sync.json", ({ [roster]: {
      spec, rosterDir: roster, rosterRootId: "old", committedHash: "old", members: { dev2: { launchHash: "old", wanted: true } },
    } }));
    writeState(home, "baristas.json", ([{ dir: roster, team: { rosterDir: roster, spec } }]));
    const sup = make();
    await sup.restore(undefined, undefined, (team, interrupted) => d.daemon.skipSavedTeam(team, interrupted));
    expect(sup.list()).toEqual([]);
    expect(sup.syncedRosters()).toEqual([]);
    expect(readState(home, "baristas.json")).toEqual([]);
    expect(readState(home, "team-sync.dropped.json")).toEqual([expect.objectContaining({ state: expect.objectContaining({ rosterDir: roster }) })]);
  });

  it("previews process changes and refuses an invalid dry run without stopping the worker", async () => {
    const { home, roster, write, make } = fixture();
    const d = await startDaemon("v432-dry-run", { mode: "root" });
    cleanup.push(d.stop);
    const sup = make();
    d.daemon.supervisor = sup;
    const spec = write(five);
    sup.startTeam(roster, spec);
    d.daemon.publishRoster(roster, spec);
    const before = readState(home, "team-sync.json");
    const post = () => fetch(`http://${d.addr}/api/team-sync`, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ rosterDir: roster, dryRun: true }) });
    write([five[0]!, { ...five[1]!, access: "read-only" }, { name: "new", dir: "dev" }]);
    const preview = await post();
    expect(preview.status, await preview.clone().text()).toBe(200);
    expect(await preview.json()).toMatchObject({ stopped: ["dev2"], restarted: ["mon"], started: ["new"] });
    writeFileSync(join(roster, ".cafe"), "team: [broken");
    expect((await post()).status).toBe(400);
    expect(readState(home, "team-sync.json")).toEqual(before);
    expect(running(sup)).toEqual(["dev2", "mon"]);
  });

  // Round 186: the last sync is the running team, so a file that cannot be read changes nothing.
  it("refuses a sync of a broken file without stopping or holding anyone", async () => {
    const { home, roster, write, make } = fixture();
    const d = await startDaemon("r186-broken-sync", { mode: "root" });
    cleanup.push(d.stop);
    const sup = make();
    d.daemon.supervisor = sup;
    const spec = write(five);
    sup.startTeam(roster, spec);
    d.daemon.publishRoster(roster, spec);
    await waitFor(() => sup.list().every((worker) => worker.running));
    const pids = sup.list().map((worker) => worker.pid);
    const before = readState(home, "team-sync.json");
    for (const broken of ["team: [broken", "name: lab\n", undefined]) {
      if (broken === undefined) rmSync(join(roster, ".cafe"));
      else writeFileSync(join(roster, ".cafe"), broken);
      const res = await fetch(`http://${d.addr}/api/team-sync`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ rosterDir: roster }) });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: broken === "name: lab\n" ? "no_roster" : "bad_request" });
      expect(readState(home, "team-sync.json")).toEqual(before);
      expect(sup.list().map((worker) => worker.pid)).toEqual(pids);
    }
  });

  it("hands an active member to a terminal and restores its worker after the terminal closes", async () => {
    const { home, roster, write, make, pidfile } = fixture();
    const spec = write([five[0]!, five[2]!]);
    const d = await startDaemon("v432-takeover", { mode: "root", timing: { ...FAST, terminalReconnectMs: 200 } });
    cleanup.push(d.stop);
    const sup = make();
    d.daemon.supervisor = sup;
    // The queue file the supervisor gives this member: what it was handed is read from there.
    const store = managedAgentResumeStore(new MemberFiles(home).state(MemberFiles.id([roster, "dev2"])));
    (sup as any).onMemberLeft = (file: string, reason: string) => d.daemon.memberLeft(file, reason);
    d.daemon.publishRoster(roster, spec);
    sup.startTeam(roster, spec);
    await waitFor(() => existsSync(pidfile) && !!readFileSync(pidfile, "utf8").trim());
    const pid = Number(readFileSync(pidfile, "utf8").trim());
    const member = spec.members.find((entry) => entry.name === "dev2")!;
    const id = identity("dev2", { team: "lab", teamChannel: "lab", member: "dev2", channels: ["lab"], cwd: join(roster, member.dir), pid });
    const client = new CafeClient({ daemon: d.addr, resumeStore: store });
    client.onOrder((h) => { h.markDispatched!(); void h.ack(); });
    const worker = { client, rec: (await client.connect(id))! };
    cleanup.push(() => worker.client.close());
    const asker = await customer(d.addr);
    cleanup.push(() => asker.close());
    const order = await asker.ask({ body: "hold", to: worker.rec.address, channel: "lab" });
    await waitFor(() => d.daemon.store.threads.get(order.threadId)?.targetStates?.some((target) => target.state === "acked") === true);
    const terminal = await barista(d.addr, { ...id, mode: "tui", pid: process.pid, memberLaunchHash: memberLaunchHash(roster, spec, member) });
    cleanup.push(() => terminal.client.close());
    expect(terminal.rec.agentId).not.toBe(worker.rec.agentId);
    expect(sup.list()).toEqual([]);
    expect(d.daemon.store.threads.get(order.threadId)?.declines).toEqual([expect.objectContaining({ unavailable: true, started: true })]);
    expect((await sup.syncTeam(roster, spec)).started).toEqual([]);
    expect(sup.syncedRosters()[0]!.run.dev2).toBe("terminal");
    const refused = await fetch(`http://${d.addr}/api/teams?team=lab`, { method: "DELETE" });
    expect(refused.status).toBe(409);
    terminal.client.close();
    await waitFor(() => running(sup).includes("dev2"));
    expect(running(sup)).toEqual(["dev2"]);
  });

  it("removes a supervised member that has not registered yet", async () => {
    const { roster, write, make } = fixture();
    const d = await startDaemon("v432-remove", { mode: "root" });
    cleanup.push(d.stop);
    const sup = make();
    d.daemon.supervisor = sup;
    const spec = write([five[0]!, five[2]!]);
    d.daemon.publishRoster(roster, spec);
    sup.startTeam(roster, spec);
    const result = await fetch(`http://${d.addr}/api/teams?team=lab`, { method: "DELETE" });
    expect(result.status, await result.clone().text()).toBe(200);
    expect(await result.json()).toMatchObject({ removed: 1, stopped: 1 });
    expect(sup.list()).toEqual([]);
    expect(sup.syncedRosters()).toEqual([]);
  });
});
