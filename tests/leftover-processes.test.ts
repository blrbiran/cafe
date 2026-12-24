import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Supervisor } from "@cafe/daemon";
import { TeamSpec } from "@cafe/protocol";
import { leftoverProcesses } from "../packages/daemon/src/proc/leftover.ts";
import { runCafe } from "./cli-runner.ts";
import { startDaemon, tempDir, useCleanup, waitFor } from "./helpers.ts";

const cleanup = useCleanup();
const alive = "setInterval(() => {}, 1000)";
const id = (c: string) => c.repeat(64);
const mark = (home: string, agent: string) => ({ CAFE_AGENT_RESUME_FILE: join(home, "agent-identities", `${agent}.json`) });

/** Start `script` as a member's shell leaves it: its parent has exited, so it belongs to no one. */
async function leave(script: string, env: Record<string, string>, ...args: string[]): Promise<number> {
  const pidFile = join(tempDir(cleanup), "pid");
  const start = `const c = require("node:child_process").spawn(process.execPath, ${JSON.stringify([script, ...args])}, { detached: true, stdio: ["ignore", "pipe", "ignore"] });
c.stdout.once("data", () => { require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(c.pid)); process.exit(); });`;
  const parent = spawn(process.execPath, ["-e", start], { env: { ...process.env, ...env }, stdio: "ignore" });
  await new Promise((r) => parent.once("exit", r));
  const pid = Number(readFileSync(pidFile, "utf8"));
  cleanup.push(() => { try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } });
  return pid;
}
/** A script that says when it runs, so that its environment can be read. */
function server(dir: string, name = "preview.js", body = alive): string {
  const file = join(dir, name);
  writeFileSync(file, `console.log("up"); ${body}`);
  return file;
}

