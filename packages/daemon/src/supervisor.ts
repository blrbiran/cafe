import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { loadIdentity } from "@cafe/protocol/cafe-file";
import { sameJson, TeamLaunchSpec, type HeadlessDialogCancellation, type MemberRunState, type TeamMember, type TeamSpec } from "@cafe/protocol";
import { canonicalPathOrMissing, declaredMemberAccess, effectiveMemberAccess, validateMemberPath } from "./team-paths.ts";
import { openWorkerLog, type RotatingLog } from "./proc/cappedLog.ts";
import { WorkerLogFilter } from "./proc/logFilter.ts";
import { RpcDialogCanceller } from "./rpc-ui.ts";
import { probeGroup, readProcessGroup, readProcessStart, signalGroup } from "./proc/processStart.ts";

export interface BaristaSpec {
  /** Directory the headless pi runs in (its `.cafe` decides identity). */
  dir: string;
  /** Extra args for pi. */
  args?: string[];
  /** Agent executable for this Barista (`pi` by default; `omp` for oh-my-pi). */
  bin?: string;
  /** Native Codex / Claude Code Barista: runs `cafe barista run --agent …` instead of pi (v3-1). */
  agent?: "codex" | "claude";
  /** For `agent`: read-only (default) or workspace-write. Never full access. */
  access?: "read-only" | "workspace-write";
  /** For `agent`: model passed to codex / claude. */
  model?: string;
  /** codex only: answer in a running Codex session instead of a headless thread (one worker, whatever the concurrency). */
  tui?: boolean;
  /** With `tui`: the Codex thread to use. */
  thread?: string;
  /** v4-11: this spec starts one worker per roster member; `dir` is the roster directory. */
  /** v4-24: `roster` is the full roster `spec` was taken from; access defaults are judged against it. */
  team?: { rosterDir: string; spec: TeamSpec; roster?: TeamSpec["members"] };
}

export interface Worker {
  spec: BaristaSpec;
  slot: number;
  /** Roster member this worker runs (team specs only). */
  member?: string;
  /** The member's own working directory (may differ from spec.dir). */
  cwd?: string;
  /** Canonical directory reserved at admission for a managed writer. */
  writeScope?: WriteScope;
  rosterDir?: string;
  child?: ChildProcess;
  dialogCancellations?: { at: number; count: number; launchId: string; pending?: number; team?: string; channel?: string };
  /** `ps lstart` of the guard (process-group leader), recorded for reaping after a crash. */
  startedAt?: string;
  restarts: number;
  launchedAt?: number;
  timer?: ReturnType<typeof setTimeout>;
  pendingProbe?: Promise<void>;
  stopping: boolean;
  /** Consecutive exits soon after launch; resets after a healthy run. */
  quickFailures: number;
  /** Gave up restarting (#82); `start()` again replaces it. */
  failed: boolean;
  /** A user-facing diagnostic attached to this worker's start result. */
  warning?: string;
  /** The worker's own explanation of its last failure (its last stderr lines). */
  lastError?: string;
  /** Stable read-only preflight failure class, for the CLI and the API. */
  probeCode?: ProbeCode;
  /** Probe attempts already spent on transient failures (#242). */
  probeAttempts?: number;
  /** Recent output lines, to explain a failure. */
  tail: string[];
  logPath: string;
  /** Set after the live log rotated at its cap (#125): the newest lines are in the current file. */
  logRotated?: boolean;
}

export interface WorkerInfo {
  dir: string;
  /** The member's working directory (team specs); `dir` is the roster directory. */
  cwd?: string;
  member?: string;
  /** Set for supervised team workers. */
  rosterDir?: string;
  /** pi, omp, codex or claude. */
  agent: string;
  slot: number;
  pid?: number;
  restarts: number;
  startedAt?: number;
  running: boolean;
  /** running, waiting (between restarts) or failed (gave up; see lastError). */
  state: "running" | "waiting" | "failed";
  warning?: string;
  /** Why the worker last exited, in its own words (e.g. "cafe: … / next: …"). */
  lastError?: string;
  /** Read-only preflight failure class (`unsupported_runtime`, `tool_leak`, …). */
  probeCode?: string;
  /** Transient probe failures retried so far while the worker waits (#242); absent once it runs. */
  probeRetries?: number;
  /** How many transient probe failures are retried before the worker fails (#242). */
  probeRetryLimit?: number;
  /** The per-worker log with the full output. */
  log: string;
  /** The live log rotated at its cap at least once (#125); older lines are in `<log>.1`. */
  logRotated?: boolean;
  /** Last observed response, and count for this process launch; not an Order outcome. */
  dialogCancellations?: { at: number; count: number };
}

/** One live worker group as persisted in `baristas.runtime.json`. */
interface RuntimeEntry {
  dir: string;
  slot: number;
  /** Guard pid; also the process-group id. */
  pid: number;
  startedAt?: string;
  writeScope?: WriteScope;
}

export interface SupervisorOptions {
  home: string;
  daemonAddr: string;
  token: string;
  piBin?: string;
  extension?: string;
  /** SIGTERM → SIGKILL grace for a worker group (default 5s). */
  graceMs?: number;
  /** First restart delay; doubles per consecutive crash up to 60s (default 1s). */
  backoffBaseMs?: number;
  /** `bin/cafe.js` that runs `cafe barista run` for Codex / Claude Baristas (default: found next to this package). */
  cliBin?: string;
  /** Lifecycle lines for the daemon log (a worker that keeps failing, or gives up). */
  log?: (msg: string) => void;
  /** Remove a member from routing after its revocation intent is durable and before signaling its group. */
  onTeamMemberStopping?: (rosterDir: string, member: string) => void;
  /** Override the isolated Pi/OMP no-model isolation probe (tests only). */
  probeScript?: string;
  /** First read-only probe deadline; each retry doubles it, up to 30 s (default 4 s). */
  probeDeadlineMs?: number;
  /**
   * Tests only: launch a read-only worker whose binary is not a supported Pi/OMP runtime without
   * the isolation probe. Production never sets this; an unknown read-only binary stays refused.
   */
  trustUnverifiedRuntime?: boolean;
  /** Give up after this many consecutive failed starts (default 3). */
  failAfter?: number;
  /** An exit this soon after launch counts as a failed start (default 30s). */
  quickExitMs?: number;
}

const here = dirname(fileURLToPath(import.meta.url));
const GUARD = join(here, "proc", "guard.mjs");
/** After a worker's leader exits, give the pipes this long, then SIGKILL the group (grandchildren). */
const EXIT_DRAIN_MS = 1000;
const EXIT_NOT_FOUND = 127;
export type ReadonlyAgent = "pi" | "omp";
export type ProbeCode = "not_found" | "extension_not_found" | "unsupported_runtime" | "probe_protocol_error" | "probe_timeout" | "tool_leak" | "probe_unavailable";

/** One table drives the launch flags, the probe's expected set and the cache digest. */
const READONLY_RUNTIMES: Record<ReadonlyAgent, { tools: string; version: RegExp; tested: string }> = {
  pi: { tools: "read,grep,find,ls,cafe_ask,cafe_agents,cafe_reply,cafe_decline,cafe_result", version: /^(?:pi[ @])?(\d+)\.(\d+)\./i, tested: "1.7" },
  // #230: omp registers `report_issue` by default. It is read-only (it files a bug report; it does
  // not touch the workspace), so it is in the allowlist rather than a leak. Without it a real
  // omp 19.1 can never pass the probe and every headless observer stays offline.
  omp: { tools: "read,grep,glob,report_issue,cafe_ask,cafe_agents,cafe_reply,cafe_decline,cafe_result", version: /^(?:omp\/|omp v?)?(\d+)\.(\d+)\./i, tested: "19.4" },
};

export function readonlyToolArgs(agent: ReadonlyAgent, cafeExtension: string): string[] {
  return ["--tools", READONLY_RUNTIMES[agent].tools, ...(agent === "pi" ? ["--no-mcp"] : []), "--no-extensions", "-e", cafeExtension];
}

export function expectedReadonlyTools(agent: ReadonlyAgent): string[] {
  return READONLY_RUNTIMES[agent].tools.split(",");
}

/** #284: the probe's per-tool parameter names, kept only in the expected shape and size. */
function probeToolParams(raw: unknown): Record<string, string[] | null> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, string[] | null> = {};
  for (const [name, keys] of Object.entries(raw).slice(0, 32)) {
    if (!/^[a-z_][a-z0-9_]{0,63}$/i.test(name)) continue;
    if (keys === null) out[name] = null;
    else if (Array.isArray(keys) && keys.every((k) => typeof k === "string" && k.length <= 64)) out[name] = keys.slice(0, 64);
  }
  return Object.keys(out).length ? out : undefined;
}

export interface ProbeResult {
  supported: boolean;
  binaryHash: string;
  /** The exact executable the probe resolved and ran (#232: never guess which binary). */
  binary?: string;
  /** The runtime's reported MAJOR.MINOR, when it could be read. */
  runtimeVersion?: string;
  reason?: string;
  code?: ProbeCode;
  protocol?: number;
  tools?: string[];
  /** #284: the extension's load-time self-check, when it found cafe tools that cannot take their parameters. */
  toolProblem?: string;
  /** #284: each cafe tool's parameter names as the extension knows them on this runtime (null = unknown). */
  cafeToolParams?: Record<string, string[] | null>;
  fromCache?: boolean;
}

function hashFile(path: string): string {
  try { return createHash("sha256").update(readFileSync(path)).digest("hex"); }
  catch { return ""; }
}

/** A minimal environment for an unverified binary: no token, daemon, node injection or user profile. */
function sanitizedEnv(home: string): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? "",
    ...(process.env.LANG ? { LANG: process.env.LANG } : {}),
    ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}),
    ...(process.env.SYSTEMROOT ? { SYSTEMROOT: process.env.SYSTEMROOT } : {}),
    HOME: home,
    XDG_CONFIG_HOME: join(home, "xdg_config_home"),
    XDG_CACHE_HOME: join(home, "xdg_cache_home"),
    XDG_DATA_HOME: join(home, "xdg_data_home"),
    XDG_STATE_HOME: join(home, "xdg_state_home"),
    PI_OFFLINE: "1",
  };
}

type WriteScope = { path: string; ancestors: string[] };
type RosterWriteScope = { rosterDir: string; member: string; scope: WriteScope; tui?: { reservationId: string; stale: boolean } };
interface TeamSyncIntent {
  rosterRootId: string;
  fromPath: string;
  toPath?: string;
  committedHash: string;
  targetHash: string;
  phase: "stopping" | "stop-pending" | "committing" | "relocating";
  affectedGroups: Array<{ member: string; pid: number; startedAt?: string; scope?: WriteScope }>;
  staleTuiReservationIds: string[];
}
interface TeamSyncState {
  /** v4-32: 2 = `stopped`/`held` are the person's and safety intent; older states are migrated on read. */
  version?: 2;
  rosterRootId: string;
  rosterDir: string;
  committedHash: string;
  spec: TeamSpec;
  members: Record<string, { launchHash: string }>;
  /** Names a person stopped with `team stop`; only `team start` removes them. */
  stopped?: string[];
  /** Names a safety stop holds until a committed sync (`team sync`) succeeds. */
  held?: string[];
  pendingSpec?: TeamSpec;
  intent?: TeamSyncIntent;
}
interface TeamSyncResult {
  committedHash: string;
  restarted: string[];
  stopped: string[];
  started: string[];
  pending: string[];
  desired?: string[];
  /** v4-31: wanted members this sync tried to start and could not. */
  notStarted?: Array<{ member: string; reason: string }>;
}

export interface TeamRelocation {
  id: string;
  rosterRootId: string;
  ownerKey: string;
  fromPath: string;
  toPath: string;
  committedHash: string;
  targetHash: string;
  targetSpec: TeamSpec;
  affectedGroups: Array<{ member: string; pid: number; startedAt?: string }>;
  staleTuiReservationIds: string[];
  phase: "relocating" | "stop-pending" | "committing";
}
interface TeamRelocationState {
  pending?: TeamRelocation;
  relocatedRoots: Record<string, string>;
}

function captureWriteScope(path: string): WriteScope {
  const ancestors: string[] = [];
  for (let dir = path; ; dir = dirname(dir)) {
    const { dev, ino } = statSync(dir, { bigint: true });
    ancestors.push(`${dev}:${ino}`);
    if (dirname(dir) === dir) break;
  }
  return { path, ancestors };
}

/** v4-24: the one-line fix for a refused writer (a TUI member's access cannot be set). */
function overlapFix(member: { name: string; mode?: string; dir?: string; observer?: boolean }, team?: string): string {
  if (member.mode === "tui") return "";
  // v4-26 (#290): an observer only needs somewhere to keep its notes, not a checkout.
  if (member.observer) {
    const notes = `../${team ?? "team"}-notes`;
    return `; an observer that records needs a directory of its own: for example dir: ${notes}, then cafe team trust-path . ${member.name} ${notes} — or set access: read-only on ${member.name}`;
  }
  // #288: a git worktree is a directory of its own even inside the team directory; say how to make one.
  const dir = member.dir && member.dir !== "." ? member.dir : `worktrees/${member.name}`;
  return `; give ${member.name} a directory of its own — a git worktree works, also inside the team directory (git worktree add ${dir}) — or set access: read-only on ${member.name}`;
}

/**
 * #288: whether `child`, nested inside `parent`, is the top of another git working tree. Two writers
 * collide on files, the index and HEAD; a separate worktree (or repository) has all three of its own,
 * however its path is nested. A `.git` entry (file for a worktree, directory for a clone) at the
 * child or at any directory strictly between it and the parent marks that boundary. A plain nested
 * directory has none and still overlaps. Only `existsSync` checks: the daemon never runs git here.
 */
function separateGitTree(parent: WriteScope, child: WriteScope): boolean {
  const depth = child.ancestors.indexOf(parent.ancestors[0]!);
  if (depth <= 0) return false;
  let dir = child.path;
  for (let i = 0; i < depth; i++, dir = dirname(dir)) {
    if (existsSync(join(dir, ".git"))) return true;
  }
  return false;
}

