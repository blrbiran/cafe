import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { Supervisor } from "@cafe/daemon";
import type { TeamSpec } from "@cafe/protocol";
import { effectiveMemberAccess, readPathGrants, trustMemberPath } from "../packages/daemon/src/team-paths.ts";
import { readState, stateStore, waitFor, writeState } from "./helpers.ts";

const FAKE_PI = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-pi.mjs");
chmodSync(FAKE_PI, 0o755);

const cleanup: Array<() => Promise<void> | void> = [];
const pidfiles: string[] = [];
afterEach(async () => {
  const pids = pidfiles.splice(0).flatMap((f) => (existsSync(f) ? readFileSync(f, "utf8").split("\n").filter(Boolean).map(Number) : []));
  while (cleanup.length) await cleanup.pop()!();
  for (const pid of pids) for (const t of [-pid, pid]) try { process.kill(t, "SIGKILL"); } catch {}
  delete process.env.FAKE_PI_PIDFILE;
});

function setup(): { home: string; roster: string; pidfile: string } {
  const root = mkdtempSync(join(tmpdir(), "cafe-team-sup-"));
  const home = join(root, "home");
  const roster = join(root, "repo");
  mkdirSync(home);
  mkdirSync(roster);
  mkdirSync(join(root, "repo-arch"));
  writeFileSync(join(roster, ".cafe"), "name: repo\nteam:\n  channel: repo-dev\n  members:\n    - name: lead\n      duty: orchestrator\n    - name: arch\n      dir: ../repo-arch\n");
  const pidfile = join(root, "pids.txt");
  pidfiles.push(pidfile);
  process.env.FAKE_PI_PIDFILE = pidfile;
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  return { home, roster, pidfile };
}

function supervisor(home: string) {
  const sup = new Supervisor({ home, daemonAddr: "127.0.0.1:1", piBin: FAKE_PI, extension: "/dev/null", graceMs: 500, trustUnverifiedRuntime: true });
  cleanup.push(() => sup.shutdown());
  return sup;
}

const team: TeamSpec = {
  name: "repo",
  channel: "repo-dev",
  members: [
    { name: "dev1", duty: "developer", description: "", tags: [], scope: [], mode: "headless", dir: "." },
    { name: "dev2", duty: "developer", description: "", tags: [], scope: [], mode: "headless", dir: "." },
    { name: "arch", duty: "architect", description: "", tags: [], scope: [], mode: "headless", dir: "../repo-arch" },
    { name: "human", duty: "reviewer", description: "", tags: [], scope: [], mode: "tui", dir: "." },
  ],
};

function nestedTerminals(roster: string): TeamSpec {
  mkdirSync(join(roster, "worktrees/dev/deeper"), { recursive: true });
  mkdirSync(join(roster, "worktrees/rev"));
  const terminal = team.members[3]!;
  return { ...team, members: [
    { ...terminal, name: "orch", duty: "orchestrator" },
    { ...terminal, name: "dev", dir: "worktrees/dev" },
    { ...terminal, name: "rev", dir: "worktrees/rev" },
  ] };
}

