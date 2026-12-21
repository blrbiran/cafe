import { spawn, execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { PROTOCOL_UPGRADE_GUIDE, PROTOCOL_VERSION, compareVersions } from "@cafe/protocol/version";
import { DRAIN_RESPONSE_ALLOWANCE_MS, MAX_DRAIN_MS, MAX_HTTP_JSON_BYTES, MAX_TIMER_MS } from "@cafe/protocol";
import { processAlive } from "@cafe/protocol/local-daemon";
import { homeId, loadConfig } from "../../daemon/src/config.ts";
import { decodeMaintenanceJson } from "../../daemon/src/api/update-maintenance-auth.ts";
import { acquireDaemonLease, acquireMaintenanceLock, createMaintenanceScratch, waitDaemonLeaseFree } from "../../daemon/src/release/maintenance-lock.ts";
import { lockServiceJob, serviceJob, type LockedServiceJob, type ServiceJobOptions } from "./service-job.ts";
import { retargetInstalledService, serviceFile, servicePath } from "./service.ts";
import { assertReleaseIdentity, prepareReleaseTree, releaseTreeIdentity, type PreparedRelease } from "../../daemon/src/release/artifact.ts";

type UpdateHealth = { version?: string; pid?: number; draining?: boolean; homeId?: string };

/**
 * Controlled update / rollback (#27, v4-2). The updater runs in the CLI, not in
 * the daemon: it stages a release under `CAFE_HOME/releases/<version>`, drains
 * and stops the daemon, atomically switches the `current` symlink, starts the
 * new code and health-checks it. A failed health check switches back to the
 * last-known-good release. Nothing here executes scripts from the package; it
 * only runs its `bin/cafe.js`.
 */

export interface UpdateLogEntry {
  at: number;
  /** Round 171: `follow` is an apply of the hub's release (`cafe update follow`). */
  action: "apply" | "rollback" | "follow";
  ok: boolean;
  from?: string;
  to?: string;
  error?: string;
}

export interface UpdateState {
  current?: string;
  lastGood?: string;
  /** The managed release that was healthy before the current successful apply. */
  previousGood?: string;
  pending?: string;
  updatedAt: number;
  log: UpdateLogEntry[];
}

export interface HealthResult {
  ok: boolean;
  version?: string;
  error?: string;
}

export interface ApplyResult {
  ok: boolean;
  from?: string;
  to: string;
  switched: boolean;
  health: HealthResult;
  rolledBack: boolean;
  drained?: { waitedMs: number; openThreads: number; retryable: string[] };
  /** #319 v17 §3.E: the pre-update database copy, when one was taken. */
  backup?: string;
  warning?: string;
}

const releasesDir = (home: string) => join(home, "releases");
const currentLink = (home: string) => join(home, "current");
const stateFile = (home: string) => join(home, "update.json");

/** Where the pre-update backup of the database for `to` lives (only when one was taken). */
export const preUpdateBackup = (home: string, to: string) => join(home, "backups", `${to}-pre-update`);

/**
 * #319 v17 §3.E: copy `cafe.db`, its WAL and SHM while the daemon is stopped, before new code touches
 * the schema. A migration that fails, or a person who wants the old content back, then has the exact
 * bytes this release started from. Returns the directory, or throws when the copy is incomplete —
 * half a backup is worse than none. A home with no `cafe.db` yet (first start) needs none.
 */
export function backUpDatabase(home: string, to: string): string | undefined {
  const db = join(home, "cafe.db");
  if (!existsSync(db)) return undefined;
  const preferred = preUpdateBackup(home, to);
  mkdirSync(join(home, "backups"), { recursive: true });
  let dir = preferred;
  try {
    mkdirSync(dir, { mode: 0o700 });
  } catch (error) {
    // A retry after migration must never destroy the only pre-migration copy.
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    dir = mkdtempSync(`${preferred}-`);
  }
  for (const name of ["cafe.db", "cafe.db-wal", "cafe.db-shm"]) {
    const from = join(home, name);
    if (existsSync(from)) copyFileSync(from, join(dir, name));
  }
  for (const name of ["cafe.db", "cafe.db-wal", "cafe.db-shm"]) {
    const from = join(home, name);
    if (existsSync(from) && statSync(join(dir, name)).size !== statSync(from).size) throw new Error(`backup_incomplete: ${name} was not copied whole to ${dir}`);
  }
  writeFileSync(join(dir, "backup.json"), `${JSON.stringify({ at: Date.now(), release: to, home }, null, 2)}\n`);
  return dir;
}

export function readUpdateState(home: string): UpdateState {
  try {
    const s = JSON.parse(readFileSync(stateFile(home), "utf8")) as UpdateState;
    return { ...s, log: Array.isArray(s.log) ? s.log : [] };
  } catch {
    return { updatedAt: 0, log: [] };
  }
}

function writeUpdateState(home: string, s: UpdateState): void {
  writeFileSync(stateFile(home), `${JSON.stringify({ ...s, log: s.log.slice(-50) }, null, 2)}\n`);
}

function logEntry(state: UpdateState, e: UpdateLogEntry): UpdateLogEntry[] {
  return [...state.log, e].slice(-50);
}

async function readSmallJson(res: Response, decode = (bytes: Buffer): unknown => JSON.parse(bytes.toString("utf8"))): Promise<Record<string, unknown> | undefined> {
  if (!res.ok || !res.body) { await res.body?.cancel(); return undefined; }
  const stream = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await stream.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_HTTP_JSON_BYTES) { await stream.cancel(); return undefined; }
      chunks.push(value);
    }
    const parsed = decode(Buffer.concat(chunks, size));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined;
  } finally { stream.releaseLock(); }
}

