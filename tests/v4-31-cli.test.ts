import { PROTOCOL_VERSION } from "@cafe/protocol/version";
import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { runCafe } from "./cli-runner.ts";
import { startDaemon, useCleanup, tempDir } from "./helpers.ts";
import { copyOfSyncedRoot, type SyncedRoster } from "../packages/cli/src/team-roster.ts";
import { teamRosterChecks } from "../packages/cli/src/doctor.ts";

/** v4-31 (#301/#302): the CLI shows the running team, lists how the file differs, and finds the root. */
const cleanup = useCleanup();

const run = (cwd: string, home: string, addr: string, ...args: string[]) => runCafe(args, { cwd, addr, env: { CAFE_HOME: home } });

const roster = (members: string[]) => ["name: lab", "team:", "  channel: lab", "  members:", ...members.map((m) => `    - ${m}`), ""].join("\n");
const orch = "{ name: orch, duty: orchestrator, dir: ., description: \"Front door.\" }";
const monWrite = "{ name: mon, duty: monitor, dir: notes, observer: true, access: write, description: \"Records in notes.md\" }";
const monRead = "{ name: mon, duty: monitor, dir: notes, observer: true, access: read-only, bin: omp, description: \"Watches.\" }";
const dev2 = "{ name: dev2, duty: developer, mode: tui, dir: dev2 }";

it("never retries a refused sync preview as a real sync (#318)", async () => {
  const home = tempDir(cleanup, "cafe-sync-preview-");
  writeFileSync(join(home, ".cafe"), roster([orch, monWrite]));
  mkdirSync(join(home, "notes"));

  const posted: Array<{ method: string; url: string; body?: unknown }> = [];
  const server = createServer(async (req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.method === "GET" && req.url === "/api/health") {
      return res.end(JSON.stringify({ ok: true, host: "stub", version: "0.2.0", protocolVersion: PROTOCOL_VERSION }));
    }
    if (req.method === "GET" && req.url === "/api/team-rosters") return res.end("[]");
    if (req.method !== "GET") {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const raw = Buffer.concat(chunks).toString();
      posted.push({ method: req.method ?? "", url: req.url ?? "", ...(raw ? { body: JSON.parse(raw) } : {}) });
      if (req.method === "POST" && req.url === "/api/team-sync") {
        res.statusCode = 400;
        return res.end(JSON.stringify({ error: "bad_request", message: "dryRun refused by the stub" }));
      }
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ error: "not_found" }));
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanup.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("expected a TCP address");

  const result = await run(home, home, `127.0.0.1:${address.port}`, "team", "sync", "--dir", home, "--dry-run");
  expect(result.status, result.stderr).toBe(1);
  expect(result.stderr).toContain("dryRun");
  expect(posted).toEqual([{ method: "POST", url: "/api/team-sync", body: { rosterDir: home, dryRun: true } }]);
}, 20_000);