function writeScopesOverlap(a: WriteScope, b: WriteScope): boolean {
  const contains = (parent: WriteScope, child: WriteScope) => {
    const path = relative(parent.path, child.path);
    const nested = (path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path)) || child.ancestors.includes(parent.ancestors[0]!);
    return nested && !separateGitTree(parent, child);
  };
  return contains(a, b) || contains(b, a);
}

function agentKind(bin: string): "pi" | "omp" | undefined {
  const name = basename(bin).toLowerCase();
  return name === "pi" ? "pi" : name === "omp" ? "omp" : undefined;
}
/**
 * r48: a child process run without blocking the daemon. `spawnSync` inside the async probe froze
 * the whole event loop (HTTP, WebSocket, pings) for every probe; on a busy machine `cafe` itself
 * timed out reaching the daemon. `error.code` is "ETIMEDOUT" when the timeout killed it.
 */
function runAsync(command: string, args: string[], options: { cwd?: string; env: NodeJS.ProcessEnv; timeout: number }): Promise<{ status: number | null; stdout: string; stderr: string; error?: NodeJS.ErrnoException }> {
  return new Promise((done) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let child: ChildProcess;
    try {
      // Round 90 (#319 v7 B1): detached so a timeout can kill the probe's whole group. The probe's
      // own runtime is detached again by the probe; its SIGTERM handler calls finish() -> killGroup.
      child = spawn(command, args, { cwd: options.cwd, env: options.env, stdio: ["ignore", "pipe", "pipe"], detached: true });
    } catch (error) {
      done({ status: null, stdout, stderr, error: error as NodeJS.ErrnoException });
      return;
    }
    child.stdout!.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr!.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const timer = setTimeout(() => {
      timedOut = true;
      // Ask the probe to clean up its detached runtime (SIGTERM -> finish -> killGroup), then SIGKILL
      // its own group if it does not exit promptly. detached:true makes -pid its group, not ours.
      try { if (process.platform !== "win32" && child.pid) process.kill(-child.pid, "SIGTERM"); else child.kill("SIGTERM"); } catch { /* already gone */ }
      killTimer = setTimeout(() => {
        try { if (process.platform !== "win32" && child.pid) process.kill(-child.pid, "SIGKILL"); else child.kill("SIGKILL"); } catch { /* already gone */ }
      }, 1_500);
      killTimer.unref?.();
    }, options.timeout);
    let spawnError: NodeJS.ErrnoException | undefined;
    child.on("error", (error) => { spawnError = error as NodeJS.ErrnoException; });
    child.on("close", (status) => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      const error = timedOut ? Object.assign(new Error(`spawn ${command} ETIMEDOUT`), { code: "ETIMEDOUT" }) as NodeJS.ErrnoException : spawnError;
      done({ status, stdout, stderr, ...(error ? { error } : {}) });
    });
  });
}

async function runtimeVersion(binary: string, agent: ReadonlyAgent, home: string): Promise<string | undefined> {
  const version = await runAsync(binary, ["--version"], { env: sanitizedEnv(home), timeout: 5000 });
  if (version.error || version.status !== 0) return undefined;
  const reported = `${version.stdout}${version.stderr}`.trim();
  const match = READONLY_RUNTIMES[agent].version.exec(reported);
  return match ? `${match[1]}.${match[2]}` : undefined;
}

function compatibleVersion(reported: string | undefined, agent: ReadonlyAgent): boolean {
  // #230: a minor bump (19.0 → 19.1) used to fail-closed even though the isolation probe (which
  // runs first and already passed) is the real test. Accept any version that shares the tested
  // MAJOR; the probe is what proves the tool surface, the version only bounds the blast radius.
  const testedMajor = READONLY_RUNTIMES[agent].tested.split(".")[0];
  return reported !== undefined && reported.split(".")[0] === testedMajor;
}

interface RuntimeProbeOptions {
  home: string;
  probeScript?: string;
  path?: string;
  /** The exact post-binary argv the worker will use. Defaults to the standard read-only argv. */
  args?: string[];
  /** Internal probe deadline; the supervisor allows a wider backstop. */
  deadlineMs?: number;
}

/**
 * Hold a read-only launch until its exact executable, extension and argv have passed an isolated
 * no-model probe. The extension reports the model-facing and registered tool sets; a fake write
 * call is not required (and is not exposed by either runtime's RPC dispatcher).
 */
export async function probeReadonlyRuntime(binary: string, agent: ReadonlyAgent, cafeExtension: string, opts: RuntimeProbeOptions): Promise<ProbeResult> {
  const candidates = isAbsolute(binary) ? [binary] : /[\\/]/.test(binary) ? [] : (opts.path ?? process.env.PATH ?? "").split(delimiter)
    .filter(isAbsolute).map((dir) => join(dir, binary));
  let realBinary: string | undefined;
  for (const candidate of candidates) {
    try {
      const actual = realpathSync(candidate);
      if (!statSync(actual).isFile()) continue;
      accessSync(actual, constants.X_OK);
      realBinary = actual;
      break;
    } catch { /* keep looking on PATH */ }
  }
  if (!realBinary) {
    return { supported: false, code: "not_found", binaryHash: "", reason: `executable '${binary}' not found. Install ${agent} and add it to the daemon's PATH, or configure an absolute executable path.` };
  }
  let realExtension: string;
  try {
    realExtension = realpathSync(resolve(cafeExtension));
    if (!statSync(realExtension).isFile()) throw new Error("not a file");
  } catch {
    return { supported: false, code: "extension_not_found", binaryHash: hashFile(realBinary), reason: `Cafe extension not found: ${cafeExtension}` };
  }
  const binaryHash = hashFile(realBinary);
  if (!opts.probeScript || !hashFile(opts.probeScript)) {
    return { supported: false, code: "probe_unavailable", binaryHash, reason: `Cafe found ${agent} at ${realBinary} but cannot verify read-only isolation for this runtime. Use a supported read-only runtime or review this worker's access settings.` };
  }
  const extensionHash = hashFile(realExtension);
  const probeHash = hashFile(opts.probeScript);
  const args = opts.args ?? ["--mode", "rpc", "--no-session", ...readonlyToolArgs(agent, realExtension)];
  const expected = expectedReadonlyTools(agent);
  const expectedDigest = createHash("sha256").update(expected.join(",")).digest("hex");
  const argvHash = createHash("sha256").update(JSON.stringify(args)).digest("hex");
  const cacheable = realExtension.endsWith(".js");
  const cacheFile = join(opts.home, "runtime-probes.json");
  mkdirSync(opts.home, { recursive: true, mode: 0o700 });
  let cache: Record<string, ProbeResult & { extensionHash?: string; probeHash?: string; argvHash?: string; expectedDigest?: string }> = {};
  try { cache = JSON.parse(readFileSync(cacheFile, "utf8")); } catch { cache = {}; }
  if (!cache || typeof cache !== "object" || Array.isArray(cache)) cache = {};
  const key = `${realBinary}:${binaryHash}:${extensionHash}:${probeHash}:${argvHash}:${expectedDigest}`;
  const hit = cache[key];
  if (cacheable && hit?.supported && hit.protocol === 1 && hit.binaryHash === binaryHash &&
      hit.extensionHash === extensionHash && hit.probeHash === probeHash &&
      hit.argvHash === argvHash && hit.expectedDigest === expectedDigest) {
    return { ...hit, fromCache: true };
  }
  // #230: the version gate must not short-circuit the probe. Run the real isolation probe first so
  // the caller gets the honest verdict (e.g. `tool_leak` naming the leaked tool). Only when the probe
  // itself passes do we treat an untested version as `unsupported_runtime`, and we name both binaries.
  const out = join(opts.home, `runtime-probe-${process.pid}-${Date.now()}.json`);
  const observedVersion = await runtimeVersion(realBinary, agent, opts.home);
  const deadlineMs = Math.max(500, Math.min(30_000, opts.deadlineMs ?? 4000));
  const result = await runAsync(process.execPath, [opts.probeScript, realBinary, agent, realExtension, out, ...args], {
    cwd: tmpdir(),
    env: { ...sanitizedEnv(opts.home), CAFE_PROBE: "", CAFE_PROBE_OUT: "", CAFE_PROBE_EXPECTED: expected.join(","), CAFE_PROBE_DEADLINE_MS: String(deadlineMs), CAFE_PROBE_HOME: join(opts.home, "runtime-probe-home") },
    timeout: deadlineMs + 2000,
  });
  try { rmSync(out, { force: true }); } catch { /* best effort */ }
  let outcome: { supported?: boolean; code?: ProbeCode; reason?: string; protocol?: number; tools?: string[]; toolProblem?: string; cafeToolParams?: Record<string, string[] | null> };
  try { outcome = JSON.parse(result.stdout.trim().split(/\n/).pop()!); }
  catch {
    outcome = {
      supported: false,
      code: result.error && (result.error as NodeJS.ErrnoException).code === "ETIMEDOUT" ? "probe_timeout" : "probe_protocol_error",
      reason: result.error?.message ?? `probe exited ${result.status}`,
    };
  }
  let response: ProbeResult = {
    supported: !!outcome.supported,
    binaryHash,
    binary: realBinary,
    ...(observedVersion ? { runtimeVersion: observedVersion } : {}),
    ...(outcome.code ? { code: outcome.code } : {}),
    ...(outcome.reason ? { reason: outcome.reason } : {}),
    ...(outcome.protocol ? { protocol: outcome.protocol } : {}),
    ...(outcome.tools ? { tools: outcome.tools } : {}),
    ...(typeof outcome.toolProblem === "string" ? { toolProblem: outcome.toolProblem.slice(0, 500) } : {}),
    ...((p) => (p ? { cafeToolParams: p } : {}))(probeToolParams(outcome.cafeToolParams)),
  };
  // #230: an untested MAJOR is fail-closed (a different major may ship a write tool the probe
  // cannot see); a compatible MAJOR that passed isolation is accepted. The probe result is the
  // real test, so `tool_leak` is reported as such before any version verdict.
  if (response.supported && !compatibleVersion(observedVersion, agent)) {
    response = { ...response, supported: false, code: "unsupported_runtime", reason: `isolation passed at ${realBinary}${observedVersion ? ` (${agent} ${observedVersion}.x)` : ""}, but this major version is not in Cafe's tested read-only table (${agent} ${READONLY_RUNTIMES[agent].tested}.x)` };
  }
  if (response.supported && hashFile(realBinary) !== binaryHash) {
    response = { supported: false, code: "probe_protocol_error", binaryHash, reason: "runtime binary changed during the probe" };
  }
  if (cacheable) {
    if (response.supported) cache[key] = { ...response, extensionHash, probeHash, argvHash, expectedDigest };
    else delete cache[key];
    writeAtomic(cacheFile, JSON.stringify(cache, null, 2));
  }
  return response;
}

/** The packaged probe first, then the repository copy for source runs. */
export function defaultProbeScript(): string | undefined {
  const candidates = [join(here, "readonly-runtime-probe.mjs"), resolve(here, "../../../scripts/readonly-runtime-probe.mjs")];
  return candidates.find((path) => {
    try { return statSync(path).isFile(); } catch { return false; }
  });
}

export function defaultExtensionPath(): string {
  if (process.env.CAFE_PI_EXTENSION) return process.env.CAFE_PI_EXTENSION;
  // Published package: dist/cli.js sits next to dist/pi-extension.js.
  const bundled = join(here, "pi-extension.js");
  if (existsSync(bundled)) return bundled;
  try {
    return fileURLToPath(import.meta.resolve("@cafe/pi-extension"));
  } catch {
    return resolve(here, "../../pi-extension/src/cafe.ts");
  }
}

/** The `cafe` entry script: `bin/cafe.js` next to dist/ in the published package, else the workspace CLI package. */
export function defaultCliBin(): string {
  if (process.env.CAFE_CLI_BIN) return process.env.CAFE_CLI_BIN;
  const bundled = resolve(here, "../bin/cafe.js");
  if (existsSync(bundled)) return bundled;
  return resolve(here, "../../cli/bin/cafe.js");
}

/**
 * Keeps headless Baristas alive: one `pi --mode rpc` (or one `cafe barista run --agent codex|claude`) per concurrency slot, restarted with exponential
 * backoff. Registration and Order handling happen inside pi (cafe extension); the supervisor only owns
 * process lifetime.
 *
 * Each worker runs as `node guard.mjs pi …` in its own process group. The guard watches an fd-3 pipe from
 * this process and stops the group when the daemon dies, so workers never outlive it (no duplicates after
 * a restart). As a second line of defence, live groups are recorded with their start time in
 * `baristas.runtime.json`, and `restore()` reaps any that survived (exact pid + start-time match only).
 */
export class Supervisor {
  private workers: Worker[] = [];
  private readonly file: string;
  private readonly runtimeFile: string;
  private readonly rosterWriteFile: string;
  private readonly teamSyncFile: string;
  private readonly relocationFile: string;
  private relocationState: TeamRelocationState;
  private rosterWriteScopes: RosterWriteScope[];
  private readonly logDir: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly piBin: string;
  private readonly extension: string;
  private readonly graceMs: number;
  private readonly backoffBaseMs: number;
  private readonly cliBin: string;
  private readonly log: (msg: string) => void;
  private readonly failAfter: number;
  private readonly quickExitMs: number;
  private readonly onTeamMemberStopping?: (rosterDir: string, member: string) => void;
  private readonly home: string;
  private readonly probeScript?: string;
  private readonly probeDeadlineMs: number;
  private readonly trustUnverifiedRuntime: boolean;

