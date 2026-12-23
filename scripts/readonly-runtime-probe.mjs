#!/usr/bin/env node
/**
 * Isolated no-model read-only preflight.
 *
 * The supervisor passes the exact runtime argv it will use for the worker. This script starts that
 * runtime with an isolated profile, asks the runtime's real RPC dispatcher for its state, and reads
 * the JSON document the Cafe extension writes at `session_start` through CAFE_PROBE_OUT. The probe
 * passes only when the reported active and registered tool sets match the version table and no
 * write-capable tool is registered. It never sends a prompt and never talks to a daemon.
 */
import { spawn } from "node:child_process";
import { chmodSync, closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const [binary, agent, extensionPath, probeOut, ...args] = process.argv.slice(2);
if (!binary || !agent || !extensionPath || !probeOut) {
  process.stdout.write(`${JSON.stringify({ supported: false, code: "probe_protocol_error", reason: "usage: readonly-runtime-probe.mjs <binary> <pi|omp> <extension> <probe-out> [...runtime args]" })}\n`);
  process.exit(2);
}
const expected = (process.env.CAFE_PROBE_EXPECTED ?? "").split(",").map((name) => name.trim()).filter(Boolean).sort();
const deadlineMs = Math.max(500, Math.min(30_000, Number(process.env.CAFE_PROBE_DEADLINE_MS) || 4000));
const WRITE_TOOLS = new Set(["bash", "write", "edit", "apply_patch"]);

const startedAt = performance.now();
let stage;
function reportStage(name) {
  stage = name;
  process.stderr.write(`cafe-probe-phase: ${name}\n`);
}
reportStage("preparing profile");
const managed = process.env.CAFE_PROBE_MANAGED === "1";
const work = managed ? process.cwd() : mkdtempSync(join(tmpdir(), "cafe-runtime-probe-"));
// #230: a fresh HOME makes OMP pay a ~11s cold initialization on every probe. Reuse a
// Cafe-owned probe home when the supervisor supplies one; it never contains user credentials
// (only PATH is passed through), so isolation is unchanged while later probes stay warm.
const home = process.env.CAFE_PROBE_HOME || join(work, "home");
// #230 review: a reused probe home must be a real directory this probe owns, not a symlink or a
// redirected path planted in advance (a runtime started over an existing profile would not be
// isolated). Refuse rather than launch in an unverified HOME.
try {
  if (existsSync(home) && lstatSync(home).isSymbolicLink()) {
    process.stdout.write(`${JSON.stringify({ supported: false, code: "probe_protocol_error", reason: "the probe HOME is a symlink; refusing to launch in an unverified profile" })}\n`);
    process.exit(1);
  }
} catch { /* stat failures fall through to mkdir */ }
mkdirSync(home, { recursive: true, mode: 0o700 });
chmodSync(home, 0o700);
for (const name of ["XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME"]) {
  const dir = join(home, name.toLowerCase());
  if (existsSync(dir) && lstatSync(dir).isSymbolicLink()) {
    process.stdout.write(`${JSON.stringify({ supported: false, code: "probe_protocol_error", reason: `the probe ${name} is a symlink; refusing to launch in an unverified profile` })}\n`);
    process.exit(1);
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
}

// #473: the profile has no login, so it knows none of the person's models. Without a model OMP exits
// before it loads extensions (it passed only where it discovered a local Ollama), and both runtimes
// refuse a worker's `--model` they do not know. The probe calls no model: it adds one of its own to the
// profile and selects it last, which wins over the worker's choice. The worker itself keeps its argv.
const MODEL = { provider: "cafe-probe", id: "none" };
const settingsDir = join(home, agent === "omp" ? ".omp" : ".pi");
for (const dir of [settingsDir, join(settingsDir, "agent")]) {
  if (existsSync(dir) && lstatSync(dir).isSymbolicLink()) {
    process.stdout.write(`${JSON.stringify({ supported: false, code: "probe_protocol_error", reason: "the probe's settings directory is a symlink; refusing to write in an unverified profile" })}\n`);
    process.exit(1);
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
}
const modelFile = join(settingsDir, "agent", agent === "omp" ? "models.yml" : "models.json");
writeFileSync(`${modelFile}.${process.pid}`, JSON.stringify({
  providers: { [MODEL.provider]: { baseUrl: "http://127.0.0.1:9/v1", api: "openai-completions", apiKey: "none", models: [{ id: MODEL.id }] } },
}), { mode: 0o600 });
renameSync(`${modelFile}.${process.pid}`, modelFile);
args.push("--provider", MODEL.provider, "--model", MODEL.id);

// A deliberately small environment: no token, no daemon address, no NODE_OPTIONS injection.
const env = {
  PATH: process.env.PATH ?? "",
  ...(process.env.LANG ? { LANG: process.env.LANG } : {}),
  ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}),
  ...(process.env.SYSTEMROOT ? { SYSTEMROOT: process.env.SYSTEMROOT } : {}),
  HOME: home,
  XDG_CONFIG_HOME: join(home, "xdg_config_home"),
  XDG_CACHE_HOME: join(home, "xdg_cache_home"),
  XDG_DATA_HOME: join(home, "xdg_data_home"),
  XDG_STATE_HOME: join(home, "xdg_state_home"),
  CAFE_PROBE: "1",
  CAFE_PROBE_OUT: probeOut,
  CAFE_DAEMON: "",
  CAFE_TOKEN: "",
  PI_OFFLINE: "1",
};

let child;
let stdout = "";
let stderr = "";
let done = false;
const extras = {};
let timer;
let poll;
reportStage("starting runtime");
try {
  child = spawn(binary, args, { cwd: work, env, detached: !managed, stdio: ["pipe", "pipe", "pipe"] });
} catch (error) {
  finish({ supported: false, code: "probe_unavailable", reason: error.message });
}
if (!child) process.exit(1);

// A managed runtime stays in the runner group, so the daemon can clean up even after a hard kill.
for (const sig of ["SIGTERM", "SIGINT"]) {
  process.on(sig, () => finish({ supported: false, code: "probe_timeout", reason: "the probe was stopped before it finished" }));
}
child.once("spawn", () => reportStage("awaiting extension"));
child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout = (stdout + chunk).slice(-65_536); });
child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr = (stderr + chunk).slice(-4096); });
child.stdin.on("error", () => { /* a child that exits early is reported by the exit handler */ });
child.on("error", (error) => finish({ supported: false, code: "probe_unavailable", reason: error.message }));
child.on("exit", (code, signal) => {
  if (done || reportExtensionError()) return;
  if (!existsSync(probeOut)) {
    finish({ supported: false, code: "probe_protocol_error", reason: `runtime exited before writing its tool set (code ${code ?? "null"}${signal ? `, ${signal}` : ""})${stderr ? `: ${stderr.trim().slice(-300)}` : ""}` });
  }
});
try { child.stdin.write(`${JSON.stringify({ id: 1, type: "get_state" })}\n`); } catch { /* the exit path reports it */ }