/** Validate compatibility with the old drain route; this does not authenticate the predecessor. */
async function drainPredecessor(base: string, timeoutMs: number): Promise<NonNullable<ApplyResult["drained"]>> {
  try {
    const res = await fetch(`${base}/api/drain`, {
      method: "POST",
      redirect: "error",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ timeoutMs }),
      signal: AbortSignal.timeout(timeoutMs + DRAIN_RESPONSE_ALLOWANCE_MS),
    });
    const body = await readSmallJson(res, (bytes) => decodeMaintenanceJson(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes)));
    if (body) {
      const { waitedMs, openThreads, retryable } = body;
      if (typeof waitedMs === "number" && Number.isFinite(waitedMs) && waitedMs >= 0 &&
          typeof openThreads === "number" && Number.isSafeInteger(openThreads) && openThreads >= 0 &&
          Array.isArray(retryable) && retryable.every((id): id is string => typeof id === "string" && !!id.trim()) &&
          (retryable.length === 0) === (openThreads === 0) && retryable.length <= openThreads &&
          new Set(retryable).size === retryable.length) {
        return { waitedMs, openThreads, retryable };
      }
    }
  } catch { /* A lost or ambiguous response cannot authorize publication. */ }
  throw new Error("update_drain_unconfirmed: the previous daemon may still be draining; no stop was requested and no release was switched");
}

async function health(base: string, expectedHomeId?: string, timeoutMs = 2000): Promise<UpdateHealth | undefined> {
  try {
    const body = await readSmallJson(await fetch(`${base}/api/health`, { redirect: "error", signal: AbortSignal.timeout(timeoutMs) }));
    if (!body || (expectedHomeId && body.homeId !== expectedHomeId)) return undefined;
    const { version, pid, homeId, draining } = body;
    return { version: typeof version === "string" ? version : undefined,
      pid: typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0 ? pid : undefined,
      homeId: typeof homeId === "string" ? homeId : undefined, draining: typeof draining === "boolean" ? draining : undefined };
  } catch {
    return undefined;
  }
}

/** The writer target is local configuration, not the CLI's general-purpose daemon address. */
export function resolveUpdateEndpoint(home: string, mutation = false): string {
  const { port } = loadConfig(home);
  if (port < 1 || port > 65535) {
    throw new Error("update_endpoint_unavailable: configure a fixed daemon port and restart that Home before updating");
  }
  const base = `http://127.0.0.1:${port}`;
  const override = mutation && process.env.CAFE_DAEMON;
  if (override) {
    let matches = false;
    try {
      const requested = new URL(override.includes("://") ? override : `http://${override}`);
      if (requested.hostname === "localhost") requested.hostname = "127.0.0.1";
      matches = requested.href === `${new URL(base).origin}/`;
    } catch { /* malformed override cannot select this Home */ }
    if (!matches) throw new Error("update_endpoint_mismatch: update only operates on the configured local CAFE_HOME; unset CAFE_DAEMON and verify the Home before retrying");
  }
  return base;
}

type UpdateEndpoint = { base: string; verifyConfigured?: (drained?: boolean) => void };

function updateEndpoint(home: string, fixtureBase?: string, expectedEndpoint?: string): UpdateEndpoint {
  if (fixtureBase !== undefined) return { base: fixtureBase };
  const base = resolveUpdateEndpoint(home, true);
  if (expectedEndpoint !== undefined && expectedEndpoint !== base) {
    throw new Error("update_endpoint_changed: the configured daemon endpoint changed before the update began; no release was switched");
  }
  return {
    base,
    verifyConfigured(drained) {
      try { if (resolveUpdateEndpoint(home) === base) return; } catch { /* the configured endpoint is no longer usable */ }
      throw new Error(`update_endpoint_changed: the local daemon endpoint changed during the update${drained ? "; the predecessor may still be draining" : ""}; no release was switched by this step`);
    },
  };
}

