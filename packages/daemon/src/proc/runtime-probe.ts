import { sanitizedEnv } from "./worker-env.ts";
import { spawn, type ChildProcess } from "node:child_process";
import { accessSync, constants, realpathSync, statSync, type BigIntStats } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join, resolve } from "node:path";

interface FileIdentity {
  path: string;
  realPath: string;
  signature: string;
}

function fileSignature(stat: BigIntStats): string {
  return stat.isFile() ? `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.mode}` : "";
}

function identifyFile(path: string): FileIdentity | undefined {
  try {
    const realPath = realpathSync.native(path);
    const signature = fileSignature(statSync(realPath, { bigint: true }));
    if (signature) return { path, realPath, signature };
  } catch { /* missing or no longer readable */ }
}

function sameFile(file: FileIdentity): boolean {
  const current = identifyFile(file.path);
  return current?.realPath === file.realPath && current.signature === file.signature;
}

export type ReadonlyAgent = "pi" | "omp";

export type ProbeCode = "not_found" | "extension_not_found" | "unsupported_runtime" | "probe_protocol_error" | "probe_timeout" | "tool_leak" | "probe_unavailable";

export const retryableProbe = (code?: string): boolean => code === "probe_timeout" || code === "probe_unavailable";

/** One table drives the launch flags and the probe's expected tool set. */
export const READONLY_RUNTIMES: Record<ReadonlyAgent, { tools: string; version: RegExp; tested: string }> = {
  pi: { tools: "read,grep,find,ls,cafe_ask,cafe_agents,cafe_reply,cafe_decline,cafe_result", version: /^(?:pi[ @])?(\d+)\.(\d+)\./i, tested: "1.7" },
  // #230: omp registers `report_issue` by default. It is read-only (it files a bug report; it does
  // not touch the workspace), so it is in the allowlist rather than a leak. Without it a real
  // omp 19.1 can never pass the probe and every headless observer stays offline.
  omp: { tools: "read,grep,glob,report_issue,cafe_ask,cafe_agents,cafe_reply,cafe_decline,cafe_result", version: /^(?:omp\/|omp v?)?(\d+)\.(\d+)\./i, tested: "19.4" },
};

/**
 * #344: every headless Pi/OMP worker loads Cafe and the runtime's built-in tools, never the machine's
 * ambient extensions; Pi also connects no MCP server. Installed Pi 1.7 and OMP 19.4 were probed with
 * canaries: OMP has no flag that stops MCP while keeping an explicit extension, so its MCP remains.
 */
export function isolationArgs(agent: ReadonlyAgent, cafeExtension: string): string[] {
  return [...(agent === "pi" ? ["--no-mcp"] : []), "--no-extensions", "-e", cafeExtension];
}

export function readonlyToolArgs(agent: ReadonlyAgent, cafeExtension: string): string[] {
  return ["--tools", READONLY_RUNTIMES[agent].tools, ...isolationArgs(agent, cafeExtension)];
}

export function expectedReadonlyTools(agent: ReadonlyAgent): string[] {
  return READONLY_RUNTIMES[agent].tools.split(",");
}

/** #284: the probe's per-tool parameter names, kept only in the expected shape and size. */
export function probeToolParams(raw: unknown): Record<string, string[] | null> | undefined {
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
  /** The resolved executable backing the command selected for the probe. */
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
  launch?: ProbedLaunch;
}

export interface ProbedLaunch {
  command: string;
  args: string[];
  agent: ReadonlyAgent;
  changedInput(): string | undefined;
}

interface ChildResult {
  status: number | null;
  signal?: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  error?: NodeJS.ErrnoException;
  spawned: boolean;
  elapsedMs: number;
  truncated?: boolean;
}

