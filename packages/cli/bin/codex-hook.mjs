#!/usr/bin/env node
// Round 162 (spec 2026-12-19 codex session join §3.2): Codex runs this (through CAFE_HOME/codex/hook.sh) on
// SessionStart and SessionEnd. Plain Node and builtins only, so it costs ~30 ms and never delays the person:
// it filters, then hands the event to a detached `cafe codex session …` and exits 0. Every failure is silent
// here; the child's outcome goes to CAFE_HOME/codex-hook.log.
import { spawn, spawnSync } from "node:child_process";
import { closeSync, openSync, readFileSync, statSync, truncateSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";

const at = Date.now();
const LOG_CAP = 256 * 1024;

/** A regular `.cafe` file in `dir` or a parent: a prefilter only; the daemon decides the identity. */
function hasCafe(dir) {
  for (let d = dir; ; d = dirname(d)) {
    try {
      if (statSync(join(d, ".cafe")).isFile()) return true;
    } catch {}
    if (dirname(d) === d) return false;
  }
}

function main() {
  // cafe's own Codex app-servers (headless Baristas, the TUI Barista's reader) never join.
  if (process.env.CAFE_HEADLESS) return;
  let input;
  try {
    input = JSON.parse(readFileSync(0, "utf8"));
  } catch {
    return;
  }
  const event = { SessionStart: "start", SessionEnd: "end" }[input?.hook_event_name];
  const thread = input?.session_id;
  const cwd = input?.cwd;
  if (!event || typeof thread !== "string" || !/^[\w-]+$/.test(thread) || typeof cwd !== "string" || !isAbsolute(cwd) || !hasCafe(cwd)) return;
  const args = ["codex", "session", event, "--thread", thread, "--dir", cwd, "--at", String(at)];
  if (event === "start") {
    // The Codex process that ran us (its shared app-server, or the TUI itself): gone means the session is gone.
    const ps = spawnSync("/bin/ps", ["-o", "lstart=", "-p", String(process.ppid)], { encoding: "utf8", timeout: 1000, env: { ...process.env, TZ: "UTC", LC_ALL: "C" } });
    const lstart = ps.status === 0 ? ps.stdout.trim() : "";
    if (lstart) args.push("--parent", `${process.ppid}:${lstart}`);
  }
  const home = process.env.CAFE_HOME || join(homedir(), ".cafe");
  const log = join(home, "codex-hook.log");
  try {
    if (statSync(log).size > LOG_CAP) truncateSync(log, 0);
  } catch {}
  let out = "ignore";
  try {
    out = openSync(log, "a");
  } catch {}
  const cafe = join(dirname(fileURLToPath(import.meta.url)), "cafe.js");
  const child = spawn(process.execPath, ["--no-warnings", cafe, ...args], { detached: true, stdio: ["ignore", out, out], env: process.env });
  child.on("error", () => {});
  child.unref();
  if (typeof out === "number") closeSync(out);
}

try {
  main();
} catch {}
process.exit(0);