// A positive witness disproves the legacy offline assumption. Absence of these witnesses alone
// is not a native quiescence proof. Never remove or signal a process on the basis of a PID marker.
function assertNoObservedWriter(home: string, jobLock?: LockedServiceJob): void {
  const job = jobLock?.inspect(home);
  if (job && (job.kind === "unknown" || job.kind === "foreign" || (job.kind === "owned" && job.active))) {
    throw new Error("update_writer_unconfirmed: the service job may still write this Home; verify it before switching releases");
  }
  let pid: number;
  try { pid = Number(readFileSync(join(home, "daemon.lock"), "utf8")); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw new Error("update_writer_unconfirmed: cannot read this Home's daemon PID marker", { cause: error });
  }
  if (!Number.isSafeInteger(pid) || pid <= 0 || processAlive(pid)) {
    throw new Error("update_writer_unconfirmed: this Home's daemon PID marker is unresolved; verify the daemon before switching releases");
  }
}

async function assertConfiguredPublication(endpoint: UpdateEndpoint, home: string, jobLock?: LockedServiceJob, drained = false): Promise<void> {
  if (!endpoint.verifyConfigured) return;
  endpoint.verifyConfigured(drained);
  if (await health(endpoint.base)) throw new Error("update_writer_unconfirmed: a daemon still answers at the configured endpoint; no release was switched by this step");
  endpoint.verifyConfigured(drained);
  assertNoObservedWriter(home, jobLock);
}

async function assertDaemonOwnership(base: string, home: string): Promise<void> {
  const observed = await health(base);
  if (observed && observed.homeId !== homeId(home)) {
    throw new Error(`daemon_foreign: the daemon on ${base} belongs to another CAFE_HOME; refusing to drain or switch`);
  }
}

function runCli(dir: string, args: string[], probeHome: string): string {
  return execFileSync(process.execPath, [resolve(dir, "bin", "cafe.js"), ...args], {
    cwd: probeHome,
    env: { ...process.env, TMPDIR: probeHome, TMP: probeHome, TEMP: probeHome, CAFE_HOME: probeHome, CAFE_DAEMON: "", CAFE_TOKEN: "", CAFE_DISCOVERY: "0" },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 5000,
    killSignal: "SIGKILL",
  }).trim();
}

async function confirmStopTarget(endpoint: UpdateEndpoint, before: UpdateHealth, drained = false): Promise<{ pid: number; homeId: string }> {
  endpoint.verifyConfigured?.(drained);
  const now = await health(endpoint.base);
  endpoint.verifyConfigured?.(drained);
  if (!before.pid || !before.homeId || now?.homeId !== before.homeId || now.pid !== before.pid) {
    throw new Error(`update_writer_unconfirmed: the configured daemon changed or could not be identified; no stop was requested${drained ? "; the predecessor may still be draining" : ""}`);
  }
  return { pid: before.pid, homeId: before.homeId };
}

async function stopDaemon(base: string, expected?: { pid: number; homeId: string }): Promise<boolean> {
  let acknowledged = false;
  try {
    const headers = expected && { "x-cafe-expected-pid": String(expected.pid), "x-cafe-expected-home": expected.homeId };
    const body = await readSmallJson(await fetch(`${base}/api/shutdown`, { headers, method: "POST", redirect: "error", signal: AbortSignal.timeout(3000) }));
    acknowledged = body?.ok === true && (!expected || (body.pid === expected.pid && body.homeId === expected.homeId));
  } catch {
    // Already gone, or the stop cannot be attributed to this request.
  }
  const deadline = performance.now() + 10_000;
  while (performance.now() < deadline && await health(base, undefined, Math.max(1, Math.min(2000, Math.floor(deadline - performance.now()))))) {
    await new Promise((r) => setTimeout(r, 100));
  }
  return acknowledged;
}

function startDaemon(dir: string, home: string): void {
  // The updater already owns the service-job lock. `daemon start` makes its own
  // service decision and would try to acquire that lock a second time.
  const child = spawn(process.execPath, [join(dir, "bin", "cafe.js"), "daemon", "run"], {
    env: { ...process.env, CAFE_HOME: home },
    detached: true,
    stdio: "ignore",
  });
  child.unref();
}

/**
 * Start the release `current` points at. On a service-managed machine the unit is
 * retargeted at `current/bin/cafe.js` first: launchd/systemd would otherwise
 * restart the old entry and the health check would see the old version (#27).
 * A failed managed start is reported, never replaced by an unsupervised spawn.
 */
