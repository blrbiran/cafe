import type { StoppedAgent } from "../../daemon/src/supervisor.ts";
import type { SupervisedWorker } from "@cafe/protocol/views";
import { spawn } from "node:child_process";
import { clock } from "./clock.ts";
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { processAlive } from "@cafe/protocol/local-daemon";
import { hubLink, onlineVersions, SubOrderFailure, type HubLinkInput, declineStartedNote, orderReplyView, subthreadReplyNote, type AgentRecord, type CancelResult, type DaemonRecord, type RoutingDecision, type TaskStopView, type ThreadEnvelope, type ThreadMeta } from "@cafe/protocol";
// Round 92 (#319 v9): import the light modules directly. The `@cafe/daemon` barrel loads the whole daemon
// (≈175 ms of the CLI's 250 ms start in a source run); the three commands that need it import it lazily.
import { closeNames } from "@cafe/protocol/suggest";
import { cafeHome, CONFIG_KEYS, ConfigValidationError, configApplyMode, configuredListenerPort, isConfigKey, configInitialized, foreignDaemonStep, homeId, loadConfig, parseRouterEdit, saveRootAddress, setConfigValue, stoppedMarker } from "../../daemon/src/config.ts";
import { assertRootAddress, ROOT_ADDRESS_NEXT } from "../../daemon/src/net/addresses.ts";
import { acquireWriterLease } from "../../daemon/src/writer-lease.ts";
import { readDaemonEndpoint } from "../../daemon/src/daemon-endpoint.ts";
import { KeyFileError, readKeyFile } from "../../daemon/src/key-file.ts";
import { OPERATOR_KEY_NEXT } from "../../daemon/src/api/operator-credentials.ts";
import { ORDER_OWNER_KEY_FILE } from "../../daemon/src/home-person.ts";
import { tlsPaths } from "../../daemon/src/tls/store.ts";
import { readTlsConfig } from "../../daemon/src/tls/trust.ts";
import { trustCaForClient } from "../../daemon/src/tls/bootstrap.ts";
import { daemonHttpUrl, isLoopbackAddr, isLoopbackHost } from "@cafe/protocol/urls";
import { PROTOCOL_VERSION } from "@cafe/protocol/version";
import { protocolAdvice, protocolRefusal } from "@cafe/protocol/protocol-advice";
import { isLoopbackDaemon, pinnedRootRequest, type DaemonRequest } from "./daemon-http.ts";
import { follow as followRun, type FollowOptions } from "./follow.ts";
import { apiErrorFields, CliError, parseCancelLinkedWork, PlainCliError } from "./errors.ts";
import { AttachmentReadError, AttachmentUploadError, uploadAttachment as uploadArtifact } from "@cafe/protocol/artifacts";
import { orderCloseNote } from "./order-close-note.ts";
import { callerDefaults, daemonSpawnEnv } from "./caller.ts";
import type { HomeManagement, LocalInstance } from "./local-management.ts";

/**
 * Round 92 (#319 v9 E2): the entry script and its directory, injected by main.ts before any command
 * is registered. `MAIN` must be the entry (`ensureDaemon` re-runs it as `daemon run`): in a source run
 * that is main.ts, in the release the single bundle, so it cannot be computed here (review CRITICAL).
 */
let entry: { main: string; here: string } | undefined;
export function initEntry(value: { main: string; here: string }): void {
  entry = value;
}
/** The entry script's directory (`bin/cafe.js` and `package.json` are found relative to it). */
export function entryHere(): string {
  return entryOf().here;
}
function entryOf(): { main: string; here: string } {
  if (!entry) throw new Error("cli/context.ts: initEntry() was not called");
  return entry;
}

// ---------------------------------------------------------------------------
// Daemon access
// ---------------------------------------------------------------------------

/** A bound listener hint is considered only while the same Home's PID marker still points to it. */
export function homeListenerHint(home: string, holder = lockHolder(home)) {
  const hint = readDaemonEndpoint(home);
  return hint && holder === hint.pid && hint.homeId === homeId(home) ? hint : undefined;
}

let replacedHint: string | undefined;

function implicitTarget(home = cafeHome()) {
  const hint = homeListenerHint(home);
  const target = { home, hint, origin: daemonHttpUrl(`127.0.0.1:${hint?.port ?? loadConfig(home).port}`) };
  if (!hint || replacedHint !== targetKey(target)) return target;
  return { home, hint: undefined, origin: daemonHttpUrl(`127.0.0.1:${configuredListenerPort(home) ?? loadConfig(home).port}`) };
}