  constructor(opts: SupervisorOptions) {
    this.file = join(opts.home, "baristas.json");
    this.runtimeFile = join(opts.home, "baristas.runtime.json");
    this.rosterWriteFile = join(opts.home, "team-write-scopes.json");
    this.teamSyncFile = join(opts.home, "team-sync.json");
    this.relocationFile = join(opts.home, "team-relocations.json");
    this.relocationState = existsSync(this.relocationFile)
      ? JSON.parse(readFileSync(this.relocationFile, "utf8")) as TeamRelocationState
      : { relocatedRoots: {} };
    if (!this.relocationState || typeof this.relocationState.relocatedRoots !== "object" || Array.isArray(this.relocationState.relocatedRoots)) {
      throw new Error(`invalid team relocation state in ${this.relocationFile}`);
    }
    this.rosterWriteScopes = existsSync(this.rosterWriteFile) ? JSON.parse(readFileSync(this.rosterWriteFile, "utf8")) as RosterWriteScope[] : [];
    if (!Array.isArray(this.rosterWriteScopes) || this.rosterWriteScopes.some((entry) =>
      typeof entry?.rosterDir !== "string" || typeof entry.member !== "string" ||
      typeof entry.scope?.path !== "string" || !Array.isArray(entry.scope.ancestors) || entry.scope.ancestors.length === 0)) {
      throw new Error(`invalid committed write scopes in ${this.rosterWriteFile}`);
    }
    this.logDir = join(opts.home, "logs");
    this.piBin = opts.piBin ?? process.env.CAFE_PI_BIN ?? "pi";
    this.extension = opts.extension ?? defaultExtensionPath();
    this.graceMs = opts.graceMs ?? 5000;
    this.backoffBaseMs = opts.backoffBaseMs ?? 1000;
    this.cliBin = opts.cliBin ?? defaultCliBin();
    this.log = opts.log ?? (() => {});
    this.failAfter = opts.failAfter ?? 3;
    this.quickExitMs = opts.quickExitMs ?? 30_000;
    this.onTeamMemberStopping = opts.onTeamMemberStopping;
    this.home = opts.home;
    this.probeScript = opts.probeScript;
    this.probeDeadlineMs = opts.probeDeadlineMs ?? 4000;
    this.trustUnverifiedRuntime = opts.trustUnverifiedRuntime === true;
    this.env = {
      ...process.env,
      CAFE_DAEMON: opts.daemonAddr,
      CAFE_TOKEN: opts.token,
      CAFE_HEADLESS: "1",
      CAFE_GUARD_FD: "3",
      CAFE_GUARD_GRACE_MS: String(this.graceMs),
    };
  }

  /** Reap worker groups left by a previous daemon, then start the persisted Baristas. */
  /**
   * `validateRoster` is the strict check for an interrupted sync (the file must still say what was being
   * applied). v4-31: `validateRestore` checks an ordinary synced roster against its synced spec and
   * returns a note to log (the file differs); it throws only to refuse the restore (owner, removed).
   */
  async restore(
    validateRoster?: (rosterDir: string, team: TeamSpec) => void,
    validateRestore?: (rosterDir: string, team: TeamSpec) => string | undefined,
    skipRemoved?: (team: TeamSpec, interrupted?: boolean) => boolean,
  ): Promise<{ reaped: number; skipped: string[]; notes: string[] }> {
    const result = { ...(await this.reapStale()), notes: [] as string[] };
    for (const [rosterDir, state] of Object.entries(this.syncStates())) {
      const { spec } = state;
      if (!spec.name || !skipRemoved?.(spec, !!state.intent)) continue;
      for (const dir of this.dropTeamRecords(spec.name, spec.channel, rosterDir)) result.notes.push(`${dir}: archived the inactive team ${spec.name}`);
    }
    const states = this.syncStates();
    for (const [dir, state] of Object.entries(states)) {
      if (!state.intent || this.isRelocatedRoot(dir)) continue;
      const remaining = state.intent.affectedGroups.filter((group) => probeGroup(group.pid) !== "gone");
      if (remaining.length) continue;
      const pendingSpec = state.pendingSpec;
      if (pendingSpec || state.intent.phase === "committing") {
        try { validateRoster?.(dir, pendingSpec ?? state.spec); }
        catch (error) {
          result.skipped.push(`${dir}: ${String((error as Error).message)}`);
          continue;
        }
      }
      if (state.intent.phase === "committing") {
        const target = pendingSpec ?? state.spec;
        try {
          this.commitRosterWriteScopes(dir, target);
          const latest = this.syncStates();
          const current = latest[dir]!;
          const desired = new Set(this.desiredMembers(current, dir));
          const wanted = target.members.filter((member) => desired.has(member.name));
          if (wanted.length) this.startTeam(dir, { ...target, members: wanted }, false, target.members);
          this.save();
          current.intent = undefined;
          current.pendingSpec = undefined;
          latest[dir] = current;
          this.writeSyncStates(latest);
        } catch (error) {
          result.skipped.push(`${dir}: commit recovery failed: ${(error as Error).message}`);
        }
      } else if (pendingSpec) {
        const outcome = await this.syncTeam(dir, pendingSpec, () => validateRoster?.(dir, pendingSpec)).catch(() => undefined);
        if (!outcome || outcome.pending.length) result.skipped.push(`${dir}: team reconciliation still stopping`);
      } else {
        // v4-32: a recovered safety stop stays held until a committed sync (it was never a person's stop).
        state.held = [...new Set([...(state.held ?? []), ...state.intent.affectedGroups.map((group) => group.member)])];
        state.intent = undefined;
        state.pendingSpec = undefined;
        const latest = this.syncStates();
        latest[dir] = state;
        this.writeSyncStates(latest);
      }
    }
    if (Object.keys(states).length) this.writeSyncStates(this.syncStates());
    if (this.relocationState.pending) {
      const pending = this.relocationState.pending;
      const live = pending.affectedGroups.filter((group) => probeGroup(group.pid) !== "gone");
      if (live.length) {
        for (const group of live) result.skipped.push(`${pending.fromPath}#${group.member}: relocation stop pending`);
      } else {
        try {
          this.finishRelocationScopes(pending);
          pending.phase = "committing";
          this.saveRelocationState();
        } catch (error) {
          result.skipped.push(`${pending.fromPath}: relocation recovery failed: ${(error as Error).message}`);
        }
      }
    }
    if (existsSync(this.file)) {
      try {
        const savedStates = this.syncStates();
        const fenced = new Set(Object.values(savedStates).filter((state) => state.intent).map((state) => state.rosterDir));
        for (const spec of JSON.parse(readFileSync(this.file, "utf8")) as BaristaSpec[]) {
          if (spec.team && (skipRemoved?.(spec.team.spec) || fenced.has(spec.team.rosterDir))) continue;
          // v4-31: a synced roster is restored from team-sync.json below, whatever this file says (#298).
          if (spec.team && savedStates[spec.team.rosterDir]) continue;
          if (spec.team && this.isRelocatedRoot(resolve(spec.team.rosterDir))) continue;
          try {
            this.start(spec, false);
          } catch (error) {
            // e.g. directory no longer exists; v4-24: said in the daemon log instead of dropped.
            result.skipped.push(`${spec.team?.rosterDir ?? spec.dir}: ${String((error as Error).message)}`);
          }
        }
      } catch {
        // corrupt file: ignore
      }
    }
    // v4-31 (#298): the running team is the last sync. Restore every synced roster's wanted members
    // from team-sync.json; a file that differs is logged, not a reason to drop the team.
    const synced = this.syncStates();
    for (const [dir, state] of Object.entries(synced)) {
      // An intent still set here did not finish (live groups, failed check): leave the roster fenced.
      // A finished one was cleared above; starting its members again is a no-op for running ones.
      if (state.intent || this.isRelocatedRoot(dir) || skipRemoved?.(state.spec)) continue;
      const desired = new Set(this.desiredMembers(state, dir));
      const wanted = state.spec.members.filter((member) => desired.has(member.name));
      if (!wanted.length) continue;
      if (!existsSync(dir)) {
        result.skipped.push(`${dir}: team directory no longer exists`);
        continue;
      }
      try {
        const note = validateRestore?.(dir, state.spec);
        if (note) result.notes.push(note);
      } catch (error) {
        result.skipped.push(`${dir}: ${String((error as Error).message)}`);
        continue;
      }
      try {
        this.commitRosterWriteScopes(dir, state.spec);
      } catch (error) {
        result.skipped.push(`${dir}: ${String((error as Error).message)}`);
        continue;
      }
      // One by one (review r57): a member that cannot start does not keep the others down.
      for (const member of wanted) {
        try { this.startTeam(dir, { ...state.spec, members: [member] }, false, state.spec.members); }
        catch (error) { result.skipped.push(`${dir}#${member.name}: ${String((error as Error).message)}`); }
      }
    }
    return result;
  }

  /** v4-31/v4-32: this Host's synced rosters, for drift reports and discovery. */
  syncedRosters(): Array<{ rosterDir: string; spec: TeamSpec; desired: string[]; stopped: string[]; held: string[]; terminal: string[]; run: Record<string, MemberRunState> }> {
    let states: Record<string, TeamSyncState>;
    try { states = this.syncStates(); } catch { return []; }
    return Object.entries(states)
      .filter(([dir]) => !this.isRelocatedRoot(dir))
      .map(([dir, state]) => ({
        rosterDir: dir, spec: state.spec,
        desired: this.desiredMembers(state, dir),
        stopped: (state.stopped ?? []).filter((name) => state.spec.members.some((m) => m.name === name)),
        held: (state.held ?? []).filter((name) => state.spec.members.some((m) => m.name === name)),
        terminal: this.terminalHeld(dir),
        run: Object.fromEntries(state.spec.members.filter((member) => member.mode !== "tui").map((member) => {
          const name = member.name;
          const worker = this.workers.find((entry) => entry.rosterDir === dir && entry.member === name);
          const run: MemberRunState = this.terminalHolds.get(dir)?.has(name) ? "terminal"
            : state.stopped?.includes(name) ? "stopped"
            : state.held?.includes(name) ? "held"
            : worker?.failed ? "failed" : worker?.child?.pid ? "running" : "starting";
          return [name, run];
        })),
      }));
  }

  /** v4-31: the synced spec of one roster directory (realpath), if any. */
  syncedSpec(rosterDir: string): TeamSpec | undefined {
    try { return this.syncStates()[canonicalPathOrMissing(resolve(rosterDir))]?.spec; } catch { return undefined; }
  }

  /** Retire confirmed removed records while preserving their old state for diagnosis. */
  dropTeamRecords(team: string, channel?: string, onlyDir?: string): string[] {
    const states = this.syncStates();
    const dropped = Object.entries(states).filter(([dir, state]) => (!onlyDir || dir === onlyDir) && state.spec.name === team &&
      (channel === undefined || state.spec.channel === channel) && !this.workers.some((worker) => worker.rosterDir === dir) && !this.hasRetiringTeamGroup(dir));
    if (!dropped.length) return [];
    const archive = join(this.home, "team-sync.dropped.json");
    const previous = existsSync(archive) ? JSON.parse(readFileSync(archive, "utf8")) : [];
    writeAtomic(archive, JSON.stringify([...previous, ...dropped.map(([, state]) => ({ at: Date.now(), state }))], null, 2), true);
    const directories = new Set(dropped.map(([dir]) => dir));
    if (existsSync(this.file)) {
      const saved = JSON.parse(readFileSync(this.file, "utf8")) as BaristaSpec[];
      const remaining = saved.filter((spec) => !spec.team || !directories.has(canonicalPathOrMissing(spec.team.rosterDir)));
      if (remaining.length !== saved.length) writeAtomic(this.file, JSON.stringify(remaining, null, 2), true);
    }
    for (const dir of directories) delete states[dir];
    this.writeSyncStates(states);
    return [...directories];
  }

  private readonly retiringTeamGroups = new Map<number, { dir: string; member: string }>();

  hasRetiringTeamGroup(rosterDir: string, member?: string): boolean {
    let pending = false;
    for (const [pid, group] of this.retiringTeamGroups) {
      if (probeGroup(pid) === "gone") this.retiringTeamGroups.delete(pid);
      else if (group.dir === rosterDir && (!member || group.member === member)) pending = true;
    }
    return pending;
  }

  async retireTeamWorkers(rosterDir: string, member?: string): Promise<{ stopped: number; pending: boolean }> {
    const dir = canonicalPathOrMissing(rosterDir);
    const stopped = this.killTeam(dir, member);
    const groups = [...this.retiringTeamGroups].filter(([, group]) => group.dir === dir && (!member || group.member === member));
    await Promise.all(groups.map(([pid]) => waitGone(pid, this.graceMs + 500)));
    return { stopped, pending: this.hasRetiringTeamGroup(dir, member) };
  }

  restoreTeamMember(rosterDir: string, name: string): void {
    const dir = canonicalPathOrMissing(rosterDir);
    const state = this.syncStates()[dir];
    if (!state || state.intent || this.relocationFenceBlocks(dir) || !this.desiredMembers(state, dir).includes(name)) return;
    const member = state.spec.members.find((entry) => entry.name === name)!;
    if (this.hasRetiringTeamGroup(dir, name)) throw new Error(`${name}'s previous worker is still stopping`);
    this.startTeam(dir, { ...state.spec, members: [member] }, false, state.spec.members);
  }

  private readonly retiringWriters = new Map<number, RuntimeEntry & { writeScope: WriteScope }>();

  private retainWriter(w: Worker, pid: number): void {
    if (!w.writeScope || probeGroup(pid) === "gone") return;
    this.retiringWriters.set(pid, { dir: w.spec.dir, slot: w.slot, pid, startedAt: w.startedAt, writeScope: w.writeScope });
  }

  private reservedWriter(scope: WriteScope): WriteScope | undefined {
    for (const [pgid, retiring] of this.retiringWriters) {
      if (probeGroup(pgid) === "gone") this.retiringWriters.delete(pgid);
      else if (writeScopesOverlap(scope, retiring.writeScope)) return retiring.writeScope;
    }
  }