function startRelease(home: string, version: string, locked?: LockedServiceJob, ensureRunning = false, endpoint?: UpdateEndpoint): { ok: boolean; error?: string } {
  try { endpoint?.verifyConfigured?.(); }
  catch (error) { return { ok: false, error: `${(error as Error).message}; ${version} was selected but not started` }; }
  const bin = join(currentLink(home), "bin", "cafe.js");
  if (locked) {
    try {
      const observed = locked.inspect(home);
      if (observed.kind === "absent") {
        startDaemon(join(releasesDir(home), version), home);
        return { ok: true };
      }
      if (observed.kind !== "owned") return { ok: false, error: `service_job_${observed.kind}: ${observed.detail}` };
      const f = serviceFile({
        platform: observed.job.platform,
        node: observed.node ?? process.execPath,
        bin,
        cafeHome: home,
        path: observed.path ?? servicePath(process.env.PATH),
        home: observed.job.accountHome,
        label: observed.job.label,
      });
      locked.retarget(home, f);
      // A unit that was running before the stop may be disabled (started by hand). Retarget
      // preserves enablement, so start it explicitly without enabling it.
      if (ensureRunning) {
        const after = locked.inspect(home);
        if (after.kind === "owned" && !after.active) locked.start(home);
      }
      return { ok: true };
    } catch (error) {
      return { ok: false, error: (error as Error).message };
    }
  }
  try {
    if (retargetInstalledService(home, bin) === "retargeted") return { ok: true };
  } catch (error) {
    return { ok: false, error: (error as Error).message };
  }
  startDaemon(join(releasesDir(home), version), home);
  return { ok: true };
}

function serviceWasActive(locked: LockedServiceJob | undefined, home: string): boolean {
  if (!locked) return false;
  const observed = locked.inspect(home);
  return observed.kind === "owned" && observed.active;
}

/** Refuse before draining, stopping or switching when the service job belongs to another Home. */
function assertServiceReleaseAllowed(home: string, locked?: LockedServiceJob): void {
  if (!locked) return;
  const observed = locked.inspect(home);
  if (observed.kind === "foreign") throw new Error(`service_job_foreign: ${observed.detail}; refusing before drain`);
  if (observed.kind === "unknown") {
    throw new Error(`service_job_unknown: ${observed.detail}; refusing before drain`);
  }
}