export function base(): string {
  const configured = process.env.CAFE_DAEMON;
  if (configured) {
    if (/^https:\/\//i.test(configured)) {
      const caPath = tlsPaths(cafeHome(), "unused").caPath;
      if (isLoopbackDaemon(new URL(configured)) && existsSync(caPath)) trustCaForClient(readFileSync(caPath, "utf8"));
      return configured.replace(/\/+$/, "");
    }
    if (/^http:\/\//i.test(configured)) return configured.replace(/\/+$/, "");
    return daemonHttpUrl(configured);
  }
  return implicitTarget().origin;
}

let remoteRequest: { origin: string; result: Promise<DaemonRequest> } | undefined;
/**
 * The request that must work across a protocol bump: stopping the old daemon. `/api/health` is the
 * protocol probe itself (`probe: true`, only `checkProtocol` and `healthy`); every other health read
 * waits for this process's protocol check, which may restart this machine's daemon, but is never
 * refused by it (Round 171, walkthrough P2-1: a read sent in parallel showed the replaced daemon).
 */
const PROTOCOL_EXEMPT = new Set(["/api/shutdown"]);
type RequestOptions = { probe?: boolean; readOnly?: boolean };

export async function daemonRequest(path: string, init: RequestInit = {}, opts: RequestOptions = {}): Promise<Response> {
  init.signal?.throwIfAborted();
  // A name or ID of only dots survives encodeURIComponent, and the URL parser then drops path segments.
  const dots = path.split("?")[0]!.split("/").find((part) => part === "." || part === "..");
  if (dots) throw new CliError("bad_request", `"${dots}" is not a name or ID\nnext: cafe threads, cafe agents and cafe channel list show the ones in use`);
  // #382/#387: one gate for every request the CLI makes to a local daemon. Ownership used to be
  // checked at a handful of call sites; there were 33 `ensureDaemon()` and 23 `healthy()` sites, so
  // every audit found the next missing one. A local request now proves the answering daemon belongs
  // to this CAFE_HOME before it is sent. `/api/health` is the probe itself and stays open, and an
  // explicit CAFE_DAEMON says the caller chose the target.
  const local = process.env.CAFE_DAEMON ? undefined : implicitTarget();
  let endpoint = new URL(local?.origin ?? base());
  if (path === "/api/health") {
    if (!opts.probe && !opts.readOnly) {
      await requireProtocol().catch(() => undefined);
      endpoint = new URL(base()); // the user's terminal may have restarted an old release
    }
  } else {
    let target = local;
    for (let attempt = 0; ; attempt++) {
      const proof = target && await assertOwnDaemon(target, init.signal ?? undefined);
      if (!PROTOCOL_EXEMPT.has(path)) await requireProtocol({ origin: endpoint.origin, proof, readOnly: opts.readOnly, signal: init.signal ?? undefined });
      if (!target) break;
      const next = implicitTarget(target.home);
      if (targetKey(next) === targetKey(target) && (!next.hint || (proof?.pid === next.hint.pid && proof?.startedAt === next.hint.startedAt))) break;
      if (attempt) throw new CliError("daemon_changed", "the local daemon changed while checking it; no request was sent\nnext: retry the command");
      target = next;
      endpoint = new URL(next.origin);
    }
  }
  return requestAt(endpoint, path, init);
}

async function requestAt(endpoint: URL, path: string, init: RequestInit): Promise<Response> {
  if (isLoopbackDaemon(endpoint)) return fetch(`${endpoint.origin}${path}`, { ...init, redirect: "error" });
  if (remoteRequest?.origin !== endpoint.origin) {
    const config = loadConfig();
    const tls = readTlsConfig(config);
    const result = pinnedRootRequest(endpoint, {
      caPath: tls.ca ?? tlsPaths(cafeHome(), "unused").caPath,
      caFingerprint: tls.caFingerprint,
      rootHostId: tls.rootHostId,
    }).catch((err) => {
      if (remoteRequest?.result === result) remoteRequest = undefined;
      throw err;
    });
    remoteRequest = { origin: endpoint.origin, result };
  }
  return (await remoteRequest.result)(path, init);
}

/** #461: agents a person stopped on this daemon, with how they last ran (best effort: none on a failure). */
export function stoppedAgents(): Promise<StoppedAgent[]> {
  return api<StoppedAgent[]>("/api/baristas/stopped").catch(() => []);
}

function apiHeaders(extra?: HeadersInit): Headers {
  const headers = new Headers({ "content-type": "application/json" });
  if (process.env.CAFE_TOKEN) headers.set("authorization", `Bearer ${process.env.CAFE_TOKEN}`);
  new Headers(extra).forEach((value, key) => headers.set(key, value));
  return headers;
}

export async function api<T = any>(path: string, init: RequestInit = {}, opts: RequestOptions = {}): Promise<T> {
  return readApiResponse<T>(await daemonRequest(path, { ...init, headers: apiHeaders(init.headers) }, opts), path);
}

async function readApiResponse<T>(res: Response, path: string): Promise<T> {
  const body = await res.json().catch(() => ({} as { error?: unknown; message?: unknown }));
  if (!res.ok) {
    // #383: keep the daemon's code in its own field so `--json` consumers can branch on it.
    const { code, message } = apiErrorFields(body, String(res.status));
    const issues = Array.isArray((body as any)?.issues) ? (body as any).issues : undefined;
    const linkedWork = code === "stale_order" && path.endsWith("/cancel") ? parseCancelLinkedWork(body?.linkedWork) : undefined;
    // A refused delivery (nobody, or more than one, to give it to) reads as a sentence, without its code.
    const Failure = SubOrderFailure.safeParse(code).success && message ? PlainCliError : CliError;
    throw new Failure(code, message || code, issues, linkedWork);
  }
  return body as T;
}

export function orderOwnerKey(): string {
  const path = join(cafeHome(), ORDER_OWNER_KEY_FILE);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  try {
    writeFileSync(path, randomBytes(32).toString("hex"), { flag: "wx", mode: 0o600 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
  }
  return localKey(path, "owner_key_invalid", `restore it from a backup, or move it away and run the command again to make a new one (this machine then no longer counts as the owner of the questions asked before)`);
}

/** Read one of this Home's keys, or say what is wrong with the file and what to do. */
function localKey(path: string, invalid: string, next: string, missing?: { code: string; next: string }): string {
  try {
    return readKeyFile(path, (message) => console.error(`note: ${message}`));
  } catch (error) {
    if (!(error instanceof KeyFileError)) throw error;
    const how = error.reason === "missing" && missing ? missing : { code: invalid, next };
    throw new PlainCliError(how.code, `${error.message}\nnext: ${how.next}`);
  }
}

export function isLocalDaemon(): boolean {
  return isLoopbackHost(new URL(base()).hostname);
}

/** For a command that reads or changes the running daemon and must not start one. */
export async function requireRunning(): Promise<void> {
  if (await healthy()) return;
  if (process.env.CAFE_DAEMON) throw new PlainCliError("daemon_unreachable", `cannot reach the cafe daemon at ${process.env.CAFE_DAEMON}\nnext: check that address, or unset CAFE_DAEMON to use this machine's own`);
  throw new PlainCliError("daemon_stopped", "cafe daemon is not running\nnext: cafe daemon start");
}

/** The Order a command acts on: the one named, or else the Thread's current one. */
export async function orderOf(threadId: string, orderId?: string): Promise<string> {
  const target = orderId ?? (await api<{ meta: ThreadMeta }>(`/api/threads/${encodeURIComponent(threadId)}`)).meta.orderId;
  if (!target) throw new PlainCliError("not_found", `Thread ${threadId} has no Order\nnext: cafe thread ${threadId}`);
  return target;
}

export async function cancelOrder(threadId: string, orderId: string | undefined, operator = false): Promise<CancelResult & { threadId: string; orderId: string; cancelled: true }> {
  if (!isLocalDaemon()) throw new PlainCliError("wrong_host", "an Order is cancelled on the machine that holds it\nnext: run cafe cancel there");
  const thread = encodeURIComponent(threadId);
  const target = await orderOf(threadId, orderId);
  const headers: Record<string, string> = operator ? { "x-cafe-operator-key": localOperatorKey() } : { "x-cafe-order-owner": orderOwnerKey() };
  const result = await api<CancelResult>(`/api/threads/${thread}/orders/${encodeURIComponent(target)}/cancel`, { method: "POST", headers, redirect: "error" });
  return { ...result, threadId, orderId: target, cancelled: true };
}

/** #410: stop the whole task an Order belongs to, then wait briefly for the stop to be confirmed. */
export async function stopTask(threadId: string, orderId: string | undefined, operator = false, waitMs = 10_000): Promise<TaskStopView> {
  if (!isLocalDaemon()) throw new PlainCliError("wrong_host", "a task is stopped on the machine where it started\nnext: run cafe stop there");
  const thread = encodeURIComponent(threadId);
  const target = await orderOf(threadId, orderId);
  const headers: Record<string, string> = operator ? { "x-cafe-operator-key": localOperatorKey() } : { "x-cafe-order-owner": orderOwnerKey() };
  const path = `/api/threads/${thread}/orders/${encodeURIComponent(target)}/stop`;
  let view = await api<TaskStopView>(path, { method: "POST", headers, redirect: "error" });
  const until = Date.now() + waitMs;
  while (view.state === "stopping" && Date.now() < until) {
    await new Promise((r) => setTimeout(r, 500));
    view = await api<TaskStopView>(path);
  }
  return view;
}

export function localOperatorKey(): string {
  if (!isLocalDaemon()) throw new PlainCliError("wrong_host", "operator actions run on the machine that owns the daemon; its operator key is never sent to another one\nnext: run this command there");
  return localKey(join(cafeHome(), "operator.key"), "operator_key_invalid", OPERATOR_KEY_NEXT, {
    code: "operator_key_missing", next: `cafe daemon start creates it on a new Home; if it was lost, ${OPERATOR_KEY_NEXT}`,
  });
}

/** Why the last `healthy()` check failed, as an error code (ECONNREFUSED = nothing is listening). */
let lastHealthCode: string | undefined;
let lastHealthError: string | undefined;

export type DaemonHealth = { host: string; homeId?: string; version?: string; protocolVersion?: number; pid?: number; startedAt?: number };

let protocolChecked: { key: string; result: Promise<DaemonHealth> } | undefined;

/**
 * Refuse a daemon on another protocol (#319 v10 B1; Round 169: one release per network). Checked
 * once per process: `daemonRequest()` runs it before every request but the health probe and
 * shutdown, and a command that changes local files first calls it up front so it fails before them.
 *
 * #472 (Round 170): the CLI runs the files on disk, so right after a `git pull` or a reinstall this
 * machine's daemon still runs the previous build. When a person runs a command at a terminal, this
 * Home's own daemon speaks an older protocol, and no CAFE_DAEMON points elsewhere, the only useful
 * next step is restarting it, so the CLI does that (on stderr) and carries on. An agent's shell, a
 * script or `--json` gets the refusal and its next step instead: restarting the daemon that runs the
 * agent from inside its own command would cut its work off.
 */
export function requireProtocol(opts: { origin?: string; proof?: DaemonHealth | false; readOnly?: boolean; signal?: AbortSignal } = {}): Promise<DaemonHealth> {
  const proof = opts.proof || undefined;
  const key = JSON.stringify([opts.origin ?? base(), !!opts.readOnly, proof?.pid, proof?.startedAt, proof?.protocolVersion]);
  if (protocolChecked?.key !== key) {
    const result = checkProtocol(proof, !!opts.readOnly, opts.origin, opts.signal).catch((err: unknown) => {
      // An unreachable daemon is not an answer; the next call asks again.
      if (!(err instanceof CliError) && protocolChecked?.result === result) protocolChecked = undefined;
      throw err;
    });
    protocolChecked = { key, result };
  }
  return waitForProof(protocolChecked.result, opts.signal);
}

/** A caller's budget also bounds waiting on a shared ownership/protocol proof. */
async function waitForProof<T>(proof: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return proof;
  let abort: (() => void) | undefined;
  const interrupted = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
  });
  try { return await Promise.race([proof, interrupted]); }
  finally { if (abort) signal.removeEventListener("abort", abort); }
}

/** At most one automatic restart per process: a failed or useless one is not tried again by a retry loop. */
let protocolRestart: Promise<DaemonHealth> | undefined;

async function checkProtocol(proof?: DaemonHealth, readOnly = false, origin?: string, signal?: AbortSignal): Promise<DaemonHealth> {
  const local = origin ? isLoopbackHost(new URL(origin).hostname) : isLocalDaemon();
  const h = proof ?? (process.env.CAFE_DAEMON
    ? await api<DaemonHealth>("/api/health", { signal }, { probe: true })
    : await assertOwnDaemon(implicitTarget(), signal));
  const advice = protocolAdvice(h, local);
  if (advice?.restartFixes && !readOnly && restartsOldDaemon()) {
    // A health read and a business read can arrive with independently confirmed observations.
    // Both must wait for the same single restart, not race the attempt flag against each other.
    protocolRestart ??= (async () => {
      process.stderr.write(`cafe: this machine's daemon runs an older build (protocol ${h.protocolVersion ?? 1}); restarting it on this one (protocol ${PROTOCOL_VERSION})\n`);
      try {
        await (await import("./hub.ts")).restartDaemon(undefined, { auto: true });
      } catch (error) {
        throw new CliError("protocol_mismatch", `${advice.message}; restarting this machine's daemon failed: ${(error as Error).message}\nnext: cafe daemon restart`);
      }
      const current = await assertOwnDaemon(implicitTarget());
      const mismatch = protocolAdvice(current, true);
      if (mismatch?.restartFixes) throw new CliError("protocol_mismatch", `${mismatch.message}, even after a restart: this Home's autostart job runs another installation of cafe\nnext: run cafe daemon install from the cafe you want it to run`);
      if (mismatch) throw new CliError("protocol_mismatch", protocolRefusal(mismatch));
      return current;
    })();
    return protocolRestart;
  }
  if (advice) throw new CliError("protocol_mismatch", protocolRefusal(advice));
  return h;
}

/** A person at a terminal, talking to this Home's own daemon (see `requireProtocol`). */
export function restartsOldDaemon(at: { env: Record<string, string | undefined>; json: boolean; stdinTty: boolean; stderrTty: boolean } = {
  env: process.env, json: jsonOut(), stdinTty: !!process.stdin.isTTY, stderrTty: !!process.stderr.isTTY,
}): boolean {
  return !at.env.CAFE_DAEMON && !at.json && at.stdinTty && at.stderrTty && callerDefaults(at.env).origin === "human";
}

export const LOCAL_HEALTH_TIMEOUT_MS = 2000;

type HomeHealth = Partial<DaemonHealth>;
type HomeTarget = ReturnType<typeof implicitTarget>;

function targetKey({ home, origin, hint }: HomeTarget): string {
  return JSON.stringify([home, origin, hint?.pid, hint?.startedAt]);
}

function assertListenerHint(target: HomeTarget, health: HomeHealth): void {
  const { home, origin, hint } = target;
  assertHealthIsMine(health, home, origin);
  if (hint && (hint.pid !== health.pid || hint.startedAt !== health.startedAt || lockHolder(home) !== hint.pid)) {
    throw new CliError("daemon_unconfirmed", `the listener at ${origin} no longer matches this Home's running instance\nnext: cafe daemon status`);
  }
}

async function probeHealth(target = base(), token = process.env.CAFE_TOKEN): Promise<HomeHealth | undefined> {
  try {
    const r = await fetch(`${target}/api/health`, {
      signal: AbortSignal.timeout(LOCAL_HEALTH_TIMEOUT_MS),
      redirect: "error",
      ...(token ? { headers: { authorization: `Bearer ${token}` } } : {}),
    });
    if (!r.ok) return undefined;
    return (await r.json() ?? {}) as HomeHealth;
  } catch {
    return undefined;
  }
}

export function notInitialized(home: string): Error {
  return new CliError("not_initialized", `this CAFE_HOME (${home}) is not initialized: there is no config.yml.\nnext: run \`cafe daemon start\` to create one here, or check CAFE_HOME`);
}

/** #382: a daemon with no `homeId` cannot prove which Home it serves, so it is not "ours". */
export function assertHealthIsMine(h: HomeHealth, home: string, target = base()): void {
  if (h.homeId === homeId(home)) return;
  throw new CliError(
    "foreign_daemon",
    `the daemon on ${target} (host ${h.host ?? "?"}, pid ${h.pid ?? "?"}) belongs to another CAFE_HOME, not ${home}; refusing to touch it.\nnext: ${foreignDaemonStep(home)}`,
  );
}

const ownershipChecks = new Map<string, Promise<DaemonHealth>>();

/** Share one health proof across simultaneous requests to the same candidate. */
async function assertOwnDaemon(target: HomeTarget, signal?: AbortSignal): Promise<DaemonHealth> {
  const { home, hint, origin } = target;
  if (!hint && !configInitialized(home)) throw notInitialized(home);
  const key = targetKey(target);
  const checking = ownershipChecks.get(key);
  if (checking) return waitForProof(checking, signal);
  const check = (async () => {
    const h = await probeHealth(origin, "");
    let rejected: unknown;
    if (h) {
      try {
        assertListenerHint(target, h);
        return { ...h, host: h.host ?? "?" };
      } catch (error) { rejected = error; }
    }
    const configured = hint && configuredListenerPort(home);
    if (configured) {
      const fallback = daemonHttpUrl(`127.0.0.1:${configured}`);
      const live = origin === fallback ? h : await probeHealth(fallback, "");
      if (live && live.pid === lockHolder(home)) {
        assertHealthIsMine(live, home, fallback);
        replacedHint = key;
        return { ...live, host: live.host ?? "?" };
      }
    }
    if (rejected) throw rejected;
    throw existsSync(stoppedMarker(home))
      ? new CliError("daemon_stopped", "the cafe daemon is stopped (someone ran cafe daemon stop)\nnext: cafe daemon start")
      : new CliError("daemon_unreachable", `cannot reach the cafe daemon at ${origin}.\nnext: check 'cafe daemon status'`);
  })().finally(() => { ownershipChecks.delete(key); });
  ownershipChecks.set(key, check);
  return waitForProof(check, signal);
}

export async function healthy(): Promise<boolean> {
  try {
    const target = process.env.CAFE_DAEMON ? undefined : implicitTarget();
    if (target?.hint) {
      await assertOwnDaemon(target);
      lastHealthCode = lastHealthError = undefined;
      return true;
    }
    const token = process.env.CAFE_TOKEN;
    const signal = AbortSignal.timeout(target || isLocalDaemon() ? LOCAL_HEALTH_TIMEOUT_MS : 8000);
    const r = target
      ? await fetch(`${target.origin}/api/health`, { signal, redirect: "error" })
      : await daemonRequest("/api/health", { signal, ...(token ? { headers: { authorization: `Bearer ${token}` } } : {}) }, { probe: true });
    lastHealthCode = r.ok ? undefined : `HTTP_${r.status}`;
    lastHealthError = r.ok ? undefined : `HTTP ${r.status}`;
    if (r.ok && target) {
      if (!target.hint && !configInitialized(target.home)) throw notInitialized(target.home);
      assertListenerHint(target, await r.json() ?? {});
    }
    return r.ok;
  } catch (err) {
    if (err instanceof CliError) throw err;
    lastHealthError = err instanceof Error ? err.message : String(err);
    const c = (err as any)?.cause;
    lastHealthCode = (err as any)?.name === "TimeoutError" ? "ETIMEDOUT" : (c?.code ?? c?.errors?.[0]?.code ?? (err as any)?.code ?? "UNKNOWN");
    return false;
  }
}

/**
 * Refuse to act on a daemon that is not this CAFE_HOME's (#88). Without this, an empty or
 * deleted CAFE_HOME falls back to the default port and `cafe daemon stop` shuts down whichever
 * daemon answers there — usually the person's real Root. An explicit CAFE_DAEMON target is the
 * caller's choice and is not second-guessed.
 * Returns false when nothing is listening.
 */
export async function ownDaemonRunning(): Promise<boolean> {
  if (process.env.CAFE_DAEMON) return healthy();
  const home = cafeHome();
  if (!configInitialized(home)) throw notInitialized(home);
  return assertNotForeign(home);
}

/** True when a daemon answers on this home's port; throws if it belongs to another home. */
export async function assertNotForeign(home: string, scope: "current-target" | "local-preview" = "current-target", localPort?: number, expectedPid?: number): Promise<boolean> {
  const preview = scope === "local-preview";
  const target = preview
    ? { home, origin: daemonHttpUrl(`127.0.0.1:${localPort ?? loadConfig(home).port}`), hint: undefined }
    : implicitTarget(home);
  const h = await probeHealth(target.origin, "");
  if (!h) return false;
  assertListenerHint(target, h);
  return expectedPid === undefined || expectedPid === h.pid;
}

/** The daemon is on this machine (its directories are ours), not a remote CAFE_DAEMON. */
export function localDaemon(): boolean {
  const target = process.env.CAFE_DAEMON;
  return !target || isLoopbackAddr(target);
}

export function workerStartupText(worker: SupervisedWorker): string {
  switch (worker.startup?.phase) {
    case "online": return "online";
    case "retrying": return "retrying automatically";
    // A runtime can run on without the cafe extension (omp only shows a notice when one fails to load).
    case "starting": return worker.running && worker.startedAt && Date.now() - worker.startedAt > 60_000
      ? `running, but it has not registered after ${Math.round((Date.now() - worker.startedAt) / 60_000)} min; see its log: ${worker.log}` : "waiting to register";
    case "needs_attention": return "needs attention";
    default: return `${worker.state ?? (worker.running ? "running" : "waiting")}`;
  }
}

type BaristaObservation = {
  worker: SupervisedWorker;
  observation: "online" | "retrying" | "starting" | "failed" | "replaced" | "unavailable";
  address?: string;
};

/** Observe this start, not another worker that happens to use the same directory or member name. */
export async function awaitBarista(initial: SupervisedWorker, timeoutMs = Number(process.env.CAFE_BARISTA_START_WAIT_MS) || 15_000): Promise<BaristaObservation> {
  const budget = Math.max(1, Math.min(60_000, Math.floor(timeoutMs)));
  const signal = AbortSignal.timeout(budget);
  const deadline = Date.now() + budget;
  let worker = initial;
  let observation: BaristaObservation["observation"] = "starting";
  let delay = 0;
  try {
    while (!signal.aborted) {
      const startup = worker.startup;
      observation = "starting";
      if (startup?.phase === "online") return { worker, observation: "online", address: startup.address };
      if (startup?.phase === "needs_attention") return { worker, observation: "failed" };
      if (startup?.phase === "retrying") {
        observation = "retrying";
        if (startup.retryAt >= deadline) break;
        delay = Math.max(250, startup.retryAt - Date.now());
      }
      if (delay) await new Promise((r) => setTimeout(r, Math.min(delay, Math.max(0, deadline - Date.now()))));
      if (signal.aborted || Date.now() >= deadline) break;
      const rows = await api<SupervisedWorker[]>("/api/baristas", { signal }, { readOnly: true });
      const next = initial.instanceId ? rows.find((w) => w.instanceId === initial.instanceId)
        : rows.find((w) => w.dir === initial.dir && w.member === initial.member);
      if (!next) return { worker, observation: "replaced" };
      worker = next;
      delay = 250;
      if (worker.startup) continue;
      // Pre-upgrade daemons have no ready proof. Preserve the legacy single-worker observation.
      if (worker.state === "failed") return { worker, observation: "failed" };
      if (initial.member) break;
      const agents = await api<any[]>("/api/agents", { signal }, { readOnly: true });
      const mine = agents.find((a) => !a.team && a.cwd === (worker.cwd ?? initial.dir) && a.status !== "offline");
      if (mine) return { worker, observation: "online", address: mine.address ?? mine.name };
    }
  } catch {
    return { worker, observation: "unavailable" };
  }
  return { worker, observation };
}

/** Validate the manifest before reading or uploading; older daemons without this endpoint keep the commit checks. */
export async function preflightAttachments(files: string[], threadId?: string): Promise<void> {
  if (!files.length) return;
  const sizes: number[] = [];
  for (const file of files) {
    let size: number;
    try {
      const stat = statSync(resolve(file));
      if (stat.isDirectory()) throw new Error("not a regular file");
      if (!stat.isFile()) return; // devices, FIFOs and other readable sources: let the daemon count real bytes
      size = stat.size;
    } catch {
      throw new PlainCliError("attachment_read_failed", `cannot read --attach ${JSON.stringify(file)}\nnext: check the file path and read permissions, then retry`);
    }
    sizes.push(size);
  }
  try {
    await api("/api/artifacts/preflight", { method: "POST", body: JSON.stringify({ ...(threadId ? { threadId } : {}), sizes }) });
  } catch (error) {
    if (error instanceof CliError && error.code === "not_found") return;
    throw error;
  }
}

/** Upload one file to the local daemon; the returned metadata goes on the Order. */
export async function uploadAttachment(file: string) {
  try {
    return await uploadArtifact(daemonRequest, file, { token: process.env.CAFE_TOKEN });
  } catch (error) {
    if (error instanceof AttachmentReadError) {
      throw new PlainCliError("attachment_read_failed", `cannot read --attach ${JSON.stringify(file)}\nnext: check the file path and read permissions, then retry`);
    }
    if (error instanceof AttachmentUploadError) {
      const { code, message } = apiErrorFields(error.body, "attachment_upload_failed");
      const detail = error.status >= 200 && error.status < 300 ? "the daemon returned no attachment metadata" : `HTTP ${error.status}`;
      throw new PlainCliError(code, `cannot upload --attach ${JSON.stringify(file)}: ${message || detail}`);
    }
    throw error;
  }
}

/** `config get` and `config set` accept the same keys; a misspelt one fails with suggestions (#94). */
export function assertConfigKey(key: string): void {
  if (isConfigKey(key)) return;
  const suggestions = closeNames(key, CONFIG_KEYS, { prefix: true });
  throw new PlainCliError("bad_request", `unknown config key '${key}'${suggestions.length ? `; did you mean ${suggestions.join(", ")}?` : ""}\nnext: cafe config get lists the settings`);
}

type LiveSettingsWriter = { endpoint: URL; instance?: { homeId: string; pid: number; startedAt: number } };

async function settingsWriter<T>(kind: "root" | "router", save: (home: string) => T): Promise<LiveSettingsWriter | { saved: T }> {
  if (process.env.CAFE_DAEMON) {
    const endpoint = new URL(base());
    const proof = await readApiResponse<DaemonHealth>(await requestAt(endpoint, "/api/health", {
      headers: apiHeaders(), signal: AbortSignal.timeout(8000),
    }), "/api/health");
    await requireProtocol({ origin: endpoint.origin, proof, readOnly: true });
    return { endpoint };
  }
  const scope = (await import("./local-management.ts")).captureHome();
  // A completely new Home has no listener. Do not contact another Home on the default port.
  const fresh = !configInitialized(scope.home) && !lockHolder(scope.home);
  const state = fresh ? {} : await scope.probe();
  if (state.instance) {
    const { homeId, pid, startedAt } = state.instance.health;
    if (!Number.isSafeInteger(startedAt)) throw new CliError(`${kind}_update_required`, `this daemon cannot confirm its start time; upgrade or restart it before saving ${kind} settings`);
    if (!state.instance.ready) throw scope.uncertain(state);
    const endpoint = new URL(state.instance.url);
    await requireProtocol({ origin: endpoint.origin, proof: state.instance.health, readOnly: true });
    return { endpoint, instance: { homeId, pid, startedAt: startedAt! } };
  }
  if (state.holder || (state.code && state.code !== "ECONNREFUSED")) throw scope.uncertain(state);
  const release = acquireWriterLease(scope.home);
  if (!release) throw scope.uncertain({ ...state, code: "writer_still_active" });
  try {
    if (lockHolder(scope.home) || (fresh && configInitialized(scope.home))) throw scope.uncertain({ ...state, code: "identity_changed" });
    return { saved: save(scope.home) };
  } finally { release(); }
}

function writeSetting(writer: LiveSettingsWriter, path: string, body: object, signal?: AbortSignal): Promise<Response> {
  return requestAt(writer.endpoint, path, {
    method: "POST", headers: apiHeaders(), body: JSON.stringify({ ...body, instance: writer.instance }), signal,
  });
}

const ROOT_SETTINGS_PATH = "/api/root/settings";
const rootRejectionStatuses = new Map([
  ["bad_request", 400], ["bad_config", 400], ["is_root", 400], ["config_busy", 400], ["daemon_draining", 400],
  ["unauthorized", 401], ["tls_required", 403], ["conflict", 409], ["not_ready", 503],
]);

export async function setRootAndApply(value: string) {
  const root = assertRootAddress(value);
  const writer = await settingsWriter("root", (home) => saveRootAddress(home, root, true));
  if ("saved" in writer) return { human: `root: ${root}\n(saved; takes effect when the daemon starts)`, data: { root: writer.saved, applied: false } };
  const unknown = () => new CliError("root_outcome_unknown", `could not confirm whether ${writer.endpoint.origin} saved the Root address\nnext: on the same selected daemon, run cafe status --json and cafe config diff --json`);
  let response: Response;
  let result: { root?: unknown; applied?: unknown; error?: unknown; message?: unknown } | null;
  try {
    response = await writeSetting(writer, ROOT_SETTINGS_PATH, { root }, AbortSignal.timeout(8000));
    result = await response.json();
  } catch { throw unknown(); }
  if (!response.ok && typeof result?.message === "string" && typeof result.error === "string") {
    if (response.status === 404 && result.error === "not_found" && result.message === `no such API route: POST ${ROOT_SETTINGS_PATH}`) {
      throw new CliError("root_update_required", "the selected daemon does not support this Root operation\nnext: upgrade the selected daemon, then retry");
    }
    if (rootRejectionStatuses.get(result.error) === response.status) throw new CliError(result.error, result.message);
  }
  if (!response.ok || result?.root !== root || result.applied !== true) throw unknown();
  return { human: `root: ${root}\n(applied; use cafe status to check the connection)`, data: { root, applied: true } };
}

async function setRouterAndApply(key: string, value: string): Promise<{ human: string; data: any }> {
  const edit = parseRouterEdit(key, value);
  const writer = await settingsWriter("router", (home) => setConfigValue(key, String(edit.value ?? ""), home));
  if ("saved" in writer) return { human: `${key} = ${value}\n(saved; takes effect when the daemon starts)`, data: { [key]: value, applied: false } };
  let res: { ok?: boolean; router?: string; model?: string; code?: string; error?: string };
  try { res = await readApiResponse(await writeSetting(writer, "/api/router/settings", { key, value }), "/api/router/settings"); }
  catch (error) {
    if (error instanceof CliError && ["404", "not_found"].includes(error.code)) {
      throw new CliError("router_update_required", "the selected daemon does not support this router operation; upgrade it before retrying");
    }
    throw error;
  }
  if (res.ok !== true) throw new CliError(res.code ?? "router_unavailable", res.error ?? "the selected daemon did not confirm the router change");
  return { human: `${key} = ${value}\nrouter: ${res.router}${res.model ? ` (${res.model})` : ""}`, data: { [key]: value, applied: true, ...res } };
}

export async function setAndApply(key: string, value: string): Promise<{ human: string; data: any }> {
  assertConfigKey(key);
  if (key === "router") throw new CliError("bad_request", "set a named router setting, such as router.model");
  if (key.startsWith("router.")) return setRouterAndApply(key, value);
  if (key === "root") return setRootAndApply(value);
  const home = cafeHome();
  const port = key === "port" || key === "security.tls.port";
  const restartKey = configApplyMode(key) !== "hot";
  // Port edits are offline, including when repairing an invalid existing listener config.
  if (!port && !process.env.CAFE_DAEMON) {
    try { await assertNotForeign(home); }
    catch (error) {
      // An invalid sibling must not prevent selection of a valid saved listener for repairs.
      // With no known port and no writer, the edit below is confined to the files of this Home.
      if (!(error instanceof ConfigValidationError) || lockHolder(home)) throw error;
      const savedPort = configuredListenerPort(home);
      if (savedPort !== undefined) await assertNotForeign(home, "local-preview", savedPort);
    }
  }
  const runningBefore = restartKey && !!lockHolder(home);
  setConfigValue(key, value, home);
  // Only hot keys can be applied to a running daemon; say which mode a key has instead of pretending.
  if (restartKey) {
    return runningBefore
      ? { human: `${key} = ${value}\n(saved; restart required: cafe daemon restart)`, data: { [key]: value, applied: false, restartRequired: true } }
      : { human: `${key} = ${value}\n(saved; takes effect when the daemon starts)`, data: { [key]: value, applied: false } };
  }
  if (!(await healthy())) return { human: `${key} = ${value}`, data: { [key]: value, applied: false } };
  const res = await api<any>("/api/reload", { method: "POST", body: JSON.stringify({ key }) });
  if (!res.ok) throw new CliError(res.code ?? "config_not_applied", `${key} was saved but not applied: ${res.error ?? "reload failed"}`);
  const running = `router: ${res.router}${res.model ? ` (${res.model})` : ""}`;
  return { human: `${key} = ${value}\n${running}`, data: { [key]: value, applied: true, ...res } };
}

/**
 * A daemon for this command (started in the background; the daemon's lock prevents duplicates). Starting one on the way is a convenience, so it is said, and it never
 * overrides a person's `cafe daemon stop` (stoppedMarker); `explicit`: the person asked for a daemon
 * (cafe daemon start / restart, becoming the hub).
 */
export async function ensureDaemon(opts: { root?: boolean; explicit?: boolean } = {}): Promise<void> {
  if (await healthy()) return;
  if (!opts.explicit && !process.env.CAFE_DAEMON && lastHealthCode === "ECONNREFUSED" && existsSync(stoppedMarker(cafeHome()))) {
    throw new CliError("daemon_stopped", "the cafe daemon is stopped (someone ran cafe daemon stop)\nnext: cafe daemon start");
  }
  if (!process.env.CAFE_DAEMON && lastHealthCode === "ECONNREFUSED") {
    const local = await (await import("./local-management.ts")).captureHome().start({ auto: !opts.explicit });
    if (new URL(local.url).origin !== new URL(base()).origin) {
      throw new CliError("daemon_config_pending", `Cafe is still running on ${local.url}; the configured listen port has not taken effect.\nnext: cafe daemon restart`);
    }
  } else {
    await startLocalDaemon(opts);
  }
  if (!opts.explicit) process.stderr.write(`cafe: the daemon was not running, so it was started (${base()})\n`);
}

/**
 * Round 171 (#27 review C4/N1, code review I2): an update or follow holds this Home's maintenance lock
 * while it stops the old daemon and starts the new one. A person's or a session's start or restart in
 * between would bring the old release back mid-update, so every daemon starter and `restartDaemon` wait
 * for it first (one stderr line), up to 90 s; still held → `daemon_updating`. Never `cafe daemon run`
 * or the autostart job: that is how the updater starts its candidate. True when it waited.
 */
export async function waitForMaintenance(home: string): Promise<boolean> {
  const { maintenanceHeld } = await import("../../daemon/src/release/maintenance-lock.ts");
  if (!maintenanceHeld(home)) return false;
  process.stderr.write("cafe: cafe is being updated on this machine; waiting for the update to finish\n");
  const until = Date.now() + (Number(process.env.CAFE_MAINTENANCE_WAIT_MS) || 90_000);
  while (maintenanceHeld(home) && Date.now() < until) await new Promise((r) => setTimeout(r, 500));
  if (maintenanceHeld(home)) throw new CliError("daemon_updating", "cafe is still being updated on this machine, so the daemon was left to the update\nnext: cafe update status, then try again");
  return true;
}

export function startLocalDaemon(opts: { root?: boolean; local: HomeManagement }): Promise<LocalInstance>;
export function startLocalDaemon(opts: { root?: boolean }): Promise<void>;
export async function startLocalDaemon(opts: { root?: boolean; local?: HomeManagement }): Promise<LocalInstance | void> {
  const local = opts.local;
  const home = local?.home ?? cafeHome();
  const target = () => local ? `http://127.0.0.1:${local.config().port}` : base();
  let instance: LocalInstance | undefined;
  const probe = (pid?: number, managed = false) => local
    ? async () => !!(instance = await (managed ? local.managedReady() : local.ready(pid)))
    : healthy;
  if (!local && process.env.CAFE_DAEMON) throw new Error(`cafe daemon at ${process.env.CAFE_DAEMON} is not reachable${lastHealthError ? ` (${lastHealthError})` : ""}`);
  // Only "nothing is listening" means there is no daemon to talk to. Anything else (a sandbox that
  // blocks loopback, a reset, a timeout) means one may well be running: starting a second one would
  // fail confusingly (EPERM on its log inside a read-only sandbox) or fight over the port.
  if (!local && lastHealthCode !== "ECONNREFUSED") {
    throw new Error(
      `cannot reach the cafe daemon at ${base()} (${lastHealthCode}), and it is not simply stopped, so a new one was not started.\n` +
        "next: if this runs inside a sandbox (e.g. Codex read-only), allow network access to localhost or run the command outside it; otherwise check `cafe daemon status` from a normal shell",
    );
  }
  mkdirSync(home, { recursive: true });
  if (await waitForMaintenance(home) && await probe()()) return instance;
  const waitMs = Number(process.env.CAFE_DAEMON_START_WAIT_MS) || 60_000;
  // A daemon for this home holds the lock but does not answer yet: it is still starting (the LLM router
  // can take tens of seconds to load). Wait for it; a second daemon would only die with "already running".
  const starting = lockHolder(home);
  if (starting) {
    if (await untilHealthy(waitMs, () => alivePid(starting), starting, probe(starting))) return instance;
    // It exited while we waited (it was stopping, not starting): start a new one below.
    if (alivePid(starting)) throw new Error(
      `a cafe daemon (pid ${starting}) holds ${join(home, "daemon.lock")} but is not answering on ${target()}; it may still be starting.\n` +
        `next: wait a moment and run \`cafe daemon status\`; see ${join(home, "daemon.log")}`,
    );
  }
  const mark = stdoutLogMark(home);
  // The job check and the manual spawn share one lock: an installer cannot take the job between them.
  const decision = (await import("./service.ts")).startOrRunDaemon(home, {}, () => {
    // Raw startup output (before the daemon's own logger opens) goes to daemon.stdout.log; daemon.log
    // is written by the daemon with timestamps and a cap (#66).
    const stdoutLog = join(home, "daemon.stdout.log");
    const out = openSync(stdoutLog, "a");
    try {
      const from = fstatSync(out).size;
      const args = ["--no-warnings", entryOf().main, "daemon", "run", ...(opts.root ? ["--root"] : [])];
      const env = daemonSpawnEnv(process.env);
      if (local) {
        env.CAFE_HOME = home;
        delete env.CAFE_DAEMON;
        delete env.CAFE_TOKEN;
      }
      const child = spawn(process.execPath, args, { detached: true, stdio: ["ignore", out, out], env });
      let exited = false;
      child.once("exit", () => (exited = true));
      child.unref();
      return { child, stdoutLog, from, exited: () => exited };
    } finally {
      closeSync(out);
    }
  });
  if (decision.kind === "managed") {
    await awaitManagedStart(home, mark, `the autostart job for ${home} was started (no second daemon was started)`, probe(undefined, true), target);
    return instance;
  }
  const { child, stdoutLog, from, exited } = decision.started;
  // Wait while the daemon is alive: a slow start is not a failed one.
  if (await untilHealthy(waitMs, () => !exited(), child.pid, probe(child.pid))) return instance;
  if (!exited()) {
    throw new Error(
      `the cafe daemon (pid ${child.pid}) is still starting after ${Math.round(waitMs / 1000)} s and not answering on ${target()}.\n` +
        `next: run \`cafe daemon status\` in a moment; see ${join(home, "daemon.log")}`,
    );
  }
  // Lost a race: another starter (a Claude Code session-host auto-starts the daemon too) took the lock
  // first, so ours exited with "already running". Wait for the winner instead of failing.
  const winner = lockHolder(home);
  if (winner && winner !== child.pid) {
    if (await untilHealthy(waitMs, () => alivePid(winner), winner, probe(winner))) return instance;
  }
  // A daemon that exits at once (port in use, bad config) printed its reason; show it here instead of
  // only pointing at the log.
  const reason = startupReason(stdoutLog, from);
  const logs = `see ${join(home, "daemon.log")} and ${stdoutLog}`;
  throw new Error(`cafe daemon did not start${reason ? `: ${reason.message}` : ""}\n${logs}${startupNext(reason)}`);
}

/** Poll health every 100 ms for up to `ms` while `alive()`; after 5 s, say once that it is still starting. */
export async function untilHealthy(ms: number, alive: () => boolean, pid?: number, probe: () => Promise<boolean> = healthy): Promise<boolean> {
  const deadline = Date.now() + ms;
  let told = false;
  const started = Date.now();
  while (Date.now() < deadline && alive()) {
    await new Promise((r) => setTimeout(r, 100));
    if (await probe()) return true;
    if (!told && Date.now() - started > 5_000) {
      told = true;
      process.stderr.write(`cafe daemon${pid ? ` (pid ${pid})` : ""} is still starting…\n`);
    }
  }
  return false;
}

/** The live pid holding this home's daemon.lock, if any. */
export function lockHolder(home: string): number | undefined {
  try {
    const pid = Number(readFileSync(join(home, "daemon.lock"), "utf8").trim());
    return pid && alivePid(pid) ? pid : undefined;
  } catch {
    return undefined;
  }
}

/** Kept as the CLI's name for the shared check. */
export const alivePid = processAlive;

type StartupReason = { message: string; next?: string };

function startupNext(reason: StartupReason | undefined): string {
  return reason?.next ? `\nnext: ${reason.next}` : "";
}

/** Read the latest daemon diagnostic and its adjacent repair step from this startup's bounded log tail. */
export function startupReason(file: string, from: number): StartupReason | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(file, "r");
    const size = fstatSync(fd).size;
    if (size <= from) return undefined;
    const start = Math.max(from, size - 64 * 1024);
    const readFrom = start === 0 ? 0 : start - 1;
    const bytes = Buffer.alloc(size - readFrom);
    const count = readSync(fd, bytes, 0, bytes.length, readFrom);
    const lines = bytes.toString("utf8", 0, count).split("\n");
    lines.pop(); // ignore a partial final line if the writer is still appending it
    if (start > 0) lines.shift(); // discard the previous byte and any truncated first line
    const index = lines.findLastIndex((line) => line.startsWith("cafe: "));
    if (index < 0) return;
    const message = lines[index]!.slice("cafe: ".length).trim();
    const next = lines[index + 1]?.match(/^next: (.+)/)?.[1]?.trim();
    return { message, ...(next ? { next } : {}) };
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Where a managed daemon's raw output goes (the job's StandardOutPath / StandardOutput), and its size now. */
export function stdoutLogMark(home: string): { file: string; from: number } {
  const file = join(home, "daemon.stdout.log");
  try {
    return { file, from: statSync(file).size };
  } catch {
    return { file, from: 0 };
  }
}

