import { execFile, spawn, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { clock } from "../packages/cli/src/clock.ts";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { parse, stringify } from "yaml";
import { formatApiError } from "../packages/cli/src/errors.ts";
import { PROTOCOL_VERSION } from "../packages/protocol/src/version.ts";
import { homeId } from "../packages/daemon/src/config.ts";
import { barista, customer, identity, startDaemon, untilClosed, waitFor } from "./helpers.ts";

const BIN = resolve(import.meta.dirname, "../packages/cli/bin/cafe.js");
const homes: string[] = [];
const cleanup: Array<() => Promise<void> | void> = [];
function home(): string {
  const d = mkdtempSync(join(tmpdir(), "cafe-cli-"));
  homes.push(d);
  return d;
}
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
  while (homes.length) rmSync(homes.pop()!, { recursive: true, force: true });
});

function cafe(h: string, ...args: string[]) {
  return spawnSync(process.execPath, [BIN, ...args], {
    encoding: "utf8",
    env: { ...process.env, CAFE_HOME: h, CAFE_DAEMON: "", CAFE_TOKEN: "" },
  });
}

/** Commands that look at the user's home (extension/skill/command installs). */
function cafeEnv(cafeHome: string, userHome: string, ...args: string[]) {
  return spawnSync(process.execPath, [BIN, ...args], {
    encoding: "utf8",
    env: { ...process.env, HOME: userHome, CAFE_HOME: cafeHome, CAFE_DAEMON: "", CAFE_TOKEN: "" },
  });
}

/** Async: a daemon in this process cannot answer while spawnSync blocks the event loop. */
function cafeAsync(h: string, addr: string, ...args: string[]): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [BIN, ...args], {
      env: { ...process.env, CAFE_HOME: h, CAFE_DAEMON: addr, CAFE_TOKEN: "t0k" },
    });
    let stdout = "";
    let stderr = "";
    p.stdout.on("data", (d) => (stdout += d));
    p.stderr.on("data", (d) => (stderr += d));
    p.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

function cafeAsyncIn(cwd: string, h: string, addr: string, ...args: string[]): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [BIN, ...args], {
      cwd,
      env: { ...process.env, CAFE_HOME: h, CAFE_DAEMON: addr, CAFE_TOKEN: "t0k" },
    });
    let stdout = "";
    let stderr = "";
    p.stdout.on("data", (d) => (stdout += d));
    p.stderr.on("data", (d) => (stderr += d));
    p.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

it.each([false, true])("rejects a broadcast with an explicit target before connecting (notice=%s)", (notice) => {
  const h = home();
  const result = cafe(h, "ask", "--broadcast", "--to", "someone", ...(notice ? ["--notice"] : []), "hello", "--json");
  expect(result.status).not.toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({ error: "conflicting_options", message: expect.stringMatching(/--broadcast.*--to/) });
  expect(existsSync(join(h, "config.yml"))).toBe(false);
});

it("reports an npm download failure and removes its scratch directory", () => {
  const h = home();
  writeFileSync(join(h, "npm"), "#!/bin/sh\nexit 3\n", { mode: 0o700 });
  const result = spawnSync(process.execPath, [BIN, "update", "apply", "--version", "0.2.1", "--json"], {
    encoding: "utf8",
    env: { ...process.env, CAFE_HOME: h, CAFE_DAEMON: "", CAFE_TOKEN: "", PATH: `${h}:${process.env.PATH}`, TMPDIR: h },
  });
  expect(result.status).not.toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({ error: "release_download_failed", next: expect.stringContaining("0.2.1") });
  expect(readdirSync(h)).toEqual(["npm"]);
});