async function waitHealthy(base: string, version: string, timeoutMs: number, expectedHomeId?: string): Promise<HealthResult> {
  const start = Date.now();
  let last = "no health response";
  while (Date.now() - start < timeoutMs) {
    const h = await health(base, expectedHomeId);
    if (h) {
      if (h.version !== version) last = `health reports ${h.version ?? "unknown"}, expected ${version}`;
      else {
        try {
          const snap = await fetch(`${base}/api/snapshot`, { redirect: "error", signal: AbortSignal.timeout(3000) });
          if (snap.ok) return { ok: true, version };
          last = `snapshot returned HTTP ${snap.status}`;
        } catch (err) {
          last = `snapshot failed: ${(err as Error).message}`;
        }
      }
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  return { ok: false, error: last };
}

/** Atomically point `current` at a release directory. */
export function switchCurrent(home: string, version: string): void {
  const target = join(releasesDir(home), version);
  if (!existsSync(target)) throw new Error(`release ${version} is not staged`);
  const tmp = join(home, `.current-${randomUUID()}`);
  symlinkSync(target, tmp, "dir");
  renameSync(tmp, currentLink(home));
}

export function currentTarget(home: string): string | undefined {
  try {
    return readlinkSync(currentLink(home));
  } catch {
    return undefined;
  }
}

export interface ApplyOptions {
  home: string;
  /** In-process fixtures only. The public CLI always uses the configured local endpoint. */
  base?: string;
  /** Previously selected configured endpoint, when the CLI acquired a package first. */
  expectedEndpoint?: string;
  file: string;
  sha256?: string;
  /**
   * Round 171 (#27): the protocol the release must speak. Default: this cafe's own, so `update apply`
   * never crosses a protocol change; `cafe update follow` passes the hub's (the network's) protocol.
   */
  protocol?: number;
  /** How the log records it (`follow` for the hub's release). */
  action?: "apply" | "follow";
  drainTimeoutMs?: number;
  healthTimeoutMs?: number;
  /** Tests isolate the service job; production uses the OS account's real job. */
  serviceJobOptions?: ServiceJobOptions;
}

export async function applyUpdate(opts: ApplyOptions): Promise<ApplyResult> {
  if (opts.drainTimeoutMs !== undefined && (!Number.isInteger(opts.drainTimeoutMs) || opts.drainTimeoutMs < 0 || opts.drainTimeoutMs > MAX_DRAIN_MS)) {
    throw new Error(`drainTimeoutMs must be an integer from 0 to ${MAX_DRAIN_MS}`);
  }
  if (opts.healthTimeoutMs !== undefined && (!Number.isInteger(opts.healthTimeoutMs) || opts.healthTimeoutMs < 1 || opts.healthTimeoutMs > MAX_TIMER_MS)) {
    throw new Error(`healthTimeoutMs must be an integer from 1 to ${MAX_TIMER_MS}`);
  }
  const endpoint = updateEndpoint(opts.home, opts.base, opts.expectedEndpoint);
  const release = acquireMaintenanceLock(opts.home);
  const job = serviceJob(opts.home, opts.serviceJobOptions);
  let jobLock: ReturnType<typeof lockServiceJob> | undefined;
  try {
    jobLock = job ? lockServiceJob(job, opts.serviceJobOptions) : undefined;
    assertServiceReleaseAllowed(opts.home, jobLock?.locked);
    await assertDaemonOwnership(endpoint.base, opts.home);
    return await applyLocked(opts, endpoint, jobLock?.locked, serviceWasActive(jobLock?.locked, opts.home));
  } finally {
    jobLock?.release();
    release();
  }
}

type StagedUpdate = { to: string; warning: string | undefined; artifact: PreparedRelease };

function stageUpdate({ home, file, sha256, protocol = PROTOCOL_VERSION }: ApplyOptions): StagedUpdate {
  let warning: string | undefined;
  const scratch = createMaintenanceScratch(home, "cafe-release-");
  try {
    const archive = join(scratch, "release.tgz");
    try {
      copyFileSync(file, archive);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new Error(`no such release file: ${file}`);
      throw error;
    }
    chmodSync(archive, 0o400);
    if (sha256) {
      const actual = createHash("sha256").update(readFileSync(archive)).digest("hex");
      if (actual !== sha256.toLowerCase()) throw new Error("checksum_mismatch: the release file does not match --sha256");
    } else {
      warning = "no --sha256 given; the release was not checksum-verified";
    }

    const metadata = execFileSync("tar", ["-xzOf", archive, "package/package.json"], { encoding: "utf8" });
    const pkg = JSON.parse(metadata) as { name?: unknown; version?: unknown } | null;
    if (pkg?.name !== "@blrbiran/cafe") throw new Error(`bad_package: expected @blrbiran/cafe, got ${pkg?.name ?? "(none)"}`);
    if (typeof pkg.version !== "string" || !/^\d+\.\d+\.\d+[a-zA-Z0-9.+-]*$/.test(pkg.version)) {
      throw new Error(`bad_version: ${pkg.version ?? "(none)"}`);
    }
    const to = pkg.version;

    const unpacked = join(scratch, "package");
    const probeHome = join(scratch, "probe");
    mkdirSync(unpacked);
    mkdirSync(probeHome);
    execFileSync("tar", ["-xzf", archive, "-C", unpacked, "--strip-components=1"]);
    // The installed root has always used the private staging directory's mode.
    chmodSync(unpacked, 0o700);
    const identity = releaseTreeIdentity(unpacked);
    for (const f of ["package.json", "bin/cafe.js", "dist/cli.js", "web/index.html"]) {
      if (!statSync(join(unpacked, f), { throwIfNoEntry: false })?.isFile()) throw new Error(`bad_package: missing file ${f}`);
    }
    if (readFileSync(join(unpacked, "package.json"), "utf8") !== metadata) {
      throw new Error("bad_package: extracted package.json differs from archive metadata");
    }
    const stagedVersion = runCli(unpacked, ["--version"], probeHome);
    assertReleaseIdentity(unpacked, identity, "during the version probe");
    const stagedProtocol = Number(runCli(unpacked, ["protocol-version"], probeHome));
    assertReleaseIdentity(unpacked, identity, "during the protocol probe");
    if (stagedVersion !== to) throw new Error(`bad_package: package.json says ${to}, CLI says ${stagedVersion}`);
    // A protocol change cannot be applied Host by Host in place: a Host on the new protocol refuses
    // every peer still on the old one. Say exactly how to upgrade instead (#319 v10, review I6).
    if (stagedProtocol !== protocol) {
      throw new Error(protocol === PROTOCOL_VERSION
        ? `protocol_mismatch: the release speaks protocol ${stagedProtocol}, this cafe speaks ${PROTOCOL_VERSION}, so \`cafe update apply\` will not install it. ` +
          `On a machine that uses a hub, cafe update follow installs the hub's release; see ${PROTOCOL_UPGRADE_GUIDE}.`
        : `protocol_mismatch: the release speaks protocol ${stagedProtocol}, but its hub said ${protocol}; it was not installed`);
    }
    return { to, warning, artifact: prepareReleaseTree(unpacked, join(releasesDir(home), to), identity) };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

async function applyLocked(opts: ApplyOptions, endpoint: UpdateEndpoint, jobLock?: LockedServiceJob, ensureRunning = false): Promise<ApplyResult> {
  const staged = stageUpdate(opts);
  try {
    return await applyStaged(opts, staged, endpoint, jobLock, ensureRunning);
  } finally {
    staged.artifact.dispose();
  }
}

async function applyStaged(opts: ApplyOptions, { to, warning, artifact }: StagedUpdate, endpoint: UpdateEndpoint, jobLock: LockedServiceJob | undefined, ensureRunning: boolean): Promise<ApplyResult> {
  const { home, drainTimeoutMs = 30_000, healthTimeoutMs = 30_000 } = opts;
  const { base } = endpoint;
  endpoint.verifyConfigured?.();
  const state = readUpdateState(home);
  const before = await health(base, homeId(home));
  if (endpoint.verifyConfigured && !before) assertNoObservedWriter(home, jobLock);
  const from = before?.version ?? state.current;
  let drained: ApplyResult["drained"];
  if (before) {
    endpoint.verifyConfigured?.();
    drained = await drainPredecessor(base, drainTimeoutMs);
    const expected = endpoint.verifyConfigured ? await confirmStopTarget(endpoint, before, true) : undefined;
    await stopDaemon(base, expected);
  }
  // HTTP silence is not stop proof. Hold the Home lease through backup and publication; a
  // probe that saw the lease free doesn't prevent another writer from starting in between.
  await waitDaemonLeaseFree(home);
  const releaseWriter = acquireDaemonLease(home);
  let backup: string | undefined;
  try {
    await assertConfiguredPublication(endpoint, home, jobLock, !!drained);
    // Reject a changed artifact before claiming the first usable pre-migration backup.
    artifact.publish();
    backup = backUpDatabase(home, to);
    endpoint.verifyConfigured?.(!!drained);
    writeUpdateState(home, { ...state, pending: to, updatedAt: Date.now() });
    switchCurrent(home, to);
  } finally {
    releaseWriter();
  }
  const started = startRelease(home, to, jobLock, ensureRunning, endpoint);
  const hr = started.ok ? await waitHealthy(base, to, healthTimeoutMs, homeId(home)) : { ok: false, error: started.error };
  if (hr.ok) {
    const previousGood = state.lastGood === to ? state.previousGood : state.lastGood;
    writeUpdateState(home, { current: to, lastGood: to, previousGood, updatedAt: Date.now(), log: logEntry(state, { at: Date.now(), action: opts.action ?? "apply", ok: true, from, to }) });
    return { ok: true, from, to, switched: true, health: hr, rolledBack: false, drained, ...(backup ? { backup } : {}), warning };
  }

  // Health check failed: go back to the previous / last-known-good release when it can open this
  // database (Round 170: the schema only moves forward, so that is the one static check). When it
  // cannot, nothing is restored automatically: the candidate stays current and the report names the
  // pre-update copy, whose use would lose what was written since (a person decides).
  const back = state.current ?? state.lastGood;
  if (back && existsSync(join(releasesDir(home), back))) {
    try {
      await switchRollback(home, endpoint, to, back, jobLock);
    } catch (error) {
      const refusal = (error as Error).message;
      writeUpdateState(home, { current: to, lastGood: state.lastGood, previousGood: state.previousGood, updatedAt: Date.now(), log: logEntry(state, { at: Date.now(), action: opts.action ?? "apply", ok: false, from, to, error: hr.error }) });
      // A refusal normally comes before anything is stopped; if the candidate was already stopped,
      // start it again (best effort) so the Home is not left without a daemon.
      const running = !!(await health(base, homeId(home)));
      const again = running ? undefined : startRelease(home, to, jobLock, ensureRunning, endpoint);
      const message = [warning, refusal, `the candidate ${to} is still the current release${again ? (again.ok ? " and was started again" : `; starting it again failed: ${again.error}`) : ""}; check the daemon status and recover forward`].filter(Boolean).join("; ");
      return { ok: false, from, to, switched: true, health: hr, rolledBack: false, drained, ...(backup ? { backup } : {}), warning: message };
    }
    const restarted = startRelease(home, back, jobLock, ensureRunning, endpoint);
    const old = restarted.ok ? await waitHealthy(base, back, healthTimeoutMs, homeId(home)) : { ok: false, error: restarted.error };
    writeUpdateState(home, {
      current: back,
      lastGood: state.lastGood ?? back,
      previousGood: state.previousGood,
      updatedAt: Date.now(),
      log: logEntry(state, { at: Date.now(), action: opts.action ?? "apply", ok: false, from, to, error: hr.error }),
    });
    const rollbackWarning = [backup ? `database backup kept at ${backup} (an older release cannot open a migrated database; restore this copy to go back)` : "", old.ok ? "" : `rollback health: ${old.error}`].filter(Boolean).join("; ");
    return { ok: false, from, to, switched: true, health: hr, rolledBack: old.ok, drained, ...(backup ? { backup } : {}), warning: [warning, rollbackWarning].filter(Boolean).join("; ") || undefined };
  }
  writeUpdateState(home, { ...state, pending: undefined, updatedAt: Date.now(), log: logEntry(state, { at: Date.now(), action: opts.action ?? "apply", ok: false, from, to, error: hr.error }) });
  return { ok: false, from, to, switched: true, health: hr, rolledBack: false, drained, warning };
}

type RollbackOptions = { home: string; base?: string; healthTimeoutMs?: number; serviceJobOptions?: ServiceJobOptions };

export async function rollbackUpdate(opts: RollbackOptions): Promise<ApplyResult> {
  const endpoint = updateEndpoint(opts.home, opts.base);
  const release = acquireMaintenanceLock(opts.home);
  const job = serviceJob(opts.home, opts.serviceJobOptions);
  let jobLock: ReturnType<typeof lockServiceJob> | undefined;
  try {
    jobLock = job ? lockServiceJob(job, opts.serviceJobOptions) : undefined;
    assertServiceReleaseAllowed(opts.home, jobLock?.locked);
    await assertDaemonOwnership(endpoint.base, opts.home);
    return await rollbackLocked(opts, endpoint, jobLock?.locked, serviceWasActive(jobLock?.locked, opts.home));
  } finally {
    jobLock?.release();
    release();
  }
}

async function rollbackLocked(opts: RollbackOptions, endpoint: UpdateEndpoint, jobLock?: LockedServiceJob, ensureRunning = false): Promise<ApplyResult> {
  const { home, healthTimeoutMs = 30_000 } = opts;
  const { base } = endpoint;
  const state = readUpdateState(home);
  // Older state files did not record the previous healthy release separately. Ignore failed
  // applies and same-version reinstalls, but never cross the previous successful rollback.
  const lastRollback = state.log.findLastIndex((entry) => entry.action === "rollback" && entry.ok);
  const earlierApply = state.log.slice(lastRollback + 1).findLast((entry) =>
    (entry.action === "apply" || entry.action === "follow") && entry.ok && entry.to === state.current && entry.from !== entry.to);
  const from = earlierApply?.from;
  const legacyPrevious = from && /^\d+\.\d+\.\d+[a-zA-Z0-9.+-]*$/.test(from)
    && existsSync(join(releasesDir(home), from)) ? from : undefined;
  // After a refused fallback, current names the failed candidate while lastGood is still the
  // release the user needs. previousGood is only meaningful relative to lastGood.
  const back = state.current && state.lastGood && state.current !== state.lastGood
    ? state.lastGood : state.previousGood ?? legacyPrevious ?? state.lastGood;
  const releaseDir = back && join(releasesDir(home), back);
  if (!back || !releaseDir || !existsSync(releaseDir)) throw new Error("no last-known-good release to roll back to");
  const migratedTo = state.current ?? back;
  const before = await switchRollback(home, endpoint, migratedTo, back, jobLock);
  const started = startRelease(home, back, jobLock, ensureRunning, endpoint);
  const hr = started.ok ? await waitHealthy(base, back, healthTimeoutMs, homeId(home)) : { ok: false, error: started.error };
  writeUpdateState(home, {
    current: back,
    lastGood: hr.ok ? back : state.lastGood,
    updatedAt: Date.now(),
    log: logEntry(state, { at: Date.now(), action: "rollback", ok: hr.ok, from: before?.version, to: back, error: hr.error }),
  });
  return { ok: hr.ok, from: before?.version, to: back, switched: true, health: hr, rolledBack: hr.ok };
}

async function switchRollback(home: string, endpoint: UpdateEndpoint, candidate: string, back: string, jobLock?: LockedServiceJob): Promise<UpdateHealth | undefined> {
  const { base } = endpoint;
  endpoint.verifyConfigured?.();
  const releaseDir = join(releasesDir(home), back);
  // Don't stop an answering candidate if the predecessor cannot open its database.
  const { target } = assertReleaseCanOpen(home, releaseDir, back, candidate);
  const before = await health(base, homeId(home));
  if (endpoint.verifyConfigured && !before) assertNoObservedWriter(home, jobLock);
  const stopTarget = before && endpoint.verifyConfigured ? await confirmStopTarget(endpoint, before) : undefined;
  if (before) await stopDaemon(base, stopTarget);
  await waitDaemonLeaseFree(home);
  const release = acquireDaemonLease(home);
  try {
    await assertConfiguredPublication(endpoint, home, jobLock);
    // The schema moves only when a daemon opens the database, so this repeats the first check on what
    // is now quiescent (one file read; the predecessor's ceiling is already known).
    assertReleaseCanOpen(home, releaseDir, back, candidate, target);
    endpoint.verifyConfigured?.();
    switchCurrent(home, back);
    return before;
  } finally {
    release();
  }
}

function diskSchema(file: string): number | undefined {
  if (!existsSync(file)) return undefined;
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return Number(db.prepare("PRAGMA user_version").get()!.user_version);
  } finally {
    db.close();
  }
}

/**
 * Can `releaseDir` open this Home's database? Shared by the explicit rollback and the automatic
 * fallback so both refuse an incompatible downgrade the same way. `target`: the release's ceiling,
 * when already probed (`cafe schema-version` of that release).
 */
function assertReleaseCanOpen(home: string, releaseDir: string, release: string, migratedTo: string, target = targetSchema(home, releaseDir)): { schema?: number; target?: number } {
  const schema = diskSchema(join(home, "cafe.db"));
  if (schema !== undefined && target === undefined) {
    throw new Error(`schema_unknown: cannot verify that ${release} opens this database (schema ${schema}); no version was switched`);
  }
  if (schema !== undefined && target !== undefined && target < schema) {
    const backup = compatibleBackup(home, migratedTo, target);
    throw new Error(
      `schema_too_new: this database is at schema ${schema} and release ${release} opens at most ${target}; an older release cannot open it. ` +
        (backup ? `A compatible pre-update copy is at ${backup}. Review writes made since this backup before restoring it.` : "No compatible pre-update copy was verified; keep the existing database and recover forward."),
    );
  }
  return { schema, target };
}

function compatibleBackup(home: string, migratedTo: string, target: number): string | undefined {
  const dir = preUpdateBackup(home, migratedTo);
  if (!existsSync(join(dir, "backup.json"))) return undefined;
  try {
    const schema = diskSchema(join(dir, "cafe.db"));
    return schema !== undefined && schema <= target ? dir : undefined;
  } catch {
    // An incomplete or unreadable copy is not a recovery instruction.
    return undefined;
  }
}

/** The highest schema a staged release's CLI reports (`cafe schema-version`), or undefined. */
function targetSchema(home: string, releaseDir: string): number | undefined {
  const probeHome = createMaintenanceScratch(home, "cafe-schema-");
  try {
    const n = Number(runCli(releaseDir, ["schema-version"], probeHome));
    return Number.isInteger(n) && n > 0 ? n : undefined;
  } catch {
    return undefined;
  } finally {
    rmSync(probeHome, { recursive: true, force: true });
  }
}

export async function updateStatus(home: string, fixtureBase?: string) {
  const state = { ...readUpdateState(home), currentTarget: currentTarget(home) };
  let base: string;
  try { base = fixtureBase ?? resolveUpdateEndpoint(home); }
  catch (error) { return { ...state, running: undefined, runningUnconfirmed: (error as Error).message }; }
  const h = await health(base);
  if (!h) return { ...state, running: undefined, runningUnconfirmed: "no valid Health response from the configured endpoint" };
  if (h.homeId !== homeId(home)) return { ...state, running: undefined, runningUnconfirmed: "the configured endpoint did not identify this Home" };
  return { ...state, running: { version: h.version, pid: h.pid, draining: !!h.draining }, runningUnconfirmed: undefined };
}

export async function checkUpdate(home: string) {
  const h = await health(resolveUpdateEndpoint(home), homeId(home));
  let latest: string | undefined;
  try {
    latest = execFileSync("npm", ["view", "@blrbiran/cafe", "version"], { encoding: "utf8", timeout: 15_000, stdio: ["ignore", "pipe", "pipe"] }).trim();
  } catch {
    latest = undefined;
  }
  return { running: h?.version, latest, upToDate: !!latest && !!h?.version && compareVersions(h.version, latest) >= 0 };
}

/**
 * The text of `cafe update check` (Round 171, walkthrough P1-1). Never offers an older release, and
 * never `cafe update apply`: almost every release changes the protocol, which `apply` cannot cross.
 * A machine that uses a hub runs the hub's release, so its step is upgrading the hub.
 */
export function describeUpdateCheck(c: { running?: string; latest?: string }, opts: { usesHub: boolean; checkout?: boolean }): string {
  const lines = [`running: ${c.running ?? "not running"}`, `latest:  ${c.latest ?? "(npm unreachable)"}`];
  if (!c.running || !c.latest) return lines.join("\n");
  const order = compareVersions(c.running, c.latest);
  if (order > 0) lines.push(`this machine runs a release newer than the latest on npm (${c.latest})`);
  else if (order === 0) lines.push("up to date");
  else if (opts.usesHub) lines.push(`${c.latest} is on npm; this machine runs its hub's release: upgrade the hub, and this machine follows it`);
  else if (opts.checkout) lines.push(`${c.latest} is on npm; this cafe runs from a Git checkout: git pull && npm ci there, then run any cafe command (it restarts the daemon on the new build)`);
  else lines.push(`a newer release is on npm: npm install -g @blrbiran/cafe@${c.latest}, then run any cafe command (it restarts the daemon on the new release)`);
  return lines.join("\n");
}