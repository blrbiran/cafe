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
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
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

const work = mkdtempSync(join(tmpdir(), "cafe-runtime-probe-"));
const startHash = hashFile(binary);
// #230: a fresh HOME makes OMP pay a ~11s cold initialization on every probe. Reuse a
// Cafe-owned probe home when the supervisor supplies one; it never contains user credentials
// (only PATH is passed through), so isolation is unchanged while later probes stay warm.
const home = process.env.CAFE_PROBE_HOME || join(work, "home");
// #230 review: a reused probe home must be a real directory this probe owns, not a symlink or a
// redirected path planted in advance (a runtime started over an existing profile would not be
// isolated). Refuse rather than launch in an unverified HOME.
try {
  if (existsSync(home) && lstatSync(home).isSymbolicLink()) {
    process.stdout.write(`${JSON.stringify({ supported: false, code: "probe_protocol_error", binaryHash: "", reason: "the probe HOME is a symlink; refusing to launch in an unverified profile" })}\n`);
    process.exit(1);
  }
} catch { /* stat failures fall through to mkdir */ }
mkdirSync(home, { recursive: true, mode: 0o700 });
chmodSync(home, 0o700);
for (const name of ["XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME"]) {
  const dir = join(home, name.toLowerCase());
  if (existsSync(dir) && lstatSync(dir).isSymbolicLink()) {
    process.stdout.write(`${JSON.stringify({ supported: false, code: "probe_protocol_error", binaryHash: "", reason: `the probe ${name} is a symlink; refusing to launch in an unverified profile` })}\n`);
    process.exit(1);
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
}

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
try {
  child = spawn(binary, args, { cwd: work, env, detached: true, stdio: ["pipe", "pipe", "pipe"] });
} catch (error) {
  finish({ supported: false, code: "probe_unavailable", reason: error.message });
}
let stdout = "";
let stderr = "";
let done = false;
const extras = {};
let timer;
let poll;
// Round 90 (#319 v7 B1): if the supervisor times out it SIGTERMs this probe; finish() kills the
// detached runtime group before exiting. Without this a wedged probe's runtime group outlived the
// probe (its own SIGKILL never ran finish), and reapStale never knew the group's pid.
for (const sig of ["SIGTERM", "SIGINT"]) {
  process.on(sig, () => finish({ supported: false, code: "probe_timeout", reason: "the probe was stopped before it finished" }));
}
child.stdout.on("data", (chunk) => { stdout = (stdout + chunk).toString("utf8").slice(-65_536); });
child.stderr.on("data", (chunk) => { stderr = (stderr + chunk).toString("utf8").slice(-4096); });
child.on("error", (error) => finish({ supported: false, code: "probe_unavailable", reason: error.message }));
child.on("exit", (code, signal) => {
  if (done) return;
  if (!existsSync(probeOut)) {
    finish({ supported: false, code: "probe_protocol_error", reason: `runtime exited before writing its tool set (code ${code ?? "null"}${signal ? `, ${signal}` : ""})${stderr ? `: ${stderr.trim()}` : ""}` });
  }
});
try { child.stdin.write(`${JSON.stringify({ id: 1, type: "get_state" })}\n`); } catch { /* the exit path reports it */ }

timer = setTimeout(() => finish({ supported: false, code: "probe_timeout", reason: `no probe result within ${deadlineMs} ms` }), deadlineMs);
poll = setInterval(() => {
  // A runtime that fails to load the extension reports it on stdout; fail closed with the reason.
  const loadError = stdout.split(/\r?\n/).filter(Boolean).map((line) => { try { return JSON.parse(line); } catch { return undefined; } })
    .find((frame) => frame?.type === "extension_error");
  if (loadError) {
    const message = loadError.error?.message ?? loadError.error ?? "unknown extension error";
    return finish({ supported: false, code: "probe_protocol_error", reason: `extension failed to load: ${message}` });
  }
  if (!existsSync(probeOut)) return;
  let raw;
  try { raw = readFileSync(probeOut, "utf8"); } catch { return; }
  if (raw.length > 1_048_576) return finish({ supported: false, code: "probe_protocol_error", reason: "probe document is too large" });
  let payload;
  try { payload = JSON.parse(raw); } catch (error) { return finish({ supported: false, code: "probe_protocol_error", reason: `probe document is not JSON: ${error.message}` }); }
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
  if (leaked.length) return finish({ supported: false, code: "tool_leak", reason: `runtime exposes write-capable tools: ${leaked.join(", ")}` });
  if (tools.length !== expected.length || !expected.every((name) => tools.includes(name))) {
    return finish({ supported: false, code: "tool_leak", reason: `tool set ${tools.join(",") || "(empty)"} does not match the allowlist ${expected.join(",")}` });
  }
  finish({ supported: true, code: undefined, protocol: 1, tools });
}, 25);

function finish(payload) {
  if (done) return;
  done = true;
  if (timer) clearTimeout(timer);
  if (poll) clearInterval(poll);
  killGroup();
  const binaryHash = hashFile(binary);
  // A binary swapped mid-probe must not cache a result for the old bytes.
  if (payload.supported && binaryHash !== startHash) {
    payload = { supported: false, code: "probe_protocol_error", reason: "runtime binary changed during the probe" };
  }
  const result = { ...payload, ...extras, binaryHash };
  process.stdout.write(`${JSON.stringify(result)}\n`);
  try { rmSync(work, { recursive: true, force: true }); } catch { /* best effort */ }
  // A reusable CAFE_PROBE_HOME is intentionally kept: it is Cafe-owned and credential-free, and
  // keeping it is what makes later OMP probes warm (#230).
  process.exit(result.supported ? 0 : 1);
}

function killGroup() {
  if (!child?.pid) return;
  try {
    if (process.platform === "win32") child.kill("SIGKILL");
    else process.kill(-child.pid, "SIGKILL");
  } catch { /* already gone */ }
}

function hashFile(path) {
  try { return createHash("sha256").update(readFileSync(realpathSync(path))).digest("hex"); }
  catch { return ""; }
}