/**
 * After the autostart job was installed, started or restarted: wait for Health, and stop waiting as soon as
 * the daemon has said why it cannot start (port in use, bad config), because the job only retries the same
 * thing. `done` says what already happened ("installed …"), so the error never reads as if nothing did.
 */
export async function awaitManagedStart(home: string, mark: { file: string; from: number }, done: string, probe: () => Promise<boolean> = healthy, target: () => string = base): Promise<void> {
  const waitMs = Number(process.env.CAFE_DAEMON_START_WAIT_MS) || 60_000;
  // A losing starter can print an error while the actual holder is still coming up.
  const failed = () => startupReason(mark.file, mark.from) !== undefined && lockHolder(home) === undefined;
  if (await untilHealthy(waitMs, () => !failed(), undefined, probe) || await probe()) return;
  // A diagnostic can also arrive during the final health probe.
  const latest = startupReason(mark.file, mark.from);
  const reason = lockHolder(home) === undefined ? latest : undefined;
  const logs = `see ${join(home, "daemon.log")} and ${mark.file}`;
  if (!reason) {
    throw new CliError("daemon_not_started", `${done}, but the daemon is not answering on ${target()} after ${Math.round(waitMs / 1000)} s.\nnext: run cafe daemon status in a moment; ${logs}`);
  }
  const { SERVICE_RESTART_SECONDS } = await import("./service-job.ts");
  throw new CliError(
    "daemon_not_started",
    `${done}, but the daemon could not start: ${reason.message}\n` +
      `The autostart job tries again every ${SERVICE_RESTART_SECONDS} s, so it starts by itself once that is fixed (cafe daemon uninstall stops the retries); ${logs}${startupNext(reason)}`,
  );
}

