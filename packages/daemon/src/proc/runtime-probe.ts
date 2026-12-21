import { sanitizedEnv } from "./worker-env.ts";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants, mkdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { writeAtomic } from "./atomic.ts";

/**
 * Round 92 (#319 v9): the read-only runtime probe for pi/omp Baristas (which tools a read-only worker
 * gets, whether the installed runtime honours that, and a cached probe result). Moved unchanged from
 * `supervisor.ts`; the probe script locator is `defaultProbeScript` in `paths.ts`.
 */
export function hashFile(path: string): string {
  try { return createHash("sha256").update(readFileSync(path)).digest("hex"); }
  catch { return ""; }
}

export type ReadonlyAgent = "pi" | "omp";

export type ProbeCode = "not_found" | "extension_not_found" | "unsupported_runtime" | "probe_protocol_error" | "probe_timeout" | "tool_leak" | "probe_unavailable";

/** One table drives the launch flags, the probe's expected set and the cache digest. */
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

/**
 * r48: a child process run without blocking the daemon. `spawnSync` inside the async probe froze
 * the whole event loop (HTTP, WebSocket, pings) for every probe; on a busy machine `cafe` itself
 * timed out reaching the daemon. `error.code` is "ETIMEDOUT" when the timeout killed it.
 */
export function runAsync(command: string, args: string[], options: { cwd?: string; env: NodeJS.ProcessEnv; timeout: number }): Promise<{ status: number | null; stdout: string; stderr: string; error?: NodeJS.ErrnoException }> {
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

/**
 * `major.minor` the runtime reports, undefined when it answers something else, or `null` when `--version`
 * did not run to completion (a timeout on a busy machine, a crash): that is not a version verdict
 * (Round 172: a daemon restart under load reported a tested pi as an "untested major").
 */
export async function runtimeVersion(binary: string, agent: ReadonlyAgent, home: string): Promise<string | undefined | null> {
  const version = await runAsync(binary, ["--version"], { env: sanitizedEnv(home), timeout: 5000 });
  if (version.error || version.status !== 0) return null;
  const reported = `${version.stdout}${version.stderr}`.trim();
  const match = READONLY_RUNTIMES[agent].version.exec(reported);
  return match ? `${match[1]}.${match[2]}` : undefined;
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
}

/**
 * The real path of the executable `binary` names: itself when absolute, else the first executable file
 * of that name on `path` (a relative entry is skipped). The daemon's probe and the CLI's "the daemon
 * does not see it yet" check (walkthrough P2-4) use this one lookup.
 */
export function findExecutable(binary: string, path: string): string | undefined {
  const candidates = isAbsolute(binary) ? [binary] : /[\\/]/.test(binary) ? [] : path.split(delimiter)
    .filter(isAbsolute).map((dir) => join(dir, binary));
  for (const candidate of candidates) {
    try {
      const actual = realpathSync(candidate);
      if (!statSync(actual).isFile()) continue;
      accessSync(actual, constants.X_OK);
      return actual;
    } catch { /* keep looking on PATH */ }
  }
  return undefined;
}

/**
 * Hold a read-only launch until its exact executable, extension and argv have passed an isolated
 * no-model probe. The extension reports the model-facing and registered tool sets; a fake write
 * call is not required (and is not exposed by either runtime's RPC dispatcher).
 */
export async function probeReadonlyRuntime(binary: string, agent: ReadonlyAgent, cafeExtension: string, opts: RuntimeProbeOptions): Promise<ProbeResult> {
  const realBinary = findExecutable(binary, opts.path ?? process.env.PATH ?? "");
  if (!realBinary) {
    return { supported: false, code: "not_found", binaryHash: "", reason: `no '${binary}' executable on the daemon's PATH` };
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
  // The version could not be read this time: transient, retried like a probe timeout, never cached.
  if (response.supported && observedVersion === null) {
    return { supported: false, code: "probe_timeout", binaryHash, binary: realBinary, reason: `${agent} --version did not answer in time; trying again` };
  }
  if (response.supported && !compatibleVersion(observedVersion ?? undefined, agent)) {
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