timer = setTimeout(() => {
  // Snapshot before finish sends a cleanup signal. That signal is not an observed runtime failure.
  const childState = child.signalCode ? `runtime signal ${child.signalCode}` : child.exitCode !== null ? `runtime exit ${child.exitCode}`
    : child.pid ? "runtime still running at deadline" : "runtime spawn pending at deadline";
  finish({ supported: false, code: "probe_timeout", reason: `RPC probe ${stage} (elapsed ${Math.round(performance.now() - startedAt)} ms, budget ${deadlineMs} ms; ${childState})` });
}, deadlineMs);
poll = setInterval(() => {
  // A runtime that fails to load the extension reports it on stdout; fail closed with the reason.
  const loadError = stdout.split(/\r?\n/).filter(Boolean).map((line) => { try { return JSON.parse(line); } catch { return undefined; } })
    .find((frame) => frame?.type === "extension_error");
  if (loadError) {
    const message = loadError.error?.message ?? loadError.error ?? "unknown extension error";
    return finish({ supported: false, code: "probe_protocol_error", reason: `extension failed to load: ${message}` });
  }
  if (reportExtensionError()) return;
  let raw;
  try { raw = readProbeOutput(probeOut); }
  catch (error) {
    if (error.code === "ENOENT") return;
    return finish({ supported: false, code: "probe_protocol_error", reason: `cannot read probe document: ${error.message}` });
  }
  let payload;
  try { payload = JSON.parse(raw); } catch { return finish({ supported: false, code: "probe_protocol_error", reason: "probe document is not JSON" }); }
  // #284: what the cafe tools know about their own parameters rides along on every result.
  if (payload && typeof payload === "object") {
    if (typeof payload.toolProblem === "string") extras.toolProblem = payload.toolProblem.slice(0, 500);
    if (payload.cafeToolParams && typeof payload.cafeToolParams === "object") extras.cafeToolParams = payload.cafeToolParams;
  }
  if (!payload || payload.protocol !== 1) return finish({ supported: false, code: "probe_protocol_error", reason: "probe protocol is not 1" });
  if (payload.agent !== agent) return finish({ supported: false, code: "probe_protocol_error", reason: `probe reported ${payload.agent}, expected ${agent}` });
  if (!Array.isArray(payload.tools) || !payload.tools.every((name) => typeof name === "string")) {
    return finish({ supported: false, code: "probe_protocol_error", reason: "probe tools are not a string list" });
  }
  if (!Array.isArray(payload.all) || !payload.all.every((name) => typeof name === "string")) {
    return finish({ supported: false, code: "probe_protocol_error", reason: "probe registered tools are not a string list" });
  }
  const tools = [...new Set(payload.tools)].sort();
  const all = [...new Set(payload.all)].sort();
  const leaked = [...new Set([...tools, ...all])].filter((name) => name.startsWith("mcp__") || WRITE_TOOLS.has(name));
  if (leaked.length) return finish({ supported: false, code: "tool_leak", reason: `runtime exposes write-capable tools: ${leaked.join(", ").slice(0, 400)}` });
  if (tools.length !== expected.length || !expected.every((name) => tools.includes(name))) {
    return finish({ supported: false, code: "tool_leak", reason: `tool set ${tools.join(",").slice(0, 300) || "(empty)"} does not match the allowlist ${expected.join(",")}` });
  }
  finish({ supported: true, code: undefined, protocol: 1, tools });
}, 25);

