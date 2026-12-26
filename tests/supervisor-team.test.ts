import { spawn } from "node:child_process";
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

/** A process that stands for an open terminal. `close` ends it as a person would, and waits until it is gone. */
function openTerminal(): { pid: number; close(): Promise<void> } {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  const gone = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  const close = async () => { child.kill("SIGKILL"); await gone; };
  cleanup.push(close);
  return { pid: child.pid!, close };
}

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

  it("lets a team remove a nested terminal member, and keeps its worktree only while the terminal is open", async () => {
    const { home, roster } = setup();
    const spec = nestedTerminals(roster);
    const sup = supervisor(home);
    sup.commitRosterWriteScopes(roster, spec);
    const terminal = openTerminal();
    sup.terminalOpened(roster, "dev", terminal.pid);
    const remaining = { ...spec, members: spec.members.filter((member) => member.name !== "dev") };
    sup.commitRosterWriteScopes(roster, remaining);
    sup.commitRosterWriteScopes(roster, remaining);
    const path = realpathSync(join(roster, "worktrees/dev"));
    expect(sup.leftTerminals(realpathSync(roster))).toEqual([{ member: "dev", path, pid: terminal.pid }]);
    const other = { ...spec, members: [...remaining.members, { ...spec.members[1]!, name: "dev2" }] };
    expect(() => sup.commitRosterWriteScopes(roster, other)).toThrow(`dev's terminal (process ${terminal.pid}) is still open in ${path}`);
    // The same member takes its own place again.
    sup.commitRosterWriteScopes(roster, spec);
    sup.commitRosterWriteScopes(roster, remaining);
    await terminal.close();
    sup.commitRosterWriteScopes(roster, other);
    expect(sup.leftTerminals(realpathSync(roster))).toEqual([]);
  });

  // #558: this used to conflict with the member's own old reservation, with no way out.
  it("changes a member from terminal to background in the same directory once its terminal is closed", async () => {
    const { home, roster } = setup();
    const { access: _none, ...human } = { access: undefined, ...team.members[3]! };
    const tui = { ...team, members: [human] };
    const headless = { ...team, members: [{ ...human, mode: "headless" as const, access: "write" as const }] };
    const sup = supervisor(home);
    await sup.syncTeam(roster, tui);
    expect(sup.planTeamSync(roster, headless).started).toEqual(["human"]);
    const terminal = openTerminal();
    sup.terminalOpened(roster, "human", terminal.pid);
    await waitFor(() => (readState(home, "team-write-scopes.json") as Array<{ terminals?: Array<{ startedAt?: string }> }>)[0]?.terminals?.[0]?.startedAt !== undefined);
    expect(() => sup.planTeamSync(roster, headless)).toThrow(/terminal \(process \d+\) is still open/);
    await expect(sup.syncTeam(roster, headless)).rejects.toMatchObject({ code: "terminal_open" });
    expect(sup.list()).toEqual([]);
    // A second terminal of the member leaves the first one on record.
    const second = openTerminal();
    sup.terminalOpened(roster, "human", second.pid);
    await second.close();
    expect(() => sup.planTeamSync(roster, headless)).toThrow(`process ${terminal.pid}`);
    // Another daemon process reads the same record.
    await sup.shutdown();
    const restarted = supervisor(home);
    await restarted.restore();
    expect(() => restarted.planTeamSync(roster, headless)).toThrow(`process ${terminal.pid}`);
    await terminal.close();
    expect((await restarted.syncTeam(roster, headless)).started).toEqual(["human"]);
    expect(restarted.list().map((worker) => worker.member)).toEqual(["human"]);
  });

  it("lets the team sync around a background member held at a terminal, and keeps its directory when it is removed", async () => {
    const { home, roster } = setup();
    mkdirSync(join(roster, "w"));
    const writer = { ...team.members[0]!, dir: "w", access: "write" as const };
    const spec = { ...team, members: [writer] };
    const sup = supervisor(home);
    sup.commitRosterWriteScopes(roster, spec);
    const terminal = openTerminal();
    sup.terminalOpened(roster, "dev1", terminal.pid);
    sup.commitRosterWriteScopes(roster, { ...spec, members: [writer, { ...team.members[1]!, access: "read-only" }] });
    sup.commitRosterWriteScopes(roster, { ...spec, members: [{ ...team.members[1]!, access: "read-only" }] });
    const taken = { ...spec, members: [{ ...writer, name: "next" }] };
    expect(() => sup.commitRosterWriteScopes(roster, taken)).toThrow(/dev1's terminal .* is still open/);
    await terminal.close();
    sup.commitRosterWriteScopes(roster, taken);
  });

  it("does not take another process with a reused ID for the terminal", async () => {
    const { home, roster } = setup();
    const sup = supervisor(home);
    sup.commitRosterWriteScopes(roster, { ...team, members: [team.members[3]!] });
    sup.terminalOpened(roster, "human", openTerminal().pid);
    const started = () => (readState(home, "team-write-scopes.json") as Array<{ terminals: Array<{ pid: number; startedAt?: string }> }>);
    await waitFor(() => started()[0]!.terminals[0]!.startedAt !== undefined);
    const scopes = started();
    scopes[0]!.terminals[0]!.startedAt = "Fri Oct  2 04:05:03 2020";
    await sup.shutdown();
    writeState(home, "team-write-scopes.json", scopes);
    const other = supervisor(home);
    other.commitRosterWriteScopes(roster, { ...team, members: [{ ...team.members[0]!, access: "write" }] });
    expect(other.leftTerminals(realpathSync(roster))).toEqual([]);
  });

  it("frees the directories of a removed team, except where a terminal is still open", async () => {
    const { home, roster } = setup();
    const spec = nestedTerminals(roster);
    const sup = supervisor(home);
    await sup.syncTeam(roster, spec);
    const terminal = openTerminal();
    sup.terminalOpened(roster, "dev", terminal.pid);
    for (const dir of ["dev", "rev"]) writeFileSync(join(roster, `worktrees/${dir}/.cafe`), `name: solo-${dir}\n`);
    expect(() => sup.start({ dir: join(roster, "worktrees/rev"), access: "workspace-write" })).toThrow(/reserved by/);
    sup.dropTeamRecords(spec.name!, spec.channel);
    expect(sup.start({ dir: join(roster, "worktrees/rev"), access: "workspace-write" })).toHaveLength(1);
    expect(() => sup.start({ dir: join(roster, "worktrees/dev"), access: "workspace-write" })).toThrow(/dev's terminal .* is still open/);
    // Another team here may use the same member name; the open terminal is still not its member's.
    await expect(sup.syncTeam(roster, { ...spec, name: "second", channel: "second" })).rejects.toThrow(/dev's terminal .* is still open/);
    await terminal.close();
    expect(sup.start({ dir: join(roster, "worktrees/dev"), access: "workspace-write" })).toHaveLength(1);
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

  it("lets a terminal member move, and keeps its old directory only while that terminal is open", async () => {
    const { home, roster } = setup();
    const original = join(roster, "old");
    const replacement = join(roster, "new");
    for (const path of [original, replacement]) {
      mkdirSync(path);
      writeFileSync(join(path, ".cafe"), "name: standalone\n");
    }
    const sup = supervisor(home);
    const member = (dir: string) => ({ ...team, members: [{ ...team.members[3]!, duty: "orchestrator", dir }] });
    sup.commitRosterWriteScopes(roster, member("old"));
    expect(() => sup.start({ dir: original, access: "workspace-write" })).toThrow(/reserved by human/);
    const terminal = openTerminal();
    sup.terminalOpened(roster, "human", terminal.pid);
    sup.commitRosterWriteScopes(roster, member("new"));
    const restored = supervisor(home);
    await restored.restore();
    expect(() => restored.start({ dir: original, access: "workspace-write" })).toThrow(/human's terminal .* is still open/);
    await terminal.close();
    expect(restored.start({ dir: original, access: "workspace-write" })).toHaveLength(1);
    expect(() => restored.start({ dir: replacement, access: "workspace-write" })).toThrow(/reserved by human/);
  });

  it("keeps a terminal member whose directory got another device ID, as after a macOS restart (#335)", async () => {
    const { home, roster } = setup();
    const headless = { ...team.members[0]!, access: "read-only" as const };
    const spec = { ...team, members: [team.members[3]!, headless] };
    const sup = supervisor(home);
    sup.commitRosterWriteScopes(roster, spec);
    sup.startTeam(roster, { ...spec, members: [headless] }, true, spec.members);
    const scopes = readState(home, "team-write-scopes.json") as Array<{
      scope: { ancestors: string[]; births?: string[] };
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
    expect(restarted.planTeamSync(roster, spec)).toMatchObject({ restarted: [] });
    restarted.commitRosterWriteScopes(roster, spec);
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

  it("restores a team whose terminal member has a replaced directory, unless a terminal is open in the old one", async () => {
    const { home, roster } = setup();
    mkdirSync(join(roster, "desk"));
    const headless = { ...team.members[0]!, access: "read-only" as const };
    const spec = { ...team, members: [{ ...team.members[3]!, dir: "desk" }, headless] };
    const sup = supervisor(home);
    sup.commitRosterWriteScopes(roster, spec);
    sup.startTeam(roster, { ...spec, members: [headless] }, true, spec.members);
    const terminal = openTerminal();
    sup.terminalOpened(roster, "human", terminal.pid);
    await sup.shutdown();
    renameSync(join(roster, "desk"), join(roster, "old-desk"));
    mkdirSync(join(roster, "desk"));

    const blocked = supervisor(home);
    await blocked.restore();
    expect(blocked.syncedRosters()[0]).toMatchObject({ restoreFailures: [{ code: "terminal_open", blocker: "human", members: [headless.name] }] });
    await blocked.shutdown();
    await terminal.close();
    const restarted = supervisor(home);
    await restarted.restore();
    expect(restarted.syncedRosters()[0]).not.toHaveProperty("restoreFailures");
    expect(restarted.list().map((worker) => worker.member)).toEqual([headless.name]);
  });

  it.each([false, true])("follows a moved terminal directory (old path kept as symlink: %s)", (alias) => {
    const { home, roster } = setup();
    const sup = supervisor(home);
    mkdirSync(join(roster, "old"));
    const member = (dir: string) => ({ ...team, members: [{ ...team.members[3]!, dir }] });
    sup.commitRosterWriteScopes(roster, member("old"));
    renameSync(join(roster, "old"), join(roster, "moved"));
    if (alias) symlinkSync(join(roster, "moved"), join(roster, "old"));
    sup.commitRosterWriteScopes(roster, member("moved"));
  });

  it("drops a stale reservation that an older version left for a person to release", () => {
    const { home, roster } = setup();
    const sup = supervisor(home);
    sup.commitRosterWriteScopes(roster, { ...team, members: [team.members[3]!] });
    const [entry] = readState(home, "team-write-scopes.json") as Array<Record<string, unknown>>;
    writeState(home, "team-write-scopes.json", [{ ...entry, tui: { reservationId: "r1", stale: true } }]);
    supervisor(home).commitRosterWriteScopes(roster, { ...team, members: [{ ...team.members[0]!, access: "write" }] });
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