describe("supervisor teams (v4-11)", () => {
  it.each([false, true])("allows the root front door with separate TUI worktrees (members reversed: %s)", (reverse) => {
    const { home, roster } = setup();
    const spec = nestedTerminals(roster);
    const sup = supervisor(home);
    sup.commitRosterWriteScopes(roster, { ...spec, members: reverse ? [...spec.members].reverse() : spec.members });
    expect(() => sup.start({ dir: join(roster, "worktrees/dev"), access: "workspace-write" })).toThrow(/reserved by/);
  });

  it("still rejects same-directory TUI aliases, overlapping non-front-door terminals, and managed writers", () => {
    const { home, roster } = setup();
    const spec = nestedTerminals(roster);
    const sup = supervisor(home);
    const [orch, dev] = spec.members;
    symlinkSync(roster, join(roster, "alias"), "junction");
    for (const members of [
      [orch!, { ...dev!, dir: "alias" }],
      [orch!, dev!, { ...spec.members[2]!, dir: "worktrees/dev/deeper" }],
      [orch!, { ...dev!, mode: "headless" as const, access: "write" as const }],
      [{ ...orch!, duty: "reviewer" }, { ...dev!, duty: "orchestrator" }],
    ]) {
      expect(() => sup.commitRosterWriteScopes(roster, { ...spec, members })).toThrow(/overlap/);
    }
  });

  // #288: `<roster>/worktrees/<member>` is the natural layout for a second writer. A git worktree has
  // its own files, index and HEAD, so nesting its path inside the front door's `.` is not a conflict.
  it("accepts a headless writer in a git worktree nested under the front door's terminal (#288)", () => {
    const { home, roster } = setup();
    const spec = nestedTerminals(roster);
    const sup = supervisor(home);
    const [orch, dev] = spec.members;
    const writer = { ...dev!, mode: "headless" as const, access: "write" as const };
    // A plain nested directory still overlaps, and the refusal names the command that fixes it.
    expect(() => sup.commitRosterWriteScopes(roster, { ...spec, members: [orch!, writer] }))
      .toThrow(/overlap a terminal directory reserved by orch.*git worktree add worktrees\/dev/);
    // A worktree marks itself with a `.git` file; a clone with a `.git` directory.
    writeFileSync(join(roster, "worktrees/dev/.git"), "gitdir: /elsewhere/.git/worktrees/dev\n");
    sup.commitRosterWriteScopes(roster, { ...spec, members: [orch!, writer] });
    // Real overlaps are still refused: a second writer in the same worktree, or nested inside it.
    mkdirSync(join(roster, "worktrees/dev/sub"), { recursive: true });
    const again = { ...writer, name: "dev2" };
    expect(() => sup.commitRosterWriteScopes(roster, { ...spec, members: [orch!, writer, again] })).toThrow(/overlap/);
    expect(() => sup.commitRosterWriteScopes(roster, { ...spec, members: [orch!, writer, { ...again, dir: "worktrees/dev/sub" }] })).toThrow(/overlap/);
  });

  // v4-27: the same layout without `access:` — the parsed roster marks the worktree (gitTree), the
  // default is write, and the supervisor accepts exactly what the default grants.
  it("gives a default member in its own nested worktree write access, and the start check agrees (v4-27)", () => {
    const { home, roster } = setup();
    const spec = nestedTerminals(roster);
    const sup = supervisor(home);
    const [orch, dev] = spec.members;
    writeFileSync(join(roster, "worktrees/dev/.git"), "gitdir: /elsewhere/.git/worktrees/dev\n");
    const member = { ...dev!, mode: "headless" as const, gitTree: true as const };
    expect(effectiveMemberAccess(member, [orch!, member])).toBe("write");
    sup.commitRosterWriteScopes(roster, { ...spec, members: [orch!, member] });
  });

  it("tells a write observer in the team directory where its notes can go instead (v4-26, #290)", () => {
    const { home, roster } = setup();
    const spec = nestedTerminals(roster);
    const sup = supervisor(home);
    const obs = { ...spec.members[1]!, name: "obs", mode: "headless" as const, observer: true, access: "write" as const, dir: "." };
    expect(() => sup.commitRosterWriteScopes(roster, { ...spec, members: [spec.members[0]!, obs] }))
      .toThrow(/an observer that records needs a directory of its own: for example dir: \.\.\/repo-notes, then cafe team trust-path \. obs \.\.\/repo-notes/);
  });

  it("continues reserving nested terminal directories against other rosters", () => {
    const { home, roster } = setup();
    const spec = nestedTerminals(roster);
    const sup = supervisor(home);
    sup.commitRosterWriteScopes(roster, spec);
    const other = join(roster, "worktrees/dev/deeper");
    expect(() => sup.commitRosterWriteScopes(other, { ...spec, name: "other", members: [spec.members[0]!] })).toThrow(/overlap/);
  });

  it("lets a team remove a nested TUI member while reserving its former worktree until released", () => {
    const { home, roster } = setup();
    const spec = nestedTerminals(roster);
    const sup = supervisor(home);
    sup.commitRosterWriteScopes(roster, spec);
    const remaining = { ...spec, members: spec.members.filter((member) => member.name !== "dev") };
    sup.commitRosterWriteScopes(roster, remaining);
    sup.commitRosterWriteScopes(roster, remaining);
    const [retired] = sup.staleTuiReservations();
    expect(retired).toMatchObject({ member: "dev", path: realpathSync(join(roster, "worktrees/dev")) });
    expect(() => sup.commitRosterWriteScopes(roster, spec)).toThrow(/overlap/);
    expect(sup.releaseTuiReservation(retired!.reservationId)).toBe(true);
    sup.commitRosterWriteScopes(roster, spec);
  });
  it("starts one worker per headless member with its own cwd, and stops only supervised members", async () => {
    const { home, roster, pidfile } = setup();
    const sup = supervisor(home);
    expect(() => sup.startTeam(roster, team)).toThrow(/exact local grant/);
    expect(sup.list()).toHaveLength(0);
    trustMemberPath(stateStore(home), roster, "repo", "arch", "../repo-arch");
    const started = sup.startTeam(roster, team);
    expect(started.map((w) => w.member).sort()).toEqual(["arch", "dev1", "dev2"]);
    expect(started.find((w) => w.member === "arch")!.cwd).toBe(realpathSync(join(dirname(roster), "repo-arch")));
    const logs = new Set(started.map((w) => w.log));
    expect(logs.size).toBe(3);
    await waitFor(() => readFileSync(pidfile, "utf8").split("\n").filter(Boolean).length === 3, 5000);

    // Idempotent: a second start adds nothing while the workers are live.
    expect(sup.startTeam(roster, team)).toHaveLength(3);

    // save() keeps one spec per roster, with exactly the supervised headless members (a TUI member
    // is never a worker and must not be resurrected into one).
    const saved = readState(home, "baristas.json") as { team?: { spec: TeamSpec } }[];
    expect(saved).toHaveLength(1);
    expect(saved[0]!.team!.spec.members.map((m) => m.name).sort()).toEqual(["arch", "dev1", "dev2"]);

    expect(sup.personStop(roster, "dev1")).toBe(1);
    expect(sup.list().map((w) => w.member).sort()).toEqual(["arch", "dev2"]);
    expect(sup.personStop(roster)).toBe(2);
    expect(sup.list()).toHaveLength(0);
  });

  it("stops a supervised member through a symlink to the roster directory", () => {
    const { home, roster } = setup();
    const sup = supervisor(home);
    const alias = join(dirname(roster), "roster-alias");
    symlinkSync(roster, alias, "junction");
    sup.startTeam(roster, { ...team, members: [team.members[0]!] });

    expect(sup.personStop(alias, "dev1")).toBe(1);
    expect(sup.list()).toHaveLength(0);
  });

  it("restores supervised team members after a restart", async () => {
    const { home, roster } = setup();
    const sup = supervisor(home);
    trustMemberPath(stateStore(home), roster, "repo", "arch", "../repo-arch");
    sup.startTeam(roster, team);
    await sup.shutdown();
    const again = supervisor(home);
    await again.restore();
    expect(again.list().map((w) => w.member).sort()).toEqual(["arch", "dev1", "dev2"]);
  });

  it("persists the supervised set across partial starts and a member stop", async () => {
    const { home, roster } = setup();
    const sup = supervisor(home);
    // Starting one member at a time must not shrink what a restart restores.
    sup.startTeam(roster, { ...team, members: [team.members[0]!] });
    sup.startTeam(roster, { ...team, members: [team.members[1]!] });
    expect(sup.list().map((w) => w.member).sort()).toEqual(["dev1", "dev2"]);

    let saved = readState(home, "baristas.json") as { team?: { spec: TeamSpec } }[];
    expect(saved[0]!.team!.spec.members.map((m) => m.name).sort()).toEqual(["dev1", "dev2"]);

    // Stopping dev1 must leave only dev2 in the saved spec.
    expect(sup.personStop(roster, "dev1")).toBe(1);
    saved = readState(home, "baristas.json") as { team?: { spec: TeamSpec } }[];
    expect(saved[0]!.team!.spec.members.map((m) => m.name)).toEqual(["dev2"]);

    await sup.shutdown();
    const again = supervisor(home);
    await again.restore();
    expect(again.list().map((w) => w.member)).toEqual(["dev2"]);
  });

  it("refuses two write-enabled workers with overlapping directories", () => {
    const { home, roster } = setup();
    const sup = supervisor(home);
    mkdirSync(join(roster, "nested"));
    const members: TeamSpec["members"] = [
      { ...team.members[0]!, access: "write" },
      { ...team.members[1]!, access: "write", dir: "nested" },
    ];
    expect(() => sup.startTeam(roster, { ...team, members })).toThrow(expect.objectContaining({ code: "write_scope_overlap", message: expect.stringMatching(/overlapping directories[\s\S]*\nnext: /) }));
    expect(sup.list()).toHaveLength(0);
  });

  it.each(["team", "standalone"] as const)("rejects a second writer after %s starts", (first) => {
    const { home, roster } = setup();
    const sup = supervisor(home);
    const nested = join(roster, "nested");
    mkdirSync(nested);
    writeFileSync(join(nested, ".cafe"), "name: standalone\n");
    const alias = join(dirname(roster), "nested-alias");
    symlinkSync(nested, alias, "junction");
    const startTeam = () => sup.startTeam(roster, { ...team, members: [{ ...team.members[0]!, access: "write" }] });
    const startStandalone = () => sup.start({ dir: alias, access: "workspace-write" });
    if (first === "team") {
      startTeam();
      expect(startStandalone).toThrow(/overlap.*write/i);
    } else {
      startStandalone();
      expect(startTeam).toThrow(/overlap.*write/i);
    }
    expect(sup.list()).toHaveLength(1);
  });

  it("rejects overlapping writers reached with different path casing on case-insensitive volumes", ({ skip }) => {
    const { home, roster } = setup();
    const sup = supervisor(home);
    const nested = join(roster, "Nested");
    mkdirSync(nested);
    writeFileSync(join(nested, ".cafe"), "name: standalone\n");
    const variant = join(dirname(roster), "REPO", "nested");
    if (!existsSync(variant)) skip();
    sup.startTeam(roster, { ...team, members: [{ ...team.members[0]!, access: "write" }] });
    expect(() => sup.start({ dir: variant, access: "workspace-write" })).toThrow(/overlap.*write/i);
    expect(sup.list()).toHaveLength(1);
  });

  it("reserves an unstarted member's write scope across supervisor restart", async () => {
    const { home, roster } = setup();
    const sup = supervisor(home);
    const committed = { ...team, members: [{ ...team.members[0]!, duty: "orchestrator", access: "write" as const }] };
    sup.commitRosterWriteScopes(roster, committed);
    expect(sup.list()).toHaveLength(0);
    const restored = supervisor(home);
    await restored.restore();
    expect(() => restored.start({ dir: roster, access: "workspace-write" })).toThrow(/reserved by dev1/);
    expect(restored.list()).toHaveLength(0);
  });

  it("holds an old TUI directory until the operator releases its exact reservation", async () => {
    const { home, roster } = setup();
    const original = join(roster, "old");
    const replacement = join(roster, "new");
    for (const path of [original, replacement]) {
      mkdirSync(path);
      writeFileSync(join(path, ".cafe"), "name: standalone\n");
    }
    const sup = supervisor(home);
    const terminal = (dir: string) => ({ ...team, members: [{ ...team.members[3]!, duty: "orchestrator", dir }] });
    sup.commitRosterWriteScopes(roster, terminal("old"));
    expect(() => sup.start({ dir: original, access: "workspace-write" })).toThrow(/reserved by human/);
    sup.commitRosterWriteScopes(roster, terminal("new"));
    const restored = supervisor(home);
    await restored.restore();
    const [stale] = restored.staleTuiReservations();
    expect(stale).toMatchObject({ member: "human", path: realpathSync(original) });
    expect(() => restored.start({ dir: original, access: "workspace-write" })).toThrow(/reserved by human/);
    expect(restored.releaseTuiReservation(stale!.reservationId)).toBe(true);
    expect(restored.start({ dir: original, access: "workspace-write" })).toHaveLength(1);
    expect(() => restored.start({ dir: replacement, access: "workspace-write" })).toThrow(/reserved by human/);
  });

  it("keeps a terminal reservation whose device ID changed, as after a macOS restart (#335)", async () => {
    const { home, roster } = setup();
    const headless = { ...team.members[0]!, access: "read-only" as const };
    const spec = { ...team, members: [team.members[3]!, headless] };
    const sup = supervisor(home);
    sup.commitRosterWriteScopes(roster, spec);
    sup.startTeam(roster, { ...spec, members: [headless] }, true, spec.members);
    const scopes = readState(home, "team-write-scopes.json") as Array<{
      scope: { ancestors: string[]; births?: string[] }; tui: { reservationId: string; stale: boolean };
    }>;
    // A record from an older release (no birth times) whose boot-time device numbers all changed.
    for (const entry of scopes) {
      delete entry.scope.births;
      entry.scope.ancestors = entry.scope.ancestors.map((a) => { const [dev, ino] = a.split(":"); return `${BigInt(dev!) + 1n}:${ino}`; });
    }
    writeState(home, "team-write-scopes.json", scopes);
    await sup.shutdown();

    const restarted = supervisor(home);
    await restarted.restore();
    expect(restarted.syncedRosters()[0]?.restoreFailures ?? []).toEqual([]);
    expect(restarted.staleTuiReservations()).toEqual([]);
    expect(restarted.planTeamSync(roster, spec)).toMatchObject({ restarted: [] });
    restarted.commitRosterWriteScopes(roster, spec);
    expect(restarted.staleTuiReservations()).toEqual([]);
    await restarted.shutdown();
  });

  it("does not restart the team for a launch hash stored before a restart (#335)", async () => {
    const { home, roster } = setup();
    const spec = { ...team, members: [team.members[0]!] };
    const sup = supervisor(home);
    sup.startTeam(roster, spec);
    await waitFor(() => sup.list().every((worker) => worker.running));
    const states = readState(home, "team-sync.json") as Record<string, { members: Record<string, { launchHash: string }> }>;
    for (const state of Object.values(states)) state.members = { [spec.members[0]!.name]: { launchHash: "computed-with-the-old-device-number" } };
    writeState(home, "team-sync.json", states);
    expect(sup.planTeamSync(roster, spec).restarted).toEqual([]);
  });

  it("restarts a running worker whose directory was replaced at the same path (#335)", async () => {
    const { home, roster } = setup();
    mkdirSync(join(roster, "work"));
    const spec = { ...team, members: [{ ...team.members[0]!, dir: "work" }] };
    const sup = supervisor(home);
    sup.startTeam(roster, spec);
    await waitFor(() => sup.list().every((worker) => worker.running));
    rmSync(join(roster, "work"), { recursive: true });
    mkdirSync(join(roster, "work"));
    expect(sup.planTeamSync(roster, spec).restarted).toEqual([spec.members[0]!.name]);
  });

  it("keeps an inode-mismatched terminal reservation blocking until explicitly released", async () => {
    const { home, roster } = setup();
    const headless = { ...team.members[0]!, access: "read-only" as const };
    const spec = { ...team, members: [team.members[3]!, headless] };
    const sup = supervisor(home);
    sup.commitRosterWriteScopes(roster, spec);
    sup.startTeam(roster, { ...spec, members: [headless] }, true, spec.members);
    const scopes = readState(home, "team-write-scopes.json") as Array<{
      scope: { ancestors: string[] }; tui: { reservationId: string; stale: boolean };
    }>;
    const [entry] = scopes;
    const { reservationId } = entry!.tui;
    expect(sup.releaseTuiReservation(reservationId)).toBe(false);
    const [dev, ino] = entry!.scope.ancestors[0]!.split(":");
    entry!.scope.ancestors[0] = `${dev}:${BigInt(ino!) + 1n}`;
    writeState(home, "team-write-scopes.json", scopes);
    await sup.shutdown();

    const restarted = supervisor(home);
    await restarted.restore();
    expect(restarted.syncedRosters()[0]).toMatchObject({
      restoreFailures: [{ code: "terminal_reservation", blocker: "human", members: [headless.name] }],
    });
    expect(() => restarted.planTeamSync(roster, spec)).toThrow(`cafe team release-tui ${reservationId} --closed`);
    expect(() => restarted.commitRosterWriteScopes(roster, spec)).toThrow(/terminal reservation.*directory identity changed/);
    expect(restarted.staleTuiReservations()).toMatchObject([{ reservationId, member: "human", reason: "directory_identity_changed" }]);
    expect(readState(home, "team-write-scopes.json")).toEqual(scopes);
    expect(restarted.releaseTuiReservation("unrelated")).toBe(false);
    expect(restarted.releaseTuiReservation(reservationId)).toBe(true);
    restarted.commitRosterWriteScopes(roster, spec);
    expect(restarted.startTeam(roster, { ...spec, members: [headless] }, true, spec.members).map((worker) => worker.member)).toEqual([headless.name]);
    expect(restarted.staleTuiReservations()).toEqual([]);
  });

  it.each([false, true])("offers release for a moved terminal directory (old path kept as symlink: %s)", (alias) => {
    const { home, roster } = setup();
    const sup = supervisor(home);
    mkdirSync(join(roster, "old"));
    const terminal = (dir: string) => ({ ...team, members: [{ ...team.members[3]!, dir }] });
    sup.commitRosterWriteScopes(roster, terminal("old"));
    renameSync(join(roster, "old"), join(roster, "moved"));
    if (alias) symlinkSync(join(roster, "moved"), join(roster, "old"));
    expect(() => sup.commitRosterWriteScopes(roster, terminal("moved"))).toThrow(/overlap/);
    const [reserved] = sup.staleTuiReservations();
    expect(reserved).toMatchObject({ member: "human", reason: alias ? "directory_identity_changed" : "directory_missing" });
    expect(sup.releaseTuiReservation(reserved!.reservationId)).toBe(true);
    sup.commitRosterWriteScopes(roster, terminal("moved"));
  });

  it("does not restore a committed writer into a replacement directory without an explicit sync", async () => {
    const { home, roster } = setup();
    const cwd = join(roster, "writer");
    mkdirSync(cwd);
    const member = { ...team.members[0]!, dir: "writer", access: "write" as const };
    const spec = { ...team, members: [member] };
    const sup = supervisor(home);
    sup.commitRosterWriteScopes(roster, spec);
    sup.startTeam(roster, spec);
    await sup.shutdown();
    const original = readState(home, "team-write-scopes.json");
    renameSync(cwd, join(roster, "old-writer"));
    mkdirSync(cwd);

    const restarted = supervisor(home);
    const { skipped } = await restarted.restore();
    expect(restarted.list()).toEqual([]);
    expect(restarted.syncedRosters()[0]?.run[member.name]).toBe("failed");
    expect(skipped).toEqual([expect.stringMatching(/write directory changed.*cafe team sync/)]);
    expect(restarted.syncedRosters()[0]).toMatchObject({
      restoreFailures: [{ code: "directory_changed", blocker: member.name, members: [member.name] }],
    });
    expect(readState(home, "team-write-scopes.json")).toEqual(original);
    expect((await restarted.syncTeam(roster, spec)).started).toEqual([member.name]);
    expect(restarted.syncedRosters()[0]).not.toHaveProperty("restoreFailures");
  });

  it("reports a skipped roster restore as failed until its members can start (#335)", async () => {
    const { home, roster } = setup();
    const member = { ...team.members[2]!, access: "write" as const };
    const spec = { ...team, members: [member] };
    const store = stateStore(home);
    trustMemberPath(store, roster, "repo", member.name, member.dir);
    const sup = supervisor(home);
    sup.commitRosterWriteScopes(roster, spec);
    sup.startTeam(roster, spec);
    await sup.shutdown();

    // A replaced directory (another inode); a device-number change alone is accepted (#335).
    const grants = readPathGrants(store).map((grant) => ({ ...grant, ino: grant.ino + 1 }));
    store.durably(() => store.state.replaceList("team_path_grants", grants));
    const restarted = supervisor(home);
    const { skipped } = await restarted.restore();
    expect(restarted.list()).toEqual([]);
    expect(restarted.syncedRosters()[0]?.run).toEqual({ [member.name]: "failed" });
    expect(skipped).toEqual([expect.stringMatching(/stale local grant.*cafe team trust-path/)]);
    expect(restarted.syncedRosters()[0]).toMatchObject({
      restoreFailures: [{ code: "path_grant", blocker: member.name, members: [member.name] }],
    });

    trustMemberPath(store, roster, "repo", member.name, member.dir);
    restarted.startTeam(roster, spec);
    expect(restarted.syncedRosters()[0]?.run[member.name]).not.toBe("failed");
    expect(restarted.syncedRosters()[0]).not.toHaveProperty("restoreFailures");
  });

  it("sync restarts a narrowed worker read-only and stops a removed one", async () => {
    const { home, roster } = setup();
    for (const dir of ["dev1", "dev2", "new"]) mkdirSync(join(roster, dir));
    const sup = supervisor(home);
    const configured = { ...team, members: [
      { ...team.members[0]!, dir: "dev1", duty: "orchestrator", access: "write" as const },
      { ...team.members[1]!, dir: "dev2", access: "write" as const },
    ] };
    sup.startTeam(roster, configured);
    await waitFor(() => sup.list().every((worker) => worker.running));
    const next = { ...configured, members: [
      { ...configured.members[0]!, access: "read-only" as const },
      { ...configured.members[1]!, name: "new", dir: "new" },
    ] };
    const result = await sup.syncTeam(roster, next);
    expect(result).toMatchObject({ stopped: expect.arrayContaining(["dev1", "dev2"]), restarted: ["dev1"], started: ["new"], pending: [] });
    expect(sup.list().map((worker) => [worker.member, worker.access === "workspace-write"]).sort()).toEqual([["dev1", false], ["new", true]]);
  });

  it("holds the write directory while the stopped worker group is still exiting", async () => {
    const { home, roster, pidfile } = setup();
    const sup = supervisor(home);
    const teamWriter = { ...team, members: [{ ...team.members[0]!, access: "write" as const }] };
    sup.startTeam(roster, teamWriter);
    await waitFor(() => existsSync(pidfile));
    expect(sup.personStop(roster, "dev1")).toBe(1);
    expect(() => sup.startTeam(roster, teamWriter)).toThrow(expect.objectContaining({ code: "writer_retiring", message: expect.stringContaining("still stopping") }));
  });

  it("refuses a member with a missing worktree before starting anything", () => {
    const { home, roster } = setup();
    const sup = supervisor(home);
    expect(() => sup.startTeam(roster, { ...team, members: [{ ...team.members[0]!, dir: "no-such-dir" }] })).toThrow(/does not exist/);
    expect(sup.list()).toHaveLength(0);
  });
});