  /** Migrate all saved authoritative local rosters before restoring or admitting workers. */
  bootstrapRosterWriteScopes(rosters: Array<{ directory: string; team: TeamSpec }>): void {
    if (existsSync(this.rosterWriteFile)) return;
    let scopes: RosterWriteScope[] = [];
    for (const { directory, team } of rosters) {
      // v4-24 (review r50): one roster that cannot be reserved (a default writer meeting another
      // roster's scope) must not disable the supervisor for every roster.
      try { scopes = this.prepareRosterWriteScopes(directory, team, scopes); }
      catch (error) { this.log(`roster ${directory}: write scopes not reserved: ${(error as Error).message}`); }
    }
    writeAtomic(this.rosterWriteFile, JSON.stringify(scopes, null, 2), true);
    this.rosterWriteScopes = scopes;
  }

  /** Keep all configured managed write scopes, including members omitted from a partial start. */
  commitRosterWriteScopes(rosterDir: string, team: TeamSpec): void {
    const next = this.prepareRosterWriteScopes(rosterDir, team, this.rosterWriteScopes);
    writeAtomic(this.rosterWriteFile, JSON.stringify(next, null, 2), true);
    this.rosterWriteScopes = next;
  }

  private prepareRosterWriteScopes(rosterDir: string, team: TeamSpec, current: RosterWriteScope[], stopping?: ReadonlySet<string>): RosterWriteScope[] {
    const root = realpathSync(rosterDir);
    const otherRosters = current.filter((entry) => entry.rosterDir !== root || entry.tui?.stale);
    const scopes: RosterWriteScope[] = [];
    const retainedTerminals = new Set<string>();
    const frontDoor = team.members.find((member) => member.duty?.trim().toLowerCase() === "orchestrator")?.name;
    const allowedTuiNesting = (a: RosterWriteScope, b: RosterWriteScope): boolean => {
      if (!a.tui || !b.tui) return false;
      const [front, child] = a.member === frontDoor ? [a, b] : [b, a];
      return front.member === frontDoor && front.scope.path === root &&
        child.scope.ancestors.slice(1).includes(front.scope.ancestors[0]!);
    };
    for (const member of team.members) {
      if (member.mode !== "tui" && effectiveMemberAccess(member, team.members) !== "write") continue;
      const scope = captureWriteScope(validateMemberPath(this.home, root, member.name, member.dir).realPath);
      const prior = member.mode === "tui" ? current.find((entry) => entry.rosterDir === root && entry.member === member.name &&
        entry.tui && !entry.tui.stale && entry.scope.path === scope.path && entry.scope.ancestors[0] === scope.ancestors[0])?.tui : undefined;
      const tui = member.mode === "tui" ? prior ?? { reservationId: randomUUID(), stale: false } : undefined;
      const candidate = { rosterDir: root, member: member.name, scope, ...(tui ? { tui } : {}) };
      const conflict = otherRosters.find((entry) => writeScopesOverlap(entry.scope, scope) &&
        !(prior && entry.rosterDir === root && entry.tui?.stale)) ??
        scopes.find((entry) => writeScopesOverlap(entry.scope, scope) && !allowedTuiNesting(entry, candidate));
      if (conflict) throw new Error(`${member.name} would overlap a ${conflict.tui ? "terminal directory" : "write scope"} reserved by ${conflict.member} in ${conflict.scope.path}${overlapFix(member, team.name)}`);
      const retiring = this.reservedWriter(scope);
      if (retiring) throw new Error(`${member.name} would overlap a write-enabled worker still stopping in ${retiring.path}`);
      const active = this.workers.find((worker) => !(worker.rosterDir === root && (worker.member === member.name || stopping?.has(worker.member!))) &&
        worker.writeScope && writeScopesOverlap(worker.writeScope, scope));
      if (active) throw new Error(`${member.name} would overlap an existing write-enabled worker in ${active.writeScope!.path}${overlapFix(member)}`);
      if (prior) retainedTerminals.add(prior.reservationId);
      scopes.push(candidate);
    }
    const stale = current.flatMap((entry) => {
      if (entry.rosterDir !== root || !entry.tui || entry.tui.stale) return [];
      if (scopes.some((scope) => scope.tui?.reservationId === entry.tui!.reservationId)) return [];
      return [{ ...entry, tui: { ...entry.tui, stale: true } }];
    });
    // Removing a terminal preserves its reservation. An unchanged TUI scope can
    // keep an overlap that was already committed, so the removal itself can succeed.
    for (const entry of stale) {
      const conflict = scopes.find((scope) => !(scope.tui && retainedTerminals.has(scope.tui.reservationId)) &&
        writeScopesOverlap(scope.scope, entry.scope));
      if (conflict) throw new Error(`${conflict.member} overlaps a terminal reserved by ${entry.member} in ${entry.scope.path}`);
    }
    return [...otherRosters, ...scopes, ...stale];
  }

  staleTuiReservations(): Array<{ reservationId: string; rosterDir: string; member: string; path: string }> {
    return this.rosterWriteScopes.flatMap(({ rosterDir, member, scope, tui }) =>
      tui?.stale ? [{ reservationId: tui.reservationId, rosterDir, member, path: scope.path }] : []);
  }

  markRosterTuiReservationsStale(rosterDir: string): string[] {
    const root = canonicalPathOrMissing(rosterDir);
    const reservations: string[] = [];
    const next = this.rosterWriteScopes.map((entry) => {
      if (entry.rosterDir !== root || !entry.tui || entry.tui.stale) return entry;
      reservations.push(entry.tui.reservationId);
      return { ...entry, tui: { ...entry.tui, stale: true } };
    });
    if (reservations.length) {
      writeAtomic(this.rosterWriteFile, JSON.stringify(next, null, 2), true);
      this.rosterWriteScopes = next;
    }
    return reservations;
  }

  releaseTuiReservation(reservationId: string): boolean {
    const next = this.rosterWriteScopes.filter((entry) => !(entry.tui?.stale && entry.tui.reservationId === reservationId));
    if (next.length === this.rosterWriteScopes.length) return false;
    writeAtomic(this.rosterWriteFile, JSON.stringify(next, null, 2), true);
    this.rosterWriteScopes = next;
    return true;
  }

  start(spec: BaristaSpec, persist = true): WorkerInfo[] {
    const dir = resolve(spec.dir);
    if (spec.team) return this.startTeam(dir, spec.team.spec, persist, spec.team.roster);
    const existing = this.workers.filter((w) => w.spec.dir === dir && !w.rosterDir);
    // A Barista that gave up (#82) is replaced by a new start; a live one is not.
    if (existing.length && !existing.every((w) => w.failed)) throw new Error(`barista already running in ${dir}`);
    const writeScope = !spec.tui && spec.access === "workspace-write" ? captureWriteScope(realpathSync(dir)) : undefined;
    const configured = writeScope && this.rosterWriteScopes.find((entry) => writeScopesOverlap(writeScope, entry.scope));
    if (configured) throw new Error(`${dir} overlaps a write scope reserved by ${configured.member} in ${configured.scope.path}`);
    const retiring = writeScope && this.reservedWriter(writeScope);
    if (retiring) throw new Error(`${dir} would overlap a write-enabled worker still stopping in ${retiring.path}`);
    const active = writeScope ? this.workers.find((worker) => !existing.includes(worker) && worker.writeScope && writeScopesOverlap(writeScope, worker.writeScope)) : undefined;
    if (active) throw new Error(`${dir} would overlap an existing write-enabled worker in ${active.writeScope!.path}`);
    const { cafe } = loadIdentity(writeScope?.path ?? dir);
    if (existing.length) this.workers = this.workers.filter((w) => w.spec.dir !== dir || w.rosterDir);
    const name = dir.split(/[\\/]/).filter(Boolean).pop() ?? "barista";
    // The leaf name alone collided for /a/work and /b/work (#102): keep it for readability and add a
    // short hash of the full path so two workers never interleave in one log.
    const tag = createHash("sha256").update(dir).digest("hex").slice(0, 8);
    const warning = cafe.concurrency > 1
      ? `configured concurrency ${cafe.concurrency}; Cafe sessions are serial, so only one worker is running`
      : undefined;
    if (warning) this.log(warning);
    // One process owns one Cafe identity and one serial session. Distinct workers need distinct identities and directories.
    for (let slot = 1; slot <= 1; slot++) {
      const w: Worker = { spec: { ...spec, dir }, writeScope, slot, ...(warning ? { warning } : {}), restarts: 0, stopping: false, quickFailures: 0, failed: false, tail: [], logPath: join(this.logDir, `barista-${name}-${tag}-${slot}.log`) };
      this.workers.push(w);
      this.launch(w);
    }
    if (persist) this.save();
    return this.list().filter((w) => w.dir === dir && !w.member);
  }

  private syncStates(): Record<string, TeamSyncState> {
    if (!existsSync(this.teamSyncFile)) return {};
    const states = JSON.parse(readFileSync(this.teamSyncFile, "utf8")) as Record<string, TeamSyncState>;
    if (!states || typeof states !== "object" || Array.isArray(states)) throw new Error(`invalid team sync state in ${this.teamSyncFile}`);
    for (const [dir, state] of Object.entries(states)) states[dir] = this.migrateSyncState(state);
    return states;
  }

  /**
   * v4-32 (#311): an old state says only `wanted`, written by eight different paths. Nothing that is
   * stopped today may start after the upgrade: an unstarted or stopped member becomes `stopped`, a
   * member a safety stop held becomes `held` (a committed sync releases it). Deterministic, so a read
   * never rewrites the file; the next write stores version 2.
   */
  private migrateSyncState(state: TeamSyncState): TeamSyncState {
    if (state.version === 2) return state;
    const stopped = new Set(state.stopped ?? []);
    const held = new Set(state.held ?? []);
    // An interrupted legacy sync did not opt new members into automatic starts.
    const membersToMigrate = [...(state.spec?.members ?? []), ...(state.pendingSpec?.members ?? [])];
    for (const member of membersToMigrate) {
      if (member.mode === "tui") continue;
      const rec = state.members?.[member.name] as { launchHash: string; wanted?: boolean; restartWanted?: boolean } | undefined;
      if (rec?.restartWanted) held.add(member.name);
      else if (!rec || rec.wanted !== true) stopped.add(member.name);
    }
    const members: Record<string, { launchHash: string }> = {};
    for (const [name, rec] of Object.entries(state.members ?? {})) members[name] = { launchHash: rec.launchHash };
    return { ...state, version: 2, members, ...(stopped.size ? { stopped: [...stopped] } : {}), ...(held.size ? { held: [...held] } : {}) };
  }

  /**
   * v4-32: who runs in a roster. Derived, never stored: headless members of the synced spec, minus the
   * members a person stopped, the members a safety stop holds, and the members a terminal holds (2.6).
   */
  desiredMembers(state: Pick<TeamSyncState, "spec" | "stopped" | "held">, rosterDir?: string): string[] {
    const stopped = new Set(state.stopped ?? []);
    const held = new Set(state.held ?? []);
    const terminal = rosterDir ? this.terminalHolds.get(canonicalPathOrMissing(rosterDir)) : undefined;
    return state.spec.members
      .filter((m) => m.mode !== "tui" && !stopped.has(m.name) && !held.has(m.name) && !terminal?.has(m.name))
      .map((m) => m.name);
  }

  /** v4-32 (2.6): a terminal took this member over; nothing starts its worker until it closes. */
  private readonly terminalHolds = new Map<string, Set<string>>();
  holdByTerminal(rosterDir: string, member: string): void {
    const dir = canonicalPathOrMissing(rosterDir);
    const set = this.terminalHolds.get(dir) ?? new Set<string>();
    set.add(member);
    this.terminalHolds.set(dir, set);
  }
  releaseTerminalHold(rosterDir: string, member: string): void {
    const dir = canonicalPathOrMissing(rosterDir);
    const set = this.terminalHolds.get(dir);
    if (!set) return;
    set.delete(member);
    if (!set.size) this.terminalHolds.delete(dir);
  }
  terminalHeld(rosterDir: string): string[] {
    return [...(this.terminalHolds.get(canonicalPathOrMissing(rosterDir)) ?? [])];
  }

  private writeSyncStates(states: Record<string, TeamSyncState>): void {
    writeAtomic(this.teamSyncFile, JSON.stringify(states, null, 2), true);
  }

  private registrationChanged(before: TeamSpec, old: TeamMember, after: TeamSpec, next: TeamMember): boolean {
    const fields = (team: TeamSpec, member: TeamMember) => ({
      team: team.name, channel: team.channel, description: member.description, duty: member.duty,
      tags: member.tags, scope: member.scope, observer: !!member.observer, channels: member.channels ?? [team.channel],
    });
    return !sameJson(fields(before, old), fields(after, next));
  }

  private launchHash(team: TeamSpec, member: TeamMember, canonicalDir: string): string {
    const identity = statSync(canonicalDir, { bigint: true });
    return createHash("sha256").update(JSON.stringify({
      agent: member.agent ?? team.agent ?? "pi",
      bin: member.bin,
      model: (member as TeamMember & { model?: string }).model,
      mode: member.mode,
      dir: canonicalDir,
      dev: String(identity.dev),
      ino: String(identity.ino),
      // v4-24: the declared access, so a changed default alone is not an edited roster (see syncTeam).
      access: declaredMemberAccess(member),
      environment: (member as TeamMember & { environment?: Record<string, string> }).environment,
    })).digest("hex");
  }

