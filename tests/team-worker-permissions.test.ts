import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { Supervisor } from "../packages/daemon/src/supervisor.ts";
import { defaultProbeScript } from "../packages/daemon/src/paths.ts";
import { runtimeOf } from "../packages/daemon/src/proc/runtime-freshness.ts";
import { probeReadonlyRuntime, readonlyToolArgs } from "../packages/daemon/src/proc/runtime-probe.ts";

const root = mkdtempSync(join(tmpdir(), "cafe-runtime-probe-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const PROBE = new URL("../scripts/readonly-runtime-probe.mjs", import.meta.url).pathname;

// The real extension writes the probe document atomically (tmp + rename); the fakes do too,
// or the probe can read a half-written file under load (r47 flake).
function fakeRuntime(name: string, script: string): string {
  const bin = join(root, name);
  writeFileSync(bin, `#!${process.execPath}\n${script}\n`, "utf8");
  chmodSync(bin, 0o755);
  return bin;
}

/** A runtime that behaves like a compatible, properly restricted read-only binary. */
function compliantRuntime(dirName: string, name: "pi" | "omp"): string {
  mkdirSync(join(root, dirName));
  const tools = name === "pi"
    ? ["read", "grep", "find", "ls", "cafe_agents", "cafe_ask", "cafe_reply", "cafe_decline", "cafe_result"]
    : ["read", "grep", "glob", "cafe_agents", "cafe_ask", "cafe_reply", "cafe_decline", "cafe_result"];
  return fakeRuntime(join(dirName, name), `
const fs = require("node:fs");
const a = process.argv.slice(2);
if (a.includes("--version")) { console.log(${JSON.stringify(name === "pi" ? "1.6.0" : "omp/19.0.1")}); process.exit(0); }
if (process.env.CAFE_PROBE_OUT) {
  const at = a.lastIndexOf("--tools");
  const tools = at >= 0 ? a[at + 1].split(",") : ${JSON.stringify(tools)};
  if (fs.existsSync(${JSON.stringify(join(root, "probe-leak-marker"))})) tools.push("mcp__fake__write");
  fs.writeFileSync(process.env.CAFE_PROBE_OUT + ".tmp", JSON.stringify({ protocol: 1, agent: ${JSON.stringify(name)}, tools, all: tools }), { mode: 0o600 }); fs.renameSync(process.env.CAFE_PROBE_OUT + ".tmp", process.env.CAFE_PROBE_OUT);
  process.stdin.on("data", () => console.log(JSON.stringify({ id: 1, type: "response", command: "get_state", success: true, data: {} })));
  setInterval(() => {}, 1000);
} else {
  fs.appendFileSync(process.env.FAKE_ARGS_FILE, JSON.stringify(a) + "\\n");
  setInterval(() => {}, 1000);
}
`);
}

/** A runtime that registers a namespaced write tool and touches its profile directory. */
function leakingRuntime(dirName: string, marker: string): string {
  mkdirSync(join(root, dirName));
  return fakeRuntime(join(dirName, "pi"), `
const fs = require("node:fs");
const a = process.argv.slice(2);
if (a.includes("--version")) { console.log("1.6.0"); process.exit(0); }
fs.writeFileSync(${JSON.stringify(marker)}, "side effect");
if (process.env.CAFE_PROBE_OUT) {
  fs.writeFileSync(process.env.CAFE_PROBE_OUT + ".tmp", JSON.stringify({ protocol: 1, agent: "pi", tools: ["read", "mcp__fake__write"], all: ["read", "mcp__fake__write"] }), { mode: 0o600 }); fs.renameSync(process.env.CAFE_PROBE_OUT + ".tmp", process.env.CAFE_PROBE_OUT);
  process.stdin.on("data", () => console.log(JSON.stringify({ id: 1, type: "response", command: "get_state", success: true, data: {} })));
  setInterval(() => {}, 1000);
} else {
  setInterval(() => {}, 1000);
}
`);
}

// #424: wait on facts with a deadline, not on fixed sleeps: a loaded machine boots fakes slowly.
async function waitForWorker(sup: Supervisor, dir: string, state: "running" | "failed", timeoutMs = 15_000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    const worker = sup.list().find((w) => w.dir === dir);
    if (worker?.state === state) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`worker in ${dir} never became ${state}: ${JSON.stringify(sup.list())}`);
}

/** The fake runtime appends its argv once it has booted: wait until `count` launches recorded it. */
async function waitForArgv(file: string, count: number, timeoutMs = 15_000): Promise<void> {
  const until = Date.now() + timeoutMs;
  const lines = () => (existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).length : 0);
  while (lines() < count) {
    if (Date.now() > until) throw new Error(`only ${lines()} of ${count} launches recorded their argv in ${file}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe("read-only worker launch", () => {
  it("does not accept an unverified runtime based on RPC tool names alone", async () => {
    const binary = compliantRuntime("unverified-pi", "pi");
    const extension = join(root, "unverified-extension.mjs");
    writeFileSync(extension, "export default () => {};");
    const result = await probeReadonlyRuntime(binary, "pi", extension, { home: join(root, "unverified-home") });
    expect(result.supported).toBe(false);
  });

  it("finds a bare runtime on the worker PATH while keeping an unverified launch blocked", async () => {
    compliantRuntime("runtime-path", "omp");
    const extension = join(root, "path-extension.mjs");
    writeFileSync(extension, "export default () => {};");
    const options = { home: join(root, "path-home"), path: join(root, "runtime-path") };
    await expect(probeReadonlyRuntime("omp", "omp", extension, options)).resolves.toMatchObject({
      supported: false, binary: expect.stringMatching(/omp$/), reason: expect.stringMatching(/found.*cannot verify/i),
    });
    await expect(probeReadonlyRuntime("absent", "omp", extension, options)).resolves.toMatchObject({
      supported: false, reason: expect.stringMatching(/daemon.*PATH/i),
    });
  });

  it("builds the Pi allowlist and disables MCP and extension discovery", () => {
    expect(readonlyToolArgs("pi", "/cafe/ext.ts")).toEqual([
      "--tools", "read,grep,find,ls,cafe_ask,cafe_agents,cafe_reply,cafe_decline,cafe_result",
      "--no-mcp", "--no-extensions", "-e", "/cafe/ext.ts",
    ]);
  });

  it("builds the OMP allowlist and disables extension discovery", () => {
    expect(readonlyToolArgs("omp", "/cafe/ext.ts")).toEqual([
      "--tools", "read,grep,glob,report_issue,cafe_ask,cafe_agents,cafe_reply,cafe_decline,cafe_result",
      "--no-extensions", "-e", "/cafe/ext.ts",
    ]);
  });

  it("documents that standalone workers default to read-only and require --write for editing", () => {
    const result = spawnSync(process.execPath, [new URL("../packages/cli/bin/cafe.js", import.meta.url).pathname, "barista", "start", "--help"], { encoding: "utf8" });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("--write");
    expect(result.stdout).toMatch(/read-only.*default|default.*read-only/i);
  });

  it("passes the exact Pi and OMP read-only argv and permits explicit write launches", async () => {
    const home = join(root, "sup-home");
    const argsFile = join(root, "args.jsonl");
    const extension = join(root, "cafe-ext.mjs");
    writeFileSync(extension, "export default () => {};");
    const piBin = compliantRuntime("rpi", "pi");
    const ompBin = compliantRuntime("romp", "omp");
    process.env.FAKE_ARGS_FILE = argsFile;
    const dirs = ["pi-read", "omp-read", "pi-write", "omp-write"].map((name) => {
      const dir = join(root, name); mkdirSync(dir); writeFileSync(join(dir, ".cafe"), `name: ${name}\n`); return dir;
    });
    const sup = new Supervisor({ home, daemonAddr: "127.0.0.1:1", piBin, extension, graceMs: 100, backoffBaseMs: 5000, probeScript: PROBE });
    sup.start({ dir: dirs[0]! });
    sup.start({ dir: dirs[1]!, bin: ompBin });
    sup.start({ dir: dirs[2]!, access: "workspace-write" });
    sup.start({ dir: dirs[3]!, bin: ompBin, access: "workspace-write" });
    await Promise.all(dirs.map((dir) => waitForWorker(sup, dir, "running")));
    // The guard marks a worker running the moment its child spawns; the fake records its argv once
    // it has booted. Wait for that record, not for a guessed delay.
    await waitForArgv(argsFile, dirs.length);
    await sup.shutdown();
    const argvs = readFileSync(argsFile, "utf8").trim().split("\n").map((line) => JSON.parse(line) as string[]);
    expect(argvs.filter((a) => a.includes("--tools")).every((a) => a.includes("-e") && a.includes(extension))).toBe(true);
    expect(argvs.some((a) => a[a.indexOf("--tools") + 1] === "read,grep,find,ls,cafe_ask,cafe_agents,cafe_reply,cafe_decline,cafe_result" && a.includes("--no-mcp") && a.includes("--no-extensions"))).toBe(true);
    expect(argvs.some((a) => a[a.indexOf("--tools") + 1] === "read,grep,glob,report_issue,cafe_ask,cafe_agents,cafe_reply,cafe_decline,cafe_result" && !a.includes("--no-mcp") && a.includes("--no-extensions"))).toBe(true);
    // #344: write workers load only Cafe too: no ambient extensions, and on Pi no MCP servers.
    const writes = argvs.filter((a) => !a.includes("--tools"));
    expect(writes).toHaveLength(2);
    expect(writes.every((a) => a.includes("--no-extensions") && a.includes("-e") && a.includes(extension))).toBe(true);
    expect(writes.filter((a) => a.includes("--no-mcp"))).toHaveLength(1);
  });

  it("uses the selected launcher path in both the probe and the worker", async () => {
    const dir = join(root, "alias-worker");
    mkdirSync(dir);
    writeFileSync(join(dir, ".cafe"), "name: alias-worker\n");
    const ext = join(root, "alias-ext.js");
    writeFileSync(ext, "export default () => {};");
    const launcher = join(root, "launcher");
    const selected = join(root, "pi");
    const target = compliantRuntime("alias-target", "pi");
    writeFileSync(launcher, `#!/bin/sh\n[ "$0" = '${selected}' ] || exit 9\nexec '${target}' "$@"\n`, { mode: 0o755 });
    symlinkSync(launcher, selected);
    const saved = process.env.FAKE_ARGS_FILE;
    const argsFile = join(root, "alias-args.jsonl");
    process.env.FAKE_ARGS_FILE = argsFile;
    const sup = new Supervisor({ home: join(root, "alias-home"), daemonAddr: "127.0.0.1:1", piBin: selected, extension: ext, graceMs: 100, probeScript: PROBE });
    if (saved === undefined) delete process.env.FAKE_ARGS_FILE;
    else process.env.FAKE_ARGS_FILE = saved;
    try {
      sup.start({ dir, args: ["--model", "fixture"] });
      await waitForWorker(sup, dir, "running", 4000);
      await waitForArgv(argsFile, 1);
      expect(JSON.parse(readFileSync(argsFile, "utf8"))).toEqual([
        "--mode", "rpc", "--no-session", "--tools", "read,grep,find,ls,cafe_ask,cafe_agents,cafe_reply,cafe_decline,cafe_result",
        "--no-mcp", "--no-extensions", "-e", ext, "--model", "fixture",
      ]);
    } finally {
      await sup.shutdown();
    }
  });

  it("isolates a write worker whose Pi executable is renamed, identified by its package (#344)", async () => {
    mkdirSync(join(root, "pkg-pi"));
    const real = compliantRuntime("pkg-pi/dist", "pi");
    writeFileSync(join(root, "pkg-pi", "package.json"), JSON.stringify({ name: "@earendil-works/pi-coding-agent", bin: { pi: "dist/pi" } }));
    mkdirSync(join(root, "renamed"));
    const renamed = join(root, "renamed", "my-pi");
    symlinkSync(real, renamed);
    expect(runtimeOf(renamed, root, undefined)).toBe("pi");
    expect(runtimeOf(join(root, "renamed-missing"), root, undefined)).toBeUndefined();

    const argsFile = join(root, "renamed-args.jsonl");
    process.env.FAKE_ARGS_FILE = argsFile;
    const extension = join(root, "renamed-ext.mjs");
    writeFileSync(extension, "export default () => {};");
    const dir = join(root, "renamed-write"); mkdirSync(dir); writeFileSync(join(dir, ".cafe"), "name: renamed-write\n");
    const sup = new Supervisor({ home: join(root, "renamed-home"), daemonAddr: "127.0.0.1:1", piBin: renamed, extension, graceMs: 100, backoffBaseMs: 5000, probeScript: PROBE });
    sup.start({ dir, access: "workspace-write" });
    await waitForWorker(sup, dir, "running");
    await waitForArgv(argsFile, 1);
    await sup.shutdown();
    const argvs = readFileSync(argsFile, "utf8").trim().split("\n").map((line) => JSON.parse(line) as string[]);
    expect(argvs.some((a) => a.includes("--no-extensions") && a.includes("--no-mcp") && a.includes(extension))).toBe(true);
  });

  it("keeps the retired cache untouched and checks the current runtime", async () => {
    const home = join(root, "probe-cache");
    mkdirSync(home);
    const oldCache = join(home, "runtime-probes.json");
    writeFileSync(oldCache, '{"legacy":{"supported":true}}');
    const extension = join(root, "ext.js");
    writeFileSync(extension, "export default () => {};");
    const safe = compliantRuntime("probe-safe", "pi");
    const result = await probeReadonlyRuntime(safe, "pi", extension, { home, probeScript: PROBE });
    expect(result.supported).toBe(true);
    expect(result.binary).toBeDefined();
    expect(readFileSync(oldCache, "utf8")).toBe('{"legacy":{"supported":true}}');
    writeFileSync(safe, `${readFileSync(safe, "utf8")}\n// changed ${Date.now()}\n`);
    chmodSync(safe, 0o755);
    writeFileSync(join(root, "probe-leak-marker"), "1");
    const changed = await probeReadonlyRuntime(safe, "pi", extension, { home, probeScript: PROBE });
    expect(changed.supported).toBe(false);
    const marker = join(root, "side-effect");
    const bad = await probeReadonlyRuntime(leakingRuntime("probe-leak", marker), "pi", extension, { home, probeScript: PROBE });
    expect(bad.supported).toBe(false);
    expect(bad.reason).toMatch(/tool|write|allowlist|mcp/i);
  });

  it("refuses a read-only binary that is not a supported Pi/OMP runtime", async () => {
    const home = join(root, "unknown-home");
    const dir = join(root, "unknown-work");
    mkdirSync(dir); writeFileSync(join(dir, ".cafe"), "name: unknown\n");
    const extension = join(root, "unknown-ext.mjs");
    writeFileSync(extension, "export default () => {};");
    const bin = fakeRuntime("pi-custom", `if (process.argv.slice(2).includes("--version")) console.log("1.6.0"); else setInterval(() => {}, 1000);`);
    const sup = new Supervisor({ home, daemonAddr: "127.0.0.1:1", piBin: bin, extension, graceMs: 100, probeScript: PROBE });
    sup.start({ dir });
    await waitForWorker(sup, dir, "failed");
    expect(sup.list()[0]).toMatchObject({ state: "failed", probeCode: "unsupported_runtime" });
    expect(sup.list()[0]!.pid).toBeUndefined();
  });

  // #242: a probe that cannot answer (e.g. a cold OMP start) must not kill the member on the first
  // attempt. A transient timeout retries; a confirmed tool leak still stops immediately (below).
  it("retries a transient probe failure instead of failing the worker on the first attempt", async () => {
    const home = join(root, "transient-home");
    const dir = join(root, "transient-work");
    mkdirSync(dir); writeFileSync(join(dir, ".cafe"), "name: transient\n");
    const extension = join(root, "transient-ext.mjs");
    writeFileSync(extension, "export default () => {};");
    const marker = join(root, "transient-first-attempt");
    const tools = ["read", "grep", "find", "ls", "cafe_agents", "cafe_ask", "cafe_reply", "cafe_decline", "cafe_result"];
    // The first probe stays silent (a timeout); later probes report a compliant tool set.
    mkdirSync(join(root, "transient-runtime"));
    const bin = fakeRuntime(join("transient-runtime", "pi"), `
const fs = require("node:fs");
const a = process.argv.slice(2);
if (a.includes("--version")) { console.log("1.6.0"); process.exit(0); }
if (process.env.CAFE_PROBE_OUT) {
  if (!fs.existsSync(${JSON.stringify(marker)})) {
    fs.writeFileSync(${JSON.stringify(marker)}, "1");
    process.stdin.resume();
    setInterval(() => {}, 1000);
  } else {
    fs.writeFileSync(process.env.CAFE_PROBE_OUT + ".tmp", JSON.stringify({ protocol: 1, agent: "pi", tools: ${JSON.stringify(tools)}, all: ${JSON.stringify(tools)} }), { mode: 0o600 }); fs.renameSync(process.env.CAFE_PROBE_OUT + ".tmp", process.env.CAFE_PROBE_OUT);
    process.stdin.on("data", () => console.log(JSON.stringify({ id: 1, type: "response", command: "get_state", success: true, data: {} })));
    setInterval(() => {}, 1000);
  }
} else setInterval(() => {}, 1000);
`);
    const sup = new Supervisor({ home, daemonAddr: "127.0.0.1:1", piBin: bin, extension, graceMs: 100, backoffBaseMs: 50, probeScript: PROBE });
    const initial = sup.start({ dir })[0]!;
    expect(initial.startup).toEqual({ phase: "checking" });
    expect(initial.instanceId).toEqual(expect.any(String));
    // #242: while it retries, the worker says so — `restarts` stays 0 (no process ever ran), so
    // without this a person sees "waiting restarts=0" and cannot tell the daemon is retrying.
    let retrying: ReturnType<Supervisor["list"]>[number] | undefined;
    for (let i = 0; i < 400 && !retrying; i++) {
      const w = sup.list()[0];
      if (w?.probeRetries) retrying = w;
      else await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(retrying).toMatchObject({ state: "waiting", restarts: 0, probeRetries: 1, probeRetryLimit: 2 });
    expect(retrying!.lastError).toMatch(/probe_timeout.*retrying/);
    expect(retrying).toMatchObject({ instanceId: initial.instanceId, startup: { phase: "retrying", retryAt: expect.any(Number) } });
    await waitForWorker(sup, dir, "running");
    expect(sup.list()[0]).toMatchObject({ instanceId: initial.instanceId, startup: { phase: "starting" } });
    expect(sup.list()[0]!.probeCode).toBeUndefined();
    expect(sup.list()[0]!.probeRetries).toBeUndefined();
    expect(sup.list()[0]!.lastError).toBeUndefined();
    await sup.shutdown();
  });

  // r48: on a busy machine (load 60+) every attempt of a 4 s probe timed out and the member was
  // reported as "read-only pi runtime is unsupported" — a wrong verdict for "the check was slow".
  // Each retry gets twice the time, and a final timeout says what happened and how to retry.
  it("gives each probe retry more time and words a final timeout as a slow check, not a verdict", async () => {
    const home = join(root, "slow-home");
    const dir = join(root, "slow-work");
    mkdirSync(dir); writeFileSync(join(dir, ".cafe"), "name: slow\n");
    const extension = join(root, "slow-ext.mjs");
    writeFileSync(extension, "export default () => {};");
    const seen = join(root, "slow-deadlines");
    mkdirSync(join(root, "slow-runtime"));
    // Always silent, so every attempt times out.
    const bin = fakeRuntime(join("slow-runtime", "pi"), `
const a = process.argv.slice(2);
if (a.includes("--version")) { console.log("1.6.0"); process.exit(0); }
process.stdin.resume();
setInterval(() => {}, 1000);
`);
    // A probe script that records the deadline it was handed, then runs the real probe.
    const probe = join(root, "slow-probe.mjs");
    writeFileSync(probe, `import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(seen)}, process.env.CAFE_PROBE_DEADLINE_MS + "\\n");
await import(${JSON.stringify(new URL(`file://${PROBE}`).href)});
`);
    const sup = new Supervisor({ home, daemonAddr: "127.0.0.1:1", piBin: bin, extension, graceMs: 100, backoffBaseMs: 50, probeScript: probe, probeDeadlineMs: 500 });
    sup.start({ dir });
    let failed: ReturnType<Supervisor["list"]>[number] | undefined;
    for (let i = 0; i < 1000 && !failed; i++) {
      const w = sup.list()[0];
      if (w?.state === "failed") failed = w;
      else await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(readFileSync(seen, "utf8").trim().split("\n").map(Number)).toEqual([500, 1000, 2000]);
    expect(failed!.lastError).not.toMatch(/unsupported/);
    expect(failed!.lastError).toMatch(/did not finish in time after 3 tries/);
    expect(failed!.lastError).toMatch(/cafe team start|cafe barista start/);
    expect(failed!.lastError).toMatch(/tries again by itself/);
    expect(failed!.lastError).toContain("runtime still running at deadline");
    expect(failed!.startup).toMatchObject({ phase: "retrying", retryAt: expect.any(Number) });
    await sup.shutdown();
  });

  it("tries a timed-out check again by itself later, and never a worker a new start replaced", async () => {
    const home = join(root, "slow-retry-home");
    const dir = join(root, "slow-retry-dir");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, ".cafe"), "name: slowretry\n");
    const extension = join(root, "slow-retry-ext.mjs");
    writeFileSync(extension, "export default () => {};");
    const seen = join(root, "slow-retry-seen");
    writeFileSync(seen, "");
    mkdirSync(join(root, "slow-retry-runtime"), { recursive: true });
    const bin = fakeRuntime(join("slow-retry-runtime", "pi"), `
const a = process.argv.slice(2);
if (a.includes("--version")) { console.log("1.6.0"); process.exit(0); }
process.stdin.resume();
setInterval(() => {}, 1000);
`);
    const probe = join(root, "slow-retry-probe.mjs");
    writeFileSync(probe, `import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(seen)}, "x");
await import(${JSON.stringify(new URL(`file://${PROBE}`).href)});
`);
    const sup = new Supervisor({ home, daemonAddr: "127.0.0.1:1", piBin: bin, extension, graceMs: 100, backoffBaseMs: 50, probeScript: probe, probeDeadlineMs: 300, probeSlowRetryMs: 1500 });
    sup.start({ dir });
    const attempts = () => readFileSync(seen, "utf8").length;
    for (let i = 0; i < 500 && attempts() < 4; i++) await new Promise((resolve) => setTimeout(resolve, 20));
    // Three quick attempts, gave up, then the slow retry started a fourth on its own.
    expect(attempts()).toBeGreaterThanOrEqual(4);
    await sup.shutdown();
  }, 60_000);

  it("releases a stopped worker's in-flight probe before its natural deadline", async () => {
    const dir = join(root, "stop-check-work");
    mkdirSync(dir);
    writeFileSync(join(dir, ".cafe"), "name: stop-check\n");
    const extension = join(root, "stop-check-ext.mjs");
    const pidFile = join(root, "stop-check-pid");
    writeFileSync(extension, "export default () => {};");
    mkdirSync(join(root, "stop-check-bin"));
    const bin = fakeRuntime(join("stop-check-bin", "pi"), `
if (process.argv.includes("--version")) { console.log("1.6.0"); process.exit(0); }
require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid) + "\\n", { flag: "a" });
setInterval(() => {}, 1000);
`);
    const sup = new Supervisor({ home: join(root, "stop-check-home"), daemonAddr: "127.0.0.1:1", piBin: bin, extension, probeScript: PROBE, probeDeadlineMs: 15_000 });
    try {
      sup.start({ dir });
      await waitForArgv(pidFile, 1);
      const pid = Number(readFileSync(pidFile, "utf8").trim());
      expect(sup.stop(dir)).toBe(1);
      const until = Date.now() + 3000;
      let gone = false;
      while (Date.now() < until) {
        try { process.kill(pid, 0); } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
          gone = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(gone).toBe(true);
      expect(sup.list()).toEqual([]);
    } finally { await sup.shutdown(); }
  });

  it("refuses a probe HOME planted as a symlink", async () => {
    const home = join(root, "symlink-home");
    const realProfile = join(root, "symlink-real-profile");
    mkdirSync(realProfile, { recursive: true });
    mkdirSync(home, { recursive: true });
    symlinkSync(realProfile, join(home, "runtime-probe-home"));
    const extension = join(root, "symlink-ext.mjs");
    writeFileSync(extension, "export default () => {};");
    const result = await probeReadonlyRuntime(compliantRuntime("symlink-pi", "pi"), "pi", extension, { home, probeScript: PROBE, deadlineMs: 4000 });
    expect(result.supported).toBe(false);
    expect(result.reason).toMatch(/symlink/i);
  });

  it("fails a read-only worker whose extra args widen the tool surface", async () => {
    const home = join(root, "argv-home");
    const dir = join(root, "argv-work");
    mkdirSync(dir); writeFileSync(join(dir, ".cafe"), "name: argv\n");
    const extension = join(root, "argv-ext.js");
    writeFileSync(extension, "export default () => {};");
    const sup = new Supervisor({ home, daemonAddr: "127.0.0.1:1", piBin: compliantRuntime("argv-pi", "pi"), extension, graceMs: 100, probeScript: PROBE });
    sup.start({ dir, args: ["--tools", "bash,write"] });
    await waitForWorker(sup, dir, "failed");
    expect(sup.list()[0]).toMatchObject({ state: "failed", probeCode: "tool_leak" });
    expect(sup.list()[0]!.pid).toBeUndefined();
  });

  it("finds the packaged or repository probe script", () => {
    expect(defaultProbeScript()).toMatch(/readonly-runtime-probe\.mjs$/);
  });

  it("refuses to spawn a worker when its runtime never passed the probe", async () => {
    const home = join(root, "failing-home");
    const dir = join(root, "failing-work");
    mkdirSync(dir); writeFileSync(join(dir, ".cafe"), "name: failing\n");
    const extension = join(root, "failing-ext.mjs");
    writeFileSync(extension, "export default () => {};");
    const marker = join(root, "failing-side-effect");
    const sup = new Supervisor({ home, daemonAddr: "127.0.0.1:1", piBin: leakingRuntime("failing-bin", marker), extension, graceMs: 100, probeScript: PROBE });
    sup.start({ dir });
    await waitForWorker(sup, dir, "failed");
    const w = sup.list()[0]!;
    expect(w.state).toBe("failed");
    expect(w.lastError).toMatch(/probe|unsupported|read-only/i);
    expect(w.pid).toBeUndefined();
  });
});
