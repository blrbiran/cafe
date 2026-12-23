// Native autostart acceptance: drive the real `cafe daemon install/stop/start/restart/uninstall` against
// the real service manager (launchd on macOS, systemd --user on Linux), with launchctl/systemctl as the
// independent oracle. It uses the production job name (dev.cafe.daemon / cafe.service), because that is
// what a person gets, so it only runs where no real cafe service exists: a CI runner or a throwaway VM.
//
//   node scripts/check-native-service.ts --real-service     # refuses when a cafe service is installed
//
// With `--runtimes pi,omp` it also starts a read-only member on each named runtime (which must be on PATH)
// from the job's daemon in an empty Home, and again after a restart (#473). No model is called.
//
// Each check prints one `ok`/`FAIL` line; the exit code is non-zero when any check failed.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
const cli = join(repo, "packages", "cli", "bin", "cafe.js");
const platform = process.platform;
if (platform !== "darwin" && platform !== "linux") throw new Error(`no native service manager check for ${platform}`);
if (!process.argv.includes("--real-service")) {
  console.error("This check installs the real cafe autostart job (dev.cafe.daemon / cafe.service).\nRun it only on a CI runner or a throwaway VM: node scripts/check-native-service.ts --real-service");
  process.exit(2);
}

const runtimesAt = process.argv.indexOf("--runtimes");
const runtimes = runtimesAt < 0 ? [] : (process.argv[runtimesAt + 1] ?? "").split(",").filter(Boolean);
if (runtimesAt >= 0 && (!runtimes.length || runtimes.some((name) => name !== "pi" && name !== "omp"))) throw new Error("--runtimes takes pi, omp or pi,omp");

const uid = process.getuid!();
const label = platform === "darwin" ? "dev.cafe.daemon" : "cafe.service";
const definition = platform === "darwin" ? join(homedir(), "Library", "LaunchAgents", `${label}.plist`) : join(homedir(), ".config", "systemd", "user", label);
const sh = (cmd: string, args: string[], env: NodeJS.ProcessEnv = process.env) => {
  const r = spawnSync(cmd, args, { encoding: "utf8", env, timeout: 120_000 });
  return { code: r.status ?? -1, out: `${r.stdout ?? ""}${r.stderr ?? ""}`.trim(), stdout: (r.stdout ?? "").trim() };
};

/** The service manager's own view of the job: never cafe's code. */
function job(): { loaded: boolean; pid?: number; enabled?: boolean } {
  if (platform === "darwin") {
    const r = sh("launchctl", ["print", `gui/${uid}/${label}`]);
    if (r.code !== 0) return { loaded: false };
    const pid = /^\s*pid = (\d+)/m.exec(r.out)?.[1];
    return { loaded: true, ...(pid ? { pid: Number(pid) } : {}) };
  }
  const r = sh("systemctl", ["--user", "show", label, "-p", "LoadState", "-p", "ActiveState", "-p", "MainPID", "-p", "UnitFileState"]);
  const v = Object.fromEntries(r.stdout.split("\n").map((l) => l.split("=", 2) as [string, string]));
  const pid = Number(v.MainPID);
  return { loaded: v.LoadState === "loaded", enabled: v.UnitFileState === "enabled", ...(v.ActiveState === "active" && pid > 0 ? { pid } : {}) };
}

if (existsSync(definition) || job().loaded) {
  console.error(`refusing: ${label} is already installed on this account (${definition}); this check never touches a real cafe service`);
  process.exit(2);
}

const free = (): Promise<number> => new Promise((resolve, reject) => {
  const s = createServer().listen(0, "127.0.0.1", () => { const p = (s.address() as { port: number }).port; s.close(() => resolve(p)); }).on("error", reject);
});
let port = await free();
const work = mkdtempSync(join(tmpdir(), "cafe-native-"));
const home = join(work, "home");
const config = join(home, "config.yml");
spawnSync("mkdir", ["-p", home]);
writeFileSync(config, `port: ${port}\nhost: native-check\ndiscovery: false\nsecurity:\n  mode: plaintext\n`);
const env: NodeJS.ProcessEnv = { ...process.env, CAFE_HOME: home, NO_COLOR: "1" };
delete env.CAFE_DAEMON;
delete env.CAFE_TOKEN;
const cafe = (...args: string[]) => sh(process.execPath, [cli, ...args], env);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function health(atPort = port): Promise<{ pid: number; isRoot: boolean } | undefined> {
  try {
    const r = await fetch(`http://127.0.0.1:${atPort}/api/health`, { signal: AbortSignal.timeout(1500) });
    return r.ok ? (await r.json()) as { pid: number; isRoot: boolean } : undefined;
  } catch { return undefined; }
}
async function until<T>(what: string, ms: number, probe: () => Promise<T | undefined> | T | undefined): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await probe();
    if (v !== undefined && v !== false) return v;
    if (Date.now() > end) throw new Error(`timed out after ${ms / 1000}s waiting for ${what}`);
    await sleep(250);
  }
}
/** The daemon answering on the port is the one the service manager runs. */
const managed = () => until("the job's process to answer Health", 45_000, async () => {
  const j = job();
  const h = await health();
  return j.pid && h?.pid === j.pid ? h : undefined;
});
const mode = () => /^mode:\s*(\S+)/m.exec(readFileSync(config, "utf8"))?.[1] ?? "daemon";