  /**
   * v4-32: a person's `team start` records what they chose. `selected` are the names they started
   * (all headless members when the command named none); they leave `stopped`. On a roster with no sync
   * record, the whole file becomes the spec and the members left out are recorded as stopped, so a
   * start of one member does not hand the person the rest.
   */
  private persistExplicitStarts(rosterDir: string, team: TeamSpec, fullRoster: TeamSpec["members"] | undefined, selected: Set<string>): void {
    const states = this.syncStates();
    const prior = states[rosterDir];
    const merged = new Map((prior?.spec.members ?? []).map((member) => [member.name, member]));
    if (fullRoster && !prior) {
      merged.clear();
      for (const member of fullRoster) merged.set(member.name, member);
    }
    for (const member of team.members) merged.set(member.name, member);
    const members = { ...(prior?.members ?? {}) };
    for (const member of team.members) {
      const launchHash = this.launchHash(team, member, validateMemberPath(this.home, rosterDir, member.name, member.dir).realPath);
      members[member.name] = { launchHash };
    }
    const spec = { ...prior?.spec, ...team, members: [...merged.values()] } as TeamSpec;
    const stopped = new Set((prior?.stopped ?? []).filter((name) => !selected.has(name)));
    if (!prior && fullRoster) for (const member of fullRoster) if (member.mode !== "tui" && !selected.has(member.name)) stopped.add(member.name);
    const committedHash = createHash("sha256").update(JSON.stringify(spec)).digest("hex");
    states[rosterDir] = {
      version: 2,
      rosterRootId: prior?.rosterRootId ?? createHash("sha256").update(rosterDir).digest("hex"), rosterDir, committedHash, spec, members,
      ...(prior?.held?.length ? { held: prior.held } : {}),
      ...(stopped.size ? { stopped: [...stopped] } : {}),
    };
    this.writeSyncStates(states);
  }

  /**
   * One worker per headless roster member (v4-11). Idempotent per `(rosterDir, member)`: an existing
   * live worker or a worker in restart backoff is left alone, so `team start` can fill gaps.
   * TUI members are never started here (the person owns that terminal).
   */
  startTeam(rosterDir: string, team: TeamSpec, persist = true, fullRoster?: TeamSpec["members"]): WorkerInfo[] {
    team = TeamLaunchSpec.parse(team);
    // v4-24: a subset start (one member, a restore) still judges defaults against the whole roster.
    // A person's start passes the roster it read (the API passes the whole file). A restore of a saved
    // spec without its roster cannot see a shared directory: a default then stays read-only (fail
    // closed, review r50); an explicit access is still honored.
    const roster = fullRoster ?? this.syncStates()[realpathSync(resolve(rosterDir))]?.spec.members ?? (persist ? team.members : undefined);
    const accessOf = (member: TeamSpec["members"][number]) => roster ? effectiveMemberAccess(member, roster) : declaredMemberAccess(member);
    const dir = realpathSync(resolve(rosterDir));
    if (this.isRelocatedRoot(dir) || this.relocationState.pending?.toPath === dir) {
      throw new Error(`team directory ${dir} is fenced by a roster relocation`);
    }
    const syncState = this.syncStates()[dir];
    if (persist && syncState?.intent) throw new Error(`team ${dir} has a pending reconciliation; retry cafe team sync before starting members`);
    const selected = new Set(team.members.map((member) => member.name));
    const held = syncState?.held?.filter((name) => selected.has(name)) ?? [];
    if (persist && held.length) throw new Error(`${held.join(", ")} held after a safety stop; run cafe team sync --dir ${dir} first`);
    const terminal = this.terminalHolds.get(dir);
    if (terminal) team = { ...team, members: team.members.filter((member) => !terminal.has(member.name)) };
    const rosterTag = createHash("sha256").update(dir).digest("hex").slice(0, 8);
    for (const member of team.members) {
      if (member.mode !== "tui" && this.hasRetiringTeamGroup(dir, member.name)) throw new Error(`${member.name} has a worker still stopping`);
    }
    const validatedPaths = new Map(team.members.map((member) => [member.name, validateMemberPath(this.home, dir, member.name, member.dir).realPath]));
    for (const member of team.members) {
      const running = this.workers.find((worker) => worker.rosterDir === dir && worker.member === member.name && !worker.failed);
      if (!running) continue;
      const previousTeam = running.spec.team?.spec;
      const previousMember = previousTeam?.members.find((entry) => entry.name === member.name);
      if (previousTeam && previousMember && (this.launchHash(previousTeam, previousMember, running.cwd ?? dir) !== this.launchHash(team, member, validatedPaths.get(member.name)!) || this.registrationChanged(previousTeam, previousMember, team, member))) {
        throw new Error(`${member.name}'s launch settings changed while its worker is running; run cafe team sync`);
      }
      // v4-24: same hash, different access (a default changed): the worker must be restarted by sync.
      if (member.mode !== "tui" && running.spec.access !== (accessOf(member) === "write" ? "workspace-write" : "read-only")) {
        throw new Error(`${member.name}'s access changed while its worker is running (${accessOf(member) === "write" ? "it can now run commands and change files" : "it is now read-only"}); run cafe team sync`);
      }
    }
    const writes = team.members.filter((member) => accessOf(member) === "write");
    const writeScopes = new Map(writes.map((member) => [member.name, captureWriteScope(validatedPaths.get(member.name)!)]));
    for (const [index, member] of writes.entries()) {
      const target = writeScopes.get(member.name)!;
      const committed = this.rosterWriteScopes.find((entry) => entry.rosterDir === dir && entry.member === member.name);
      if (committed && (committed.scope.path !== target.path || committed.scope.ancestors[0] !== target.ancestors[0])) {
        throw new Error(`${member.name}'s write directory changed since the roster was committed. Run cafe team sync.`);
      }
      const reserved = this.rosterWriteScopes.find((entry) => !(entry.rosterDir === dir && entry.member === member.name) && writeScopesOverlap(target, entry.scope));
      if (reserved) throw new Error(`${member.name} would overlap a write scope reserved by ${reserved.member} in ${reserved.scope.path}${overlapFix(member)}`);
      const conflict = writes.slice(0, index).find((other) => writeScopesOverlap(target, writeScopes.get(other.name)!));
      if (conflict) throw new Error(`${member.name} and ${conflict.name} would write to overlapping directories${overlapFix(member)}`);
      const retiring = this.reservedWriter(target);
      if (retiring) throw new Error(`${member.name} would overlap a write-enabled worker still stopping in ${retiring.path}`);
      const active = this.workers.find((other) => !(other.rosterDir === dir && other.member === member.name) &&
        other.writeScope && writeScopesOverlap(target, other.writeScope));
      if (active) throw new Error(`${member.name} would overlap an existing write-enabled worker in ${active.writeScope!.path}`);
    }
    // v4-32: only a person's start (`persist`) changes the stopped list; a restore or sync start does not.
    if (persist) this.persistExplicitStarts(dir, team, fullRoster, selected);
    // Each worker keeps only its own member definition; save() unions them per roster. A partial
    // `team start` must never overwrite the set that a later restart restores (v4-11 review).
    for (const w of this.workers) {
      if (w.rosterDir !== dir) continue;
      const own = team.members.find((m) => m.name === w.member) ?? w.spec.team?.spec.members.find((m) => m.name === w.member);
      w.spec = { ...w.spec, team: { rosterDir: dir, spec: { ...team, members: own ? [own] : [] }, ...(roster ? { roster } : {}) } };
    }
    for (const member of team.members) {
      if (member.mode === "tui") continue;
      const already = this.workers.find((w) => w.rosterDir === dir && w.member === member.name && !w.failed);
      if (already) continue;
      this.workers = this.workers.filter((w) => !(w.rosterDir === dir && w.member === member.name));
      const memberDir = validatedPaths.get(member.name)!;
      const runner = member.agent ?? team.agent ?? "pi";
      const native = runner === "codex" || runner === "claude";
      const flavor = member.bin ?? runner;
      const base: BaristaSpec = {
        dir,
        team: { rosterDir: dir, spec: { ...team, members: [member] }, ...(roster ? { roster } : {}) },
        ...(native ? { agent: runner } : flavor === "omp" ? { bin: "omp" } : {}),
        access: accessOf(member) === "write" ? "workspace-write" : "read-only",
      };
      const w: Worker = {
        spec: base,
        slot: 1,
        member: member.name,
        cwd: memberDir,
        writeScope: writeScopes.get(member.name),
        rosterDir: dir,
        restarts: 0,
        stopping: false,
        quickFailures: 0,
        failed: false,
        tail: [],
        logPath: join(this.logDir, `barista-${member.name}-${createHash("sha256").update(memberDir).digest("hex").slice(0, 8)}-${rosterTag.slice(0, 4)}-1.log`),
      };
      this.workers.push(w);
      this.launch(w);
    }
    if (persist) this.save();
    return this.list().filter((w) => w.rosterDir === dir);
  }

  private readonly rosterOperations = new Map<string, Promise<void>>();

  async withRosterOperation<T>(rosterDir: string, operation: () => T | Promise<T>): Promise<T> {
    const dir = canonicalPathOrMissing(rosterDir);
    const previous = this.rosterOperations.get(dir);
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    this.rosterOperations.set(dir, pending);
    try {
      await previous;
      return await operation();
    } finally {
      release();
      if (this.rosterOperations.get(dir) === pending) this.rosterOperations.delete(dir);
    }
  }

  private teamSyncChanges(dir: string, spec: TeamSpec, prior: TeamSyncState | undefined, paths: ReadonlyMap<string, string>) {
    const desired = this.desiredMembers({ spec, stopped: prior?.stopped }, dir);
    const desiredSet = new Set(desired);
    const workers = this.workers.filter((worker) => worker.rosterDir === dir);
    const stopped: string[] = [];
    const restarted: string[] = [];
    for (const worker of workers) {
      const name = worker.member!;
      const next = spec.members.find((entry) => entry.name === name);
      if (!next || !desiredSet.has(name)) {
        stopped.push(name);
        continue;
      }
      const old = worker.spec.team?.spec;
      const oldMember = old?.members.find((entry) => entry.name === name);
      const previousHash = prior?.members[name]?.launchHash ?? (old && oldMember ? this.launchHash(old, oldMember, worker.cwd ?? dir) : undefined);
      if (previousHash !== this.launchHash(spec, next, paths.get(name)!) ||
        (old && oldMember && this.registrationChanged(old, oldMember, spec, next)) ||
        worker.spec.access !== (effectiveMemberAccess(next, spec.members) === "write" ? "workspace-write" : "read-only")) restarted.push(name);
    }
    return {
      stopped, restarted, started: desired.filter((name) => !workers.some((worker) => worker.member === name)),
      desired, staysStopped: spec.members.filter((member) => member.mode !== "tui" && prior?.stopped?.includes(member.name)).map((member) => member.name),
    };
  }

  planTeamSync(rosterDir: string, requested: TeamSpec) {
    const spec = TeamLaunchSpec.parse(requested);
    const dir = realpathSync(rosterDir);
    if (this.relocationFenceBlocks(dir)) throw new Error(`team directory ${dir} is fenced by a roster relocation`);
    const paths = new Map(spec.members.map((member) => [member.name, validateMemberPath(this.home, dir, member.name, member.dir).realPath]));
    const plan = this.teamSyncChanges(dir, spec, this.syncStates()[dir], paths);
    this.prepareRosterWriteScopes(dir, spec, this.rosterWriteScopes, new Set([...plan.stopped, ...plan.restarted]));
    return plan;
  }

