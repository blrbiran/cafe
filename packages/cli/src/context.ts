import { delegationLine } from "./delegation.ts";
import { spawn, spawnSync, execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { Command, CommanderError } from "commander";
import { afterCancelEventIds, headlessDialogCancellationText, isOrchestratorDuty, waitingText, cancelWaitingLines, memberAccess, onlineVersions, declineStartedNote, orderReplyView, recordedAddresses, renderTeamPlaybook, SUBTHREAD_REPLY_CHARS, subthreadReplyNote, type AgentRecord, type CancelResult, type DaemonRecord, type RoutingHint, type ThreadEnvelope, type ThreadMeta } from "@cafe/protocol";
import { PROTOCOL_VERSION } from "@cafe/protocol/version";
import { CafeSseDecoder } from "@cafe/protocol/sse";
// Round 92 (#319 v9): import the light modules directly. The `@cafe/daemon` barrel loads the whole daemon
// (≈175 ms of the CLI's 250 ms start in a source run); the three commands that need it import it lazily.
import { cafeHome, CONFIG_KEYS, configApplyMode, configKeyPath, isConfigKey, configInitialized, homeId, diffConfig, loadConfig, saveConfig, setConfigValue } from "../../daemon/src/config.ts";
import { defaultExtensionPath } from "../../daemon/src/paths.ts";
import { formatRoutingStats, type RoutingStats } from "../../daemon/src/routing-stats.ts";
import type { WorkerInfo } from "../../daemon/src/supervisor.ts";
import { fingerprintOf, generateHostKeyPair, hostIdFromCertificate, issuedBy, issueLeaf, keyFingerprintOf, keyFingerprintOfPublicKey, localAddresses, sanList } from "../../daemon/src/tls/certs.ts";
import { ensureCaAsync, readLeaf, tlsPaths, writeLeaf } from "../../daemon/src/tls/store.ts";
import { normalizeFingerprint, readTlsConfig } from "../../daemon/src/tls/trust.ts";
import { discoverTls, enrollHostFromRoot, trustCaForClient, tlsAddressOf } from "../../daemon/src/tls/bootstrap.ts";
import { daemonHttpUrl } from "@cafe/protocol/urls";
import { cafeFileIsGitTracked } from "./init.ts";
import { isLoopbackDaemon, pinnedRootRequest, type DaemonRequest } from "./daemon-http.ts";
import { follow as followRun } from "./follow.ts";
import { readCafeFile, tuiAccessNotice, CAFE_FILE_NAME } from "@cafe/protocol/cafe-file";
import { assertDaemonAddress, joinAddresses, joinCommandsFor } from "../../daemon/src/net/addresses.ts";
import { formatThreadRow, mirrorText } from "./thread-row.ts";
import { inviteText, joinText } from "./join-text.ts";
import { tlsLine } from "./tls-line.ts";
import { webLine } from "./web-line.ts";
import { formatApiError } from "./errors.ts";
import { threadOutcome } from "./team-status.ts";
import { uploadAttachment as uploadArtifact } from "./artifacts.ts";
import { PRESETS, presetCommand, serve } from "./serve.ts";
import { BRIDGED_AGENTS, runBridge, type AgentKind } from "./bridge/barista.ts";
import type { HostMessage } from "./bridge/session-host.ts";
import { copyOfSyncedRoot, defaultAccessNotice, discoverTeamRoster, memberAccessNote, rosterDriftBlock, skippedTeamRosterWarning, syncedRosterAt, teamRosterNotFound, type LocalTeamRoster, type SyncedRoster } from "./team-roster.ts";
import { describePiInstall, extensionFreshness, freshnessAdvice, loadsExtension, memberFreshnessNote, toolProblemNote, extensionPackageDir, installPiExtension, ompExtensionCommand, ompExtensionState, piExtensionState, removePiExtension, summarizeProcessError } from "./extension.ts";
import { quoteShellArg } from "./shell.ts";
import { claudeCommandPath, claudeCommandState, commandsStatus, installClaudeCommand, uninstallClaudeCommand } from "./commands.ts";
import { MARKETPLACE as CLAUDE_MARKETPLACE, PLUGIN as CLAUDE_PLUGIN } from "./claude-plugin.ts";
import { addConnectorCommands } from "./connector.ts";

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
  return daemonHttpUrl(`127.0.0.1:${loadConfig().port}`);
}