// ---------------------------------------------------------------------------
// Output helpers
// ---------------------------------------------------------------------------

let JSON_OUT = false;
/** Whether this run prints JSON (`--json`); set once by the root command's preAction hook. */
export function jsonOut(): boolean {
  return JSON_OUT;
}
export function setJsonOut(value: boolean): void {
  JSON_OUT = value;
}
export function out(human: string, data: unknown): void {
  console.log(JSON_OUT ? JSON.stringify(data, null, 2) : human);
}

export const time = (ms?: number) => (ms ? clock(ms) : "-");

/** #294: the heading suffix for a reply that arrived after its task was cancelled. */
export const AFTER_CANCEL = " (arrived after the task was cancelled; not used)";

function routedLine(decision: RoutingDecision, who: (id?: string) => string): string {
  return `→ routed (${decision.router}, ${decision.mode}) to ${decision.targets.map(who).join(", ") || "nobody"}: ${decision.reason}`;
}

export function describe(env: Pick<ThreadEnvelope, "event">, agents: Map<string, AgentRecord>, afterCancel = false, addressOf: (agentId: string) => string | undefined = (id) => agents.get(id)?.address): string | undefined {
  const late = afterCancel ? AFTER_CANCEL : "";
  // r56: an Agent gone from the registry (e.g. removed from a roster) reads by its recorded address (`addressOn`).
  const who = (id?: string) => (id ? (addressOf(id) ?? id) : "?");
  const e = env.event;
  switch (e.type) {
    case "order.routed":
      return routedLine(e.decision, who);
    case "order.acked":
      return `… ${who(e.agentId)} received the request`;
    case "order.started":
      return `… ${who(e.agentId)} started on it`;
    case "order.replied":
    case "order.overridden": {
      const reply = orderReplyView(e);
      if (!reply) return undefined;
      const speaker = reply.source === "operator" ? `operator override for ${who(reply.agentId)}` : who(reply.agentId);
      return `\n## ${speaker}${reply.final ? "" : reply.queued ? " (queued: it starts by itself later)" : " (interim)"}${late}\n${reply.text}\n`;
    }
    case "order.final-accepted": {
      // #250: the accepted copy carries the text of a reply that `order.replied` hides while it
      // waits for the owner. Without this branch both events render nothing and the answer vanishes.
      const reply = orderReplyView(e);
      return reply ? `\n## ${who(reply.agentId)}${late}\n${reply.text}\n` : undefined;
    }
    case "order.reported":
      return `\n## ${who(e.agentId)} (result report)${late}\n${e.text}\n`;
    case "subthread.closed":
      // #194: a child Thread's conclusion, shown on the parent Thread.
      // #274: a clipped child conclusion is marked and points at the full text.
      const note = e.lastReply ? subthreadReplyNote(e.lastReply, e.childThreadId) : undefined;
      return `\n## Linked task ${e.childThreadId} finished (${e.status})\n${e.summary}${e.lastReply ? `\n${e.lastReply.address ?? who(e.lastReply.agentId)}: ${e.lastReply.text}${note ? `\n${note}` : ""}` : ""}\n`;
    case "order.declined":
      // v4-30: an operational decline says whether the work began (the next step differs).
      if (!e.skipped) return `✗ ${who(e.agentId)} declined: ${e.reason}${declineStartedNote(e)}`;
      return e.reason === "deadline"
        ? `… ${who(e.agentId)} did not respond before the deadline`
        : `… ${who(e.agentId)} was skipped: ${e.reason.replace(/^skipped:\s*/, "")}`;
    case "order.failed":
      return `! ${e.agentId ? who(e.agentId) : "order"} failed: ${e.reason}`;
    case "order.cancelled":
      return `✗ cancelled by ${e.by}`;
    case "order.replaced":
      return `\n> replacement from ${e.order.from.address}: ${e.order.body}`;
    case "order.created": {
      // v14 L9: a route known at creation is described with it.
      const opening = e.order.turn > 1 ? `\n> follow-up from ${e.order.from.address}: ${e.order.body}` : undefined;
      if (!e.decision) return opening;
      return opening ? `${opening}\n${routedLine(e.decision, who)}` : routedLine(e.decision, who);
    }
    case "order.closed": {
      // #336: the terminal status stays exactly as it was; a close-time count is appended as
      // historical evidence only, never as a claim about the linked tasks now.
      const note = orderCloseNote(e.linkedOpen);
      return note ? `— ${e.status} (${note})` : `— ${e.status}`;
    }
    default:
      return undefined;
  }
}