it("keeps serving after update apply reports a bad archive through the CLI", async () => {
  const neverSwitch = (): never => { throw new Error("bad archive must not reach handover"); };
  const d = await startDaemon("bad-update", { version: "0.2.0", handover: { fromBin: BIN, options: [], execve: neverSwitch, exit: neverSwitch } });
  cleanup.push(d.stop);
  const archive = join(d.home, "broken.tgz");
  writeFileSync(archive, "not a tarball");
  const response = await cafeAsync(d.home, d.addr, "update", "apply", "--file", archive, "--json");
  expect(response.status, response.stderr).toBe(1);
  expect(response.stdout, response.stderr).toMatch(/^\{/);
  const error = JSON.parse(response.stdout);
  expect(error).toMatchObject({ error: "bad_package", message: expect.stringContaining("archive"), next: expect.stringContaining("release archive") });
  expect(error.message).not.toContain(d.home);
  const health = await fetch(`http://${d.addr}/api/health`);
  expect(health.status).toBe(200);
  expect(await health.json()).toMatchObject({ version: "0.2.0", draining: false });
});

it.each([false, true])("does not remove a Barista after a retryable read-only probe (slow retry=%s)", async (slow) => {
  const { createServer } = await import("node:http");
  const dir = home();
  let polls = 0;
  let removed = 0;
  const starting = { dir, agent: "pi", running: false, state: "waiting", slot: 1 };
  const retrying = slow
    ? { ...starting, state: "failed", probeCode: "probe_timeout", lastError: "the check was slow; Cafe will try again" }
    : { ...starting, probeRetries: 1, lastError: "the isolation check timed out; retrying" };
  const server = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/api/health") return res.end(JSON.stringify({ protocolVersion: PROTOCOL_VERSION }));
    if (req.url?.startsWith("/api/baristas")) {
      if (req.method === "DELETE") { removed++; return res.end('{"stopped":1}'); }
      if (req.method === "POST") return res.end(JSON.stringify([starting]));
      polls++;
      return res.end(JSON.stringify(polls === 1 ? [retrying] : [{ ...starting, running: true, state: "running" }]));
    }
    if (req.url === "/api/agents") return res.end(JSON.stringify(polls > 1 ? [{ cwd: dir, status: "idle", address: "tester#1@local" }] : []));
    res.writeHead(404).end("{}");
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  cleanup.push(() => new Promise<void>((done) => server.close(() => done())));
  const { port } = server.address() as { port: number };
  const result = await cafeAsync(dir, `127.0.0.1:${port}`, "barista", "start", "--dir", dir, "--agent", "pi");
  expect(result.status, result.stderr).toBe(0);
  expect(removed).toBe(0);
  expect(result.stdout).toContain(slow ? "will try again" : "registered as tester#1@local");
});

it.each(["online", "replaced", "unavailable"])("observes only the requested member instance (%s)", async (expected) => {
  const { createServer } = await import("node:http");
  const dir = home();
  const worker = { dir, rosterDir: dir, agent: "pi", slot: 1, running: false, member: "worker", instanceId: "request-1", startup: { phase: "checking" } };
  const ready = { ...worker, running: true, startup: { phase: "online", address: "worker#1@local" } };
  const other = { ...ready, member: "first", instanceId: "some-other-worker", startup: { phase: "online", address: "first#1@local" } };
  const paths: string[] = [];
  const server = createServer((req, res) => {
    paths.push(`${req.method} ${req.url}`);
    res.setHeader("content-type", "application/json");
    if (req.url === "/api/health") return res.end(JSON.stringify({ protocolVersion: PROTOCOL_VERSION }));
    if (req.url === "/api/team-start" && req.method === "POST") return res.end(JSON.stringify([other, worker]));
    if (req.url === "/api/baristas" && req.method === "GET") {
      if (expected === "unavailable") return res.writeHead(503).end("{}");
      return res.end(JSON.stringify([other, expected === "replaced" ? { ...ready, instanceId: "request-2" } : ready]));
    }
    res.writeHead(404).end("{}");
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  cleanup.push(() => new Promise<void>((done) => { server.closeAllConnections(); server.close(() => done()); }));
  const { port } = server.address() as { port: number };
  const result = await cafeAsync(dir, `127.0.0.1:${port}`, "barista", "start", "--dir", dir, "--member", "worker", "--json");
  expect(result.status, result.stderr).toBe(0);
  const rows = JSON.parse(result.stdout);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ member: "worker", instanceId: "request-1", observation: expected });
  expect(paths.filter((path) => !path.endsWith("/health"))).toEqual(["POST /api/team-start", "GET /api/baristas"]);
});

it("bounds health reads after a Barista start was already accepted", async () => {
  const { createServer } = await import("node:http");
  const dir = home();
  const pending = { dir, slot: 1, agent: "pi", instanceId: "pending", running: false, startup: { phase: "checking" } };
  let posted = false;
  const server = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/api/health" && !posted) return res.end(JSON.stringify({ protocolVersion: PROTOCOL_VERSION }));
    if (req.url === "/api/baristas" && req.method === "POST") { posted = true; return res.end(JSON.stringify([pending])); }
    // The old observation did not bound its health request. Give it a finite red-case exit.
    setTimeout(() => res.writeHead(503).end("{}"), 1800).unref();
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  cleanup.push(() => new Promise<void>((done) => { server.closeAllConnections(); server.close(() => done()); }));
  const { port } = server.address() as { port: number };
  const began = Date.now();
  const { stdout } = await promisify(execFile)(process.execPath, [BIN, "barista", "start", "--dir", dir, "--json"], {
    env: { ...process.env, CAFE_HOME: dir, CAFE_DAEMON: `127.0.0.1:${port}`, CAFE_BARISTA_START_WAIT_MS: "200" }, timeout: 5000,
  });
  expect(Date.now() - began).toBeLessThan(1750);
  expect(JSON.parse(stdout)[0]).toMatchObject({ instanceId: "pending", observation: "unavailable" });
});

it("team start describes the receipt, not a subsequent same-member launch", async () => {
  const { createServer } = await import("node:http");
  const dir = home();
  writeFileSync(join(dir, ".cafe"), "name: receipt-team\nteam:\n  members:\n    - { name: dev, duty: orchestrator }\n");
  let reads = 0;
  const worker = { dir: realpathSync(dir), rosterDir: realpathSync(dir), member: "dev", running: false, state: "waiting", instanceId: "original", startup: { phase: "checking" } };
  const server = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/api/health") return res.end(JSON.stringify({ host: "local", protocolVersion: PROTOCOL_VERSION }));
    if (req.url === "/api/team-start" && req.method === "POST") return res.end(JSON.stringify([worker]));
    if (req.url === "/api/baristas") return res.end(JSON.stringify(++reads === 1 ? [] : [{ ...worker, instanceId: "replacement", startup: { phase: "needs_attention" } }]));
    return res.end("[]");
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  cleanup.push(() => new Promise<void>((done) => { server.closeAllConnections(); server.close(() => done()); }));
  const { port } = server.address() as { port: number };
  const result = await cafeAsync(dir, `127.0.0.1:${port}`, "team", "start", "--dir", dir, "dev");
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain("dev: checking");
  expect(reads).toBe(1);
});

describe("team setup guidance", () => {
  it("looks up an offline published team by name and lists published teams without a local roster", async () => {
    const d = await startDaemon("status-host", { mode: "root", noSupervisor: false });
    cleanup.push(d.stop);
    const roster = join(d.home, "roster");
    mkdirSync(roster);
    const rosterFile = join(roster, ".cafe");
    const source = "name: status-team\nteam:\n  members:\n    - { name: orch, duty: orchestrator, mode: tui, agent: omp, access: read-only }\n";
    writeFileSync(rosterFile, source);
    const sync = await cafeAsync(d.home, d.addr, "team", "sync", "--dir", roster);
    expect(sync.status, sync.stderr).toBe(0);
    expect(sync.stderr).toMatch(/orch.*terminal controls/i);
    expect(readFileSync(rosterFile, "utf8")).toBe(source);
    const named = await cafeAsync(d.home, d.addr, "team", "status", "status-team");
    expect(named.status, named.stderr).toBe(0);
    expect(named.stdout).toMatch(/status-team.*0\/1 online/);
    expect(named.stdout).toContain("orch");
    expect(named.stdout).toContain("permissions managed by terminal");
    // #127: read from the roster file, status says the declared access is not enforced for a TUI member.
    const byDir = await cafeAsync(d.home, d.addr, "team", "status", "--dir", roster);
    expect(byDir.status, byDir.stderr).toBe(0);
    expect(byDir.stdout).toContain("access in .cafe not enforced");
    const all = await cafeAsync(d.home, d.addr, "team", "status", "--all");
    expect(all.status, all.stderr).toBe(0);
    expect(all.stdout).toMatch(/status-team.*0\/1 online/);
    const missing = await cafeAsync(d.home, d.addr, "team", "status", "missing-team");
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain("status-team");
    const alternate = join(d.home, "alternate");
    mkdirSync(alternate);
    writeFileSync(join(alternate, ".cafe"), "name: status-team\nteam:\n  channel: alternate\n  members:\n    - { name: second, duty: orchestrator, mode: tui, agent: omp }\n");
    const second = await cafeAsync(d.home, d.addr, "team", "sync", "--dir", alternate);
    expect(second.status, second.stderr).toBe(0);
    const ambiguous = await cafeAsync(d.home, d.addr, "team", "status", "status-team");
    expect(ambiguous.status).toBe(1);
    expect(ambiguous.stderr).toContain("--channel");
    const selected = await cafeAsync(d.home, d.addr, "team", "status", "status-team", "--channel", "alternate");
    expect(selected.status, selected.stderr).toBe(0);
    expect(selected.stdout).toContain("second");
  });
  it("names running Agents in the roster's directory that are not members (#341)", async () => {
    const d = await startDaemon("unaffiliated-host", { mode: "root", noSupervisor: false });
    cleanup.push(d.stop);
    const roster = join(d.home, "unaffiliated-roster");
    const worktree = join(roster, "worktrees", "rev");
    mkdirSync(worktree, { recursive: true });
    writeFileSync(join(roster, ".cafe"), "name: lab\nteam:\n  channel: lab\n  members:\n    - { name: orch, duty: orchestrator, mode: tui }\n");
    const sync = await cafeAsync(d.home, d.addr, "team", "sync", "--dir", roster);
    expect(sync.status, sync.stderr).toBe(0);
    // A resumed terminal that borrowed the roster's document name, exactly the #341 registration.
    const plain = await barista(d.addr, identity("lab", { cwd: worktree, mode: "tui", agent: "omp" }));
    cleanup.push(() => plain.client.close());
    const status = await cafeAsync(d.home, d.addr, "team", "status", "--dir", roster);
    expect(status.status, status.stderr).toBe(0);
    expect(status.stdout).toContain("not team members and receive no team Orders");
    expect(status.stdout).toContain(worktree);
    expect(status.stdout).toContain("/cafe-team <name>");
    const json = await cafeAsync(d.home, d.addr, "--json", "team", "status", "--dir", roster);
    expect(JSON.parse(json.stdout).unaffiliated).toEqual([{ address: plain.rec.address, cwd: worktree }]);
    const named = await cafeAsync(d.home, d.addr, "--json", "team", "status", "lab");
    expect(JSON.parse(named.stdout).unaffiliated).toEqual([{ address: plain.rec.address, cwd: worktree }]);
  });

  // v4-24 (#282): the person is told who can run commands, at sync and per member in status.
  it("says which members can run commands by default and which share a directory (v4-24)", async () => {
    const d = await startDaemon("access-host", { mode: "root", noSupervisor: false });
    cleanup.push(d.stop);
    const roster = join(d.home, "access-roster");
    for (const dir of ["", "dev", "shared"]) mkdirSync(join(roster, dir), { recursive: true });
    writeFileSync(join(roster, ".cafe"), [
      "name: access-team",
      "team:",
      "  members:",
      "    - { name: orch, duty: orchestrator, dir: . }",
      "    - { name: dev, duty: developer, dir: dev }",
      "    - { name: a, duty: tester, dir: shared }",
      "    - { name: b, duty: tester, dir: shared }",
      "",
    ].join("\n"));
    const sync = await cafeAsync(d.home, d.addr, "team", "sync", "--dir", roster);
    expect(sync.status, sync.stderr).toBe(0);
    expect(sync.stderr).toContain("Can run commands and change files (default for a working member): dev.");
    expect(sync.stderr).toContain("Read-only by default because its directory is shared: a (with b), b (with a).");
    const status = await cafeAsync(d.home, d.addr, "team", "status", "--dir", roster);
    expect(status.status, status.stderr).toBe(0);
    expect(status.stdout).toMatch(/dev .*\(can run commands and change files; not confined to its directory\)/);
    expect(status.stdout).toMatch(/orch .*\(read-only: cannot run commands\)/);
    expect(status.stdout).toMatch(/ a .*directory shared with b/);
    const json = await cafeAsync(d.home, d.addr, "--json", "team", "status", "--dir", roster);
    expect(JSON.parse(json.stdout).roster.find((r: { name: string }) => r.name === "dev")).toMatchObject({ access: "write" });
    // A published roster looked up by name may run on another Host: no access column.
    const named = await cafeAsync(d.home, d.addr, "team", "status", "access-team");
    expect(named.stdout).not.toContain("can run commands");
  });
  // #296: the observer's description (where it records) is the text its playbook quotes; team
  // status and team context show the same words, with the roster directory relative paths start at.
  it("shows an observer's description in team status and team context (#296)", async () => {
    const d = await startDaemon("desc-host", { mode: "root", noSupervisor: false });
    cleanup.push(d.stop);
    const roster = join(d.home, "desc-roster");
    for (const dir of ["", "notes"]) mkdirSync(join(roster, dir), { recursive: true });
    // Roster reads and playbook rendering don't need background workers writing to this Home.
    writeFileSync(join(roster, ".cafe"), [
      "name: desc-team",
      "team:",
      "  members:",
      "    - { name: orch, duty: orchestrator, mode: tui, dir: ., description: \"Front door for the desc team.\" }",
      "    - { name: mon, duty: monitor, mode: tui, dir: notes, observer: true, description: \"Records anomalies in notes/ledger.md\" }",
      "",
    ].join("\n"));
    const sync = await cafeAsync(d.home, d.addr, "team", "sync", "--dir", roster);
    expect(sync.status, sync.stderr).toBe(0);
    const status = await cafeAsync(d.home, d.addr, "team", "status", "--dir", roster);
    expect(status.stdout).toContain("description: Records anomalies in notes/ledger.md");
    // r55: every member's playbook quotes its description, so status shows it for every member.
    expect(status.stdout).toContain("description: Front door for the desc team.");
    const context = await cafeAsync(d.home, d.addr, "team", "context", "mon", "--dir", roster);
    expect(context.status, context.stderr).toBe(0);
    expect(context.stdout).toContain("Your roster description: Records anomalies in notes/ledger.md");
    expect(context.stdout).toContain(`starts at the roster directory ${roster}`);
  });
  it("uses the nearest readable parent team roster when a member copy is malformed (#239)", async () => {
    const d = await startDaemon("roster-fallback-cli", { mode: "root", noSupervisor: false });
    cleanup.push(d.stop);
    const roster = home();
    const memberDir = join(roster, "worktrees", "dev");
    mkdirSync(memberDir, { recursive: true });
    mkdirSync(join(roster, "worktrees", "rev"), { recursive: true });
    mkdirSync(join(roster, "worktrees", "mon"), { recursive: true });
    const authoritative = [
      "name: teamlab",
      "team:",
      "  members:",
      "    - { name: orch, duty: orchestrator, mode: tui, dir: . }",
      "    - { name: dev, duty: developer, mode: tui, dir: worktrees/dev }",
      "    - { name: rev, duty: reviewer, mode: tui, dir: worktrees/rev }",
      "    - { name: mon, duty: monitor, mode: tui, observer: true, dir: worktrees/mon }",
      "",
    ].join("\n");
    const broken = "name: stale\ndescription: Read-only: reports findings, never edits.\n";
    writeFileSync(join(roster, ".cafe"), authoritative);
    writeFileSync(join(memberDir, ".cafe"), broken);
    const published = await cafeAsync(d.home, d.addr, "team", "sync", "--dir", roster);
    expect(published.status, published.stderr).toBe(0);

    const status = await cafeAsyncIn(memberDir, d.home, d.addr, "team", "status");
    expect(status.status, status.stderr).toBe(0);
    expect(status.stdout).toMatch(/teamlab.*0\/4 online/);
    for (const member of ["orch", "dev", "rev", "mon"]) expect(status.stdout).toContain(member);

    const sync = await cafeAsyncIn(memberDir, d.home, d.addr, "team", "sync");
    expect(sync.status, sync.stderr).toBe(0);
    const start = await cafeAsyncIn(memberDir, d.home, d.addr, "team", "start", "--dry-run");
    expect(start.status, start.stderr).toBe(0);
    expect(start.stdout).toContain("teamlab");

    const doctor = await cafeAsyncIn(memberDir, d.home, d.addr, "--json", "doctor");
    expect(doctor.status, doctor.stderr).toBe(0);
    expect(JSON.parse(doctor.stdout).checks).toContainEqual(expect.objectContaining({
      name: "identity", level: "warn", detail: expect.stringContaining("worktrees/dev/.cafe"), next: expect.stringContaining("cafe team status --dir"),
    }));
    expect(readFileSync(join(memberDir, ".cafe"), "utf8")).toBe(broken);

    const explicitBad = await cafeAsyncIn(memberDir, d.home, d.addr, "team", "status", "--dir", memberDir);
    expect(explicitBad.status).toBe(1);
    expect(explicitBad.stderr).toContain("worktrees/dev/.cafe");
    expect(explicitBad.stderr).toMatch(/line 2, column \d+/);
    const explicitGood = await cafeAsyncIn(memberDir, d.home, d.addr, "team", "status", "--dir", roster);
    expect(explicitGood.status, explicitGood.stderr).toBe(0);

    const badParent = "name: broken\nteam: [\n";
    writeFileSync(join(roster, ".cafe"), badParent);
    // v4-31: the running team (last sync) is still shown, with why its file cannot be read.
    const bothBad = await cafeAsyncIn(memberDir, d.home, d.addr, "team", "status");
    expect(bothBad.status, bothBad.stderr).toBe(0);
    expect(bothBad.stdout).toContain("the running team's .cafe file cannot be read (a daemon restart keeps the running team; fix the file, then run cafe team sync --dir ");
    expect(bothBad.stdout).toMatch(/line \d+, column \d+/);
    expect(bothBad.stdout).toMatch(/teamlab.*0\/4 online/);

    // Round 186: the refused sync says the team keeps running, and stop does not need the file.
    const badSync = await cafeAsyncIn(memberDir, d.home, d.addr, "team", "sync");
    expect(badSync.status).toBe(1);
    expect(badSync.stderr).toContain("The running team is unchanged");
    expect(badSync.stderr).toContain("cafe team stop --dir");
    expect(d.daemon.supervisor!.heldMembers(roster)).toEqual([]);
    // Without the file, or without a team in it, the same refusal keeps the code it has with no team running.
    writeFileSync(join(roster, ".cafe"), "name: lab\ndescription: lab\n");
    const noTeam = await cafeAsyncIn(roster, d.home, d.addr, "--json", "team", "sync", "--dir", roster);
    expect(JSON.parse(noTeam.stdout)).toMatchObject({ error: "no_roster", next: expect.stringContaining("fix the file") });
    rmSync(join(roster, ".cafe"));
    const gone = await cafeAsyncIn(roster, d.home, d.addr, "--json", "team", "sync", "--dir", roster);
    expect(JSON.parse(gone.stdout)).toMatchObject({ error: "no_roster", next: expect.stringContaining("restore the file") });
    writeFileSync(join(roster, ".cafe"), badParent);
    const stop = await cafeAsyncIn(memberDir, d.home, d.addr, "team", "stop");
    expect(stop.status, stop.stderr).toBe(0);

    const doctorBothBad = await cafeAsyncIn(memberDir, d.home, d.addr, "--json", "doctor");
    const identity = JSON.parse(doctorBothBad.stdout).checks.find((check: { name: string }) => check.name === "identity");
    expect(identity.level).toBe("fail");
    expect(identity.detail).toMatch(/line \d+, column \d+/);
    expect(identity.next).toBe("fix the reported .cafe in place, then run cafe doctor again");
    expect(readFileSync(join(memberDir, ".cafe"), "utf8")).toBe(broken);
  });

  it("warns when team start/sync reads a Git-tracked .cafe but stays quiet for an untracked roster", async () => {
    const d = await startDaemon("tracked-team-cli", { mode: "root", noSupervisor: false });
    cleanup.push(d.stop);
    const tracked = home();
    writeFileSync(join(tracked, ".cafe"), "name: tracked\nteam:\n  members:\n    - { name: lead, duty: orchestrator, mode: tui, dir: . }\n");
    expect(spawnSync("git", ["-C", tracked, "init", "-q"], { encoding: "utf8" }).status).toBe(0);
    expect(spawnSync("git", ["-C", tracked, "add", ".cafe"], { encoding: "utf8" }).status).toBe(0);

    const start = await cafeAsync(d.home, d.addr, "team", "start", "--dir", tracked);
    expect(start.status, start.stderr).toBe(0);
    expect(start.stderr).toMatch(/\.cafe is tracked by git/i);
    const sync = await cafeAsync(d.home, d.addr, "team", "sync", "--dir", tracked);
    expect(sync.status, sync.stderr).toBe(0);
    expect(sync.stderr).toMatch(/\.cafe is tracked by git/i);

    const untracked = home();
    writeFileSync(join(untracked, ".cafe"), "name: untracked\nteam:\n  members:\n    - { name: lead, duty: orchestrator, mode: tui, dir: . }\n");
    expect(spawnSync("git", ["-C", untracked, "init", "-q"], { encoding: "utf8" }).status).toBe(0);
    const quiet = await cafeAsync(d.home, d.addr, "team", "sync", "--dir", untracked);
    expect(quiet.status, quiet.stderr).toBe(0);
    expect(quiet.stderr).not.toMatch(/\.cafe is tracked by git/i);
  });

  it("prints a complete omp launch command for a TUI member", async () => {
    const d = await startDaemon("tui-guide", { mode: "root", noSupervisor: false });
    cleanup.push(d.stop);
    const roster = join(d.home, "team workspace");
    mkdirSync(roster);
    writeFileSync(join(roster, ".cafe"), "name: guide\nteam:\n  members:\n    - { name: orch, duty: orchestrator, mode: tui, agent: omp }\n");
    const result = await cafeAsync(d.home, d.addr, "team", "start", "--dir", roster);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(`cd '${roster}' && CAFE_TEAM_MEMBER=orch CAFE_TEAM_DIR='${roster}' omp`);
    // r55 (review): the omp hint follows `omp plugin list`; stub omp on PATH so this holds on any machine.
    const bin = home();
    const savedPath = process.env.PATH;
    try {
      writeFileSync(join(bin, "omp"), "#!/bin/sh\necho '[]'\n", { mode: 0o755 });
      process.env.PATH = `${bin}:${savedPath}`;
      const missing = await cafeAsync(d.home, d.addr, "team", "start", "--dir", roster);
      expect(missing.stdout).toContain("First-time setup: cafe extension install");
      writeFileSync(join(bin, "omp"), "#!/bin/sh\necho '[{\"name\":\"@cafe/pi-extension\"}]'\n", { mode: 0o755 });
      const ready = await cafeAsync(d.home, d.addr, "team", "start", "--dir", roster);
      expect(ready.stdout).toContain("CAFE_TEAM_MEMBER=orch");
      expect(ready.stdout).not.toContain("First-time setup");
    } finally {
      process.env.PATH = savedPath;
    }
  });

  // r55: "First-time setup" only when the extension is not installed yet (the check cafe doctor uses).
  it("asks for first-time setup only when the pi extension is missing", async () => {
    const d = await startDaemon("tui-setup", { mode: "root", noSupervisor: false });
    cleanup.push(d.stop);
    const roster = join(d.home, "setup-team");
    mkdirSync(roster);
    writeFileSync(join(roster, ".cafe"), "name: setup\nteam:\n  members:\n    - { name: orch, duty: orchestrator, mode: tui, agent: pi }\n");
    const userHome = home();
    const saved = process.env.HOME;
    process.env.HOME = userHome;
    try {
      const missing = await cafeAsync(d.home, d.addr, "team", "start", "--dir", roster);
      expect(missing.status, missing.stderr).toBe(0);
      expect(missing.stdout).toContain("First-time setup: cafe extension install");
      const install = await cafeAsync(d.home, d.addr, "extension", "install", "--agent", "pi");
      expect(install.status, install.stderr).toBe(0);
      const ready = await cafeAsync(d.home, d.addr, "team", "start", "--dir", roster);
      expect(ready.stdout).toContain("CAFE_TEAM_MEMBER=orch");
      expect(ready.stdout).not.toContain("First-time setup");
    } finally {
      process.env.HOME = saved;
    }
  });
});

// v4-23 (#278): a typo channel used to fail routing silently and leave the channel behind.
describe("cafe ask --channel <typo>", () => {
  it("fails without creating the channel and suggests the real one", async () => {
    const d = await startDaemon("r49cli");
    cleanup.push(d.stop);
    const helper = await barista(d.addr, identity("helper", { channels: ["teamlab"] }));
    cleanup.push(() => helper.client.close());
    const r = await cafeAsync(d.home, d.addr, "ask", "--channel", "teamlbb", "--async", "hello");
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("channel #teamlbb does not exist, so nothing was created");
    expect(r.stderr).toContain("did you mean #teamlab?");
    expect(r.stderr).not.toContain("this Order creates it");
    expect(d.daemon.channels({ all: true }).some((c) => c.name === "teamlbb")).toBe(false);
  });
});

describe("thread child results", () => {
  it("shows pending child work in ask output when the front door replies early", async () => {
    const d = await startDaemon("ask-pending", { mode: "root" });
    cleanup.push(d.stop);
    let release!: () => void;
    const finished = new Promise<void>((resolve) => { release = resolve; });
    cleanup.push(release);
    const worker = await barista(d.addr, identity("worker"), async (h) => {
      await h.ack();
      await finished;
      await h.reply("checks passed");
    });
    cleanup.push(() => worker.client.close());
    const lead = await barista(d.addr, identity("lead"), async (h) => {
      const task = await lead.client.ask({ body: "test parser", to: "worker", parentThreadId: h.order.threadId, parentOrderId: h.order.orderId });
      await waitFor(() => d.daemon.thread(task.threadId)?.meta.status === "working");
      await h.reply("assigned");
    });
    cleanup.push(() => lead.client.close());
    // --no-wait-report keeps the early return: the front door's answer plus the work still running.
    const result = await cafeAsync(d.home, d.addr, "--json", "ask", "--no-wait-report", "--to", "lead", "verify release");
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ status: "working", orderStatus: "done", pending: [{ summary: "test parser" }] });
  });

  // #120 (round 60): by default `cafe ask` keeps waiting after the front door closes its Order, while
  // the delegated work runs, and returns the result report when it comes.
  it("waits for delegated work and the front door's result report by default (#120)", async () => {
    const d = await startDaemon("ask-report", { mode: "root" });
    cleanup.push(d.stop);
    const worker = await barista(d.addr, identity("worker"), async (h) => {
      await h.ack();
      await new Promise((r) => setTimeout(r, 1500));
      await h.reply("checks passed");
    });
    cleanup.push(() => worker.client.close());
    const lead = await barista(d.addr, identity("lead"), async (h) => {
      const task = await lead.client.ask({ body: "test parser", to: "worker", parentThreadId: h.order.threadId, parentOrderId: h.order.orderId, deadlineMs: 30_000 });
      await h.reply("assigned");
      await untilClosed(lead.client, task.threadId, task.orderId);
      await lead.client.report({ threadId: h.order.threadId, orderId: h.order.orderId, text: "RELEASE OK: parser checks passed" });
    });
    cleanup.push(() => lead.client.close());
    const result = await cafeAsync(d.home, d.addr, "ask", "--to", "lead", "verify release");
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toMatch(/waiting for its result report/);
    expect(result.stdout).toMatch(/linked task done: test parser/);
    expect(result.stdout).toMatch(/\(result report\)\nRELEASE OK: parser checks passed/);
  });

  it("stops waiting for a report that does not come after the delegated work finished (#120)", async () => {
    const d = await startDaemon("ask-noreport", { mode: "root" });
    cleanup.push(d.stop);
    const worker = await barista(d.addr, identity("worker"), async (h) => {
      await h.ack();
      await new Promise((r) => setTimeout(r, 800));
      await h.reply("checks passed");
    });
    cleanup.push(() => worker.client.close());
    // The front door answers before the work finishes and never reports afterwards.
    const lead = await barista(d.addr, identity("lead"), async (h) => {
      await lead.client.ask({ body: "test parser", to: "worker", parentThreadId: h.order.threadId, parentOrderId: h.order.orderId, deadlineMs: 30_000 });
      await h.reply("assigned");
    });
    cleanup.push(() => lead.client.close());
    const result = await cafeAsync(d.home, d.addr, "ask", "--report-wait", "1", "--to", "lead", "verify release");
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout, result.stdout).toMatch(/no result report yet — the front door may still send one: cafe wait /);
  });
  it("returns an existing result report separately from direct replies in JSON wait", async () => {
    const d = await startDaemon("report-json", { mode: "root" });
    cleanup.push(d.stop);
    const lead = await barista(d.addr, identity("lead"), (h) => h.reply("Assigned"));
    cleanup.push(() => lead.client.close());
    const order = await d.daemon.createOrder({ kind: "order", body: "Review the release", to: "lead" });
    await waitFor(() => d.daemon.thread(order.threadId)?.meta.status === "done");
    await lead.client.report({ threadId: order.threadId, orderId: order.orderId, text: "All checks passed" });

    const result = await cafeAsync(d.home, d.addr, "--json", "wait", order.threadId);
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      status: "done",
      replies: [{ from: lead.rec.address, text: "Assigned", final: true }],
      reports: [{ from: lead.rec.address, text: "All checks passed" }],
    });
  });

  it("reports the selected historical Order's state independently of a newer turn", async () => {
    const d = await startDaemon("report-older-turn", { mode: "root" });
    cleanup.push(d.stop);
    const worker = await barista(d.addr, identity("worker"));
    cleanup.push(() => worker.client.close());
    const lead = await barista(d.addr, identity("lead"), async (h) => {
      if (h.order.turn === 1) {
        await lead.client.ask({ body: "Run checks", to: "worker", parentThreadId: h.order.threadId, parentOrderId: h.order.orderId });
      }
      await h.reply("Acknowledged");
    });
    cleanup.push(() => lead.client.close());
    const first = await d.daemon.createOrder({ kind: "order", body: "Review the release", to: "lead" });
    await waitFor(() => d.daemon.thread(first.threadId)?.meta.status === "done");
    await d.daemon.createOrder({ kind: "order", body: "Unrelated follow-up", threadId: first.threadId, to: "lead" });
    const result = await cafeAsync(d.home, d.addr, "--json", "wait", "--no-wait-report", first.threadId, "--order", first.orderId);
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ status: "awaiting_report", orderStatus: "done", taskStatus: "awaiting_report" });
  });

  it("shows exact historical replies and task status with cafe thread --order", async () => {
    const d = await startDaemon("cli-thread-order", { mode: "root" });
    cleanup.push(d.stop);
    const worker = await barista(d.addr, identity("worker"));
    cleanup.push(() => worker.client.close());
    let leadClient = worker.client;
    let turn = 0;
    const lead = await barista(d.addr, identity("lead"), async (h) => {
      if (turn++ === 0) {
        const child = await leadClient.ask({ body: "Run the first-turn checks", to: "worker", parentThreadId: h.order.threadId, parentOrderId: h.order.orderId });
        await untilClosed(leadClient, child.threadId, child.orderId);
      }
      await h.reply(h.order.turn === 1 ? "first turn answer" : "second turn answer");
    });
    leadClient = lead.client;
    cleanup.push(() => lead.client.close());

    const first = await d.daemon.createOrder({ kind: "order", body: "First question", to: "lead" });
    await waitFor(() => d.daemon.thread(first.threadId)?.meta.status === "done");
    const second = await d.daemon.createOrder({ kind: "order", body: "Follow-up", threadId: first.threadId, to: "lead" });
    await waitFor(() => d.daemon.thread(second.threadId)?.meta.orderId === second.orderId && d.daemon.thread(second.threadId)?.meta.status === "done");

    const exact = await cafeAsync(d.home, d.addr, "--json", "thread", first.threadId, "--order", first.orderId);
    expect(exact.status, exact.stderr).toBe(0);
    expect(JSON.parse(exact.stdout)).toMatchObject({
      threadId: first.threadId,
      orderId: first.orderId,
      taskStatus: "done",
      replies: [{ address: lead.rec.address, text: "first turn answer" }],
      reports: [],
    });
    expect(exact.stdout).not.toContain("second turn answer");

    const plain = await cafeAsync(d.home, d.addr, "thread", first.threadId, "--order", first.orderId);
    expect(plain.status, plain.stderr).toBe(0);
    expect(plain.stdout).toContain(`Order ${first.orderId}`);
    expect(plain.stdout).toContain("task status: done");
    // r55 (#291): the exact Order's body, whole, above its answers; not the follow-up's.
    expect(plain.stdout).toMatch(/: First question\n/);
    expect(plain.stdout).not.toContain("Follow-up");
    expect(JSON.parse(exact.stdout).order).toMatchObject({ body: "First question" });

    const conflict = await cafeAsync(d.home, d.addr, "thread", first.threadId, "--order", first.orderId, "--children");
    expect(conflict.status).toBe(1);
    expect(conflict.stderr).toMatch(/'--order <orderId>' cannot be used with option '--children'\nnext: cafe thread --help/);
  }, 25_000);

  it("shows the exact Order's close count and the Thread's current task status (#336)", async () => {
    const d = await startDaemon("cli-thread-close-count", { mode: "root", config: { discovery: false } });
    cleanup.push(d.stop);
    let releaseWorker!: () => void;
    const workerBarrier = new Promise<void>((resolve) => { releaseWorker = resolve; });
    const worker = await barista(d.addr, identity("worker"), async (h) => {
      await h.ack();
      await workerBarrier;
      await h.reply("worker done");
    });
    cleanup.push(() => worker.client.close(), releaseWorker);
    const lead = await barista(d.addr, identity("lead"), async (h) => {
      if (h.order.turn === 1) {
        await lead.client.ask({ body: "Run the long checks", to: "worker", parentThreadId: h.order.threadId, parentOrderId: h.order.orderId, deadlineMs: 30_000 });
        await h.reply("delegated to the worker");
      } else {
        await h.reply("second turn answer");
      }
    });
    cleanup.push(() => lead.client.close());

    const first = await d.daemon.createOrder({ kind: "order", body: "First question", to: "lead" });
    await waitFor(() => d.daemon.thread(first.threadId)?.meta.status === "done");
    const second = await d.daemon.createOrder({ kind: "order", body: "Follow-up", threadId: first.threadId, to: "lead" });
    await waitFor(() => {
      const meta = d.daemon.thread(second.threadId)?.meta;
      return meta?.orderId === second.orderId && meta.status === "done";
    });

    const query = (...flags: string[]) => cafeAsync(d.home, d.addr, "thread", first.threadId, ...flags);
    const exact = await cafeAsync(d.home, d.addr, "--json", "thread", first.threadId, "--order", first.orderId);
    expect(exact.status, exact.stderr).toBe(0);
    expect(JSON.parse(exact.stdout)).toMatchObject({ linkedOpen: 1, taskStatus: "working" });
    expect(exact.stdout).not.toContain("second turn answer");

    const latestOrder = await cafeAsync(d.home, d.addr, "--json", "thread", first.threadId, "--order", second.orderId);
    expect(latestOrder.status, latestOrder.stderr).toBe(0);
    expect(JSON.parse(latestOrder.stdout)).toMatchObject({ taskStatus: null, replies: [{ text: "second turn answer" }] });
    expect(JSON.parse(latestOrder.stdout)).not.toHaveProperty("linkedOpen");

    const defaultView = await query();
    expect(defaultView.status, defaultView.stderr).toBe(0);
    expect(defaultView.stdout).toContain("task status: working");
    expect(defaultView.stdout).toContain("second turn answer");

    releaseWorker();
    await waitFor(() => d.daemon.thread(first.threadId)?.events.some(({ event }) => event.type === "subthread.closed") === true);
    const plain = await query("--order", first.orderId);
    expect(plain.status, plain.stderr).toBe(0);
    expect(plain.stdout).toContain("task status: awaiting_report");
    expect(plain.stdout).toContain("1 linked task was open here when this Order closed");
    expect(plain.stdout).not.toContain("second turn answer");
  }, 25_000);

  it("accepts the documented thread show command and pages truncated history", async () => {
    const d = await startDaemon("cli-history", { mode: "root" });
    cleanup.push(d.stop);
    const order = await d.daemon.createOrder({ kind: "order", body: "Original question" });
    await waitFor(() => d.daemon.thread(order.threadId)?.meta.status === "failed");
    const latest = await cafeAsync(d.home, d.addr, "thread", "show", order.threadId, "--limit", "1");
    expect(latest.status, latest.stderr).toBe(0);
    expect(latest.stdout).toContain("Original question");
    expect(latest.stdout).toContain("— failed");
    expect(latest.stdout).not.toContain("task status:");
    const cursor = /--before (\S+)/.exec(latest.stdout)?.[1];
    expect(cursor).toBeTruthy();
    const older = await cafeAsync(d.home, d.addr, "--json", "thread", order.threadId, "--before", cursor!, "--limit", "10");
    expect(older.status, older.stderr).toBe(0);
    const page = JSON.parse(older.stdout);
    expect(page.hasMore).toBe(false);
    expect(page.events[0]).toMatchObject({ event: { type: "order.created" } });
    expect(page.events.map((event: { eventId: string }) => event.eventId)).not.toContain(cursor);
  });

  // #291: the summary is a ~200-char title; the reader needs the instructions the member received.
  it("prints the first Order's whole body, also when the page starts after it", async () => {
    const d = await startDaemon("cli-thread-body", { mode: "root" });
    cleanup.push(d.stop);
    const body = `TASK step 3 of 3 — ${"integrate both branches carefully. ".repeat(120)}END-OF-INSTRUCTIONS`;
    const order = await d.daemon.createOrder({ kind: "order", body });
    const full = await cafeAsync(d.home, d.addr, "thread", order.threadId);
    expect(full.status, full.stderr).toBe(0);
    expect(full.stdout).toContain("END-OF-INSTRUCTIONS");
    const paged = await cafeAsync(d.home, d.addr, "thread", order.threadId, "--limit", "1");
    expect(paged.status, paged.stderr).toBe(0);
    expect(paged.stdout).toContain("END-OF-INSTRUCTIONS");
    const json = JSON.parse((await cafeAsync(d.home, d.addr, "--json", "thread", order.threadId, "--limit", "1")).stdout);
    expect(json.openingBody).toBe(body);
    // A short body prints as before.
    const short = await d.daemon.createOrder({ kind: "order", body: "Short question" });
    expect((await cafeAsync(d.home, d.addr, "thread", short.threadId)).stdout.split("\n")[0]).toMatch(/: Short question$/);
  }, 25_000);

  // r56: a member removed from the roster used to show as its raw Agent ID (targets line, heading).
  it("names a target that is no longer registered by its recorded address", async () => {
    const d = await startDaemon("cli-removed-name", { mode: "root" });
    cleanup.push(d.stop);
    const gone = await barista(d.addr, identity("goner", { description: "answers once" }), async (h) => {
      await h.ack();
      await h.reply("GONE-ANSWER");
    });
    const c = await customer(d.addr);
    cleanup.push(() => c.close());
    const res = await c.ask({ body: "one question", to: "goner" });
    await untilClosed(c, res.threadId, res.orderId);
    const id = gone.rec.agentId;
    await gone.client.close();
    (d.daemon as unknown as { unregister(id: string): void }).unregister(id);
    await waitFor(async () => !(await (await fetch(`http://${d.addr}/api/agents`)).json() as Array<{ agentId: string }>).some((a) => a.agentId === id), 5000);
    const out = await cafeAsync(d.home, d.addr, "thread", res.threadId);
    expect(out.status, out.stderr).toBe(0);
    expect(out.stdout).toContain(`targets: ${gone.rec.address} replied`);
    expect(out.stdout).toContain(`## ${gone.rec.address}`);
    expect(out.stdout).not.toContain(id);
  }, 25_000);

  // r57: a member that took part only in an earlier turn of a multi-turn Thread kept an id fragment
  // (the per-turn lists reset on each turn).
  it("names a removed member that only took part in an earlier turn", async () => {
    const d = await startDaemon("cli-removed-earlier", { mode: "root" });
    cleanup.push(d.stop);
    const gone = await barista(d.addr, identity("goner", { description: "answers once" }), async (h) => {
      await h.ack();
      await h.reply("GONE-ANSWER");
    });
    const stays = await barista(d.addr, identity("stays", { description: "answers later" }), async (h) => {
      await h.ack();
      await h.reply("STAYS-ANSWER");
    });
    cleanup.push(() => stays.client.close());
    const c = await customer(d.addr);
    cleanup.push(() => c.close());
    const first = await c.ask({ body: "turn one", to: "goner" });
    await untilClosed(c, first.threadId, first.orderId);
    const second = await c.ask({ body: "turn two", to: "stays", threadId: first.threadId });
    await untilClosed(c, first.threadId, second.orderId);
    const id = gone.rec.agentId;
    await gone.client.close();
    (d.daemon as unknown as { unregister(id: string): void }).unregister(id);
    await waitFor(async () => !(await (await fetch(`http://${d.addr}/api/agents`)).json() as Array<{ agentId: string }>).some((a) => a.agentId === id), 5000);
    const out = await cafeAsync(d.home, d.addr, "thread", first.threadId);
    expect(out.status, out.stderr).toBe(0);
    expect(out.stdout).toContain("GONE-ANSWER");
    expect(out.stdout).toContain("STAYS-ANSWER");
    expect(out.stdout).not.toContain(id);
    const json = JSON.parse((await cafeAsync(d.home, d.addr, "--json", "thread", first.threadId)).stdout);
    expect(json.meta.earlierAddresses).toEqual([{ agentId: id, address: gone.rec.address }]);
  }, 25_000);

  it("uses an older-page cursor for channel history, even when activity timestamps tie", async () => {
    const d = await startDaemon("cli-channel-page", { mode: "root" });
    cleanup.push(d.stop);
    // v4-23: #history must exist (a registered Agent lists it) or an Order there is refused.
    const keeper = await barista(d.addr, identity("keeper", { channels: ["history"], observer: true }));
    cleanup.push(() => keeper.client.close());
    const [a, b] = await Promise.all(["First question", "Second question"].map((body) =>
      d.daemon.createOrder({ kind: "order", body, channel: "history" }),
    ));
    for (const row of d.daemon.store.threads.listIn("history")) d.daemon.store.putThread({ ...row, lastActivityAt: 100 });
    const first = await cafeAsync(d.home, d.addr, "--json", "channel", "threads", "history", "--limit", "1");
    expect(first.status, first.stderr).toBe(0);
    const page = JSON.parse(first.stdout);
    expect(page).toMatchObject({ hasMore: true, nextCursor: expect.any(String) });
    const next = await cafeAsync(d.home, d.addr, "--json", "channel", "threads", "history", "--limit", "1", "--cursor", page.nextCursor);
    expect(next.status, next.stderr).toBe(0);
    const older = JSON.parse(next.stdout);
    expect(older.hasMore).toBe(false);
    expect([page.threads[0].threadId, older.threads[0].threadId].sort()).toEqual([a.threadId, b.threadId].sort());
  });

  it("labels creation and completion times in Thread listings", async () => {
    const d = await startDaemon("thread-times", { mode: "root" });
    cleanup.push(d.stop);
    const thread = await d.daemon.createOrder({ kind: "order", body: "Check timestamps" });
    const row = d.daemon.store.threads.get(thread.threadId)!;
    const createdAt = Date.UTC(2026, 10, 27, 12, 0, 0);
    const closedAt = createdAt + 42_000;
    for (const status of ["done", "failed", "cancelled"] as const) {
      d.daemon.store.putThread({ ...row, status, createdAt, closedAt });
      const result = await cafeAsync(d.home, d.addr, "threads");
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain(`closed ${clock(closedAt)}`);
      expect(result.stdout).not.toContain(`created ${clock(createdAt)}`);
    }
    d.daemon.store.putThread({ ...row, status: "working", createdAt, closedAt: undefined });
    const result = await cafeAsync(d.home, d.addr, "threads");
    expect(result.stdout).toContain(`created ${clock(createdAt)}`);
  });

  it("labels an HTTP reply as an operator override in Thread output", async () => {
    const d = await startDaemon("operator-reply", { mode: "root" });
    cleanup.push(d.stop);
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const helper = await barista(d.addr, identity("helper"), async (h) => { await h.ack(); await held; });
    cleanup.push(() => { release(); helper.client.close(); });
    const c = await customer(d.addr);
    cleanup.push(() => c.close());
    const order = await c.ask({ body: "review the release", to: "helper" });
    await waitFor(() => d.daemon.thread(order.threadId)?.meta.status === "working");

    const reply = await fetch(`http://${d.addr}/api/threads/${order.threadId}/orders/${order.orderId}/reply`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-cafe-operator-key": readFileSync(join(d.home, "operator.key"), "utf8") },
      body: JSON.stringify({ agent: helper.rec.address, text: "reviewed" }),
    });
    expect(reply.status).toBe(200);
    const receipt = await reply.json() as { threadId: string; orderId: string; eventId: string; targetAgentId: string; final: boolean };
    const saved = d.daemon.store.readOrderEvents(d.daemon.thread(order.threadId)!.meta.file, order.orderId)
      .filter((entry) => entry.event.type === "order.overridden");
    expect(saved).toHaveLength(1);
    expect(receipt).toEqual({ threadId: order.threadId, orderId: order.orderId, eventId: saved[0]!.eventId, targetAgentId: helper.rec.agentId, final: true });
    await untilClosed(c, order.threadId, order.orderId);
    const shown = await cafeAsync(d.home, d.addr, "thread", order.threadId);
    expect(shown.stdout).toContain("operator override");
  });

  it("answers an owner-bound clarification from the issuing CLI home", async () => {
    const d = await startDaemon("cli-clarification", { mode: "root" });
    cleanup.push(d.stop);
    const worker = await barista(d.addr, identity("tester"), async (h) => {
      await h.ack();
      if (h.order.turn === 1) {
        await worker.client.ask({ body: "Cover old syntax too?", escalate: true, parentOrderId: h.order.orderId, parentThreadId: h.order.threadId });
        await h.reply("waiting for confirmation");
      } else await h.reply(`confirmed: ${h.order.body}`);
    });
    cleanup.push(() => worker.client.close());
    const cliHome = join(home(), "new-client");
    const ask = await cafeAsync(cliHome, d.addr, "--json", "ask", "--to", "tester", "verify parsing");
    expect(ask.status, ask.stderr).toBe(0);
    const { threadId, pending } = JSON.parse(ask.stdout);
    expect(pending[0]?.clarification?.question).toBe("Cover old syntax too?");
    const child = pending[0].threadId as string;
    const waiting = await cafeAsync(cliHome, d.addr, "thread", child);
    expect(waiting.stdout).toContain("needs your answer");
    expect(waiting.stdout).toContain(`cafe answer ${threadId} ${child}`);
    const rows = await cafeAsync(cliHome, d.addr, "threads");
    expect(rows.stdout.split("\n").find((line) => line.includes(child))).toContain("needs your answer");
    // The clarification is no longer on the parent's first child page.
    const original = d.daemon.store.threads.get(child)!;
    for (let n = 1; n <= 201; n++) {
      const threadId = `newer-child-${n}`;
      const createdAt = original.createdAt + n;
      d.daemon.store.putThread({ ...original, threadId, orderId: `newer-order-${n}`, createdAt,
        file: d.daemon.store.threadFile(threadId, createdAt), clarification: undefined });
    }
    const answer = await cafeAsync(cliHome, d.addr, "answer", threadId, child, "yes");
    expect(answer.status, answer.stderr).toBe(0);
    expect(answer.stdout).toContain("Answer accepted");
    await waitFor(() => d.daemon.thread(child)?.meta.replies[0]?.text === "confirmed: yes");
  });

  it("links human-owned child work only when the original CLI owner key matches", async () => {
    const d = await startDaemon("owner-linked-child", { mode: "root" });
    cleanup.push(d.stop);
    const lead = await barista(d.addr, identity("lead"));
    cleanup.push(() => lead.client.close());
    const worker = await barista(d.addr, identity("worker"));
    cleanup.push(() => worker.client.close());
    const ownerHome = home();
    const parentResult = await cafeAsync(ownerHome, d.addr, "--json", "ask", "--to", "lead", "verify release");
    expect(parentResult.status, parentResult.stderr).toBe(0);
    const parent = JSON.parse(parentResult.stdout) as { threadId: string };
    const parentOrderId = d.daemon.thread(parent.threadId)!.meta.orderId;

    const intruder = await cafeAsync(home(), d.addr, "--json", "ask", "--to", "worker", "--parent", parentOrderId, "--parent-thread", parent.threadId, "forge child");
    expect(intruder.status).toBe(1);
    expect(intruder.stdout).toContain("not_owner");

    const child = await cafeAsync(ownerHome, d.addr, "--json", "ask", "--to", "worker", "--parent", parentOrderId, "--parent-thread", parent.threadId, "check parser tests");
    expect(child.status, child.stderr).toBe(0);
    const childResult = JSON.parse(child.stdout) as { threadId: string };
    expect(d.daemon.thread(childResult.threadId)?.meta).toMatchObject({ origin: "human", parentOrderId, parentThreadId: parent.threadId, parentOwnerVerified: true });
    expect((await (await fetch(`http://${d.addr}/api/threads/${parent.threadId}`)).json() as any).meta.taskStatus).toBe("done");
  });

  it("ignores unrelated Threads from daemons without a parent filter", async () => {
    const http = await import("node:http");
    const server = http.createServer((req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/api/threads/t1") return res.end(JSON.stringify({ meta: { from: { address: "asker" }, summary: "task" }, events: [] }));
      if (req.url === "/api/threads?parent=t1") return res.end(JSON.stringify([
        { threadId: "unrelated", parentThreadId: "t2", summary: "unrelated task", replies: [] },
      ]));
      if (req.url === "/api/health") return res.end(JSON.stringify({ isRoot: false, protocolVersion: PROTOCOL_VERSION }));
      res.end("[]");
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    cleanup.push(() => new Promise<void>((r) => server.close(() => r())));
    const addr = `127.0.0.1:${(server.address() as { port: number }).port}`;
    const result = await cafeAsync(home(), addr, "thread", "t1", "--children");
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).not.toContain("unrelated task");
    expect(result.stdout).toContain("Check the Root");
  });
  it("shows a child result after the parent has closed", async () => {
    const d = await startDaemon("thread-children", { mode: "root" });
    cleanup.push(d.stop);
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    cleanup.push(release);
    const worker = await barista(d.addr, identity("worker"), async (h) => {
      await h.ack();
      await held;
      await h.reply("checks passed");
    });
    cleanup.push(() => worker.client.close());
    let childId: string | undefined;
    const lead = await barista(d.addr, identity("lead"), async (h) => {
      const child = await lead.client.ask({ body: "tests", to: "worker", parentOrderId: h.order.orderId, parentThreadId: h.order.threadId });
      childId = child.threadId;
      await h.reply("assigned");
    });
    cleanup.push(() => lead.client.close());
    const c = await customer(d.addr);
    cleanup.push(() => c.close());
    const parent = await c.ask({ body: "parent", to: "lead" });
    await untilClosed(c, parent.threadId, parent.orderId);
    await waitFor(() => !!childId && d.daemon.thread(childId)?.meta.status === "working");
    release();
    await waitFor(() => d.daemon.thread(childId!)?.meta.status === "done");
    const result = await cafeAsync(d.home, d.addr, "thread", parent.threadId, "--children");
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(childId!);
    expect(result.stdout).toContain("checks passed");
  });
});

