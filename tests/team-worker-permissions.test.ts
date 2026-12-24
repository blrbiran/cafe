import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { Supervisor } from "../packages/daemon/src/supervisor.ts";
import { runtimeOf } from "../packages/daemon/src/proc/runtime-freshness.ts";
import { READONLY_TOOLS, readonlyToolArgs } from "../packages/daemon/src/proc/readonly-tools.ts";

const root = mkdtempSync(join(tmpdir(), "cafe-worker-permissions-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** An executable `<dir>/<name>` that runs `script`. */
function fakeRuntime(dir: string, name: string, script: string): string {
  mkdirSync(join(root, dir), { recursive: true });
  const bin = join(root, dir, name);
  writeFileSync(bin, `#!${process.execPath}\n${script}\n`, { mode: 0o755 });
  return bin;
}

/** A Pi or OMP that records its argv, with the allowlist it was given, and keeps running. */
const recordingRuntime = (dir: string, name: "pi" | "omp") => fakeRuntime(dir, name, `
if (process.env.FAKE_ARGS_FILE) require("node:fs").appendFileSync(process.env.FAKE_ARGS_FILE, JSON.stringify([...process.argv.slice(2), "ALLOWED=" + process.env.CAFE_READONLY_TOOLS]) + "\\n");
setInterval(() => {}, 1000);`);

function work(name: string): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, ".cafe"), `name: ${name}\n`);
  return dir;
}