/** Follow a Thread over SSE until it closes. Returns the final status (#258 moved to follow.ts). */
export function follow(threadId: string, opts: FollowOptions = {}): Promise<string> {
  return followRun(threadId, opts, {
    api: (path, init) => api(path, init),
    // #258: a streaming request must not carry `redirect: "error"`. On a reused keep-alive connection
    // that option stopped `AbortController.abort()` from reaching the reader, so the timeout never
    // cancelled anything and `cafe ask --timeout N` hung. Redirects on an SSE endpoint are a
    // server-side error; the stream itself is proof enough that no redirect happened.
    stream: (path, init) => daemonRequest(path, init),
    describe,
    jsonOut: JSON_OUT,
    log: (line) => console.log(line),
    logError: (line) => console.error(line),
    sigint: (fn) => { process.once("SIGINT", fn); return () => { process.off("SIGINT", fn); }; },
    cancel: (threadId, orderId) => cancelOrder(threadId, orderId),
    // #294: on an interactive terminal the person can answer a member's question where they wait.
    ...(!opts.stdinConsumed && !JSON_OUT && process.stdin.isTTY && process.stdout.isTTY ? { prompt: promptLine, answer: submitAnswer } : {}),
  });
}

/** #294: one line from the person at this terminal; Ctrl-C keeps its meaning (stop waiting). */
export async function promptLine(question: string, signal: AbortSignal): Promise<string | undefined> {
  const { createInterface } = await import("node:readline");
  if (signal.aborted) return undefined;
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  return await new Promise<string | undefined>((resolveLine) => {
    const finish = (value: string | undefined) => {
      signal.removeEventListener("abort", onAbort);
      rl.close();
      resolveLine(value);
    };
    const onAbort = () => finish(undefined);
    signal.addEventListener("abort", onAbort, { once: true });
    // readline swallows Ctrl-C in raw mode; hand it to the same handler a plain wait uses.
    rl.on("SIGINT", () => { finish(undefined); process.emit("SIGINT"); });
    rl.question(question, (line) => finish(line));
  });
}