describe("thread show skipped targets (#111)", () => {
  it.each([
    ["deadline", "did not respond before the deadline"],
    ["skipped: another Barista answered first", "was skipped: another Barista answered first"],
  ])("formats skipped reason %s without calling it a decline", async (reason, expected) => {
    const http = await import("node:http");
    const server = http.createServer((req, res) => {
      if (req.url === "/api/health") return res.end(JSON.stringify({ ok: true, host: "stub", protocolVersion: PROTOCOL_VERSION }));
      res.setHeader("content-type", "application/json");
      if (req.url === "/api/threads/t1") {
        return res.end(JSON.stringify({
          meta: {
            threadId: "t1", orderId: "o1", kind: "order", from: { address: "asker" }, targets: ["a1"],
            targetStates: [{ agentId: "a1", state: "skipped" }], status: "done", summary: "task",
            summaryTurn: 1, createdAt: 1, turns: 1, channel: "default",
          },
          events: [{
            eventId: "e1", threadId: "t1", orderId: "o1", host: "stub", at: 2,
            event: { type: "order.declined", agentId: "a1", reason, unavailable: true, skipped: true },
          }],
        }));
      }
      if (req.url === "/api/agents") return res.end("[]");
      res.statusCode = 404;
      res.end(JSON.stringify({ error: "not_found", message: "missing" }));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    cleanup.push(() => new Promise<void>((r) => server.close(() => r())));
    const addr = `127.0.0.1:${(server.address() as { port: number }).port}`;

    const r = await cafeAsync(home(), addr, "thread", "t1");

    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain(expected);
    expect(r.stdout).not.toContain("declined:");
  });
});

describe("thread show renders accepted agent finals (#250)", () => {
  it("shows the accepted final text in the text view, exactly once", async () => {
    const http = await import("node:http");
    const server = http.createServer((req, res) => {
      if (req.url === "/api/health") return res.end(JSON.stringify({ ok: true, host: "stub", protocolVersion: PROTOCOL_VERSION }));
      res.setHeader("content-type", "application/json");
      if (req.url === "/api/threads/t1") {
        // The real pair: the reply that needs the owner's acceptance is hidden by orderReplyView,
        // and the accepted copy carries the full text.
        return res.end(JSON.stringify({
          meta: {
            threadId: "t1", orderId: "o1", kind: "order", from: { address: "asker" }, targets: ["a1"],
            targetStates: [{ agentId: "a1", state: "done" }], status: "done", summary: "task",
            summaryTurn: 1, createdAt: 1, turns: 1, channel: "default",
          },
          events: [
            {
              eventId: "e1", threadId: "t1", orderId: "o1", host: "stub", at: 2,
              event: { type: "order.replied", agentId: "a1", assignmentId: "as1", text: "Dev finished reverseText", final: true, awaitingOwner: true },
            },
            {
              eventId: "e2", threadId: "t1", orderId: "o1", host: "stub", at: 3,
              event: { type: "order.final-accepted", agentId: "a1", assignmentId: "as1", replyEventId: "e1", text: "Dev finished reverseText" },
            },
          ],
        }));
      }
      if (req.url === "/api/agents") return res.end(JSON.stringify([{ agentId: "a1", address: "dev#1@stub", addressAliases: [], role: "barista", description: "", tags: [], channels: [], online: true }]));
      res.statusCode = 404;
      res.end(JSON.stringify({ error: "not_found", message: "missing" }));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    cleanup.push(() => new Promise<void>((r) => server.close(() => r())));
    const addr = `127.0.0.1:${(server.address() as { port: number }).port}`;

    const r = await cafeAsync(home(), addr, "thread", "t1");

    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("Dev finished reverseText");
    expect(r.stdout.split('Dev finished reverseText').length - 1).toBe(1);
  });
});

describe("daemon API errors", () => {
  it("does not repeat an error code already present in the message", () => {
    expect(formatApiError({ error: "EISDIR", message: "EISDIR: illegal operation on a directory, read" }, 500)).toBe("EISDIR: illegal operation on a directory, read");
  });

  it("keeps the code for a plain human message", () => {
    expect(formatApiError({ error: "no_barista", message: "no barista available" }, 503)).toBe("no_barista: no barista available");
    expect(formatApiError({}, 502)).toBe("502");
  });
});

describe("cafe thread last-reported terminal wait (#293)", () => {
  it("uses the current and exact Order IDs without presenting registry evidence as live", async () => {
    const http = await import("node:http");
    const active = { threadId: "t1", orderId: "o2" };
    const busy = {
      status: "busy", activeOrders: [active], activeThreadId: "t1", activeOrderId: "o2",
      waitingFor: { ...active, kind: "select", since: 10, title: "private question" },
    };
    const agents = [
      { ...busy, agentId: "omp", address: "omp#1@stub" },
      { ...busy, agentId: "remote", host: "remote", address: "pi#1@remote" },
      { ...busy, agentId: "legacy", address: "legacy#1@stub", activeOrders: undefined },
      { ...busy, agentId: "empty", address: "empty#1@stub", activeOrders: [] },
      { ...busy, agentId: "other", address: "other#1@stub", activeOrders: [{ threadId: "t1", orderId: "o1" }] },
      { ...busy, agentId: "offline", address: "offline#1@stub", status: "offline" },
      { ...busy, agentId: "untied", address: "untied#1@stub", waitingFor: { kind: "select", since: 11 } },
      { ...busy, agentId: "closed", address: "closed#1@stub", activeOrders: [{ threadId: "t1", orderId: "o1" }], waitingFor: { ...busy.waitingFor, orderId: "o1" } },
    ];
    const meta = { ...active, status: "working", from: { address: "caller" }, summary: "ask", replies: [], declines: [] };
    const server = http.createServer((req, res) => {
      if (req.url === "/api/health") return res.end(JSON.stringify({ ok: true, host: "stub", protocolVersion: PROTOCOL_VERSION }));
      const url = req.url;
      if (url === "/api/agents") return res.end(JSON.stringify(agents));
      if (url === "/api/threads/t1") return res.end(JSON.stringify({ meta, events: [] }));
      if (url === "/api/threads/t1/result?orderId=o2") return res.end(JSON.stringify({ status: "working" }));
      if (url === "/api/threads/t1/result?orderId=o1") return res.end(JSON.stringify({ status: "done" }));
      if (url === "/api/threads/t1/result?orderId=old-api") return res.end("{}");
      res.writeHead(404).end("{}");
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    cleanup.push(() => new Promise<void>((r) => server.close(() => r())));
    const addr = `127.0.0.1:${(server.address() as { port: number }).port}`;
    const h = home();
    for (const options of [[], ["--order", "o2"]]) {
      const result = await cafeAsync(h, addr, "thread", "t1", ...options);
      expect(result.status, result.stderr).toBe(0);
      const waits = result.stdout.split("\n").filter((line) => line.includes("is waiting for an answer"));
      expect(waits.map((line) => line.split(" (since")[0])).toEqual([
        "Last reported: omp#1@stub is waiting for an answer in its terminal",
        "Last reported: pi#1@remote is waiting for an answer in its terminal",
        "Last reported: legacy#1@stub is waiting for an answer in its terminal",
      ]);
      expect(result.stdout).not.toContain("private question");
    }
    for (const orderId of ["o1", "old-api"]) {
      const result = await cafeAsync(h, addr, "thread", "t1", "--order", orderId);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).not.toContain("Last reported:");
    }
    const json = await cafeAsync(h, addr, "--json", "thread", "t1", "--order", "o2");
    expect(json.status, json.stderr).toBe(0);
    expect(JSON.parse(json.stdout)).toEqual({ ...active, status: "working", taskStatus: null, replies: [], reports: [] });
  });
});

describe("cafe wait cancellation is honest (#60)", () => {
  /** A daemon stub: health answers, the stream hangs once, the cancel call fails its way. */
  async function stubDaemon(cancelFails: boolean, cancelResponse: object = {}) {
    const http = await import("node:http");
    const calls: string[] = [];
    const server = http.createServer((req, res) => {
      const url = req.url ?? "/";
      calls.push(`${req.method} ${url}`);
      if (url.startsWith("/api/health")) return res.end(JSON.stringify({ ok: true, host: "stub", pid: 1, isRoot: true, version: "0.1.4", protocolVersion: PROTOCOL_VERSION }));
      if (url.startsWith("/api/agents")) return res.end("[]");
      if (url === "/api/orders") return res.end(JSON.stringify({ threadId: "t1", orderId: "o1", decision: { mode: "unicast", reason: "stub" } }));
      if (url.endsWith("/cancel")) {
        res.writeHead(cancelFails ? 400 : 200, { "content-type": "application/json" });
        return res.end(JSON.stringify(cancelFails ? { error: "not_found", message: "no open question on thread", ...cancelResponse } : cancelResponse));
      }
      if (url.includes("/stream")) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ eventId: "e1", threadId: "t1", orderId: "o1", host: "stub", at: 1, event: { type: "order.created", order: { orderId: "o1", threadId: "t1", turn: 1, from: { address: "cli" }, body: "hi", kind: "order" } } })}\n\n`);
        return; // never closes: the CLI's timeout has to end it
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end("{}");
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    cleanup.push(() => new Promise<void>((r) => server.close(() => r())));
    const addr = `127.0.0.1:${(server.address() as { port: number }).port}`;
    return { addr, calls };
  }

  it("describes both waiting members but only asks someone to close the manual prompt", async () => {
    const { addr } = await stubDaemon(false, { waiting: [
      { address: "omp#1@stub", title: "Pick A or B", since: 10, omitTerminalActionHint: true },
      { address: "pi#1@stub", since: 10 },
    ] });
    const result = await cafeAsync(home(), addr, "cancel", "t1", "--order", "o1");
    expect(result.status, result.stderr).toBe(0);
    const lines = result.stdout.split("\n");
    expect(lines.find((line) => line.includes("omp#1@stub"))).toMatch(/waiting for an answer.*Pick A or B/);
    expect(lines.find((line) => line.includes("omp#1@stub"))).not.toContain("someone must");
    expect(lines.find((line) => line.includes("pi#1@stub"))).toMatch(/someone must answer or close/);
  });

  it.each([true, false])("renders exact operator advice and emits one JSON object (stale: %s)", async (stale) => {
    const threadId = "01MA21NNSX31JHFVR345VMA28V", orderId = "01MA21NNTPNDGS7T9HFZQ0JZ7N";
    const linkedWork = { active: [{ threadId, orderId, host: "_other-host" }], limited: true };
    const payload = stale ? { error: "stale_order", message: "that Order is no longer open on this Host", linkedWork }
      : { cascaded: [{ threadId: "cascaded-thread", orderId: "cascaded-order" }], linkedWork };
    const { addr } = await stubDaemon(stale, payload);
    const dir = home();
    const args = ["cancel", "t1", "--order", "o1"];
    const text = await cafeAsync(dir, addr, ...args);
    expect(text.status).toBe(stale ? 1 : 0);
    expect(stale ? text.stderr : text.stdout).toContain(`cafe cancel ${threadId} --order ${orderId} --operator`);
    expect(stale ? text.stderr : text.stdout).toContain("other-host");
    const json = await cafeAsync(dir, addr, "--json", ...args);
    expect(json.status).toBe(text.status);
    expect(json.stderr).toBe("");
    expect(JSON.parse(json.stdout)).toEqual(stale ? payload : { ...payload, threadId: "t1", orderId: "o1", cancelled: true });
  });

  it("warns in text when there is not enough evidence to list open linked work", async () => {
    const { addr } = await stubDaemon(false, { linkedWork: { active: [], limited: true } });
    const result = await cafeAsync(home(), addr, "cancel", "t1", "--order", "o1");
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("other linked work may still run");
    expect(result.stdout).toContain("Some linked work could not be checked here.");
  });

  it("does not turn a successful JSON cancellation into failure when a newer detail is opaque", async () => {
    const payload = { linkedWork: { limited: true }, waiting: {} };
    const { addr } = await stubDaemon(false, payload);
    const result = await cafeAsync(home(), addr, "--json", "cancel", "t1", "--order", "o1");
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ ...payload, threadId: "t1", orderId: "o1", cancelled: true });
  });

  it("does not claim the question was cancelled when the cancel request failed", async () => {
    const { addr } = await stubDaemon(true);
    const r = await cafeAsync(home(), addr, "ask", "--timeout", "1", "hi");
    expect(r.status).toBe(1);
    expect(r.stderr).not.toContain("cancelled");
    expect(r.stderr).toContain("could not cancel");
  });

  it("still reports a real cancellation", async () => {
    const { addr } = await stubDaemon(false);
    const r = await cafeAsync(home(), addr, "ask", "--timeout", "1", "hi");
    expect(r.stderr).toContain("cancelled");
    expect(r.stderr).not.toContain("could not cancel");
  });

  it("reports awaiting_report after the parent Order closes without a final report", async () => {
    const http = await import("node:http");
    const server = http.createServer((req, res) => {
      const url = req.url ?? "/";
      res.setHeader("content-type", "application/json");
      if (url.startsWith("/api/health")) return res.end(JSON.stringify({ ok: true, host: "stub", pid: 1, isRoot: true, version: "0.2.0", protocolVersion: PROTOCOL_VERSION }));
      if (url.startsWith("/api/agents")) return res.end("[]");
      if (url === "/api/threads?parent=t1") return res.end("[]");
      if (url === "/api/threads/t1") return res.end(JSON.stringify({ meta: { threadId: "t1", orderId: "o1", taskStatus: "awaiting_report", status: "done" }, events: [] }));
      if (url.startsWith("/api/threads/t1/stream")) {
        res.setHeader("content-type", "text/event-stream");
        const envelope = { threadId: "t1", orderId: "o1", host: "stub" };
        return res.end([
          { ...envelope, eventId: "e1", at: 1, event: { type: "order.acked", agentId: "lead" } },
          { ...envelope, eventId: "e2", at: 2, event: { type: "order.closed", status: "done" } },
        ].map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""));
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ error: "not_found", message: url }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanup.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const addr = `127.0.0.1:${(server.address() as { port: number }).port}`;

    const result = await cafeAsync(home(), addr, "--json", "wait", "--no-wait-report", "t1");
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ status: "awaiting_report", orderStatus: "done", taskStatus: "awaiting_report" });
    const text = await cafeAsync(home(), addr, "wait", "--no-wait-report", "t1");
    expect(text.status, text.stderr).toBe(0);
    expect(text.stdout).toContain("received the request");
  });

  it("stops waiting without cancelling an Order when --wait-timeout expires", async () => {
    const { addr, calls } = await stubDaemon(false);
    const r = await cafeAsync(home(), addr, "ask", "--wait-timeout", "0.1", "hi");
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("stopped waiting after 0.1s");
    expect(r.stdout).toContain("still running");
    expect(calls.some((call) => call.endsWith("/cancel"))).toBe(false);
  });
});

describe("protocol preflight (#319 v10 B1)", () => {
  /** A protocol-1 Daemon: no protocolVersion in /api/health, no /api/teams. Records every request. */
  async function oldDaemon(localHome?: string) {
    const http = await import("node:http");
    const calls: string[] = [];
    const server = http.createServer((req, res) => {
      calls.push(`${req.method} ${req.url}`);
      const url = req.url ?? "/";
      res.setHeader("content-type", "application/json");
      if (url.startsWith("/api/health")) return res.end(JSON.stringify({ ok: true, host: "oldbox", version: "0.1.5", isRoot: true, ...(localHome ? { pid: process.pid, homeId: homeId(localHome) } : {}) }));
      if (url.startsWith("/api/teams")) {
        res.statusCode = 404;
        return res.end(JSON.stringify({ error: "not_found", message: "no such endpoint" }));
      }
      if (url === "/api/orders") return res.end(JSON.stringify({ threadId: "t1", orderId: "o1", decision: { mode: "unicast", targets: ["a1"], reason: "the most available Barista" } }));
      if (url.startsWith("/api/agents")) return res.end("[]");
      res.statusCode = 404;
      res.end("{}");
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    cleanup.push(() => new Promise<void>((r) => server.close(() => r())));
    return { addr: `127.0.0.1:${(server.address() as { port: number }).port}`, calls };
  }

  it("refuses an ask on a protocol-1 daemon before creating the order", async () => {
    const { addr, calls } = await oldDaemon();
    const r = await cafeAsync(home(), addr, "ask", "--channel", "dev", "--async", "hello");
    expect(r.status, r.stderr).not.toBe(0);
    expect(r.stderr).toContain("protocol_mismatch");
    expect(r.stderr).toContain("next: this machine's daemon still runs an older build: cafe daemon restart");
    expect(calls).not.toContain("POST /api/orders");
  });

  it("reports protocol_mismatch as the --json error code, with the next step in its own field (#472)", async () => {
    const { addr, calls } = await oldDaemon();
    for (const command of [["status"], ["threads"]]) {
      const r = await cafeAsync(home(), addr, "--json", ...command);
      expect(r.status, command.join(" ")).not.toBe(0);
      const body = JSON.parse(r.stdout || r.stderr);
      expect(body.error, command.join(" ")).toBe("protocol_mismatch");
      expect(body.message).toContain("oldbox (cafe 0.1.5) speaks protocol 1");
      expect(body.message).not.toContain("next:");
      expect(body.next).toBe("this machine's daemon still runs an older build: cafe daemon restart");
    }
    // A script or an agent's shell is never the one that restarts the daemon.
    expect(calls.filter((c) => !c.startsWith("GET /api/health"))).toEqual([]);
  });

  it("can stop a team by its recorded directory after its roster disappears", async () => {
    const http = await import("node:http");
    const rosterDir = join(home(), "removed-roster");
    const requests: string[] = [];
    const server = http.createServer((req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/api/health") return res.end(JSON.stringify({ ok: true, host: "stub", isRoot: true, protocolVersion: PROTOCOL_VERSION }));
      if (req.method === "DELETE" && req.url?.startsWith("/api/baristas?")) {
        requests.push(req.url);
        return res.end(JSON.stringify({ stopped: 1 }));
      }
      res.writeHead(404).end("{}");
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    cleanup.push(() => new Promise<void>((r) => server.close(() => r())));
    const addr = `127.0.0.1:${(server.address() as { port: number }).port}`;

    const result = await cafeAsync(home(), addr, "team", "stop", "dev1", "--dir", rosterDir);
    expect(result.status, result.stderr).toBe(0);
    expect(requests).toEqual([`/api/baristas?dir=${encodeURIComponent(rosterDir)}&team=1&member=dev1`]);
    expect(result.stdout).toContain("stopped 1");
  });

  it("refuses every command that talks to a daemon on another protocol, not only the ones that create work (Round 169)", async () => {
    const { addr, calls } = await oldDaemon();
    const r = await cafeAsync(home(), addr, "threads");
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("protocol_mismatch");
    expect(calls.filter((c) => !c.startsWith("GET /api/health"))).toEqual([]);
  });

  it("daemon status still answers a daemon on another protocol and says how to fix it (Round 169)", async () => {
    const dir = home();
    const { addr, calls } = await oldDaemon(dir);
    writeFileSync(join(dir, "config.yml"), stringify({ port: Number(addr.split(":").at(-1)) }));
    const r = await cafeAsync(dir, "", "daemon", "status");
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("protocol:  1 (this cafe speaks");
    expect(r.stdout).toContain("next:      this machine's daemon still runs an older build: cafe daemon restart");
    expect(calls.filter((c) => !c.startsWith("GET /api/health"))).toEqual([]);
  });

  it("refuses team stop before any barista write", async () => {
    const { addr, calls } = await oldDaemon();
    const r = await cafeAsync(home(), addr, "team", "stop");
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("protocol_mismatch");
    expect(calls.some((c) => c.startsWith("DELETE /api/baristas"))).toBe(false);
  });
});

describe("cafe commands", () => {
  it("shows the serial-capacity warning when a worker configuration is clamped", async () => {
    const http = await import("node:http");
    const dir = home();
    writeFileSync(join(dir, ".cafe"), "name: worker\nconcurrency: 3\n");
    const warning = "configured concurrency 3; Cafe sessions are serial, so only one worker is running";
    const workerCwd = join(dir, "resolved-cwd");
    const server = http.createServer((req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.url?.startsWith("/api/health")) return res.end(JSON.stringify({ ok: true, host: "stub", pid: 1, isRoot: true, version: "0.2.0", protocolVersion: PROTOCOL_VERSION }));
      if (req.url === "/api/baristas" && req.method === "POST") return res.end(JSON.stringify([{ dir, cwd: workerCwd, warning }]));
      if (req.url === "/api/baristas") return res.end(JSON.stringify([{ dir, cwd: workerCwd, running: true, state: "running" }]));
      if (req.url === "/api/agents") return res.end(JSON.stringify([
        { cwd: workerCwd, status: "idle", team: "workers", member: "dev", address: "dev@stub" },
        { cwd: workerCwd, status: "idle", address: "worker@stub" },
      ]));
      res.statusCode = 404;
      res.end(JSON.stringify({ error: "not_found", message: req.url }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanup.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const addr = `127.0.0.1:${(server.address() as { port: number }).port}`;

    const result = await cafeAsync(home(), addr, "barista", "start", "--dir", dir);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(warning);
    expect(result.stdout).toContain("registered as worker@stub");
  });

  it("passes --write through for standalone Pi and OMP workers", async () => {
    const http = await import("node:http");
    const dir = home();
    let received: Record<string, unknown> | undefined;
    const server = http.createServer((req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.url?.startsWith("/api/health")) return res.end(JSON.stringify({ ok: true, host: "stub", pid: 1, isRoot: true, version: "0.2.0", protocolVersion: PROTOCOL_VERSION }));
      if (req.url === "/api/baristas" && req.method === "POST") {
        let body = "";
        req.on("data", (chunk) => body += chunk);
        req.on("end", () => { received = JSON.parse(body); res.end(JSON.stringify([{ dir, running: true, state: "running" }])); });
        return;
      }
      if (req.url === "/api/agents") return res.end(JSON.stringify([{ cwd: dir, status: "idle", address: "worker@stub" }]));
      res.statusCode = 404;
      res.end(JSON.stringify({ error: "not_found", message: req.url }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanup.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const addr = `127.0.0.1:${(server.address() as { port: number }).port}`;
    const result = await cafeAsync(home(), addr, "barista", "start", "--agent", "pi", "--write", "--dir", dir);
    expect(result.status, result.stderr).toBe(0);
    expect(received).toMatchObject({ agent: "pi", access: "workspace-write", dir });
  });

  it("status lists the entry point for each host", () => {
    const r = cafeEnv(home(), home(), "commands", "status");
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("pi");
    expect(r.stdout).toContain("omp");
    expect(r.stdout).toContain("claude");
    expect(r.stdout).toContain("$cafe");
  });

  it("installs a /cafe command for Claude without overwriting a user-owned one", () => {
    const h = home();
    const u = home();
    const cmd = join(u, ".claude/commands/cafe.md");
    mkdirSync(dirname(cmd), { recursive: true });
    writeFileSync(cmd, "my own /cafe");

    const refused = cafeEnv(h, u, "commands", "install", "--agent", "claude");
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain("--force");
    expect(readFileSync(cmd, "utf8")).toBe("my own /cafe");

    const forced = cafeEnv(h, u, "commands", "install", "--agent", "claude", "--force");
    expect(forced.status, forced.stderr).toBe(0);
    expect(readFileSync(cmd, "utf8")).toContain("Managed by cafe");

    const status = cafeEnv(h, u, "commands", "status");
    expect(status.stdout).toContain("installed");

    const removed = cafeEnv(h, u, "commands", "uninstall", "--agent", "claude");
    expect(removed.status, removed.stderr).toBe(0);
    expect(existsSync(cmd)).toBe(false);
  });

  it("replaces the legacy /cafe-ask file it wrote earlier", () => {
    const h = home();
    const u = home();
    const legacy = join(u, ".claude/commands/cafe-ask.md");
    mkdirSync(dirname(legacy), { recursive: true });
    writeFileSync(legacy, "<!-- Managed by cafe: /cafe-ask -->\nold body");
    const r = cafeEnv(h, u, "commands", "install", "--agent", "claude");
    expect(r.status, r.stderr).toBe(0);
    expect(existsSync(join(u, ".claude/commands/cafe.md"))).toBe(true);
    expect(existsSync(legacy)).toBe(false);
  });

  it("dry-run does not write the command file", () => {
    const h = home();
    const u = home();
    const r = cafeEnv(h, u, "commands", "install", "--agent", "claude", "--dry-run");
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("cafe.md");
    expect(existsSync(join(u, ".claude/commands/cafe.md"))).toBe(false);
  });
});

describe("daemon status", () => {
  it("shows config.yml changes the running daemon has not applied", async () => {
    const d = await startDaemon("pc1");
    cleanup.push(d.stop);
    writeFileSync(join(d.home, "config.yml"), stringify({ host: "pc1", token: "t0k", port: 0, advertise: "127.0.0.1", mode: "root" }));
    const r = await cafeAsync(d.home, d.addr, "daemon", "status");
    expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(0);
    expect(r.stdout).toContain("pending:");
    expect(r.stdout).toContain("mode: daemon -> root (restart-required)");
    expect(r.stdout).toContain("cafe daemon restart");
  });
});

describe("config get", () => {
  it("prints (not set) for an unset known value", () => {
    const h = home();
    writeFileSync(join(h, "config.yml"), "port: 47821\n");
    const r = cafe(h, "config", "get", "router.model");
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe("(not set)");
    expect(r.stdout).not.toContain("undefined");
  });

  it("prints null for an unset value with --json", () => {
    const h = home();
    writeFileSync(join(h, "config.yml"), "port: 47821\n");
    const r = cafe(h, "config", "get", "router.model", "--json");
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout)).toBeNull();
  });

  it("fails for an unknown key", () => {
    const h = home();
    writeFileSync(join(h, "config.yml"), "port: 47821\n");
    const r = cafe(h, "config", "get", "nope");
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("unknown config key 'nope'");
  });

  // #390: without a config.yml, `loadConfig()` generates a fresh random token every run. Printing it
  // looked like a usable enrollment credential while the daemon would later persist a different one.
  it("refuses an uninitialized home instead of printing a one-off random token", () => {
    const h = home();
    const first = cafe(h, "config", "get", "token");
    const second = cafe(h, "config", "get", "token");
    for (const r of [first, second]) {
      expect(r.status).toBe(1);
      expect(r.stdout.trim()).toBe("");
      expect(r.stderr).toContain("not_initialized");
      expect(r.stderr).toContain("next: run `cafe daemon start`");
    }
    expect(existsSync(join(h, "config.yml"))).toBe(false);
  });

  it("refuses the whole-file view on an uninitialized home", () => {
    const h = home();
    const r = cafe(h, "config", "get");
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("not_initialized");
    expect(r.stdout).not.toMatch(/[0-9a-f]{32}/);
  });

  it("still prints a set value", () => {
    const h = home();
    writeFileSync(join(h, "config.yml"), "port: 47821\n");
    const r = cafe(h, "config", "get", "port");
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe("47821");
  });

  it("sets the port of an empty Home, and of one whose port another Home's daemon holds (Round 165)", async () => {
    const empty = home();
    const r = cafe(empty, "config", "set", "port", "47823");
    expect(r.status, r.stderr).toBe(0);
    expect(parse(readFileSync(join(empty, "config.yml"), "utf8")).port).toBe(47823);
    // Another Home's daemon answering on this Home's port: the port change is the way out.
    const other = await startDaemon("other-home");
    cleanup.push(other.stop);
    const taken = home();
    writeFileSync(join(taken, "config.yml"), `port: ${other.server.port}\n`);
    const moved = await cafeAsync(taken, "", "config", "set", "port", "47824");
    expect(moved.status, moved.stderr).toBe(0);
    expect(moved.stdout).toContain("(saved; takes effect when the daemon starts)");
  });

  it("a restart-only change with no daemon running takes effect when it starts (Round 165)", () => {
    const h = home();
    writeFileSync(join(h, "config.yml"), "port: 47821\n");
    const r = cafe(h, "config", "set", "mode", "root");
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("(saved; takes effect when the daemon starts)");
    expect(r.stdout).not.toContain("restart required");
    expect(parse(readFileSync(join(h, "config.yml"), "utf8")).mode).toBe("root");
  });

  it("connect saves mode, root and token together", async () => {
    const h = home();
    const { writeLeaf } = await import("../packages/daemon/src/tls/store.ts");
    // #256: only an already-enrolled machine may re-point without an invitation, so the config
    // carries a rootHostId and a leaf (the proof of prior enrolment).
    writeFileSync(join(h, "config.yml"), [
      "port: 47821",
      "host: localhost",
      "mode: daemon",
      "root: 10.0.0.4:4777",
      "token: old",
      "security:",
      "  tls:",
      "    rootHostId: 01M8CXVTWBGJQ894H04RG79N6F",
      "",
    ].join("\n"));
    writeLeaf(h, "localhost", { cert: "cert", key: "key" });
    const r = cafe(h, "connect", "10.0.0.5:4777", "--token", "shared");
    expect(r.status).toBe(0);
    const saved = parse(readFileSync(join(h, "config.yml"), "utf8"));
    expect(saved).toMatchObject({ mode: "daemon", root: "10.0.0.5:4777", token: "shared" });
    // Round 164: a stopped daemon is told to start, not to "restart".
    expect(r.stdout).toContain("saved root 10.0.0.5:4777\nnext: cafe daemon start");
  });

  // #256: on the Root itself, cafe connect used to demote mode:root → mode:daemon pointed at this
  // very machine, with rc=0 and no warning.
  it("connect refuses on a machine that is the Root", () => {
    const h = home();
    const original = "port: 47821\nmode: root\n";
    writeFileSync(join(h, "config.yml"), original);
    const r = cafe(h, "connect", "127.0.0.1:4778", "--token", "shared");
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("is a Root");
    expect(readFileSync(join(h, "config.yml"), "utf8")).toBe(original);
  });

  // #256: without an invitation there is no certificate, so writing mode/root/token would leave a
  // config that looks configured but can never connect. Fail before any write.
  // Round 164: "fetch failed" did not say whether the Root is stopped or unreachable.
  it("root test says the Root's daemon is not listening, and what to do", () => {
    const h = home();
    writeFileSync(join(h, "config.yml"), "port: 47821\nroot: 127.0.0.1:47822\ntoken: t\nsecurity:\n  mode: plaintext\n");
    const r = cafe(h, "root", "test");
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("root 127.0.0.1:47822: connection refused (ECONNREFUSED)");
    expect(r.stderr).toContain("next: the Root machine is reachable, but no cafe daemon listens on that port: start it there (cafe daemon start)");
    expect(r.stderr).not.toContain("fetch failed");
  });

  it("connect without an invitation refuses an unenrolled machine", () => {
    const h = home();
    const original = "port: 47821\n";
    writeFileSync(join(h, "config.yml"), original);
    const r = cafe(h, "connect", "10.0.0.5:4777", "--token", "shared");
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("has not joined a Root");
    expect(readFileSync(join(h, "config.yml"), "utf8")).toBe(original);
  });

  // #76: a malformed address used to be written to config.yml first, and only the live API (when
  // a daemon was running) rejected it — so a stopped daemon was pointed at an address it could
  // never parse on the next start.
  it("root set refuses a malformed address without touching config.yml", () => {
    const h = home();
    writeFileSync(join(h, "config.yml"), "port: 47821\nroot: 10.0.0.5:4777\n");
    const r = cafe(h, "root", "set", "1.2.3.4:4777:4777");
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("host:port");
    expect(parse(readFileSync(join(h, "config.yml"), "utf8")).root).toBe("10.0.0.5:4777");
  });

  it("connect refuses a malformed Root address", () => {
    const h = home();
    writeFileSync(join(h, "config.yml"), "port: 47821\n");
    const r = cafe(h, "connect", "http://10.0.0.5:4777/x", "--token", "shared");
    expect(r.status).toBe(1);
    expect(parse(readFileSync(join(h, "config.yml"), "utf8")).root).toBeUndefined();
  });

  // #247: the Web join template contains `<token>`; pasted literally it used to be written to
  // config.yml as the Root token, leaving a Host that looks configured but can never connect.
  it("connect refuses a placeholder token without touching config.yml", () => {
    const h = home();
    const original = "port: 47821\n";
    writeFileSync(join(h, "config.yml"), original);
    const r = cafe(h, "connect", "10.0.0.5:4777", "--token", "<token>");
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("placeholder");
    expect(readFileSync(join(h, "config.yml"), "utf8")).toBe(original);
  });

  // #247: the shipped template now uses a plain word (a shell would turn `<token>` into a redirect).
  it("connect refuses the TOKEN placeholder the Web template shows", () => {
    const h = home();
    const original = "port: 47821\n";
    writeFileSync(join(h, "config.yml"), original);
    const r = cafe(h, "connect", "10.0.0.5:4777", "--token", "TOKEN");
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("placeholder");
    expect(readFileSync(join(h, "config.yml"), "utf8")).toBe(original);
  });

  // #247: an invitation is one-use. A machine already enrolled with this Root must accept a
  // re-pasted template (expired CODE or none at all) by reusing its enrollment.
  it("connect reuses an existing enrollment instead of demanding a fresh invitation", () => {
    const h = home();
    writeFileSync(join(h, "config.yml"), [
      "port: 47821",
      "mode: daemon",
      "root: 10.0.0.5:4777",
      "token: old",
      "security:",
      "  mode: tls",
      "  tls:",
      "    rootHostId: 01M8CXVTWBGJQ894H04RG79N6F",
      "",
    ].join("\n"));
    const r = cafe(h, "connect", "10.0.0.5:4777", "--token", "new", "--invite", "CODE");
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("this machine already belongs to the Root at");
    const saved = parse(readFileSync(join(h, "config.yml"), "utf8"));
    expect(saved).toMatchObject({ mode: "daemon", root: "10.0.0.5:4777", token: "new" });
  });

  // #247 review: the already-enrolled fast path must not write a pin that the local CA does not
  // match — it would persist successfully and then fail every daemon restart.
  it("connect never stores a CA pin that contradicts the local CA", async () => {
    const h = home();
    const { ensureCaAsync } = await import("../packages/daemon/src/tls/store.ts");
    expect(await ensureCaAsync(h, { create: true })).toBeTruthy();
    const original = [
      "port: 47821",
      "mode: daemon",
      "root: 10.0.0.5:4777",
      "token: old",
      "security:",
      "  mode: tls",
      "  tls:",
      "    rootHostId: 01M8CXVTWBGJQ894H04RG79N6F",
      "",
    ].join("\n");
    writeFileSync(join(h, "config.yml"), original);
    const r = cafe(h, "connect", "10.0.0.5:4777", "--token", "new", "--invite", "a".repeat(64), "--ca-fingerprint", `sha256:${"AB:".repeat(31)}AB`);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("CA fingerprint");
    expect(readFileSync(join(h, "config.yml"), "utf8")).toBe(original);
  });

  it("config diff reports that there is no running daemon to compare with", () => {
    const h = home();
    writeFileSync(join(h, "config.yml"), "port: 47821\n");
    const r = cafe(h, "config", "diff");
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("daemon is not running");
  });
  it("config apply fails when no daemon is running", () => {
    const h = home();
    writeFileSync(join(h, "config.yml"), "port: 47821\n");
    const r = cafe(h, "config", "apply");
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("daemon is not running");
  });
});

describe("cafe status", () => {
  it("summarizes the daemon, traffic and pending config in one screen", async () => {
    const d = await startDaemon("root", { mode: "root" });
    cleanup.push(d.stop);
    const r = await cafeAsync(home(), d.addr, "status");
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("daemon:");
    expect(r.stdout).toContain("router:");
    expect(r.stdout).toContain("traffic:");
    expect(r.stdout).toContain("pending: none");
  });
});

describe("config get redaction", () => {
  it("redacts the token when printing the whole file", () => {
    const h = home();
    writeFileSync(join(h, "config.yml"), "port: 47821\ntoken: super-secret\n");
    const r = cafe(h, "config", "get");
    expect(r.status).toBe(0);
    expect(r.stdout).not.toContain("super-secret");
    expect(r.stdout).toContain("redacted");
    const j = cafe(h, "config", "get", "--json");
    expect(JSON.parse(j.stdout).token).toContain("redacted");
  });

  it("still prints the token when asked for it explicitly, and with --reveal", () => {
    const h = home();
    writeFileSync(join(h, "config.yml"), "port: 47821\ntoken: super-secret\n");
    expect(cafe(h, "config", "get", "token").stdout.trim()).toBe("super-secret");
    expect(cafe(h, "config", "get", "--reveal").stdout).toContain("super-secret");
  });
});

describe("Node version precheck", () => {
  it("prints the requirement instead of ERR_UNKNOWN_FILE_EXTENSION on an old Node", () => {
    const url = pathToFileURL(resolve(import.meta.dirname, "../packages/cli/bin/node-check.mjs")).href;
    const r = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", `Object.defineProperty(process.versions, "node", { value: "18.20.8" }); const m = await import(${JSON.stringify(url)}); m.checkNode();`],
      { encoding: "utf8" },
    );
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("cafe requires Node >= 22.19");
    expect(r.stderr).toContain("18.20.8");
    expect(r.stderr).not.toContain("ERR_UNKNOWN_FILE_EXTENSION");
  });
});


describe("connector command aliases (#59)", () => {
  it("accepts `cafe connector ls` like `list`", () => {
    const h = home();
    const r = cafe(h, "connector", "ls");
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("no connectors installed");
  });

  it("shows list|ls in every noun help that has a list subcommand", () => {
    // Keeps the convention from drifting again (#59): every `<noun> list` must accept `ls`.
    const h = home();
    for (const noun of ["barista", "connector"]) {
      const r = cafe(h, noun, "--help");
      expect(r.status, `${noun} --help: ${r.stderr}`).toBe(0);
      expect(r.stdout, `${noun} --help`).toContain("list|ls");
    }
  });
});

// #87: a misspelt top-level command had no suggestion (subcommands did), and --json printed
// plain text for both, so a script parsing --json output crashed on a typo.
describe("unknown commands suggest and honour --json (#87)", () => {
  it("suggests the nearest top-level command", () => {
    const r = cafe(home(), "agentz");
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("unknown command 'agentz'");
    expect(r.stderr).toMatch(/did you mean: cafe agents/i);
  });

  it("keeps the subcommand suggestion", () => {
    const r = cafe(home(), "barista", "lsit");
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/Did you mean list\?/);
  });

  it("prints a JSON error for a top-level typo under --json", () => {
    const r = cafe(home(), "--json", "agentz");
    expect(r.status).toBe(1);
    expect(r.stderr).toBe("");
    const j = JSON.parse(r.stdout);
    expect(j).toMatchObject({ error: "unknown_command", message: "unknown command 'agentz'", next: "cafe --help" });
    expect(j.suggestions[0]).toBe("agents");
  });

  // #460: the next step reached text mode only; an agent parsing --json got neither next nor a suggestion.
  it("gives the next step under --json for a command with no near match", () => {
    const r = cafe(home(), "--json", "nosuchcmd");
    expect(r.status).toBe(1);
    expect(JSON.parse(r.stdout)).toEqual({ error: "unknown_command", message: "unknown command 'nosuchcmd'", next: "cafe --help", suggestions: [] });
    const text = cafe(home(), "nosuchcmd");
    expect(text.stderr).toBe("cafe: unknown command 'nosuchcmd'\nnext: cafe --help\n");
  });

  it("keeps did-you-mean before the next step in text", () => {
    const r = cafe(home(), "agentz");
    expect(r.stderr).toBe("cafe: unknown command 'agentz'\n  did you mean: cafe agents, cafe agent\nnext: cafe --help\n");
  });

  it("points a parse error at the command's own help", () => {
    const r = cafe(home(), "--json", "barista", "lsit");
    expect(JSON.parse(r.stdout)).toMatchObject({ next: "cafe barista --help" });
    const missing = cafe(home(), "--json", "answer");
    expect(JSON.parse(missing.stdout)).toMatchObject({ error: "missingArgument", next: "cafe answer --help" });
  });

  it("prints a JSON error for a subcommand typo under --json", () => {
    const r = cafe(home(), "--json", "barista", "lsit");
    expect(r.status).toBe(1);
    expect(r.stderr).toBe("");
    expect(JSON.parse(r.stdout)).toMatchObject({ error: "unknown_command", suggestions: ["list"] });
  });

  it("prints a JSON error when a command fails under --json", () => {
    const r = cafe(home(), "config", "get", "no.such.key", "--json");
    expect(r.status).toBe(1);
    expect(r.stderr).toBe("");
    expect(JSON.parse(r.stdout)).toMatchObject({ error: "bad_request", message: expect.stringContaining("no.such.key"), next: expect.stringMatching(/^cafe config get/) });
  });

  it("still fails a typo with --help (#7)", () => {
    const r = cafe(home(), "agentz", "--help");
    expect(r.status).toBe(1);
  });
});

// A daemon that cannot bind used to leave `cafe daemon start` waiting 5 s and then saying only "see
// daemon.log"; the reason (which port, which setting moves it) was in daemon.stdout.log.
describe("cafe daemon start reports why the daemon did not start", () => {
  it("prints the port-in-use reason without waiting for the full timeout", async () => {
    const { createServer } = await import("node:net");
    const blocker = createServer();
    await new Promise<void>((r) => blocker.listen(0, "::", r));
    cleanup.push(() => new Promise<void>((r) => blocker.close(() => r())));
    const port = (blocker.address() as { port: number }).port;
    // A free main port (bind, read, release) and the TLS port taken: the second-daemon-on-one-machine case.
    const free = createServer();
    await new Promise<void>((r) => free.listen(0, "127.0.0.1", r));
    const main = (free.address() as { port: number }).port;
    await new Promise<void>((r) => free.close(() => r()));
    const h = home();
    writeFileSync(join(h, "config.yml"), stringify({ host: "busy", token: "t0k", port: main, mode: "root", security: { mode: "tls", tls: { port } } }));
    const r = await new Promise<{ code: number | null; stderr: string }>((resolveP) => {
      const p = spawn(process.execPath, [BIN, "daemon", "start"], { env: { ...process.env, CAFE_HOME: h, CAFE_DAEMON: "", CAFE_TOKEN: "" } });
      let stderr = "";
      p.stderr.on("data", (d) => (stderr += d));
      p.on("exit", (code) => resolveP({ code, stderr }));
    });
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain(`TLS port ${port} is already in use`);
    expect(r.stderr).toContain("cafe config set security.tls.port");
    // The periodic progress line is harmless; the terminal error must name the collision.
    expect(r.stderr).not.toContain("still starting after");
  }, 20_000);
});

// A daemon whose startup is slow (the LLM router can take tens of seconds to load) holds the lock but does
// not answer yet. `cafe daemon start` used to give up after 5 s ("did not start"), and a second try spawned
// another daemon that died with "already running". Wait for the one that is starting, and say so.
describe("cafe daemon start with a daemon still starting", () => {
  it("waits for the lock holder instead of spawning a second daemon, then names it", async () => {
    const { createServer } = await import("node:net");
    const free = createServer();
    await new Promise<void>((r) => free.listen(0, "127.0.0.1", r));
    const port = (free.address() as { port: number }).port;
    await new Promise<void>((r) => free.close(() => r()));
    const h = home();
    writeFileSync(join(h, "config.yml"), stringify({ host: "slow", token: "t0k", port, mode: "root", security: { mode: "plaintext" } }));
    // Stand-in for a daemon that is still loading: alive, holds the lock, not listening.
    const holder = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"]);
    cleanup.push(() => void holder.kill());
    writeFileSync(join(h, "daemon.lock"), String(holder.pid));
    const r = await new Promise<{ code: number | null; stderr: string }>((resolveP) => {
      const p = spawn(process.execPath, [BIN, "daemon", "start"], { env: { ...process.env, CAFE_HOME: h, CAFE_DAEMON: "", CAFE_TOKEN: "", CAFE_DAEMON_START_WAIT_MS: "1500" } });
      let stderr = "";
      p.stderr.on("data", (d) => (stderr += d));
      p.on("exit", (code) => resolveP({ code, stderr }));
    });
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain(`pid ${holder.pid}`);
    expect(r.stderr).toMatch(/still starting|not answering/);
    // No second daemon was spawned: nothing wrote "already running".
    expect(existsSync(join(h, "daemon.stdout.log")) ? readFileSync(join(h, "daemon.stdout.log"), "utf8") : "").not.toContain("already running");
  }, 20_000);
});

describe("cafe daemon start right after a stop", () => {
  it("starts a new daemon once the old lock holder exits", async () => {
    const { createServer } = await import("node:net");
    const free = createServer();
    await new Promise<void>((r) => free.listen(0, "127.0.0.1", r));
    const port = (free.address() as { port: number }).port;
    await new Promise<void>((r) => free.close(() => r()));
    const h = home();
    writeFileSync(join(h, "config.yml"), stringify({ host: "restart", token: "t0k", port, mode: "root", security: { mode: "plaintext" } }));
    // Stand-in for a daemon that is shutting down: holds the lock for 3 s (longer than the CLI takes to boot), then exits.
    const holder = spawn(process.execPath, ["-e", "setTimeout(() => {}, 3000)"]);
    writeFileSync(join(h, "daemon.lock"), String(holder.pid));
    await new Promise<void>((r) => holder.once("spawn", () => r()));
    const r = await new Promise<{ code: number | null; stderr: string }>((resolveP) => {
      const p = spawn(process.execPath, [BIN, "daemon", "start"], { env: { ...process.env, CAFE_HOME: h, CAFE_DAEMON: "", CAFE_TOKEN: "" } });
      let stderr = "";
      p.stderr.on("data", (d) => (stderr += d));
      p.on("exit", (code) => resolveP({ code, stderr }));
    });
    cleanup.push(() => void spawnSync(process.execPath, [BIN, "daemon", "stop"], { env: { ...process.env, CAFE_HOME: h, CAFE_DAEMON: "", CAFE_TOKEN: "" } }));
    expect(r.stderr.replace(/^cafe daemon \(pid \d+\) is still starting…\n/gm, "")).toBe("");
    expect(r.code).toBe(0);
    const health = await fetch(`http://127.0.0.1:${port}/api/health`, { headers: { connection: "close" } });
    expect(health.status).toBe(200);
    const previous = await health.json() as { pid: number; homeId: string };
    const restarted = spawnSync(process.execPath, [BIN, "daemon", "restart"], {
      env: { ...process.env, CAFE_HOME: h, CAFE_DAEMON: "", CAFE_TOKEN: "" }, encoding: "utf8", timeout: 8000,
    });
    expect(restarted.stderr).toBe("");
    expect(restarted.status).toBe(0);
    const fresh = await (await fetch(`http://127.0.0.1:${port}/api/health`, { headers: { connection: "close" } })).json() as typeof previous;
    expect(fresh.homeId).toBe(previous.homeId);
    expect(fresh.pid).not.toBe(previous.pid);
  }, 30_000);
});

describe("cafe ask --delegate and cafe report (#199/#197)", () => {
  it("creates a linked child from the parent Thread's current Order, and reports its result", async () => {
    const d = await startDaemon("cli-delegate", { mode: "root" });
    cleanup.push(d.stop);
    const h = home();
    // A worker that answers whatever it receives.
    await barista(d.addr, identity("dev", { name: "dev" }), async (o) => { await o.ack(); await o.reply("dev says ok"); });
    // The person's parent Order, created via the CLI (so the CLI owns it).
    const parent = await cafeAsync(h, d.addr, "ask", "--to", "dev", "--async", "--as", "cli", "parent task");
    expect(parent.status).toBe(0);
    const parentThread = /thread (\S+)/.exec(parent.stdout)![1]!;

    // --delegate links a child to the parent Thread's current Order without copying ULIDs.
    const child = await cafeAsync(h, d.addr, "ask", "--to", "dev", "--delegate", "--parent-thread", parentThread, "--async", "sub task");
    expect(child.stderr).not.toMatch(/not_owner|not_a_target/);
    expect(child.status).toBe(0);
    const children = await (await fetch(`http://${d.addr}/api/threads?parent=${parentThread}`)).json() as Array<{ parentThreadId?: string }>;
    expect(children.some((c) => c.parentThreadId === parentThread)).toBe(true);

    // The CLI's owner key can report the result; a --parent without --parent-thread warns instead of silence.
    const warn = await cafeAsync(h, d.addr, "ask", "--to", "dev", "--parent", "whatever", "--async", "orphan");
    expect(warn.stdout + warn.stderr).toMatch(/provenance only/);
  }, 25_000);
});

// Round 90 (#319 v7 B6): `team prune --json` used to declare its own --json, which Commander
// parsed at the root; the action then saw o.json undefined and appended human lines after the JSON.
describe("team prune --json is a clean JSON document (#319 v7 B6)", () => {
  it("prints only JSON whether --json is before or after the subcommand", async () => {
    const d = await startDaemon("prune-host", { mode: "root", noSupervisor: false });
    cleanup.push(d.stop);
    for (const args of [["--json", "team", "prune", "--dry-run"], ["team", "prune", "--dry-run", "--json"]]) {
      const r = await cafeAsync(d.home, d.addr, ...args);
      expect(r.status, r.stderr).toBe(0);
      // The whole stdout must parse as one JSON value; no trailing "no tombstones to clear".
      const parsed = JSON.parse(r.stdout);
      expect(parsed).toHaveProperty("purged");
    }
  }, 30_000);
});