/** Drain both streams, keeping only bounded tails, and terminate the probe's process group on expiry. */
function runAsync(command: string, args: string[], options: { cwd?: string; env: NodeJS.ProcessEnv; timeout: number; signal?: AbortSignal }): Promise<ChildResult> {
  return new Promise((done) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let cancelled = false;
    let spawned = false;
    let truncated = false;
    const append = (retained: string, chunk: string, limit: number): string => {
      if (retained.length + chunk.length > limit) truncated = true;
      return (retained + chunk).slice(-limit);
    };
    const started = performance.now();
    const elapsedMs = () => Math.round(performance.now() - started);
    let child: ChildProcess;
    if (options.signal?.aborted) {
      done({ status: null, stdout, stderr, spawned, elapsedMs: elapsedMs(), error: Object.assign(new Error("probe cancelled"), { code: "ABORT_ERR" }) });
      return;
    }
    try {
      // Own one process group: the managed RPC runner keeps its runtime in this group.
      child = spawn(command, args, { cwd: options.cwd, env: options.env, stdio: ["ignore", "pipe", "pipe"], detached: true });
    } catch (error) {
      done({ status: null, stdout, stderr, spawned, elapsedMs: elapsedMs(), error: error as NodeJS.ErrnoException });
      return;
    }
    child.once("spawn", () => { spawned = true; });
    child.stdout!.setEncoding("utf8").on("data", (chunk: string) => { stdout = append(stdout, chunk, 65_536); });
    child.stderr!.setEncoding("utf8").on("data", (chunk: string) => { stderr = append(stderr, chunk, 4_096); });
    const kill = (signal: NodeJS.Signals) => {
      try { if (process.platform !== "win32" && child.pid) process.kill(-child.pid, signal); else child.kill(signal); } catch { /* already gone */ }
    };
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const stop = () => {
      if (killTimer) return;
      kill("SIGTERM");
      killTimer = setTimeout(() => {
        kill("SIGKILL");
        child.stdout?.destroy();
        child.stderr?.destroy();
      }, 1_500);
      killTimer.unref?.();
    };
    const cancel = () => { cancelled = true; stop(); };
    options.signal?.addEventListener("abort", cancel, { once: true });
    const timer = setTimeout(() => { timedOut = true; stop(); }, options.timeout);
    let spawnError: NodeJS.ErrnoException | undefined;
    child.on("error", (error) => { spawnError = error as NodeJS.ErrnoException; });
    child.on("close", (status, signal) => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      options.signal?.removeEventListener("abort", cancel);
      // Runtime children inherit the runner's group; sweep it even after the runner exits normally.
      if (process.platform !== "win32" && child.pid) kill("SIGKILL");
      const error = cancelled ? Object.assign(new Error("probe cancelled"), { code: "ABORT_ERR" })
        : timedOut ? Object.assign(new Error(`spawn ${command} ETIMEDOUT`), { code: "ETIMEDOUT" }) : spawnError;
      done({ status, signal, stdout, stderr, spawned, elapsedMs: elapsedMs(), truncated, ...(error ? { error } : {}) });
    });
  });
}

function describeChild(result: ChildResult, budgetMs: number): string {
  const outcome = [result.error?.code, result.signal ? `signal ${result.signal}` : result.status === null ? undefined : `exit ${result.status}`].filter(Boolean).join(", ");
  return `${result.spawned ? "spawned" : "spawn pending"}, elapsed ${result.elapsedMs} ms, budget ${budgetMs} ms${outcome ? `, ${outcome}` : ""}`;
}

export function compatibleVersion(reported: string | undefined, agent: ReadonlyAgent): boolean {
  // #230: a minor bump (19.0 → 19.1) used to fail-closed even though the isolation probe (which
  // runs first and already passed) is the real test. Accept any version that shares the tested
  // MAJOR; the probe is what proves the tool surface, the version only bounds the blast radius.
  const testedMajor = READONLY_RUNTIMES[agent].tested.split(".")[0];
  return reported !== undefined && reported.split(".")[0] === testedMajor;
}

export interface RuntimeProbeOptions {
  home: string;
  probeScript?: string;
  path?: string;
  /** The exact post-binary argv the worker will use. Defaults to the standard read-only argv. */
  args?: string[];
  /** Internal probe deadline; the supervisor allows a wider backstop. */
  deadlineMs?: number;
  signal?: AbortSignal;
}