const supervisor = (name: string, piBin: string, opts: object = {}) =>
  new Supervisor({ home: join(root, `${name}-home`), daemonAddr: "127.0.0.1:1", piBin, extension: "/cafe/ext.js", graceMs: 100, ...opts });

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
    const piBin = recordingRuntime("rpi", "pi");
    const ompBin = recordingRuntime("romp", "omp");
    process.env.FAKE_ARGS_FILE = argsFile;
    const dirs = ["pi-read", "omp-read", "pi-write", "omp-write"].map((name) => {
      const dir = join(root, name); mkdirSync(dir); writeFileSync(join(dir, ".cafe"), `name: ${name}\n`); return dir;
    });
    const sup = new Supervisor({ home, daemonAddr: "127.0.0.1:1", piBin, extension, graceMs: 100, backoffBaseMs: 5000 });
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
    // The extension enforces the same list the runtime was given; a write worker gets none.
    expect(argvs.map((a) => a.at(-1)).sort()).toEqual([`ALLOWED=${READONLY_TOOLS.omp}`, `ALLOWED=${READONLY_TOOLS.pi}`, "ALLOWED=undefined", "ALLOWED=undefined"].sort());
    expect(writes.every((a) => a.includes("--no-extensions") && a.includes("-e") && a.includes(extension))).toBe(true);
    expect(writes.filter((a) => a.includes("--no-mcp"))).toHaveLength(1);
  });

  it("runs the selected launcher path, whose name the launcher may depend on", async () => {
    const dir = join(root, "alias-worker");
    mkdirSync(dir);
    writeFileSync(join(dir, ".cafe"), "name: alias-worker\n");
    const ext = join(root, "alias-ext.js");
    writeFileSync(ext, "export default () => {};");
    const launcher = join(root, "launcher");
    const selected = join(root, "pi");
    const target = recordingRuntime("alias-target", "pi");
    writeFileSync(launcher, `#!/bin/sh\n[ "$0" = '${selected}' ] || exit 9\nexec '${target}' "$@"\n`, { mode: 0o755 });
    symlinkSync(launcher, selected);
    const saved = process.env.FAKE_ARGS_FILE;
    const argsFile = join(root, "alias-args.jsonl");
    process.env.FAKE_ARGS_FILE = argsFile;
    const sup = new Supervisor({ home: join(root, "alias-home"), daemonAddr: "127.0.0.1:1", piBin: selected, extension: ext, graceMs: 100 });
    if (saved === undefined) delete process.env.FAKE_ARGS_FILE;
    else process.env.FAKE_ARGS_FILE = saved;
    try {
      sup.start({ dir, args: ["--model", "fixture"] });
      await waitForWorker(sup, dir, "running");
      await waitForArgv(argsFile, 1);
      expect(JSON.parse(readFileSync(argsFile, "utf8"))).toEqual([
        "--mode", "rpc", "--session-dir", expect.stringContaining(join(root, "alias-home", "agent-identities")), "--continue", "--tools", "read,grep,find,ls,cafe_ask,cafe_agents,cafe_reply,cafe_decline,cafe_result",
        "--no-mcp", "--no-extensions", "-e", ext, "--model", "fixture", `ALLOWED=${READONLY_TOOLS.pi}`,
      ]);
    } finally {
      await sup.shutdown();
    }
  });

  it("isolates a write worker whose Pi executable is renamed, identified by its package (#344)", async () => {
    mkdirSync(join(root, "pkg-pi"));
    const real = recordingRuntime("pkg-pi/dist", "pi");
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
    const sup = new Supervisor({ home: join(root, "renamed-home"), daemonAddr: "127.0.0.1:1", piBin: renamed, extension, graceMs: 100, backoffBaseMs: 5000 });
    sup.start({ dir, access: "workspace-write" });
    await waitForWorker(sup, dir, "running");
    await waitForArgv(argsFile, 1);
    await sup.shutdown();
    const argvs = readFileSync(argsFile, "utf8").trim().split("\n").map((line) => JSON.parse(line) as string[]);
    expect(argvs.some((a) => a.includes("--no-extensions") && a.includes("--no-mcp") && a.includes(extension))).toBe(true);
  });

  it("refuses a read-only binary that is not a supported Pi/OMP runtime", async () => {
    const home = join(root, "unknown-home");
    const dir = join(root, "unknown-work");
    mkdirSync(dir); writeFileSync(join(dir, ".cafe"), "name: unknown\n");
    const extension = join(root, "unknown-ext.mjs");
    writeFileSync(extension, "export default () => {};");
    const bin = fakeRuntime("custom", "pi-custom", `if (process.argv.slice(2).includes("--version")) console.log("1.6.0"); else setInterval(() => {}, 1000);`);
    const sup = new Supervisor({ home, daemonAddr: "127.0.0.1:1", piBin: bin, extension, graceMs: 100 });
    sup.start({ dir });
    await waitForWorker(sup, dir, "failed");
    expect(sup.list()[0]).toMatchObject({ state: "failed", failureCode: "unsupported_runtime" });
    expect(sup.list()[0]!.pid).toBeUndefined();
  });

  it("extra args cannot widen what a read-only worker may call", async () => {
    const dir = work("argv-work");
    const seen = join(root, "argv-seen");
    const bin = fakeRuntime("argv-pi", "pi", `require("node:fs").writeFileSync(${JSON.stringify(seen)}, process.env.CAFE_READONLY_TOOLS); setInterval(() => {}, 1000);`);
    const sup = supervisor("argv", bin);
    sup.start({ dir, args: ["--tools", "bash,write"] });
    await waitForArgv(seen, 1);
    expect(readFileSync(seen, "utf8")).toBe(READONLY_TOOLS.pi);
    await sup.shutdown();
  });

  it("never runs a project's own pi through a relative PATH entry, and says pi was not found", async () => {
    const dir = work("relative-path");
    const ran = join(root, "relative-ran");
    fakeRuntime("relative-path", "pi", `require("node:fs").writeFileSync(${JSON.stringify(ran)}, "x");`);
    const saved = process.env.PATH;
    process.env.PATH = [".", join(root, "empty-bin")].join(delimiter);
    const sup = supervisor("relative", "pi", { backoffBaseMs: 10 });
    process.env.PATH = saved;
    sup.start({ dir });
    // The same few tries as any failed start: the executable may be in the middle of an update.
    expect(sup.list()[0]).toMatchObject({ state: "waiting", startup: { phase: "retrying" }, lastError: expect.stringContaining("pi was not found") });
    await waitForWorker(sup, dir, "failed");
    expect(sup.list()[0]).toMatchObject({ failureCode: "not_found", startup: { phase: "needs_attention" } });
    expect(existsSync(ran)).toBe(false);
    await sup.shutdown();
  });
});