const results: string[] = [];
let failed = false;
async function check(name: string, fn: () => Promise<string | void> | string | void) {
  try {
    const note = await fn();
    results.push(`ok    ${name}${note ? ` (${note})` : ""}`);
  } catch (err) {
    failed = true;
    results.push(`FAIL  ${name}: ${(err as Error).message}`);
  }
  console.log(results.at(-1));
}
function expect(cond: unknown, msg: string): asserts cond { if (!cond) throw new Error(msg); }
const show = (r: { code: number; out: string }) => `rc ${r.code}: ${r.out}`;

console.log(`# ${platform} ${label}, CAFE_HOME=${home}, port ${port}`);
try {
  await check("install --dry-run --root changes nothing and says the role comes first", () => {
    const r = cafe("daemon", "install", "--dry-run", "--root");
    expect(r.code === 0, `rc ${r.code}: ${r.out}`);
    expect(r.out.startsWith("# first: set mode: root"), `first line: ${r.out.split("\n")[0]}`);
    expect(!existsSync(definition) && !job().loaded && mode() !== "root", "the dry run changed the definition, job or role");
  });

  await check("install --root installs the job, runs the daemon as the Root", async () => {
    const r = cafe("daemon", "install", "--root");
    expect(r.code === 0, `rc ${r.code}: ${r.out}`);
    expect(/installed .*daemon running.*now the Root/.test(r.out), `output: ${r.out}`);
    const h = await managed();
    expect(h.isRoot, "health says not root");
    expect(mode() === "root", "config.yml mode is not root");
    if (platform === "linux") expect(job().enabled, "the unit is not enabled at login");
    return `pid ${h.pid}`;
  });

  if (runtimes.length) {
    const dirOf = (runtime: string) => join(work, `${runtime}-member`);
    /** Every member online under the job's daemon, with the supervisor's own seconds and worker PIDs. */
    const online = async () => {
      const from = Date.now();
      const { pid } = await managed();
      const pids = new Map<string, number>();
      try {
        await until("the read-only members to register", 90_000, async () => {
          const agents = await (await fetch(`http://127.0.0.1:${port}/api/agents`)).json() as Array<{ name: string; status: string }>;
          return runtimes.every((r) => agents.some((a) => a.name === `${r}-member` && a.status !== "offline")) || undefined;
        });
        const list = cafe("--json", "barista", "list");
        const workers = JSON.parse(list.stdout) as Array<{ dir: string; pid?: number; state?: string }>;
        for (const runtime of runtimes) {
          const worker = workers.find((w) => basename(w.dir) === `${runtime}-member`);
          expect(worker?.state === "running" && worker.pid, `${runtime}: ${list.out}`);
          pids.set(runtime, worker.pid);
        }
      } catch (err) {
        throw new Error(`${(err as Error).message}: ${cafe("barista", "list").out}`);
      }
      expect((await managed()).pid === pid, "the daemon was replaced meanwhile");
      return { pids, seconds: Math.round((Date.now() - from) / 100) / 10 };
    };
    await check(`read-only ${runtimes.join(" and ")} members start from the job's daemon, and again after a restart`, async () => {
      for (const runtime of runtimes) {
        mkdirSync(dirOf(runtime));
        writeFileSync(join(dirOf(runtime), ".cafe"), `name: ${runtime}-member\ndescription: read-only runtime under the service job\nrole: barista\n`);
        const r = cafe("barista", "start", "--dir", dirOf(runtime), "--agent", runtime);
        expect(r.code === 0, show(r));
      }
      const cold = await online();
      const restarted = cafe("daemon", "restart");
      expect(restarted.code === 0, show(restarted));
      const again = await online();
      for (const runtime of runtimes) expect(again.pids.get(runtime) !== cold.pids.get(runtime), `${runtime} kept its old process`);
      for (const runtime of runtimes) {
        const r = cafe("barista", "stop", "--dir", dirOf(runtime));
        expect(r.code === 0, show(r));
      }
      return `online after ${cold.seconds} s, after the restart ${again.seconds} s`;
    });
  }

  await check("a crashed daemon is restarted by the service manager", async () => {
    const before = (await managed()).pid;
    process.kill(before, "SIGKILL");
    const after = await until("a new daemon process", 60_000, async () => {
      const j = job();
      const h = await health();
      return j.pid && j.pid !== before && h?.pid === j.pid ? h.pid : undefined;
    });
    return `${before} -> ${after}`;
  });

  await check("daemon stop also fences a queued native start", async () => {
    const before = readFileSync(definition);
    const r = cafe("daemon", "stop");
    expect(r.code === 0, `rc ${r.code}: ${r.out}`);
    await until("the daemon to stop", 20_000, async () => (await health()) ? undefined : true);
    const marker = join(home, "daemon.stopped");
    const stopped = readFileSync(marker);
    const log = join(home, "daemon.stdout.log");
    const offset = readFileSync(log).length;
    // Force the same job/argv a restart queued by the manager would run; do not use CLI start.
    const queued = platform === "darwin" ? sh("launchctl", ["kickstart", `gui/${uid}/${label}`]) : sh("systemctl", ["--user", "start", label]);
    expect(queued.code === 0, show(queued));
    const blocked = () => (readFileSync(log).subarray(offset).toString().match(/this Cafe Home was stopped/g) ?? []).length;
    await until("the native invocation to observe the stop", 20_000, () => blocked() === 1 || undefined);
    await sleep(12_000); // longer than launchd's ThrottleInterval and systemd's RestartSec
    expect(blocked() === 1 && !job().pid && !(await health()), "the manager retried or the daemon served after stop");
    expect(readFileSync(marker).equals(stopped) && readFileSync(definition).equals(before), "the attempted start modified the marker or job definition");
  });

  await check("daemon start starts it through the job", async () => {
    const r = cafe("daemon", "start");
    expect(r.code === 0, `rc ${r.code}: ${r.out}`);
    return `pid ${(await managed()).pid}`;
  });

  await check("daemon restart replaces the process through the job", async () => {
    const before = (await managed()).pid;
    const r = cafe("daemon", "restart");
    expect(r.code === 0, `rc ${r.code}: ${r.out}`);
    const after = (await managed()).pid;
    expect(after !== before, "same pid after restart");
    return `${before} -> ${after}`;
  });

  await check("daemon restart applies a pending port without replacing its job", async () => {
    const before = (await managed()).pid;
    const beforeDefinition = readFileSync(definition);
    const previousPort = port;
    const nextPort = await free();
    const set = cafe("config", "set", "port", String(nextPort));
    expect(set.code === 0 && set.out.includes("restart"), show(set));
    expect((await health(previousPort))?.pid === before, "saving the port disturbed the running daemon");
    const status = cafe("daemon", "status");
    expect(status.code === 0 && status.out.includes(`127.0.0.1:${previousPort}`), show(status));
    const restarted = cafe("daemon", "restart");
    expect(restarted.code === 0, show(restarted));
    port = nextPort;
    const after = (await managed()).pid;
    expect(after !== before && !(await health(previousPort)), "the old daemon still serves");
    expect(readFileSync(definition).equals(beforeDefinition), "the restart rewrote the job definition");
    if (platform === "linux") expect(job().enabled, "the restart disabled the service");
    return `${before} -> ${after}, ${previousPort} -> ${nextPort}`;
  });

  await check("install again while running replaces the job and keeps the Root", async () => {
    const before = (await managed()).pid;
    const r = cafe("daemon", "install");
    expect(r.code === 0, `rc ${r.code}: ${r.out}`);
    const h = await managed();
    expect(h.isRoot && mode() === "root", "lost the Root role");
    return `${before} -> ${h.pid}`;
  });

  // Round 172 (#27 A2): an in-place update under the real job keeps the process and the definition.
  const release = (name: string, opts: { cannotStart?: boolean; bump?: number } = {}) => {
    const dir = join(work, name, "package");
    const built = sh(process.execPath, [join(repo, "scripts", "build-release.mjs"), "--build-id", "--out", dir]);
    expect(built.code === 0, `build-release: ${built.out}`);
    const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { version: string };
    const [maj, min, patch] = pkg.version.split(/[+-]/)[0]!.split(".").map(Number);
    pkg.version = `${maj}.${min}.${patch! + (opts.bump ?? 1)}-${name}`;
    writeFileSync(join(dir, "package.json"), `${JSON.stringify(pkg, null, 2)}\n`);
    if (opts.cannotStart) {
      const cliFile = join(dir, "dist", "cli.js");
      const text = readFileSync(cliFile, "utf8");
      const at = text.startsWith("#!") ? text.indexOf("\n") + 1 : 0;
      writeFileSync(cliFile, `${text.slice(0, at)}if (process.argv.includes("run")) { process.stderr.write("this test release cannot start\\n"); process.exit(3); }\n${text.slice(at)}`);
    }
    const tgz = join(work, `${name}.tgz`);
    const packed = sh("tar", ["-czf", tgz, "-C", join(work, name), "package"]);
    expect(packed.code === 0, `tar: ${packed.out}`);
    return { tgz, version: pkg.version };
  };
  const definitionBytes = () => readFileSync(definition, "utf8");

  await check("an in-place update keeps the job's process and its definition", async () => {
    const r1 = release("inplace");
    const before = (await managed()).pid;
    const unit = definitionBytes();
    const r = cafe("update", "apply", "--file", r1.tgz);
    expect(r.code === 0 && r.out.includes(`→ ${r1.version}`), show(r));
    const h = await managed() as { pid: number; version?: string };
    expect(h.pid === before, `pid ${before} -> ${h.pid}`);
    expect(h.version === r1.version, `health says ${h.version}`);
    expect(definitionBytes() === unit, "the job definition was rewritten");
    expect(job().pid === before, "the service manager tracks another process");
    return `pid ${before}, ${r1.version}`;
  });

  await check("a release that cannot start falls back, with the job still active", async () => {
    const good = ((await managed()) as { version?: string }).version;
    const bad = release("broken", { cannotStart: true, bump: 2 });
    const r = cafe("update", "apply", "--file", bad.tgz);
    expect(r.code !== 0 && /FAILED/.test(r.out), show(r));
    const h = await until("the last good release to answer", 90_000, async () => {
      const x = await managed().catch(() => undefined) as { pid: number; version?: string } | undefined;
      return x?.version === good ? x : undefined;
    });
    expect(job().loaded, "the job is gone");
    const state = JSON.parse(readFileSync(join(home, "update.json"), "utf8")) as { hold?: { version?: string } };
    expect(state.hold?.version === bad.version, `hold: ${JSON.stringify(state.hold)}`);
    return `back on ${good} (pid ${h.pid})`;
  });

  await check("uninstall stops the daemon and removes the job", async () => {
    const r = cafe("daemon", "uninstall");
    expect(r.code === 0 && r.out.startsWith("removed "), `rc ${r.code}: ${r.out}`);
    await until("the daemon to stop", 20_000, async () => (await health()) ? undefined : true);
    expect(!existsSync(definition), "definition still present");
    expect(!job().loaded, "job still loaded");
    const again = cafe("daemon", "uninstall");
    expect(again.code === 0 && /not installed/.test(again.out), `second uninstall: ${again.out}`);
  });

  const asDaemon = () => writeFileSync(config, readFileSync(config, "utf8").replace(/^mode:.*\n/m, ""));
  if (platform === "darwin") {
    await check("install lifts a launchd disable on the label and says so", async () => {
      asDaemon();
      sh("launchctl", ["disable", `gui/${uid}/${label}`]);
      const r = cafe("daemon", "install", "--root");
      expect(r.code === 0 && /disabled; autostart is enabled again/.test(r.out), show(r));
      expect(!/re-running the command as root/.test(r.out), "repeats launchctl's run-as-root advice");
      const h = await managed();
      expect(h.isRoot && mode() === "root", "not the Root");
    });

    await check("daemon start loads a job that was booted out by hand", async () => {
      sh("launchctl", ["bootout", `gui/${uid}/${label}`]);
      await until("the job to unload", 20_000, () => (job().loaded ? undefined : true));
      await until("the daemon to stop", 20_000, async () => ((await health()) ? undefined : true));
      const r = cafe("daemon", "start");
      expect(r.code === 0, show(r));
      return `pid ${(await managed()).pid}`;
    });

    await check("daemon start on a disabled label says so and changes nothing", async () => {
      sh("launchctl", ["disable", `gui/${uid}/${label}`]);
      sh("launchctl", ["bootout", `gui/${uid}/${label}`]);
      await until("the daemon to stop", 20_000, async () => ((await health()) ? undefined : true));
      const r = cafe("daemon", "start");
      expect(r.code !== 0 && /service_job_disabled/.test(r.out) && /cafe daemon install/.test(r.out), show(r));
      expect(!job().loaded && !(await health()), "something started");
      sh("launchctl", ["enable", `gui/${uid}/${label}`]);
      const again = cafe("daemon", "start");
      expect(again.code === 0, `after enable: ${show(again)}`);
      await managed();
      const u = cafe("daemon", "uninstall");
      expect(u.code === 0, show(u));
    });
  } else {
    await check("install from a shell without the user bus says what to do, and the advice works", async () => {
      asDaemon();
      const bare = { ...env };
      delete bare.XDG_RUNTIME_DIR;
      delete bare.DBUS_SESSION_BUS_ADDRESS;
      const r = sh(process.execPath, [cli, "daemon", "install", "--root"], bare);
      expect(!existsSync(definition) && !job().loaded && mode() !== "root", `the refusal changed the definition, job or role: ${show(r)}`);
      // A running user manager (linger, as here) is the `su` shape: the bus exists, the shell does not name it.
      if (!existsSync(`/run/user/${uid}/bus`)) {
        expect(r.code !== 0 && /systemd --user is not running for this login/.test(r.out) && /enable-linger/.test(r.out), show(r));
        return "no user manager on this machine";
      }
      expect(r.code !== 0 && new RegExp(`export XDG_RUNTIME_DIR=/run/user/${uid}`).test(r.out), show(r));
      const followed = sh(process.execPath, [cli, "daemon", "install", "--root"], { ...bare, XDG_RUNTIME_DIR: `/run/user/${uid}` });
      expect(followed.code === 0, `after following the advice: ${show(followed)}`);
      expect((await managed()).isRoot, "not the Root");
      const u = cafe("daemon", "uninstall");
      expect(u.code === 0, show(u));
    });
  }

  await check("install while another program holds the port: the reason, then it starts by itself", async () => {
    asDaemon();
    // Another HTTP server on all interfaces, the way the daemon binds. A child process, so it answers while
    // this script waits on the CLI synchronously.
    const blocker = spawn(process.execPath, ["-e", `require("node:http").createServer((q, s) => { s.statusCode = 404; s.end(); }).listen(${port}, "0.0.0.0", () => console.log("listening"))`], { stdio: ["ignore", "pipe", "inherit"] });
    await new Promise((resolve, reject) => { blocker.stdout!.once("data", resolve); blocker.once("exit", () => reject(new Error("the blocker exited"))); });
    let r: { code: number; out: string };
    const started = Date.now();
    try {
      r = cafe("daemon", "install");
    } finally {
      blocker.kill();
      await new Promise((done) => blocker.once("exit", done));
    }
    const took = Math.round((Date.now() - started) / 1000);
    expect(r.code !== 0 && /could not start: port \d+ is already in use/.test(r.out) && /tries again every 10 s/.test(r.out), show(r));
    expect(took < 30, `took ${took} s to report it`);
    expect(existsSync(definition) && job().loaded, "the job was not kept installed");
    const h = await managed();
    const u = cafe("daemon", "uninstall");
    expect(u.code === 0, show(u));
    return `reported in ${took} s; pid ${h.pid} once the port was free`;
  });
} finally {
  // A check that failed half way must not leave the label disabled for the next run on a reused machine.
  if (platform === "darwin") sh("launchctl", ["enable", `gui/${uid}/${label}`]);
  if (existsSync(definition) || job().loaded) cafe("daemon", "uninstall");
  if (existsSync(definition) || job().loaded) {
    if (platform === "darwin") sh("launchctl", ["bootout", `gui/${uid}/${label}`]);
    else sh("systemctl", ["--user", "disable", "--now", label]);
    rmSync(definition, { force: true });
  }
  const log = join(home, "daemon.log");
  if (failed && existsSync(log)) console.log(`--- daemon.log (tail)\n${readFileSync(log, "utf8").split("\n").slice(-40).join("\n")}`);
  rmSync(work, { recursive: true, force: true });
}
console.log(failed ? "native service check FAILED" : "native service check passed");
process.exit(failed ? 1 : 0);