function finish(payload) {
  if (done) return;
  done = true;
  if (timer) clearTimeout(timer);
  if (poll) clearInterval(poll);
  killGroup();
  reportStage("cleaning up");
  const result = { ...payload, ...extras };
  if (result.reason) result.reason = String(result.reason).replace(/[\r\n\t]+/g, " ").slice(0, 500);
  if (!managed) try { rmSync(work, { recursive: true, force: true }); } catch { /* best effort */ }
  // Keep the Cafe-owned credential-free warm profile for later probes (#230).
  process.stdout.write(`${JSON.stringify(result)}\n`, () => process.exit(result.supported ? 0 : 1));
}

function killGroup() {
  if (!child?.pid) return;
  try {
    if (managed || process.platform === "win32") child.kill("SIGKILL");
    else process.kill(-child.pid, "SIGKILL");
  } catch { /* already gone */ }
}

function reportExtensionError() {
  let reason;
  try { reason = readProbeOutput(`${probeOut}.error`, 4096).trim(); }
  catch (error) {
    if (error.code === "ENOENT") return false;
    reason = "the extension error report was invalid";
  }
  finish({ supported: false, code: "probe_protocol_error", reason: reason || "the extension could not inspect its tool surface" });
  return true;
}

function readProbeOutput(path, limit = 1_048_576) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error("probe document is not a regular file");
    if (stat.size > limit) throw new Error("probe document is too large");
    const buffer = Buffer.allocUnsafe(stat.size);
    for (let offset = 0; offset < buffer.length;) {
      const count = readSync(fd, buffer, offset, buffer.length - offset, offset);
      if (!count) throw new Error("probe document changed during reading");
      offset += count;
    }
    return buffer.toString("utf8");
  } finally {
    closeSync(fd);
  }
}