/**
 * The real path of the executable `binary` names: itself when absolute, else the first executable file
 * of that name on `path` (a relative entry is skipped). The daemon's probe and the CLI's "the daemon
 * does not see it yet" check (walkthrough P2-4) use this one lookup.
 */
export function findExecutable(binary: string, path: string): string | undefined {
  return selectExecutable(binary, path)?.realPath;
}

function selectExecutable(binary: string, path: string): FileIdentity | undefined {
  const candidates = isAbsolute(binary) ? [binary] : /[\\/]/.test(binary) ? [] : path.split(delimiter)
    .filter(isAbsolute).map((dir) => `${dir}/${binary}`);
  for (const candidate of candidates) {
    const file = identifyFile(candidate);
    if (!file) continue;
    try {
      accessSync(file.realPath, constants.X_OK);
      return file;
    } catch { /* keep looking on PATH */ }
  }
}

/**
 * Hold a read-only launch until its exact executable, extension and argv have passed an isolated
 * no-model probe. The extension reports the model-facing and registered tool sets; a fake write
 * call is not required (and is not exposed by either runtime's RPC dispatcher).
 */
export async function probeReadonlyRuntime(binary: string, agent: ReadonlyAgent, cafeExtension: string, opts: RuntimeProbeOptions): Promise<ProbeResult> {
  const path = opts.path ?? process.env.PATH ?? "";
  const executable = selectExecutable(binary, path);
  if (!executable) {
    return { supported: false, code: "not_found", reason: `no '${binary}' executable on the daemon's PATH` };
  }
  const extension = identifyFile(isAbsolute(cafeExtension) ? cafeExtension : resolve(cafeExtension));
  const script = opts.probeScript && identifyFile(isAbsolute(opts.probeScript) ? opts.probeScript : resolve(opts.probeScript));
  const args = opts.args ? [...opts.args] : ["--mode", "rpc", "--no-session", ...readonlyToolArgs(agent, extension?.path ?? cafeExtension)];
  const realBinary = executable.realPath;
  const unavailable = (reason: string): ProbeResult => ({ supported: false, binary: realBinary, code: "probe_unavailable", reason });
  if (!extension) return { supported: false, code: "extension_not_found", reason: `Cafe extension not found: ${cafeExtension}` };
  if (!script) return unavailable(`Cafe found ${agent} at ${realBinary} but cannot verify read-only isolation for this runtime. Use a supported read-only runtime or review this worker's access settings.`);
  const launch: ProbedLaunch = {
    agent,
    command: executable.path,
    args,
    changedInput() {
      if (!sameFile(executable)) return "runtime executable changed during the probe";
      if (!sameFile(extension)) return "Cafe extension changed during the probe";
      if (!sameFile(script)) return "probe script changed during the probe";
    },
  };
  let changed = launch.changedInput();
  if (changed) return unavailable(changed);

  // Do not reuse successful results from older versions. A launcher or extension can pick up
  // new dependencies without changing its own file, so every launch needs a live tool check.
  const env = sanitizedEnv(join(opts.home, "runtime-probe-home"), { ...process.env, PATH: path });
  const deadlineMs = Math.max(500, Math.min(30_000, opts.deadlineMs ?? 4000));
  const versionBudget = Math.max(5000, deadlineMs);
  const runnerBudget = deadlineMs + 2000;
  await mkdir(opts.home, { recursive: true, mode: 0o700 });
  // --version and RPC must resolve the same runtime inside the same safe profile.
  for (const name of ["HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME"]) {
    const path = env[name]!;
    try {
      try { await mkdir(path, { mode: 0o700 }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
      const stat = await lstat(path);
      if (stat.isSymbolicLink() || !stat.isDirectory()) return { supported: false, code: "probe_protocol_error", reason: `the probe ${name} is a symlink or not a directory; refusing the profile` };
      if ((stat.mode & 0o777) !== 0o700) await chmod(path, 0o700);
    } catch (error) {
      return unavailable(`cannot prepare the probe ${name} (${(error as NodeJS.ErrnoException).code ?? "unknown error"})`);
    }
  }
  const work = await mkdtemp(join(tmpdir(), "cafe-runtime-probe-"));
  let version: ChildResult;
  let result: ChildResult;
  try {
    changed = launch.changedInput();
    if (changed) return unavailable(changed);
    version = await runAsync(launch.command, ["--version"], { cwd: work, env, timeout: versionBudget, signal: opts.signal });
    if (opts.signal?.aborted) return unavailable("isolation probe cancelled");
    changed = launch.changedInput();
    if (changed) return unavailable(changed);
    result = await runAsync(process.execPath, [script.path, launch.command, agent, extension.path, join(work, "result.json"), ...launch.args], {
      cwd: work,
      env: { ...env, CAFE_PROBE_EXPECTED: expectedReadonlyTools(agent).join(","), CAFE_PROBE_DEADLINE_MS: String(deadlineMs), CAFE_PROBE_HOME: env.HOME, CAFE_PROBE_MANAGED: "1" },
      timeout: runnerBudget, signal: opts.signal,
    });
  } finally {
    try { await rm(work, { recursive: true, force: true }); } catch { /* best effort */ }
  }
  changed = launch.changedInput();
  if (changed) return unavailable(changed);
  const versionMatch = version.status === 0 && !version.error && !version.truncated
    ? READONLY_RUNTIMES[agent].version.exec(`${version.stdout}${version.stderr}`.trim()) : null;
  const observedVersion = versionMatch ? `${versionMatch[1]}.${versionMatch[2]}` : undefined;
  let outcome: { supported?: boolean; code?: ProbeCode; reason?: string; protocol?: number; tools?: string[]; toolProblem?: string; cafeToolParams?: Record<string, string[] | null> };
  try {
    if (result.error) throw result.error;
    if (result.truncated) throw new Error("RPC probe exceeded the output limit");
    outcome = JSON.parse(result.stdout.trim().split(/\n/).pop()!);
    if (!outcome || typeof outcome !== "object" || Array.isArray(outcome)) throw new Error("invalid probe result");
  } catch {
    const stage = result.stderr.match(/^cafe-probe-phase: (preparing profile|starting runtime|awaiting extension|cleaning up)$/gm)?.pop()?.slice("cafe-probe-phase: ".length);
    outcome = {
      supported: false,
      code: result.error?.code === "ETIMEDOUT" ? "probe_timeout" : result.error ? "probe_unavailable" : "probe_protocol_error",
      reason: result.error?.code === "ABORT_ERR" ? "isolation probe cancelled" : `RPC probe${stage ? `, ${stage}` : " runner"}${result.truncated ? " exceeded the output limit" : ""} (${describeChild(result, runnerBudget)})`,
    };
  }
  const response: ProbeResult = {
    supported: outcome.supported === true && outcome.protocol === 1 && result.status === 0,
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
  // The version could not be read this time: transient, retried like a probe timeout, never cached.
  if (!response.supported) {
    if (response.code === "probe_timeout") {
      return { ...response, reason: `${response.reason ?? "RPC probe timed out"} at ${launch.command}; --version ${describeChild(version, versionBudget)}` };
    }
    return { ...response, code: response.code ?? "probe_protocol_error", reason: response.reason ?? "invalid isolation probe result" };
  }
  if (version.error || version.status !== 0) {
    return { supported: false, code: "probe_timeout", binary: realBinary, reason: `${agent} --version at ${launch.command} did not complete (${describeChild(version, versionBudget)})` };
  }
  if (version.truncated) {
    return { ...response, supported: false, code: "probe_protocol_error", reason: `${agent} --version exceeded the output limit` };
  }
  if (!compatibleVersion(observedVersion, agent)) {
    return { ...response, supported: false, code: "unsupported_runtime", reason: `isolation passed at ${realBinary}${observedVersion ? ` (${agent} ${observedVersion}.x)` : ""}, but this major version is not in Cafe's tested read-only table (${agent} ${READONLY_RUNTIMES[agent].tested}.x)` };
  }
  return { ...response, launch };
}