  async syncTeam(rosterDir: string, requested: TeamSpec, validateCommit?: () => void): Promise<TeamSyncResult> {
    const team = TeamLaunchSpec.parse(requested);
    const dir = realpathSync(resolve(rosterDir));
    if (this.isRelocatedRoot(dir) || this.relocationState.pending?.toPath === dir) {
      throw new Error(`team directory ${dir} is fenced by a roster relocation`);
    }
    const states = this.syncStates();
    const prior = states[dir];
    const oldMembers = new Map((prior?.spec.members ?? []).map((member) => [member.name, member]));
    const desired = new Map(team.members.map((member) => [member.name, member]));
    const revoked = new Set<string>();
    if (prior?.intent) {
      const pending: string[] = [];
      await Promise.all(prior.intent.affectedGroups.map(async (group) => {
        if (!(await waitGone(group.pid, this.graceMs + 500))) pending.push(group.member);
      }));
      if (pending.length) return { committedHash: prior.committedHash, restarted: [], stopped: [], started: [], pending };
    }
    for (const worker of this.workers.filter((entry) => entry.rosterDir === dir)) {
      const name = worker.member!;
      const next = desired.get(name);
      const oldMember = oldMembers.get(name) ?? worker.spec.team?.spec.members.find((member) => member.name === name);
      if (!next) revoked.add(name);
      else if (worker.writeScope && effectiveMemberAccess(next, team.members) !== "write") revoked.add(name);
      try {
        if (!oldMember) throw new Error("missing committed member");
        const oldPath = validateMemberPath(this.home, dir, name, oldMember.dir);
        if (oldPath.realPath !== worker.cwd || (prior?.members[name]?.launchHash && prior.members[name]!.launchHash !== this.launchHash(prior.spec, oldMember, oldPath.realPath))) {
          revoked.add(name);
        }
      } catch { revoked.add(name); }
      if (next) {
        try { validateMemberPath(this.home, dir, next.name, next.dir); }
        catch { revoked.add(name); }
      }
    }

    const stopMembers = async (names: Set<string>, targetSpec: TeamSpec, phase: TeamSyncIntent["phase"]): Promise<string[]> => {
      const selected = this.workers.filter((worker) => worker.rosterDir === dir && names.has(worker.member!));
      const affectedGroups = selected.flatMap((worker) => worker.child?.pid ? [{
        member: worker.member!, pid: worker.child.pid, startedAt: worker.startedAt, scope: worker.writeScope,
      }] : []);
      const oldHash = prior?.committedHash ?? createHash("sha256").update(JSON.stringify(prior?.spec ?? { members: [] })).digest("hex");
      const targetHash = createHash("sha256").update(JSON.stringify(targetSpec)).digest("hex");
      const latestStates = this.syncStates();
      const state: TeamSyncState = latestStates[dir] ?? prior ?? {
        version: 2, rosterRootId: createHash("sha256").update(dir).digest("hex"), rosterDir: dir, committedHash: oldHash,
        spec: { members: [] }, members: {},
      };
      // v4-32 (2.2/2.4): a safety revocation is held — durable even if the preflight below fails — and is
      // released only by a committed sync. An ordinary (settings-changed) stop leaves no trace.
      const held = new Set(state.held ?? []);
      for (const name of names) if (revoked.has(name)) held.add(name);
      latestStates[dir] = { ...state, ...(held.size ? { held: [...held] } : {}), intent: {
        rosterRootId: state.rosterRootId, fromPath: dir, committedHash: oldHash, targetHash,
        phase, affectedGroups, staleTuiReservationIds: [],
      }, pendingSpec: targetSpec };
      this.writeSyncStates(latestStates);
      for (const worker of selected) this.onTeamMemberStopping?.(dir, worker.member!);
      for (const worker of selected) this.kill(worker);
      this.workers = this.workers.filter((worker) => !selected.includes(worker));
      this.save();
      this.saveRuntime();
      const pending: string[] = [];
      await Promise.all(affectedGroups.map(async (group) => {
        if (!(await waitGone(group.pid, this.graceMs + 500))) pending.push(group.member);
      }));
      return pending;
    };

    const safetyStopped: string[] = [];
    if (revoked.size) {
      const pending = await stopMembers(revoked, team, "stopping");
      safetyStopped.push(...revoked);
      if (pending.length) {
        const current = this.syncStates();
        const state = current[dir]!;
        state.intent!.phase = "stop-pending";
        current[dir] = state;
        this.writeSyncStates(current);
        return { committedHash: prior?.committedHash ?? "", restarted: [], stopped: safetyStopped, started: [], pending };
      }
    }

    // Validate the complete target before ordinary stop/restart work. Safety revocations above are
    // intentionally already durable if an unrelated member fails this preflight.
    let resolved: Map<string, string>;
    try {
      resolved = new Map(team.members.map((member) => [member.name, validateMemberPath(this.home, dir, member.name, member.dir).realPath]));
      const writers = team.members.filter((member) => member.mode !== "tui" && effectiveMemberAccess(member, team.members) === "write");
      for (const [index, member] of writers.entries()) {
        const scope = captureWriteScope(resolved.get(member.name)!);
        const conflict = writers.slice(0, index).find((other) => writeScopesOverlap(scope, captureWriteScope(resolved.get(other.name)!)));
        if (conflict) throw new Error(`${member.name} and ${conflict.name} would write to overlapping directories`);
      }
    } catch (error) {
      if (revoked.size && this.syncStates()[dir]?.intent) {
        const latest = this.syncStates();
        const state = latest[dir]!;
        state.intent = undefined;
        state.pendingSpec = undefined;
        latest[dir] = state;
        this.writeSyncStates(latest);
      }
      throw error;
    }

    const retiring = [...this.retiringWriters.entries()].filter(([, entry]) => entry.dir === dir);
    const stoppingPaths: string[] = [];
    await Promise.all(retiring.map(async ([pid, entry]) => {
      if (!(await waitGone(pid, this.graceMs + 500))) stoppingPaths.push(entry.writeScope.path);
      else this.retiringWriters.delete(pid);
    }));
    if (stoppingPaths.length) return { committedHash: prior?.committedHash ?? "", restarted: [], stopped: safetyStopped, started: [], pending: stoppingPaths };
    const current = this.syncStates()[dir] ?? prior;
    const changes = this.teamSyncChanges(dir, team, current, resolved);
    const ordinaryStopNames = new Set([...changes.stopped, ...changes.restarted]);
    this.prepareRosterWriteScopes(dir, team, this.rosterWriteScopes, ordinaryStopNames);
    const stopped = new Set([...safetyStopped, ...ordinaryStopNames]);
    const restartNames = new Set([...changes.restarted, ...safetyStopped]);
    let pending: string[] = [];
    if (ordinaryStopNames.size) pending = await stopMembers(ordinaryStopNames, team, "stopping");
    if (pending.length) {
      const current = this.syncStates();
      const state = current[dir]!;
      state.intent!.phase = "stop-pending";
      current[dir] = state;
      this.writeSyncStates(current);
      return { committedHash: prior?.committedHash ?? "", restarted: [], stopped: [...stopped], started: [], pending };
    }
    try { validateCommit?.(); }
    catch (error) {
      const latest = this.syncStates();
      const state = latest[dir];
      if (state?.intent) {
        // v4-32: the stop that already happened is a safety stop; it stays held until a good sync.
        const held = new Set(state.held ?? []);
        for (const group of state.intent.affectedGroups) held.add(group.member);
        state.held = [...held];
        state.intent.phase = "stop-pending";
        state.pendingSpec = undefined;
        latest[dir] = state;
        this.writeSyncStates(latest);
      }
      throw error;
    }

    const currentState = this.syncStates()[dir] ?? current;
    const members: Record<string, { launchHash: string }> = {};
    for (const member of team.members) members[member.name] = { launchHash: this.launchHash(team, member, resolved.get(member.name)!) };
    const committedHash = createHash("sha256").update(JSON.stringify(team)).digest("hex");
    // v4-32: the sync keeps the person's stops and clears the safety holds (the file is applied).
    const stoppedNow = currentState?.stopped ?? [];
    const state: TeamSyncState = {
      version: 2,
      rosterRootId: currentState?.rosterRootId ?? createHash("sha256").update(dir).digest("hex"),
      rosterDir: dir, committedHash, spec: team, members,
      ...(stoppedNow.length ? { stopped: stoppedNow } : {}),
    };
    const commitStates = this.syncStates();
    commitStates[dir] = { ...state, intent: {
      rosterRootId: state.rosterRootId, fromPath: dir, committedHash: currentState?.committedHash ?? "",
      targetHash: committedHash, phase: "committing", affectedGroups: [], staleTuiReservationIds: [],
    }, pendingSpec: team };
    this.writeSyncStates(commitStates);
    this.commitRosterWriteScopes(dir, team);
    const desiredNow = new Set(this.desiredMembers(state, dir));
    const restart = team.members.filter((member) => restartNames.has(member.name) && desiredNow.has(member.name));
    // v4-31 (review): never throw past the commit; a member that cannot restart is reported.
    const started: string[] = [];
    const notStarted: Array<{ member: string; reason: string }> = [];
    const restarted: string[] = [];
    for (const member of restart) {
      try {
        this.startTeam(dir, { ...team, members: [member] }, false, team.members);
        restarted.push(member.name);
      } catch (error) {
        notStarted.push({ member: member.name, reason: (error as Error).message });
      }
    }
    // v4-32 (#311): every desired member without a worker is started — a member just added to the file,
    // one whose worker crashed, one held until this sync — one by one, so one that cannot start never
    // fails a committed sync. Members a person stopped stay stopped.
    for (const member of team.members) {
      if (member.mode === "tui" || restart.some((r) => r.name === member.name)) continue;
      if (!desiredNow.has(member.name)) continue;
      if (this.workers.some((worker) => worker.rosterDir === dir && worker.member === member.name)) continue;
      try {
        this.startTeam(dir, { ...team, members: [member] }, false, team.members);
        started.push(member.name);
      } catch (error) {
        notStarted.push({ member: member.name, reason: (error as Error).message });
      }
    }
    this.save();
    const committedStates = this.syncStates();
    const committedState = committedStates[dir]!;
    committedState.intent = undefined;
    committedState.pendingSpec = undefined;
    committedStates[dir] = committedState;
    this.writeSyncStates(committedStates);
    return { committedHash, restarted, stopped: [...stopped], started, pending: [], desired: [...desiredNow], ...(notStarted.length ? { notStarted } : {}) };
  }

  async stopUnsafeTeamWorkers(rosterDir: string, team?: TeamSpec): Promise<{ stopped: string[]; pending: string[] }> {
    const canonical = canonicalPathOrMissing(rosterDir);
    const unsafe = this.workers.filter((worker) => {
      if (worker.rosterDir !== canonical) return false;
      const member = team?.members.find((entry) => entry.name === worker.member);
      if (!member || member.mode !== "headless") return true;
      if (worker.writeScope && effectiveMemberAccess(member, team!.members) !== "write") return true;
      try {
        const path = validateMemberPath(this.home, canonical, member.name, member.dir).realPath;
        if (path !== worker.cwd) return true;
        return !!worker.writeScope && captureWriteScope(path).ancestors[0] !== worker.writeScope.ancestors[0];
      } catch { return true; }
    });
    const groups = unsafe.flatMap((worker) => worker.child?.pid ? [{ pid: worker.child.pid, member: worker.member!, startedAt: worker.startedAt, scope: worker.writeScope }] : []);
    const states = this.syncStates();
    const prior = states[canonical];
    const terminal = this.terminalHeld(canonical);
    const invalidRosterMembers = team ? [] : prior?.spec.members.filter((member) => member.mode !== "tui").map((member) => member.name) ?? [];
    const held = new Set([...invalidRosterMembers, ...terminal, ...unsafe.map((worker) => worker.member!)]);
    if (held.size) {
      const targetHash = team ? createHash("sha256").update(JSON.stringify(team)).digest("hex") : "invalid-roster";
      const nextState = prior ?? { version: 2 as const, rosterRootId: createHash("sha256").update(canonical).digest("hex"), rosterDir: canonical, committedHash: "", spec: { members: [] }, members: {} };
      // v4-32 (2.4): a safety stop holds these members (and any terminal-held member of the roster) until
      // a committed sync; nothing here is a person's stop.
      const heldNow = new Set([...(nextState.held ?? []), ...held]);
      nextState.held = [...heldNow];
      states[canonical] = {
        ...nextState,
        intent: {
          rosterRootId: prior?.rosterRootId ?? createHash("sha256").update(canonical).digest("hex"),
          fromPath: canonical, committedHash: prior?.committedHash ?? "", targetHash, phase: "stopping",
          affectedGroups: groups, staleTuiReservationIds: [],
        },
        pendingSpec: undefined,
      };
      this.writeSyncStates(states);
      for (const worker of unsafe) if (worker.member) this.onTeamMemberStopping?.(canonical, worker.member);
    }
    for (const worker of unsafe) this.kill(worker);
    this.workers = this.workers.filter((worker) => !unsafe.includes(worker));
    if (unsafe.length) { this.save(); this.saveRuntime(); }
    const pending: string[] = [];
    await Promise.all(groups.map(async ({ pid, member }) => {
      if (!(await waitGone(pid, this.graceMs + 500))) pending.push(member);
    }));
    for (const [pid, entry] of this.retiringWriters) {
      if (entry.dir === canonical && probeGroup(pid) !== "gone" && !groups.some((group) => group.pid === pid)) pending.push(entry.writeScope.path);
    }
    if (held.size) {
      const updated = this.syncStates();
      const state = updated[canonical]!;
      if (pending.length) state.intent!.phase = "stop-pending";
      else state.intent = undefined;
      updated[canonical] = state;
      this.writeSyncStates(updated);
    }
    return { stopped: unsafe.map((worker) => worker.member!), pending };
  }

  /** Stop supervised workers of one team, optionally one member. Never touches a TUI or plain Barista. */
  async relocateTeam(input: {
    rosterRootId: string;
    ownerKey: string;
    fromPath: string;
    toPath: string;
    committedHash: string;
    targetHash: string;
    targetSpec: TeamSpec;
    quarantineSource?: () => void;
  }): Promise<{ pending: string[]; relocation: TeamRelocation }> {
    const fromPath = canonicalPathOrMissing(input.fromPath);
    const toPath = realpathSync(input.toPath);
    const targetSpec = TeamLaunchSpec.parse(input.targetSpec);
    const sync = this.syncStates();
    if (sync[fromPath]?.intent || sync[toPath]?.intent) throw new Error("retry cafe team sync before relocating either roster root");
    let relocation = this.relocationState.pending;
    if (relocation) {
      if (relocation.fromPath !== fromPath || relocation.toPath !== toPath || relocation.rosterRootId !== input.rosterRootId || relocation.ownerKey !== input.ownerKey) {
        throw new Error("another team relocation is already pending");
      }
    } else {
      if (this.isRelocatedRoot(fromPath)) throw new Error(`roster root ${fromPath} was relocated to ${this.relocationState.relocatedRoots[fromPath]}`);
      const selected = this.workers.filter((worker) => worker.rosterDir === fromPath);
      const affectedGroups = selected.flatMap((worker) => worker.child?.pid ? [{ member: worker.member ?? "", pid: worker.child.pid, startedAt: worker.startedAt }] : []);
      for (const [pid, entry] of this.retiringWriters) {
        if (entry.dir === fromPath && !affectedGroups.some((group) => group.pid === pid)) affectedGroups.push({ member: "retiring process group", pid, startedAt: entry.startedAt });
      }
      const staleTuiReservationIds = this.rosterWriteScopes.filter((entry) => entry.rosterDir === fromPath && entry.tui && !entry.tui.stale).map((entry) => entry.tui!.reservationId);
      relocation = {
        id: randomUUID(), rosterRootId: input.rosterRootId, ownerKey: input.ownerKey, fromPath, toPath,
        committedHash: input.committedHash, targetHash: input.targetHash, targetSpec,
        affectedGroups, staleTuiReservationIds, phase: "relocating",
      };
      this.relocationState.pending = relocation;
      this.saveRelocationState();
    }
    input.quarantineSource?.();
    const selected = this.workers.filter((worker) => worker.rosterDir === fromPath);
    for (const worker of selected) this.kill(worker);
    this.workers = this.workers.filter((worker) => !selected.includes(worker));
    this.save();
    this.saveRuntime();
    const pending: string[] = [];
    await Promise.all(relocation.affectedGroups.map(async (group) => {
      if (!(await waitGone(group.pid, this.graceMs + 500))) pending.push(group.member);
    }));
    if (pending.length) {
      relocation.phase = "stop-pending";
      this.saveRelocationState();
      return { pending, relocation };
    }
    this.finishRelocationScopes(relocation);
    relocation.phase = "committing";
    this.saveRelocationState();
    return { pending, relocation };
  }

  pendingTeamRelocation(): TeamRelocation | undefined { return this.relocationState.pending; }