/** #294: the same request `cafe answer` makes. */
export async function submitAnswer(parent: string, child: ThreadMeta, text: string): Promise<void> {
  await api(`/api/threads/${encodeURIComponent(parent)}/clarifications/${encodeURIComponent(child.threadId)}/answer`, {
    method: "POST",
    headers: { "x-cafe-order-owner": orderOwnerKey() },
    body: JSON.stringify({ clarificationOrderId: child.clarification!.orderId, text }),
  });
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

/** Published package: release/package.json next to dist/; repo: the root package.json. */
export function cafeVersion(): string {
  for (const f of [resolve(entryOf().here, "../package.json"), resolve(entryOf().here, "../../../package.json")]) {
    try {
      const pkg = JSON.parse(readFileSync(f, "utf8"));
      if (pkg.name !== "@cafe/cli" && pkg.version) return pkg.version;
    } catch {}
  }
  return "0.0.0";
}

/** Per-Host versions when the network runs more than one cafe release. */
export function versionLines(daemons: DaemonRecord[]): string[] {
  if (onlineVersions(daemons).length <= 1) return [];
  return [
    // Round 172: a child on an encrypted network follows its hub by itself; the others need it installed.
    "warning:   machines run different cafe versions; a machine that joined over an encrypted network follows its hub by itself (cafe daemon status there says how far), others need the same release installed",
    ...daemons.filter((d) => d.online).map((d) => `           ${d.host}${d.isRoot ? " (root)" : ""}: ${d.version ?? "unknown"}`),
  ];
}

/**
 * #416: how many Threads a daemon holds — its database total when it reports one, otherwise the
 * size of the snapshot's recent window, said as such.
 */
export function threadCount(h: { metrics?: { threadsTotal?: unknown } }, recent: number): string {
  return typeof h.metrics?.threadsTotal === "number" ? String(h.metrics.threadsTotal) : `${recent} most recent`;
}

/**
 * The `root:` status line of a non-Root (callers print the Root's own line): the shared hub
 * classification (`hubLink`) for a terminal. `configured (online via <addr>)` when the connected
 * address differs after a move (#104); `(offline, last heard Ns ago)`.
 */
export function rootLine(h: HubLinkInput): string {
  if (h.rootConfigError) return `config.yml: ${h.rootConfigError}${h.rootOnline ? ` (online via ${h.rootConnected ?? "a known address"})` : ""}\n  next: ${ROOT_ADDRESS_NEXT}`;
  // Round 165: said even when discovery is off or (TLS) cannot join by itself; a hub comes from an invitation.
  if (!h.root) return "none, this machine only (cafe host invite adds another machine)";
  const link = hubLink(h);
  switch (link.kind) {
    case "online": return h.rootConnected && h.rootConnected !== h.root ? `${h.root} (online via ${h.rootConnected})` : `${h.root} (online)`;
    // #428: a hub that answered and refused is not "offline"; say why and what to do.
    case "refused": return `${h.root} (refused this machine: ${link.refusal.message})${link.refusal.next ? `\n  next: ${link.refusal.next}` : ""}`;
    default: {
      const ago = h.rootLastSeenAt ? Math.round((Date.now() - h.rootLastSeenAt) / 1000) : undefined;
      return `${h.root} (offline${ago !== undefined ? `, last heard ${ago}s ago` : ""})`;
    }
  }
}