describe("v4-31 team status shows the running team (#301)", () => {
  it("lists the file's differences instead of merging them, and sync says what it stops", async () => {
    const d = await startDaemon("v431-status", { mode: "root", noSupervisor: false });
    cleanup.push(d.stop);
    const dir = realpathSync(d.home);
    const team = join(dir, "lab");
    for (const sub of ["", "notes", "dev2"]) mkdirSync(join(team, sub), { recursive: true });
    writeFileSync(join(team, ".cafe"), roster([orch, monWrite, dev2]));
    const sync = await run(team, d.home, d.addr, "team", "sync", "--dir", team);
    expect(sync.status, sync.stderr).toBe(0);
    const clean = await run(team, d.home, d.addr, "team", "status", "--dir", team);
    expect(clean.stdout).not.toMatch(/authoritative|differs/);

    // A git checkout rolls the file back: dev2 is gone, mon read-only on omp.
    writeFileSync(join(team, ".cafe"), roster([orch, monRead]));
    const status = await run(team, d.home, d.addr, "team", "status", "--dir", team);
    expect(status.status, status.stderr).toBe(0);
    expect(status.stdout).toContain("the .cafe file differs from the running team");
    expect(status.stdout).toContain("dev2: running, not in the file (sync would stop it)");
    expect(status.stdout).toMatch(/mon: access write → read-only in the file; .*bin \(none\) → omp in the file/);
    // The running mon's own access and description, not the file's.
    expect(status.stdout).toMatch(/mon .*\(can run commands and change files/);
    expect(status.stdout).toContain("description: Records in notes.md");
    const byName = await run(dir, d.home, d.addr, "team", "status", "lab");
    expect(byName.stdout).toContain("dev2: running, not in the file (sync would stop it)");
    const json = JSON.parse((await run(team, d.home, d.addr, "--json", "team", "status", "--dir", team)).stdout);
    expect(json.rosterDrift).toMatchObject({ state: "differs", onlyRunning: ["dev2"] });

    const resync = await run(team, d.home, d.addr, "team", "sync", "--dir", team);
    expect(resync.status, resync.stderr).toBe(0);
    expect(resync.stderr).toContain("this sync stops dev2: not in the .cafe file");
    const after = await run(team, d.home, d.addr, "team", "status", "--dir", team);
    expect(after.stdout).not.toContain("differs");
    expect(after.stdout).toMatch(/mon .*read-only/);
  }, 60_000);
});

describe("v4-31 a worktree's copy of the roster (#302)", () => {
  it("status and context use the running roster; sync refuses with both choices", async () => {
    const d = await startDaemon("v431-worktree", { mode: "root", noSupervisor: false });
    cleanup.push(d.stop);
    const team = join(realpathSync(d.home), "lab");
    mkdirSync(join(team, "notes"), { recursive: true });
    const git = (...args: string[]) => spawnSync("git", ["-C", team, ...args], { encoding: "utf8" });
    git("init", "-q");
    git("config", "user.email", "t@example.com");
    git("config", "user.name", "t");
    writeFileSync(join(team, ".cafe"), roster([orch, monRead]));
    git("add", ".cafe");
    git("commit", "-qm", "old roster");
    expect(git("worktree", "add", "-q", "worktrees/dev", "-b", "dev").status).toBe(0);
    mkdirSync(join(team, "dev2"));
    writeFileSync(join(team, ".cafe"), roster([orch, monWrite, dev2]));
    expect((await run(team, d.home, d.addr, "team", "sync", "--dir", team)).status).toBe(0);

    const inside = join(team, "worktrees", "dev");
    const status = await run(inside, d.home, d.addr, "team", "status");
    expect(status.status, status.stderr).toBe(0);
    expect(status.stderr).toContain(`note: ${join(inside, ".cafe")} is a copy (for example a git worktree); using the team roster at ${team}`);
    expect(status.stdout).toContain("dev2");
    expect(status.stdout).toMatch(/mon .*\(can run commands and change files/);
    const context = await run(inside, d.home, d.addr, "team", "context", "mon");
    expect(context.status, context.stderr).toBe(0);
    expect(context.stdout).toContain(`starts at the roster directory ${team}`);
    const sync = await run(inside, d.home, d.addr, "team", "sync");
    expect(sync.status).not.toBe(0);
    expect(sync.stderr).toContain("looks like a copy of the team roster at");
    expect(sync.stderr).toContain(`--dir '${team}'`);
    // r58 (#302): doctor's identity check finds the same root and never recommends the copy.
    const doctor = await run(inside, d.home, d.addr, "doctor");
    const identity = doctor.stdout.split("\n").filter((l) => /identity/.test(l) || /^\s+next: cafe team status/.test(l)).join("\n");
    expect(identity).toContain(`${join(team, ".cafe")} (team lab, 3 members)`);
    expect(identity).toContain(`is a copy (for example a git worktree)`);
    expect(identity).toContain(`cafe team status --dir '${team}'`);
    expect(identity).not.toContain(`--dir '${inside}'`);
    // An explicit --dir is used as given.
    const explicit = await run(team, d.home, d.addr, "team", "status", "--dir", inside);
    expect(explicit.stderr).not.toContain("is a copy");
  }, 60_000);
});

describe("v4-31 a running team whose .cafe file is gone", () => {
  it("team status from its directory says the file is missing instead of finding another roster", async () => {
    const d = await startDaemon("v431-missing", { mode: "root", noSupervisor: false });
    cleanup.push(d.stop);
    const outer = join(realpathSync(d.home), "outer");
    const team = join(outer, "lab");
    for (const sub of ["", "notes"]) mkdirSync(join(team, sub), { recursive: true });
    writeFileSync(join(outer, ".cafe"), ["name: outer", "team:", "  channel: outer", "  members:", "    - { name: boss, duty: orchestrator, dir: . }", ""].join("\n"));
    // Only the applied roster matters here; no background runtime needs to write to the scratch Home.
    writeFileSync(join(team, ".cafe"), roster([
      "{ name: orch, duty: orchestrator, mode: tui, dir: . }",
      "{ name: mon, duty: monitor, mode: tui, dir: notes, observer: true }",
    ]));
    expect((await run(team, d.home, d.addr, "team", "sync", "--dir", team)).status).toBe(0);
    rmSync(join(team, ".cafe"));
    const status = await run(team, d.home, d.addr, "team", "status");
    expect(status.status, status.stderr).toBe(0);
    expect(status.stdout).toContain("team lab");
    expect(status.stdout).toContain("the running team's .cafe file is missing");
    expect(status.stdout).not.toContain("team outer");
  }, 60_000);
});

it("explains a blocked writer after an isolated daemon restart (#335)", async () => {
  const home = tempDir(cleanup, "cafe-restore-help-");
  const team = join(realpathSync(home), "team");
  const writer = join(team, "writer");
  mkdirSync(writer, { recursive: true });
  mkdirSync(join(team, "front"));
  writeFileSync(join(team, ".cafe"), roster([
    "{ name: orch, duty: orchestrator, mode: tui, dir: front }",
    "{ name: writer, duty: developer, access: write, dir: writer }",
  ]));
  const base = { home, mode: "root" as const, noSupervisor: false };
  const before = await startDaemon("restore-help", base);
  cleanup.push(before.stop);
  const synced = await run(team, home, before.addr, "team", "sync", "--dir", team);
  expect(synced.status, synced.stderr).toBe(0);
  await before.stop();
  renameSync(writer, join(team, "old-writer"));
  mkdirSync(writer);

  const after = await startDaemon("restore-help", base);
  cleanup.push(after.stop);
  const status = await run(team, home, after.addr, "team", "status", "--dir", team);
  expect(status.status, status.stderr).toBe(0);
  expect(status.stdout).toContain("could not restore writer because a committed write directory for writer changed");
  expect(status.stdout).toContain("verify the current directory and roster, then run cafe team sync");
  const json = await run(team, home, after.addr, "--json", "team", "status", "lab");
  expect(JSON.parse(json.stdout).restoreFailures).toEqual([{ code: "directory_changed", blocker: "writer", members: ["writer"] }]);
  const doctor = await run(team, home, after.addr, "--json", "doctor");
  const checks = JSON.parse(doctor.stdout).checks;
  expect(checks).toContainEqual(expect.objectContaining({ name: "team restore", level: "warn",
    detail: expect.stringContaining("lab: could not restore writer"), next: expect.stringContaining("cafe team sync") }));
  expect(checks).not.toContainEqual(expect.objectContaining({ name: "team roster", level: "ok", detail: expect.stringMatching(/^lab:/) }));
  expect(await (await fetch(`http://${after.addr}/api/teams`)).json()).not.toEqual(expect.arrayContaining([expect.objectContaining({ restoreFailures: expect.anything() })]));
  expect(after.daemon.supervisor?.list()).toEqual([]);

  const apply = await run(team, home, after.addr, "team", "sync", "--dir", team);
  expect(apply.status, apply.stderr).toBe(0);
  const recovered = await run(team, home, after.addr, "--json", "team", "status", "lab");
  expect(JSON.parse(recovered.stdout)).not.toHaveProperty("restoreFailures");
}, 60_000);

describe("v4-31 helpers", () => {
  const synced = (rosterDir: string, team = "lab"): SyncedRoster => ({ rosterDir, team, channel: "lab", members: [], desired: [], file: { state: "matches", onlyInFile: [], onlyRunning: [], changed: [] } });
  it("a nested team with another name, or a plain subdirectory without .git, is not a copy", () => {
    const root = realpathSync(join(import.meta.dirname, ".."));
    expect(copyOfSyncedRoot({ rosterDir: join(root, "tests"), team: { name: "other", channel: "lab" } }, [synced(root)])).toBeUndefined();
    expect(copyOfSyncedRoot({ rosterDir: join(root, "tests"), team: { name: "lab", channel: "lab" } }, [synced(root)])).toBeUndefined();
    expect(copyOfSyncedRoot({ rosterDir: root, team: { name: "lab", channel: "lab" } }, [synced(root)])).toBeUndefined();
  });
  it("keeps unrelated drift and intentional stops distinct from failed restore", () => {
    const blocked = { ...synced("/blocked", "blocked"), desired: ["writer"], stopped: ["manual"],
      restoreFailures: [{ code: "directory_changed" as const, blocker: "writer", members: ["writer"] }] };
    const stopped = { ...synced("/stopped", "stopped"), stopped: ["dev"] };
    const checks = teamRosterChecks([
      { ...blocked, file: { ...blocked.file, state: "missing" } }, stopped,
    ]);
    expect(checks.map(({ name, level }) => [name, level])).toEqual([
      ["team roster", "warn"], ["team restore", "warn"], ["team roster", "ok"],
    ]);
    expect(checks[1]!.detail).not.toContain("manual");
    expect(checks[2]!.detail).toContain("stopped by you: dev");
    const matched = teamRosterChecks([blocked]);
    expect(matched).toHaveLength(1);
    expect(matched[0]).toMatchObject({ name: "team restore", level: "warn", detail: expect.stringContaining("stopped by you: manual") });
  });
  it("only suggests restarting the members whose restoration a terminal reservation blocked", () => {
    const roster = { ...synced("/blocked team", "blocked"), desired: ["writer", "tester", "healthy"], stopped: ["manual"],
      restoreFailures: [{ code: "terminal_reservation" as const, blocker: "terminal", members: ["writer", "tester"] }] };
    const [check] = teamRosterChecks([roster]);
    expect(check?.next).toContain("cafe team start --dir '/blocked team' -- 'writer' 'tester'");
    expect(check?.next).not.toMatch(/\b(manual|healthy)\b/);
  });
  it("never suggests starting the whole team for a restore warning with no affected members", () => {
    const roster = { ...synced("/blocked", "blocked"), stopped: ["manual"],
      restoreFailures: [{ code: "terminal_reservation" as const, members: [] }] };
    expect(teamRosterChecks([roster])[0]?.next).not.toContain("cafe team start");
  });
  it("reports the local sync fence even when all applied members are stopped", () => {
    const roster = { ...synced("/waiting", "waiting"), desired: [], stopped: ["dev"],
      syncRecovery: { state: "waiting" as const, members: [] } };
    expect(teamRosterChecks([roster])).toMatchObject([{
      name: "team restore", level: "warn", detail: expect.stringContaining("cannot verify the old processes have exited"),
    }]);
  });
  it("retries a blocked sync with sync itself, not a fenced team start or relocation", () => {
    for (const code of ["terminal_reservation", "directory_unavailable"] as const) {
      const roster = { ...synced("/blocked", "blocked"), desired: ["writer"],
        syncRecovery: { state: "blocked" as const, reason: { code }, members: ["writer"] } };
      const [check] = teamRosterChecks([roster]);
      expect(check?.next).toContain("cafe team sync --dir '/blocked'");
      expect(check?.next).not.toMatch(/cafe team (start|relocate)/);
    }
  });
  it("keeps a local recovery report separate from a remote published roster", async () => {
    const home = realpathSync(tempDir(cleanup, "cafe-sync-local-status-"));
    const local = { ...synced(home), syncRecovery: { state: "waiting", members: ["writer"] } };
    const remote = { team: "lab", channel: "lab", host: "remote", online: 0, total: 1, openThreads: 0,
      authoritative: true, roster: [{ name: "writer", mode: "headless", status: "offline", run: "starting" }] };
    const server = createServer((req, res) => {
      res.setHeader("content-type", "application/json");
      switch (req.url) {
        case "/api/health": return res.end(JSON.stringify({ ok: true, host: "local", protocolVersion: PROTOCOL_VERSION }));
        case "/api/team-rosters": return res.end(JSON.stringify([local]));
        case "/api/teams": return res.end(JSON.stringify([remote]));
        default: res.statusCode = 404; return res.end("{}");
      }
    }).listen(0, "127.0.0.1");
    await once(server, "listening");
    cleanup.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("expected a TCP address");
    const status = await run(home, home, `127.0.0.1:${address.port}`, "--json", "team", "status", "--dir", home);
    expect(status.status, status.stderr).toBe(0);
    const json = JSON.parse(status.stdout);
    expect(json).not.toHaveProperty("syncRecovery");
    expect(json).toMatchObject({ host: "remote", roster: [{ run: "starting" }],
      localRecovery: { host: "local", rosterDir: home, syncRecovery: local.syncRecovery } });
  });
  it("doctor warns per running team whose file differs or is missing", () => {
    const checks = teamRosterChecks([
      { rosterDir: "/r/a", team: "a", wanted: ["dev"], file: { state: "matches", onlyInFile: [], onlyRunning: [], changed: [] } },
      { rosterDir: "/r/b", team: "b", wanted: ["dev"], file: { state: "differs", onlyInFile: [], onlyRunning: ["dev2"], changed: [] } },
      { rosterDir: "/r/c", team: "c", wanted: ["dev"], file: { state: "missing", onlyInFile: [], onlyRunning: ["dev"], changed: [] } },
    ]);
    expect(checks.map((c) => c.level)).toEqual(["ok", "warn", "warn"]);
    expect(checks[1]!.detail).toContain("dev2: running, not in the file");
    expect(checks[1]!.next).toContain("cafe team sync --dir /r/b");
    expect(checks[2]!.detail).toContain("the .cafe file is missing");
  });
});

it("start, stop and sync take a team's name from any directory; a member's name wins (#551)", async () => {
  const d = await startDaemon("v431-byname", { mode: "root", noSupervisor: false });
  cleanup.push(d.stop);
  const dir = realpathSync(d.home);
  const make = (path: string, name: string, member: string) => {
    for (const sub of ["front", "work"]) mkdirSync(join(dir, path, sub), { recursive: true });
    writeFileSync(join(dir, path, ".cafe"), roster([orch.replace("dir: .", "dir: front, mode: tui"), `{ name: ${member}, duty: developer, mode: tui, dir: work }`]).replaceAll("lab", name));
    return join(dir, path);
  };
  const lab = make("lab", "lab", "ops");
  const ops = make("ops", "ops", "dev");
  const elsewhere = tempDir(cleanup, "cafe-elsewhere-");
  for (const team of [lab, ops]) {
    const synced = await run(team, d.home, d.addr, "team", "sync");
    expect(synced.status, synced.stderr).toBe(0);
  }
  const stop = async (cwd: string, ...args: string[]) => {
    const r = await run(cwd, d.home, d.addr, "--json", "team", "stop", ...args);
    return { status: r.status, body: JSON.parse(r.stdout) };
  };
  expect(await stop(elsewhere, "lab")).toEqual({ status: 0, body: { team: "lab", rosterDir: lab, stopped: 0, members: [], stillOnline: [], leftover: [] } });
  expect((await stop(elsewhere, "lab", "nobody")).body.message).toContain("unknown member(s): nobody; roster: orch, ops");
  // #555: a name nobody knows is answered as that name, not as "this directory has no roster".
  for (const verb of ["stop", "start", "sync"]) {
    const r = await run(elsewhere, d.home, d.addr, "--json", "team", verb, "nothing");
    expect(r.status).toBe(1);
    expect(JSON.parse(r.stdout)).toMatchObject({ error: "not_found", message: expect.stringMatching(/^no team nothing was synced on this machine.*known teams: (lab, ops|ops, lab)$/), next: expect.stringContaining("cafe team status --all") });
  }
  expect(JSON.parse((await run(elsewhere, d.home, d.addr, "--json", "team", "stop")).stdout).error).toBe("no_roster");
  // In lab's directory `ops` is lab's member; in any other it is the team.
  expect((await stop(lab, "ops")).body.team).toBe("lab");
  expect((await stop(lab, "lab")).body.team).toBe("lab");
  expect((await stop(elsewhere, "ops")).body.team).toBe("ops");
  const plan = await run(elsewhere, d.home, d.addr, "--json", "team", "start", "ops", "dev", "--dry-run");
  expect(JSON.parse(plan.stdout)).toMatchObject({ rosterDir: ops, team: "ops", tui: ["dev"] });
  expect((await run(elsewhere, d.home, d.addr, "team", "sync", "ops")).status).toBe(0);
  // A sync takes no member, so lab's member `ops` does not hide the team.
  expect((await run(lab, d.home, d.addr, "team", "sync", "ops", "--dry-run")).stderr).toContain(`using team ops (roster ${ops})`);
  // Another clone with the same .cafe, never synced: the name means the running team, and its own directory runs nothing.
  const clone = make("clone", "lab", "ops");
  expect((await stop(clone, "lab")).body.rosterDir).toBe(lab);
  expect((await stop(clone)).body.error).toBe("not_found");
  expect((await run(lab, d.home, d.addr, "team", "sync", "nothing")).stderr).toContain("no team nothing was synced on this machine");

  const second = make("second", "ops", "dev");
  writeFileSync(join(second, ".cafe"), roster([orch.replace("dir: .", "dir: front, mode: tui")]).replace("name: lab", "name: ops").replace("channel: lab", "channel: ops2"));
  expect((await run(second, d.home, d.addr, "team", "sync")).status).toBe(0);
  const ambiguous = await stop(elsewhere, "ops");
  expect(ambiguous.body.error).toBe("ambiguous_team");
  for (const path of [ops, second]) expect(ambiguous.body.next).toContain(path);
}, 60_000);