let remoteRequest: Promise<DaemonRequest> | undefined;
export async function daemonRequest(path: string, init: RequestInit = {}): Promise<Response> {
  const endpoint = new URL(base());
  if (isLoopbackDaemon(endpoint)) return fetch(`${endpoint.origin}${path}`, { ...init, redirect: "error" });
  if (!remoteRequest) {
    const config = loadConfig();
    const tls = readTlsConfig(config);
    remoteRequest = pinnedRootRequest(endpoint, {
      caPath: tls.ca ?? tlsPaths(cafeHome(), "unused").caPath,
      caFingerprint: tls.caFingerprint,
      rootHostId: tls.rootHostId,
    }).catch((err) => {
      remoteRequest = undefined;
      throw err;
    });
  }
  return (await remoteRequest)(path, init);
}

export async function api<T = any>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers({ "content-type": "application/json" });
  if (process.env.CAFE_TOKEN) headers.set("authorization", `Bearer ${process.env.CAFE_TOKEN}`);
  new Headers(init.headers).forEach((value, key) => headers.set(key, value));
  const res = await daemonRequest(path, { ...init, headers });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(formatApiError(body, res.status));
  return body as T;
}

export function orderOwnerKey(): string {
  const path = join(cafeHome(), "order-owner.key");
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  try {
    writeFileSync(path, randomBytes(32).toString("hex"), { flag: "wx", mode: 0o600 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
  }
  const stat = lstatSync(path);
  if (!stat.isFile() || (stat.mode & 0o077) !== 0) throw new Error(`CLI order owner key must be a mode-0600 file: ${path}`);
  const key = readFileSync(path, "utf8");
  if (!/^[0-9a-f]{64}$/.test(key)) throw new Error("invalid Cafe CLI order ownership key");
  return key;
}

export function isLocalDaemon(): boolean {
  const host = new URL(base()).hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return host === "localhost" || host === "::1" || /^127\.\d+\.\d+\.\d+$/.test(host);
}

export async function cancelOrder(threadId: string, orderId: string | undefined, operator = false): Promise<CancelResult> {
  if (!isLocalDaemon()) throw new Error("run cafe cancel on the Host that owns this Order");
  const thread = encodeURIComponent(threadId);
  const target = orderId ?? (await api<{ meta: ThreadMeta }>(`/api/threads/${thread}`)).meta.orderId;
  if (!target) throw new Error("an exact Order ID is required");
  const headers: Record<string, string> = operator ? { "x-cafe-operator-key": localOperatorKey() } : { "x-cafe-order-owner": orderOwnerKey() };
  return api(`/api/threads/${thread}/orders/${encodeURIComponent(target)}/cancel`, { method: "POST", headers, redirect: "error" });
}

export function mcpOwnerKey(): string {
  const path = join(cafeHome(), "mcp-owner.key");
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  try {
    writeFileSync(path, randomBytes(32).toString("hex"), { flag: "wx", mode: 0o600 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
  }
  const stat = lstatSync(path);
  if (!stat.isFile() || (stat.mode & 0o077) !== 0) throw new Error(`MCP owner key must be a mode-0600 file: ${path}`);
  const key = readFileSync(path, "utf8");
  if (!/^[0-9a-f]{64}$/.test(key)) throw new Error("invalid Cafe MCP owner key");
  return key;
}

export function localOperatorKey(): string {
  const target = new URL(base());
  const host = target.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!(host === "localhost" || host === "::1" || /^127\.\d+\.\d+\.\d+$/.test(host))) {
    throw new Error("operator actions must run on the Host that owns the Cafe Daemon; refusing to send the local operator key remotely");
  }
  const path = join(cafeHome(), "operator.key");
  if (!existsSync(path)) throw new Error(`local operator key is missing at ${path}; restart the local Cafe Daemon and retry`);
  const stat = lstatSync(path);
  if (!stat.isFile() || (stat.mode & 0o077) !== 0) throw new Error(`local operator key must be a mode-0600 file: ${path}`);
  const key = readFileSync(path, "utf8");
  if (!/^[0-9a-f]{64}$/.test(key)) throw new Error("invalid local Cafe operator key");
  return key;
}

/** Why the last `healthy()` check failed, as an error code (ECONNREFUSED = nothing is listening). */
let lastHealthCode: string | undefined;
let lastHealthError: string | undefined;

export type DaemonHealth = { host: string; version?: string; features?: string[] };

/**
 * A mixed-release note (v4-12). `undefined` means the feature is advertised. When the list is
 * absent, say "does not advertise" — a v4-11 build may still support it (support unconfirmed).
 */
export function featureWarning(h: DaemonHealth, feature: string, effect: string): string | undefined {
  if (Array.isArray(h.features) && h.features.includes(feature)) return undefined;
  const claim = Array.isArray(h.features) ? "does not support" : "does not advertise";
  return `${h.host} (cafe ${h.version ?? "unknown"}) ${claim} ${feature}; ${effect}. If that Host already runs a newer cafe, restart it there (cafe daemon restart); otherwise upgrade cafe on it first.`;
}

/**
 * Team commands write to `/api/baristas`. A pre-v4-11 Daemon ignores the team selector and may
 * stop unrelated workers, so refuse before any POST/DELETE (v4-12 D7). With no feature list the
 * endpoint itself is the probe (v4-11 has it).
 */
export async function requireTeams(): Promise<DaemonHealth> {
  const h = await api<DaemonHealth>("/api/health");
  if (Array.isArray(h.features) && h.features.includes("teams")) return h;
  try {
    await api("/api/teams");
  } catch (err) {
    throw new Error(featureWarning(h, "teams", "team commands are unavailable on this daemon") + ` (${(err as Error).message})`);
  }
  return h;
}

/**
 * v4-13: a v4-11/v4-12 daemon has `teams` but not the front-door semantics (`to: <team>` is a
 * multicast there). Team commands must not write against it.
 */
export async function requireTeamSessions(): Promise<DaemonHealth> {
  const h = await requireTeams();
  if (Array.isArray(h.features) && h.features.includes("team-sessions")) return h;
  throw new Error(featureWarning(h, "team-sessions", "team start/stop/sync/remove need the v4-13 front-door semantics"));
}

/** v4-13: refuse a field the daemon cannot honour before creating an Order (never a silent downgrade). */
export async function requireFeature(feature: string, used: boolean, effect: string): Promise<void> {
  if (!used) return;
  const h = await api<DaemonHealth>("/api/health");
  if (Array.isArray(h.features) && h.features.includes(feature)) return;
  throw new Error(featureWarning(h, feature, effect));
}

export const LOCAL_HEALTH_TIMEOUT_MS = 2000;

export async function healthy(): Promise<boolean> {
  try {
    const token = process.env.CAFE_TOKEN;
    const r = await daemonRequest("/api/health", {
      // A busy local daemon (startup recovery, a long probe) can take over a second to answer; a
      // stopped one refuses at once, so the wider budget costs nothing when nothing is listening.
      signal: AbortSignal.timeout(isLocalDaemon() ? LOCAL_HEALTH_TIMEOUT_MS : 8000),
      ...(token ? { headers: { authorization: `Bearer ${token}` } } : {}),
    });
    lastHealthCode = r.ok ? undefined : `HTTP_${r.status}`;
    lastHealthError = r.ok ? undefined : `HTTP ${r.status}`;
    return r.ok;
  } catch (err) {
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
  if (!configInitialized(home)) {
    throw new Error(`this CAFE_HOME (${home}) is not initialized: there is no config.yml, so it has no daemon to stop.\nnext: check CAFE_HOME, or run \`cafe daemon start\` to create one`);
  }
  return assertNotForeign(home);
}

/** True when a daemon answers on this home's port; throws if it belongs to another home. */
export async function assertNotForeign(home: string): Promise<boolean> {
  let h: { host?: string; homeId?: string; pid?: number };
  try {
    const r = await fetch(`${base()}/api/health`, { signal: AbortSignal.timeout(LOCAL_HEALTH_TIMEOUT_MS) });
    if (!r.ok) return false;
    h = await r.json();
  } catch {
    return false;
  }
  const mine = h.homeId ? h.homeId === homeId(home) : h.host === loadConfig().host;
  if (!mine) {
    throw new Error(
      `the daemon on ${base()} (host ${h.host ?? "?"}, pid ${h.pid ?? "?"}) belongs to another CAFE_HOME, not ${home}; refusing to touch it.\n` +
        `next: check CAFE_HOME and the port in ${join(home, "config.yml")}`,
    );
  }
  return true;
}

/** The daemon is on this machine (its directories are ours), not a remote CAFE_DAEMON. */
export function localDaemon(): boolean {
  const target = process.env.CAFE_DAEMON;
  if (!target) return true;
  const host = target.replace(/:\d+$/, "").replace(/^\[|\]$/g, "");
  return host === "127.0.0.1" || host === "localhost" || host === "::1";
}

/**
 * After `barista start`: wait until an Agent from `dir` registers, or a worker for it exits with an
 * error. A worker that fails at once is reported instead of being called "started" (#82).
 */
export async function awaitBarista(dir: string, timeoutMs = Number(process.env.CAFE_BARISTA_START_WAIT_MS) || 15_000): Promise<{ agent?: string; failed?: { lastError?: string; log?: string } }> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ws = await api<any[]>("/api/baristas").catch(() => []);
    const worker = ws.find((w) => w.dir === dir && !w.member);
    if (worker && !worker.running && (worker.state === "failed" || worker.lastError)) return { failed: worker };
    const agents = await api<any[]>("/api/agents").catch(() => []);
    const mine = agents.find((a) => !a.team && a.cwd === (worker?.cwd ?? dir) && a.status !== "offline");
    if (mine) return { agent: mine.address ?? mine.name };
    await new Promise((r) => setTimeout(r, 250));
  }
  return {};
}

/** Upload one file to the local daemon; the returned metadata goes on the Order. */
export async function uploadAttachment(file: string) {
  return uploadArtifact(base(), file, process.env.CAFE_TOKEN, daemonRequest);
}

/**
 * Write a config value and apply it. A value the running daemon rejects (an
 * unknown router model) is rolled back, so config and running state stay equal.
 */
/** `config get` and `config set` accept the same keys; a misspelt one fails with suggestions (#94). */
export function assertConfigKey(key: string): void {
  if (isConfigKey(key)) return;
  const suggestions = similar(key, [...CONFIG_KEYS]).slice(0, 3);
  throw new Error(`unknown config key '${key}'${suggestions.length ? `; did you mean ${suggestions.join(", ")}?` : ""}`);
}

export async function setAndApply(key: string, value: string): Promise<{ human: string; data: any }> {
  assertConfigKey(key);
  const before = loadConfig() as Record<string, any>;
  const old = configKeyPath(key).reduce((o, k) => o?.[k], before);
  setConfigValue(key, value);
  // Only hot keys can be applied to a running daemon; say which mode a key has instead of pretending.
  if (configApplyMode(key) !== "hot") {
    return { human: `${key} = ${value}\n(saved; restart required: cafe daemon restart)`, data: { [key]: value, applied: false, restartRequired: true } };
  }
  if (!(await healthy())) return { human: `${key} = ${value}`, data: { [key]: value, applied: false } };
  const res = await api<any>("/api/reload", { method: "POST" });
  if (!res.ok) {
    setConfigValue(key, old === undefined ? "" : String(old));
    throw new Error(`${key} was not applied: ${res.error ?? "reload failed"} (still using ${res.router}${res.model ? ` ${res.model}` : ""})`);
  }
  const running = `router: ${res.router}${res.model ? ` (${res.model})` : ""}`;
  return { human: `${key} = ${value}\n${running}`, data: { [key]: value, applied: true, ...res } };
}

/** Start the local daemon in the background if it is not running (lock in the daemon prevents duplicates). */
export async function ensureDaemon(opts: { root?: boolean } = {}): Promise<void> {
  if (await healthy()) return;
  if (process.env.CAFE_DAEMON) throw new Error(`cafe daemon at ${process.env.CAFE_DAEMON} is not reachable${lastHealthError ? ` (${lastHealthError})` : ""}`);
  // Only "nothing is listening" means there is no daemon to talk to. Anything else (a sandbox that
  // blocks loopback, a reset, a timeout) means one may well be running: starting a second one would
  // fail confusingly (EPERM on its log inside a read-only sandbox) or fight over the port.
  if (lastHealthCode !== "ECONNREFUSED") {
    throw new Error(
      `cannot reach the cafe daemon at ${base()} (${lastHealthCode}), and it is not simply stopped, so a new one was not started.\n` +
        "next: if this runs inside a sandbox (e.g. Codex read-only), allow network access to localhost or run the command outside it; otherwise check `cafe daemon status` from a normal shell",
    );
  }
  const home = cafeHome();
  mkdirSync(home, { recursive: true });
  const waitMs = Number(process.env.CAFE_DAEMON_START_WAIT_MS) || 60_000;
  // A daemon for this home holds the lock but does not answer yet: it is still starting (the LLM router
  // can take tens of seconds to load). Wait for it; a second daemon would only die with "already running".
  const starting = lockHolder(home);
  if (starting) {
    if (await untilHealthy(waitMs, () => alivePid(starting))) return;
    // It exited while we waited (it was stopping, not starting): start a new one below.
    if (alivePid(starting)) throw new Error(
      `a cafe daemon (pid ${starting}) holds ${join(home, "daemon.lock")} but is not answering on ${base()}; it may still be starting.\n` +
        `next: wait a moment and run \`cafe daemon status\`; see ${join(home, "daemon.log")}`,
    );
  }
  // Autostart installed for this home: let launchd/systemd run it so it stays supervised.
  if ((await import("./service.ts")).startInstalledService(home)) {
    for (let i = 0; i < 50; i++) {
      await new Promise((r) => setTimeout(r, 100));
      if (await healthy()) return;
    }
  }
  // Raw startup output (before the daemon's own logger opens) goes to daemon.stdout.log; daemon.log
  // is written by the daemon with timestamps and a cap (#66).
  const stdoutLog = join(home, "daemon.stdout.log");
  const out = openSync(stdoutLog, "a");
  const from = fstatSync(out).size;
  const args = ["--no-warnings", entryOf().main, "daemon", "run", ...(opts.root ? ["--root"] : [])];
  const child = spawn(process.execPath, args, { detached: true, stdio: ["ignore", out, out], env: process.env });
  let exited = false;
  child.once("exit", () => (exited = true));
  child.unref();
  // Wait while the daemon is alive: a slow start is not a failed one.
  if (await untilHealthy(waitMs, () => !exited, child.pid)) return;
  if (!exited) {
    throw new Error(
      `the cafe daemon (pid ${child.pid}) is still starting after ${Math.round(waitMs / 1000)} s and not answering on ${base()}.\n` +
        `next: run \`cafe daemon status\` in a moment; see ${join(home, "daemon.log")}`,
    );
  }
  // Lost a race: another starter (a Claude Code session-host auto-starts the daemon too) took the lock
  // first, so ours exited with "already running". Wait for the winner instead of failing.
  const winner = lockHolder(home);
  if (winner && winner !== child.pid) {
    if (await untilHealthy(waitMs, () => alivePid(winner), winner)) return;
  }
  // A daemon that exits at once (port in use, bad config) printed its reason; show it here instead of
  // only pointing at the log.
  const reason = startupReason(stdoutLog, from);
  throw new Error(`cafe daemon did not start${reason ? `: ${reason}` : ""}\nsee ${join(home, "daemon.log")} and ${stdoutLog}`);
}

/** Poll health every 100 ms for up to `ms` while `alive()`; after 5 s, say once that it is still starting. */
export async function untilHealthy(ms: number, alive: () => boolean, pid?: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  let told = false;
  const started = Date.now();
  while (Date.now() < deadline && alive()) {
    await new Promise((r) => setTimeout(r, 100));
    if (await healthy()) return true;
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

export function alivePid(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** The daemon's own `cafe: …` error line written to daemon.stdout.log since byte `from`, if any. */
export function startupReason(file: string, from: number): string | undefined {
  try {
    const text = readFileSync(file).subarray(from).toString("utf8");
    const line = text.split("\n").reverse().find((l) => l.startsWith("cafe: "));
    return line?.slice("cafe: ".length).trim();
  } catch {
    return undefined;
  }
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

export const time = (ms?: number) => (ms ? new Date(ms).toLocaleTimeString() : "-");

/** #294: the heading suffix for a reply that arrived after its task was cancelled. */
export const AFTER_CANCEL = " (arrived after the task was cancelled; not used)";

export function describe(env: ThreadEnvelope, agents: Map<string, AgentRecord>, afterCancel = false, recorded?: Map<string, string>): string | undefined {
  const late = afterCancel ? AFTER_CANCEL : "";
  // r56: an Agent gone from the registry (e.g. removed from a roster) reads by its recorded address.
  const who = (id?: string) => (id ? (agents.get(id)?.address ?? recorded?.get(id) ?? id) : "?");
  const e = env.event;
  switch (e.type) {
    case "order.routed":
      return `→ routed (${e.decision.router}, ${e.decision.mode}) to ${e.decision.targets.map(who).join(", ") || "nobody"}: ${e.decision.reason}`;
    case "order.acked":
      return `… ${who(e.agentId)} received the request`;
    case "order.replied":
    case "order.overridden": {
      const reply = orderReplyView(e);
      if (!reply) return undefined;
      const speaker = reply.source === "operator" ? `operator override for ${who(reply.agentId)}` : who(reply.agentId);
      return `\n## ${speaker}${reply.final ? "" : " (interim)"}${late}\n${reply.text}\n`;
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
    case "order.created":
      return e.order.turn > 1 ? `\n> follow-up from ${e.order.from.address}: ${e.order.body}` : undefined;
    case "order.closed":
      return `— ${e.status}`;
    default:
      return undefined;
  }
}

/** Follow a Thread over SSE until it closes. Returns the final status (#258 moved to follow.ts). */
export function follow(threadId: string, opts: { quiet?: boolean; orderId?: string; timeoutMs?: number; waitTimeoutMs?: number; warnings?: string[]; waitReport?: boolean; reportGraceMs?: number } = {}): Promise<string> {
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
    ...(!JSON_OUT && process.stdin.isTTY && process.stdout.isTTY ? { prompt: promptLine, answer: submitAnswer } : {}),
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
    "warning:   machines run different cafe versions; install the same release everywhere",
    ...daemons.filter((d) => d.online).map((d) => `           ${d.host}${d.isRoot ? " (root)" : ""}: ${d.version ?? "unknown (older than 0.1.0)"}`),
  ];
}

/** `configured (online via <addr>)` / `(offline, last heard Ns ago)`; the connected address may differ after a move (#104). */
export function rootLine(h: { root?: string; rootOnline?: boolean; rootConnected?: string; rootLastSeenAt?: number }): string {
  if (!h.root) return "mDNS discovery";
  if (!h.rootOnline) {
    const ago = h.rootLastSeenAt ? Math.round((Date.now() - h.rootLastSeenAt) / 1000) : undefined;
    return `${h.root} (offline${ago !== undefined ? `, last heard ${ago}s ago` : ""})`;
  }
  return h.rootConnected && h.rootConnected !== h.root ? `${h.root} (online via ${h.rootConnected})` : `${h.root} (online)`;
}

export function editDistance(a: string, b: string): number {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
  }
  return d[a.length][b.length];
}

/** Commands within a small edit distance (or sharing a prefix), nearest first. */
export function similar(word: string, names: string[]): string[] {
  return names
    .map((n) => ({ n, d: n.startsWith(word) || word.startsWith(n) ? 1 : editDistance(word, n) }))
    .filter((x) => x.d <= Math.max(2, Math.floor(word.length / 3)))
    .sort((x, y) => x.d - y.d)
    .map((x) => x.n);
}