  completeTeamRelocation(id: string): void {
    const relocation = this.relocationState.pending;
    if (!relocation || relocation.id !== id || relocation.phase !== "committing") throw new Error("team relocation is not ready to commit");
    const states = this.syncStates();
    const state = states[relocation.fromPath];
    if (state) {
      const members = Object.fromEntries(relocation.targetSpec.members.map((member) => [member.name, {
        launchHash: this.launchHash(relocation.targetSpec, member, validateMemberPath(this.home, relocation.toPath, member.name, member.dir).realPath),
      }]));
      states[relocation.toPath] = { ...state, rosterDir: relocation.toPath, spec: relocation.targetSpec, committedHash: relocation.targetHash, members };
      delete states[relocation.fromPath];
      this.writeSyncStates(states);
    }
    this.relocationState.relocatedRoots[relocation.fromPath] = relocation.toPath;
    delete this.relocationState.pending;
    this.saveRelocationState();
  }

  relocationFenceBlocks(path: string): boolean {
    return this.isRelocatedRoot(path) || this.relocationState.pending?.toPath === path;
  }

  private isRelocatedRoot(path: string): boolean {
    return Object.hasOwn(this.relocationState.relocatedRoots, path) || this.relocationState.pending?.fromPath === path;
  }

  private finishRelocationScopes(relocation: TeamRelocation): void {
    const stale = this.rosterWriteScopes.flatMap((entry) => {
      if (entry.rosterDir !== relocation.fromPath) return [entry];
      return entry.tui ? [{ ...entry, tui: { ...entry.tui, stale: true } }] : [];
    });
    const next = this.prepareRosterWriteScopes(relocation.toPath, relocation.targetSpec, stale);
    writeAtomic(this.rosterWriteFile, JSON.stringify(next, null, 2), true);
    this.rosterWriteScopes = next;
  }

  private saveRelocationState(): void {
    writeAtomic(this.relocationFile, JSON.stringify(this.relocationState, null, 2), true);
  }

  /**
   * v4-32: a person stopped these members — the intent survives a restart and a temporary absence from
   * the file. `member` undefined stops every headless member of the synced spec.
   */
  personStop(rosterDir: string, member?: string): number {
    const dir = canonicalPathOrMissing(rosterDir);
    const states = this.syncStates();
    const state = states[dir];
    if (state) {
      const stopped = new Set(state.stopped ?? []);
      const names = member ? [member] : state.spec.members.filter((m) => m.mode !== "tui").map((m) => m.name);
      for (const name of names) stopped.add(name);
      state.stopped = [...stopped];
      states[dir] = state;
      this.writeSyncStates(states);
    }
    return this.killTeamWorkers(dir, member);
  }

  holdAfterSafetyStop(rosterDir: string, member: string): void {
    const dir = canonicalPathOrMissing(rosterDir);
    const states = this.syncStates();
    const state = states[dir];
    if (!state || state.held?.includes(member)) return;
    state.held = [...(state.held ?? []), member];
    this.writeSyncStates(states);
  }

  /** Whether a member is held after a safety stop (v4-32). */
  heldMembers(rosterDir: string): string[] {
    return this.syncStates()[canonicalPathOrMissing(rosterDir)]?.held ?? [];
  }

  /**
   * Kill a roster's workers without recording a person's intent (a path revoke, a takeover, an internal
   * stop). `personStop` is the person's command; it writes `stopped` and then calls this.
   */
  killTeam(rosterDir: string, member?: string, exactPath?: string): number {
    return this.killTeamWorkers(rosterDir, member, exactPath);
  }