describe("programs that outlived the background agent that started them (#553)", () => {
  it("lists this Home's, with the agent and without arguments or environment", async () => {
    const home = realpathSync(tempDir(cleanup));
    const root = join(home, "咖啡 shop");
    const script = server(home);
    const team = { ...mark(home, id("a")), CAFE_AGENT_DIR: encodeURIComponent(root), CAFE_TEAM_MEMBER: "dev", SECRET_FOR_TEST: "hunter2" };
    const [mine, alone, old] = await Promise.all([
      leave(script, team, "--token", "hunter2"),
      leave(script, { ...mark(home, id("b")), CAFE_AGENT_DIR: encodeURIComponent(join(home, "solo")) }),
      leave(script, mark(home, id("c"))), // started before this version: nothing says where
      leave(script, mark(join(home, "other"), id("a"))), // another Home
      leave(script, {}),
    ]);
    // A service manager may start the daemon without a locale; paths must still be read as they are.
    const { LANG, LC_ALL } = process.env;
    delete process.env.LANG;
    process.env.LC_ALL = "C";
    const found = await leftoverProcesses(home, new Map()).finally(() => {
      for (const [name, value] of Object.entries({ LANG, LC_ALL })) if (value === undefined) delete process.env[name]; else process.env[name] = value;
    });
    const startedAt = expect.any(Number);
    expect(found).toHaveLength(3);
    expect(found).toEqual(expect.arrayContaining([
      { pid: mine, command: "node preview.js", startedAt, dir: root, member: "dev" },
      { pid: alone, command: "node preview.js", startedAt, dir: join(home, "solo") },
      { pid: old, command: "node preview.js", startedAt },
    ]));
    expect(Math.abs(found![0]!.startedAt - Date.now())).toBeLessThan(60_000);
    expect(JSON.stringify(found)).not.toContain("hunter2");
    // The same Home by another name.
    const alias = join(tempDir(cleanup), "home");
    symlinkSync(home, alias);
    expect(await leftoverProcesses(alias, new Map())).toHaveLength(3);
  });

  it("leaves out an agent runtime's own service and what it starts", async () => {
    const home = realpathSync(tempDir(cleanup));
    const child = join(home, "child.pid");
    server(home, "helper.js");
    const service = server(home, "omp", `const c = require("node:child_process").spawn(process.execPath, [${JSON.stringify(join(home, "helper.js"))}], { stdio: "ignore" }); require("node:fs").writeFileSync(${JSON.stringify(child)}, String(c.pid)); process.on("exit", () => c.kill()); ${alive}`);
    await leave(service, mark(home, id("a")), "__omp_worker_daemon");
    await waitFor(() => existsSync(child));
    const helper = Number(readFileSync(child, "utf8"));
    cleanup.push(() => { try { process.kill(helper, "SIGKILL"); } catch { /* gone */ } });
    expect(await leftoverProcesses(home, new Map())).toEqual([]);
  });

  it("tells an earlier run's programs from those of the agent at work now", async () => {
    const home = realpathSync(tempDir(cleanup));
    const script = server(home);
    const before = await leave(script, mark(home, id("a")));
    await new Promise((r) => setTimeout(r, 1_100)); // `ps` counts in seconds
    const guard = await leave(script, {});
    await leave(script, mark(home, id("a")));
    expect((await leftoverProcesses(home, new Map([[id("a"), guard]])))?.map((p) => p.pid)).toEqual([before]);
  });

  it.each(["team", "alone"] as const)("the supervisor finds a server a stopped agent's shell left behind (%s)", async (kind) => {
    const root = realpathSync(tempDir(cleanup));
    const left = join(root, "left.pid");
    const runtime = join(root, "fake-runtime.mjs");
    // Like pi's bash tool: the command gets a process group of its own. This runtime takes a moment to
    // stop and ends one command itself, so the question must wait for it.
    writeFileSync(runtime, `#!/usr/bin/env node
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const start = () => spawn(process.execPath, [${JSON.stringify(server(root))}], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
const own = start(), child = start();
process.on("SIGTERM", () => setTimeout(() => { own.kill("SIGKILL"); own.once("exit", () => process.exit()); }, 300));
await Promise.all([own, child].map((c) => new Promise((r) => c.stdout.once("data", r))));
writeFileSync(${JSON.stringify(left)}, String(child.pid));
${alive};
`);
    chmodSync(runtime, 0o755);
    const sup = new Supervisor({ home: realpathSync(tempDir(cleanup)), daemonAddr: "127.0.0.1:1", piBin: runtime, extension: "/dev/null", trustUnverifiedRuntime: true, graceMs: 2_000 });
    cleanup.push(() => sup.shutdown());
    if (kind === "team") sup.startTeam(root, TeamSpec.parse({ name: "lab", channel: "lab", members: [{ name: "dev", dir: "." }] }));
    else sup.start({ dir: root });
    await waitFor(() => existsSync(left) && readFileSync(left, "utf8") !== "");
    const pid = Number(readFileSync(left, "utf8"));
    cleanup.push(() => { try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } });
    expect(await sup.leftovers()).toEqual([]); // its agent is at work
    expect(kind === "team" ? sup.personStop(root, "dev") : sup.stop(root)).toBe(1);
    expect(await sup.leftovers()).toEqual([{ pid, command: "node preview.js", startedAt: expect.any(Number), dir: root, ...(kind === "team" ? { member: "dev" } : {}) }]);
  });

  // Bash exports a function as a variable whose name is no identifier and whose value is its body.
  it.each([
    ["curl https://user:hunter2@host", "curl"], ["mytool hunter2", "mytool"], ["mytool eyJhbGci.hunter2.x-y_z", "mytool"],
    ["node ./srv.js hunter2", "node srv.js"], ["python3 /opt/app/run hunter2", "python3 run"],
  ])("repeats neither other variables nor a possible secret: %s", async (line, command) => {
    const home = realpathSync(tempDir(cleanup));
    const ps = join(home, "ps");
    const odd = "BASH_FUNC_deploy%%=() { curl -H hunter2 }";
    writeFileSync(ps, `#!/bin/sh
if [ "$1" = axeww ]; then cat <<'EOF'
 77     1 Thu Dec 24 01:15:20 2026 ${line} CAFE_AGENT_RESUME_FILE=${home}/agent-identities/${id("a")}.json CAFE_AGENT_DIR=${encodeURIComponent("/t/a b=c")} ${odd} CAFE_TEAM_MEMBER=dev ${odd}
EOF
else echo '77 ${line}'; fi
`, { mode: 0o755 });
    expect(await leftoverProcesses(home, new Map(), ps)).toEqual([{ pid: 77, command, startedAt: Date.UTC(2026, 11, 24, 1, 15, 20), dir: "/t/a b=c", member: "dev" }]);
  });

  it("says it does not know when the process table cannot be read", async () => {
    expect(await leftoverProcesses("/nowhere", new Map(), "/nonexistent/ps")).toBeUndefined();
    const busybox = join(tempDir(cleanup), "ps");
    writeFileSync(busybox, "#!/bin/sh\necho '1 0 init'\n", { mode: 0o755 });
    expect(await leftoverProcesses("/nowhere", new Map(), busybox)).toBeUndefined();
  });
});