  private killTeamWorkers(rosterDir: string, member?: string, exactPath?: string): number {
    const target = resolve(rosterDir);
    const matching = (dir: string) => this.workers.filter((w) => w.rosterDir === dir && (!member || w.member === member) && (!exactPath || w.cwd === exactPath));
    let ws = matching(target);
    // A recorded path still identifies the team if the directory is no longer accessible.
    if (ws.length === 0) {
      try {
        ws = matching(realpathSync(target));
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== "ENOENT" && code !== "ENOTDIR") throw err;
      }
    }
    for (const w of ws) this.kill(w);
    this.workers = this.workers.filter((w) => !ws.includes(w));
    this.save();
    return ws.length;
  }

  isStoppingTeamPath(rosterDir: string, path: string): boolean {
    for (const [pid, entry] of this.retiringWriters) {
      if (probeGroup(pid) === "gone") this.retiringWriters.delete(pid);
      else if (entry.dir === rosterDir && entry.writeScope.path === path) return true;
    }
    return false;
  }

  stop(dir: string): number {
    const target = resolve(dir);
    const ws = this.workers.filter((w) => w.spec.dir === target && !w.rosterDir);
    for (const w of ws) this.kill(w);
    this.workers = this.workers.filter((w) => w.spec.dir !== target || w.rosterDir);
    this.save();
    return ws.length;
  }

  list(): WorkerInfo[] {
    return this.workers.map((w) => ({
      dir: w.spec.dir,
      ...(w.cwd || w.writeScope ? { cwd: w.cwd ?? w.writeScope?.path } : {}),
      ...(w.member ? { member: w.member } : {}),
      ...(w.rosterDir ? { rosterDir: w.rosterDir } : {}),
      agent: w.spec.agent ?? (w.spec.bin ?? this.piBin).split(/[\\/]/).pop()!,
      slot: w.slot,
      pid: w.child?.pid,
      restarts: w.restarts,
      startedAt: w.launchedAt,
      running: !!w.child && w.child.exitCode === null && w.child.signalCode === null,
      state: w.failed ? ("failed" as const) : w.child && w.child.exitCode === null && w.child.signalCode === null ? ("running" as const) : ("waiting" as const),
      ...(w.warning ? { warning: w.warning } : {}),
      ...(w.lastError ? { lastError: w.lastError } : {}),
      ...(w.probeCode ? { probeCode: w.probeCode } : {}),
      ...(w.probeAttempts && !w.failed ? { probeRetries: w.probeAttempts, probeRetryLimit: this.failAfter - 1 } : {}),
      log: w.logPath,
      ...(w.logRotated ? { logRotated: true as const } : {}),
      ...(w.dialogCancellations ? { dialogCancellations: { at: w.dialogCancellations.at, count: w.dialogCancellations.count } } : {}),
    }));
  }

  private dialogNoticeSeq = 0;

  /** Keep the latest new observation per live local worker; leave older unsent work at the front. */
  takeDialogCancellations(channel: string): HeadlessDialogCancellation[] {
    const pending = this.workers.flatMap((w) => {
      const observation = w.dialogCancellations;
      if (!observation?.team || observation.channel !== channel || observation.pending === undefined || !w.member ||
        w.stopping || !w.child || w.child.exitCode !== null || w.child.signalCode !== null) return [];
      const { team, at, count, launchId, pending: position } = observation;
      return [{ notice: { team, member: w.member, at, count, launchId }, position, observation }];
    });
    return pending.sort((a, b) => a.position - b.position).slice(0, 20).map(({ notice, observation }) => {
      delete observation.pending;
      return notice;
    });
  }

  /** Signal every worker group (SIGTERM, SIGKILL after the grace) and resolve once they are gone or the grace passed. */
  async shutdown(): Promise<void> {
    await Promise.allSettled(this.workers.map((w) => w.pendingProbe).filter((p): p is Promise<void> => !!p));
    const groups = this.workers.map((w) => w.child?.pid).filter((p): p is number => !!p);
    for (const w of this.workers) this.kill(w);
    const deadline = Date.now() + this.graceMs + 500;
    while (groups.some((g) => probeGroup(g) === "present") && Date.now() < deadline) await sleep(50);
  }

  // ---------------------------------------------------------------------------

  private launch(w: Worker): void {
    if (w.writeScope) {
      const scope = w.writeScope;
      const retiring = this.reservedWriter(scope);
      if (retiring) {
        w.timer = setTimeout(() => { if (!w.stopping) this.launch(w); }, EXIT_DRAIN_MS);
        return;
      }
      try {
        const current = captureWriteScope(realpathSync(scope.path));
        if (current.path !== scope.path || current.ancestors[0] !== scope.ancestors[0] ||
          this.workers.some((other) => other !== w && other.writeScope && writeScopesOverlap(current, other.writeScope))) {
          throw new Error("the write-enabled worker's directory changed or overlaps another writer");
        }
      } catch (err) {
        w.failed = true;
        w.lastError = `${(err as Error).message}. Check ${scope.path} and start the worker again.`;
        return;
      }
    }
    const bin = this.workerBin(w);
    const agent = w.spec.agent ? undefined : agentKind(bin);
    if (!w.spec.agent && w.spec.access !== "workspace-write") {
      // A test-only fixture binary is trusted as-is; production still refuses an unverified runtime.
      if (!agent && this.trustUnverifiedRuntime) {
        this.spawn(w);
        return;
      }
      if (!agent) {
        w.failed = true;
        w.probeCode = "unsupported_runtime";
        w.lastError = `read-only worker binary '${bin}' is not a supported Pi/OMP runtime. Use pi, omp, or a native Codex/Claude worker; a custom read-only binary is never launched with the default tool set.`;
        this.log(`worker ${bin}: unsupported read-only runtime`);
        this.save();
        return;
      }
      w.pendingProbe = probeReadonlyRuntime(bin, agent, this.extension, {
        home: this.home, probeScript: this.probeScript, path: this.env.PATH, args: this.runtimeArgs(w),
        // r48: a retry after a timeout gets twice the time; the first attempt keeps the default.
        deadlineMs: Math.min(30_000, this.probeDeadlineMs * 2 ** (w.probeAttempts ?? 0)),
      }).catch((error: unknown): ProbeResult => ({
        supported: false, binaryHash: "", code: "probe_unavailable", reason: `isolation preflight failed: ${(error as Error).message}`,
      })).then((probe) => {
        if (w.stopping || w.child || w.failed) return;
        if (!probe.supported) {
          // #242: a probe that timed out or could not run may be a cold start or a transient
          // hiccup, not a verdict. Retry those with backoff; a real leak or an unsupported runtime
          // is still final on the first attempt.
          const transient = probe.code === "probe_timeout" || probe.code === "probe_unavailable";
          w.probeAttempts = (w.probeAttempts ?? 0) + 1;
          if (transient && w.probeAttempts < this.failAfter) {
            // #242: say it in the worker's own state too, so `barista ls` / the API show a retry.
            w.lastError = `read-only ${agent} isolation probe failed (${probe.code}); retrying (${w.probeAttempts}/${this.failAfter - 1})`;
            this.log(`worker ${bin}: transient probe failure (${probe.code}); retrying (${w.probeAttempts}/${this.failAfter - 1})`);
            const delay = Math.min(60_000, this.backoffBaseMs * 2 ** (w.probeAttempts - 1));
            w.timer = setTimeout(() => !w.stopping && this.launch(w), delay);
            this.save();
            return;
          }
          w.failed = true;
          w.probeCode = probe.code;
          // r48: a timeout is "the check was slow" (seen at load 60+), not a verdict on the runtime.
          w.lastError = probe.code === "probe_timeout"
            ? `read-only ${agent} check did not finish in time after ${w.probeAttempts} tries (the machine may be busy); the worker was not started. Retry with \`cafe team start\` (team member) or \`cafe barista start\` once the load drops.`
            : `read-only ${agent} runtime is unsupported${probe.code ? ` (${probe.code})` : ""}: ${probe.reason ?? "isolation probe failed"}`;
          this.log(`worker ${bin}: ${w.lastError}`);
          this.save();
          return;
        }
        if (w.probeAttempts) w.lastError = undefined;
        w.probeAttempts = undefined;
        this.spawn(w);
      }).finally(() => { if (w.pendingProbe) delete w.pendingProbe; });
      return;
    }
    this.spawn(w);
  }

  private workerBin(w: Worker): string {
    return w.spec.agent ? process.execPath : (w.spec.bin ?? this.piBin);
  }

  /** The runtime argv after the binary and GUARD; the probe receives exactly this list. */
  private runtimeArgs(w: Worker): string[] {
    const workDir = w.writeScope?.path ?? w.cwd ?? w.spec.dir;
    if (w.spec.agent) {
      return [
        this.cliBin,
        "barista",
        "run",
        "--agent",
        w.spec.agent,
        "--dir",
        workDir,
        ...(w.member ? ["--member", w.member, "--team-dir", w.rosterDir!] : []),
        ...(w.spec.access === "workspace-write" ? ["--write"] : []),
        ...(w.spec.model ? ["--model", w.spec.model] : []),
        ...(w.spec.tui ? ["--tui"] : []),
        ...(w.spec.thread ? ["--thread", w.spec.thread] : []),
      ];
    }
    const kind = agentKind(this.workerBin(w));
    const tools = w.spec.access === "workspace-write" || !kind ? ["-e", this.extension] : readonlyToolArgs(kind, this.extension);
    return ["--mode", "rpc", "--no-session", ...tools, ...(w.spec.args ?? [])];
  }

  private spawn(w: Worker): void {
    mkdirSync(this.logDir, { recursive: true });
    let log: RotatingLog | undefined;
    w.tail = [];
    try {
      log = openWorkerLog(w.logPath);
    } catch {
      // Logging must never stop a worker from running.
    }
    const note = (msg: string) => {
      try {
        log?.write(Buffer.from(`[cafe] ${new Date().toISOString()} ${msg}\n`));
      } catch {
        log = undefined;
      }
    };
    const workDir = w.writeScope?.path ?? w.cwd ?? w.spec.dir;
    const bin = this.workerBin(w);
    const args = [GUARD, bin, ...this.runtimeArgs(w)];
    const scope = createHash("sha256").update(JSON.stringify([w.rosterDir ?? null, w.member ?? null, workDir, w.slot, w.spec.agent ?? w.spec.bin ?? this.piBin, w.spec.access ?? "read-only", Boolean(w.spec.tui)])).digest("hex");
    const env: NodeJS.ProcessEnv = {
      ...this.env,
      ...(w.member && w.spec.team ? {
        CAFE_TEAM_MEMBER: w.member, CAFE_TEAM_DIR: w.rosterDir!, CAFE_TEAM_LAUNCH_SPEC: JSON.stringify(w.spec.team.spec),
      } : {}),
      CAFE_AGENT_RESUME_FILE: join(this.home, "agent-identities", `${scope}.json`),
    };
    // A daemon-level probe switch must never turn a production worker into a probe.
    delete env.CAFE_PROBE;
    delete env.CAFE_PROBE_OUT;
    // fd 3 is the guard's parent-death pipe: we keep our end open and never write to it.
    const child = spawn(process.execPath, args, { cwd: workDir, env, stdio: ["pipe", "pipe", "pipe", "pipe"], detached: true });
    w.child = child;
    w.launchedAt = Date.now();
    w.startedAt = undefined;
    // #125: each stream gets its own line buffer. Sharing one filter let interleaved stderr corrupt
    // a half-received stdout JSON frame, which then re-logged snapshots unfiltered. stderr is
    // never JSON-framed work output, so it goes straight to the log.
    const stdoutFilter = new WorkerLogFilter();
    const writeLog = (text: string) => {
      if (!text) return;
      try {
        log?.write(Buffer.from(text, "utf8"));
        if (log?.truncatedAt !== null && log?.truncatedAt !== undefined) w.logRotated = true;
      } catch {
        log = undefined;
      }
    };
    const sink = (chunk: Buffer) => {
      const raw = chunk.toString("utf8");
      // Keep the last lines in memory: they are the worker's own account of why it stopped.
      for (const line of raw.split("\n")) if (line.trim()) w.tail.push(line.trimEnd());
      if (w.tail.length > 20) w.tail.splice(0, w.tail.length - 20);
      writeLog(stdoutFilter.write(chunk));
    };
    const errSink = (chunk: Buffer) => {
      const raw = chunk.toString("utf8");
      for (const line of raw.split("\n")) if (line.trim()) w.tail.push(line.trimEnd());
      if (w.tail.length > 20) w.tail.splice(0, w.tail.length - 20);
      writeLog(raw);
    };
    child.stdout?.on("data", sink);
    // #293: nobody answers a dialog in a headless RPC worker; answer it as cancelled at once.
    if (args.includes("--mode") && args[args.indexOf("--mode") + 1] === "rpc") {
      // Partial team starts can update w.spec without changing this child's registration.
      const launchedTeam = w.spec.team?.spec;
      const dialogs = new RpcDialogCanceller(
        (line) => { try { child.stdin?.write(line); } catch { /* the worker is exiting */ } },
        (d) => {
          note(`answered a ${d.method} dialog as cancelled (no person at a headless worker)${d.title ? `: ${d.title}` : ""}`);
          if (w.stopping || w.child !== child) return;
          const previous = w.dialogCancellations;
          w.dialogCancellations = {
            at: Date.now(), count: (previous?.count ?? 0) + 1, launchId: previous?.launchId ?? randomUUID(),
            pending: previous?.pending ?? ++this.dialogNoticeSeq, team: launchedTeam?.name, channel: launchedTeam?.channel,
          };
        },
        (action, n) => note(action === "abort"
          ? `stopped the run: it opened ${n} dialogs in a row that nobody can answer here`
          : `told the model to stop opening dialogs (${n} answered as cancelled)`),
      );
      child.stdout?.on("data", (chunk: Buffer) => dialogs.write(chunk));
    }
    child.stderr?.on("data", errSink);
    child.stdout?.on("error", () => {});
    child.stderr?.on("error", () => {});
    child.stdin?.on("error", () => {});
    child.stdio[3]?.on("error", () => {});
    note(`started pid=${child.pid} in ${w.spec.dir}`);
    if (child.pid) {
      const pid = child.pid;
      if (w.writeScope) this.saveRuntime();
      void readProcessStart(pid).then((lstart) => {
        if (lstart && w.child === child && child.exitCode === null) {
          w.startedAt = lstart;
          this.saveRuntime();
        }
      });
    }
    let settled = false;
    const retire = (code: number | null, signal: NodeJS.Signals | null, message?: string) => {
      if (settled || w.child !== child) return;
      settled = true;
      note(message ?? (code === EXIT_NOT_FOUND ? `agent executable not found: ${bin} (set CAFE_PI_BIN or --agent)` : `exited code=${code} signal=${signal}`));
      const pgid = child.pid;
      // Grandchildren may still hold the group's pipes: give them a moment, then SIGKILL the group.
      if (pgid) {
        this.retainWriter(w, pgid);
        const startedAt = w.startedAt;
        setTimeout(() => { void killVerifiedGroup(pgid, startedAt, true); }, EXIT_DRAIN_MS).unref?.();
      }
      setTimeout(() => {
        // #125: the stdout filter may still hold a trailing partial line; write it before closing.
        try {
          writeLog(stdoutFilter.flush());
        } catch { /* log already gone */ }
        log?.close();
      }, EXIT_DRAIN_MS + 100).unref?.();
      w.child = undefined;
      delete w.dialogCancellations;
      w.startedAt = undefined;
      this.saveRuntime();
      if (w.stopping) return;
      const failedStart = (code ?? 1) !== 0 && !!w.launchedAt && Date.now() - w.launchedAt < this.quickExitMs;
      if (message) w.lastError = message;
      else if (code !== 0 || signal) {
        w.lastError = explain(w.tail, code === EXIT_NOT_FOUND ? `agent executable not found: ${bin}` : `exited code=${code} signal=${signal}`);
      }
      w.quickFailures = failedStart ? w.quickFailures + 1 : 0;
      if (w.quickFailures >= this.failAfter) {
        // Same failure every time: retrying forever only hides it (#82).
        w.failed = true;
        note(`gave up after ${w.quickFailures} failed starts`);
        this.log(`barista ${w.spec.dir}#${w.slot} gave up after ${w.quickFailures} failed starts: ${w.lastError?.split("\n")[0] ?? "no output"} (log: ${w.logPath})`);
        return;
      }
      if (failedStart && w.quickFailures === 1) this.log(`barista ${w.spec.dir}#${w.slot} failed to start: ${w.lastError?.split("\n")[0] ?? "no output"}; retrying (log: ${w.logPath})`);
      // Reset backoff after a healthy minute; never hot-loop (a missing binary backs off like any crash).
      if (w.launchedAt && Date.now() - w.launchedAt > 60_000) w.restarts = 0;
      const delay = Math.min(60_000, this.backoffBaseMs * 2 ** w.restarts++);
      w.timer = setTimeout(() => !w.stopping && this.launch(w), delay);
    };
    // A spawn error (missing binary, bad cwd) has no `exit`; without this path the record stayed
    // "waiting" forever and later `team start` calls considered the member present (v4-11 review).
    child.on("error", (err) => retire(null, null, `spawn error: ${err.message}`));
    child.on("exit", (code, signal) => retire(code, signal));
  }

  private kill(w: Worker): void {
    w.stopping = true;
    clearTimeout(w.timer);
    const child = w.child;
    if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
    const pgid = child.pid;
    if (w.rosterDir && w.member) this.retiringTeamGroups.set(pgid, { dir: w.rosterDir, member: w.member });
    this.retainWriter(w, pgid);
    if (w.writeScope) this.saveRuntime();
    signalGroup(pgid, "SIGTERM");
    const startedAt = w.startedAt;
    setTimeout(() => { void killVerifiedGroup(pgid, startedAt, true); }, this.graceMs).unref?.();
  }

  /**
   * Reap worker groups recorded by a previous daemon that are still alive. Mirrors ccloop
   * reapRunProcesses: only an exact pid + start-time match is signalled, identity is re-checked right
   * before signalling, and a pid that now belongs to another process is never touched.
   */
  private async reapStale(): Promise<{ reaped: number; skipped: string[] }> {
    const skipped: string[] = [];
    let reaped = 0;
    let entries: RuntimeEntry[] = [];
    try {
      if (existsSync(this.runtimeFile)) entries = JSON.parse(readFileSync(this.runtimeFile, "utf8")) as RuntimeEntry[];
    } catch {
      skipped.push(`${this.runtimeFile}: unreadable`);
    }
    try {
      for (const state of Object.values(this.syncStates())) for (const group of state.intent?.affectedGroups ?? []) {
        if (!entries.some((entry) => entry.pid === group.pid)) entries.push({ dir: state.intent!.fromPath, slot: 1, pid: group.pid, startedAt: group.startedAt, writeScope: group.scope });
      }
    } catch {
      skipped.push(`${this.teamSyncFile}: unreadable`);
    }
    for (const entry of entries) {
      if (Number.isSafeInteger(entry.pid) && entry.pid > 0 && entry.writeScope &&
          typeof entry.writeScope.path === "string" && Array.isArray(entry.writeScope.ancestors) && probeGroup(entry.pid) !== "gone") {
        this.retiringWriters.set(entry.pid, { ...entry, writeScope: entry.writeScope });
      }
    }
    for (const e of entries) {
      if (!Number.isSafeInteger(e.pid) || e.pid <= 0) continue;
      const status = probeGroup(e.pid);
      if (status === "gone") continue;
      if (status !== "present" || typeof e.startedAt !== "string") {
        skipped.push(`pid ${e.pid}: process identity unavailable`);
        continue;
      }
      const lstart = await readProcessStart(e.pid);
      if (lstart === null || lstart !== e.startedAt.trim()) {
        skipped.push(`pid ${e.pid}: identity changed (${lstart ?? "leader gone"}), not signalled`);
        continue;
      }
      const again = await readProcessStart(e.pid);
      if (again !== e.startedAt.trim()) {
        skipped.push(`pid ${e.pid}: identity changed before signalling`);
        continue;
      }
      signalGroup(e.pid, "SIGTERM");
      if (!(await waitGone(e.pid, this.graceMs))) {
        if (await killVerifiedGroup(e.pid, e.startedAt)) await waitGone(e.pid, 5000);
        if (probeGroup(e.pid) !== "gone") {
          skipped.push(`pid ${e.pid}: process group still present after stop`);
          continue;
        }
      }
      reaped++;
    }
    this.saveRuntime();
    return { reaped, skipped };
  }

  private saveRuntime(): void {
    const entries = new Map<number, RuntimeEntry>();
    for (const w of this.workers) {
      const pid = w.child?.pid;
      if (!pid || (!w.startedAt && !w.writeScope)) continue;
      entries.set(pid, { dir: w.spec.dir, slot: w.slot, pid, startedAt: w.startedAt, writeScope: w.writeScope });
    }
    for (const [pid, entry] of this.retiringWriters) {
      if (probeGroup(pid) === "gone") this.retiringWriters.delete(pid);
      else entries.set(pid, entry);
    }
    writeAtomic(this.runtimeFile, JSON.stringify([...entries.values()], null, 2));
  }

  private save(): void {
    // Plain workers keep one spec per directory. Team workers collapse to one spec per roster whose
    // members are exactly the workers this supervisor owns right now: stopping dev1 must not leave
    // dev1 in dev2's saved spec, and a partial `team start` must not shrink the restored set.
    const plain = new Map<string, BaristaSpec>();
    const teams = new Map<string, { meta: TeamSpec; members: TeamMember[] }>();
    for (const w of this.workers) {
      if (!w.rosterDir) {
        plain.set(w.spec.dir, w.spec);
        continue;
      }
      const meta = w.spec.team?.spec ?? { members: [] };
      const entry = teams.get(w.rosterDir) ?? { meta, members: [] };
      const own = w.spec.team?.spec.members.find((m) => m.name === w.member);
      if (own && !entry.members.some((m) => m.name === own.name)) entry.members.push(own);
      teams.set(w.rosterDir, entry);
    }
    const specs: BaristaSpec[] = [...plain.values()];
    for (const [dir, t] of teams) specs.push({ dir, team: { rosterDir: dir, spec: { ...t.meta, members: t.members } } });
    writeAtomic(this.file, JSON.stringify(specs, null, 2));
  }
}

function writeAtomic(path: string, text: string, required = false): void {
  try {
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.tmp-${process.pid}`;
    writeFileSync(tmp, text, { mode: 0o600 });
    renameSync(tmp, path);
  } catch (err) {
    if (required) throw err;
  }
}

/**
 * The worker's own explanation: from its last `cafe:` line to the end (that is where `cafe barista
 * run` prints the problem and the `next:` step), else its last few lines, else the exit status.
 */
function explain(tail: string[], fallback: string): string {
  const lines = tail.filter((l) => !l.startsWith("[cafe] "));
  const at = lines.map((l) => l.startsWith("cafe:")).lastIndexOf(true);
  const picked = at >= 0 ? lines.slice(at) : lines.slice(-3);
  return picked.length ? picked.join("\n").slice(0, 800) : fallback;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * SIGKILL a worker's process group, but only when the pid still names the process we started.
 *
 * Round 90 (#319 v7 B2): `startedAt` is filled in asynchronously right after spawn (`ps -o lstart`).
 * A stop within those first milliseconds used to skip the SIGKILL entirely (`!startedAt` -> false),
 * so a worker ignoring SIGTERM survived. The caller now passes `ownChild`: only when it still holds
 * the live ChildProcess handle for this pid may we SIGKILL without a start-time proof, and even then
 * `readProcessGroup(child.pid) === child.pid` confirms the pid is still the group we created and was
 * not recycled. `reapStale` (no live handle) keeps the strict start-time check.
 */
async function killVerifiedGroup(pid: number, startedAt?: string, ownChild = false): Promise<boolean> {
  if (probeGroup(pid) !== "present") return false;
  if (startedAt) {
    if (await readProcessStart(pid) !== startedAt.trim()) return false;
  } else if (ownChild) {
    if (await readProcessGroup(pid) !== pid) return false;
  } else {
    return false;
  }
  signalGroup(pid, "SIGKILL");
  return true;
}

async function waitGone(pgid: number, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() <= deadline) {
    if (probeGroup(pgid) === "gone") return true;
    await sleep(50);
  }
  return probeGroup(pgid) === "gone";
}