describe("where a person sees them (#553)", () => {
  /** A daemon whose agents each leave one server behind. */
  async function shop() {
    const base = join(realpathSync(tempDir(cleanup)), "a b=c");
    mkdirSync(base);
    const runtime = join(base, "runtime.mjs");
    writeFileSync(runtime, `#!/usr/bin/env node
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const c = spawn(process.execPath, [${JSON.stringify(server(realpathSync(tempDir(cleanup))))}], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
c.stdout.once("data", () => { c.unref(); writeFileSync("left.pid", String(c.pid)); });
${alive};
`);
    chmodSync(runtime, 0o755);
    const d = await startDaemon("shop", { mode: "root" });
    const sup = new Supervisor({ home: d.home, daemonAddr: d.addr, piBin: runtime, extension: "/dev/null", trustUnverifiedRuntime: true, graceMs: 1_000 });
    d.daemon.supervisor = sup;
    cleanup.push(d.stop, () => sup.shutdown());
    const dirs = { dev: join(base, "team", "dev"), rev: join(base, "team", "rev"), solo: join(base, "solo") };
    for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true });
    writeFileSync(join(dirs.solo, ".cafe"), "name: solo\n");
    const roster = (...names: string[]) => writeFileSync(join(base, "team", ".cafe"), JSON.stringify({ name: "lab", team: { name: "lab", channel: "lab", members: [{ name: "orch", duty: "orchestrator", mode: "tui", dir: "." }, ...names.map((name) => ({ name, dir: name }))] } }));
    const cli = async (...args: string[]) => {
      const r = await runCafe(args, { cwd: base, addr: d.addr, env: { CAFE_HOME: d.home } });
      expect(r.status, r.stderr).toBe(0);
      return r.stdout;
    };
    const left = async (dir: string) => {
      await waitFor(() => existsSync(join(dir, "left.pid")) && readFileSync(join(dir, "left.pid"), "utf8") !== "");
      const pid = Number(readFileSync(join(dir, "left.pid"), "utf8"));
      cleanup.push(() => { try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } });
      return pid;
    };
    return { base, team: join(base, "team"), dirs, roster, cli, left, sup, d };
  }

  it("after a sync that drops a member, a team stop, a team removal and a stopped agent, and in doctor", async () => {
    const { team, dirs, roster, cli, left, sup, d } = await shop();
    roster("dev", "rev");
    await cli("team", "sync", "--dir", team);
    sup.start({ dir: dirs.solo });
    const [dev, rev, solo] = await Promise.all([left(dirs.dev), left(dirs.rev), left(dirs.solo)]);

    roster("dev");
    const synced = await cli("team", "sync", "--dir", team);
    expect(synced).toMatch(new RegExp(`still running[^]*${rev}  node preview\\.js  \\(rev, since `));
    expect(synced).not.toContain(String(dev)); // at work
    expect(synced).not.toMatch(/\bkill\b/); // it may be in use: no command to end it

    const alone = JSON.parse(await cli("--json", "barista", "stop", "--dir", dirs.solo));
    expect(alone).toMatchObject({ stopped: 1, leftover: [{ pid: solo, dir: dirs.solo }] });

    const stopped = JSON.parse(await cli("--json", "team", "stop", "--dir", team));
    expect(stopped.leftover.map((p: { pid: number }) => p.pid).sort()).toEqual([dev, rev].sort());

    const doctor = (await runCafe(["doctor"], { cwd: team, addr: d.addr, env: { CAFE_HOME: d.home } })).stdout;
    for (const pid of [dev, rev, solo]) expect(doctor).toContain(String(pid));

    // The removed team's directory is no longer known afterwards, so the removal itself names it.
    await cli("team", "start", "--dir", team);
    await waitFor(() => sup.list().some((w) => w.running && w.member === "dev"));
    const removed = JSON.parse(await cli("--json", "team", "remove", "lab"));
    expect(removed.leftover.map((p: { pid: number }) => p.pid)).toEqual(expect.arrayContaining([dev, rev]));
    cleanup.push(() => { try { process.kill(Number(readFileSync(join(dirs.dev, "left.pid"), "utf8")), "SIGKILL"); } catch { /* gone */ } });
  });

  it("a check that fails does not fail the stop", async () => {
    const { base, dirs, cli, left, sup, d } = await shop();
    sup.start({ dir: dirs.solo });
    await left(dirs.solo);
    sup.leftovers = async () => undefined;
    expect(await cli("barista", "stop", "--dir", dirs.solo)).toMatch(/stopped 1 worker\(s\)\ncould not check[^]*next: cafe doctor/);
    // Nor does doctor, where that advice leads, stay silent.
    expect((await runCafe(["doctor"], { cwd: base, addr: d.addr, env: { CAFE_HOME: d.home } })).stdout).toContain("could not check whether stopped background agents left programs running");
  });
});
