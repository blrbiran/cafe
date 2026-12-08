#!/usr/bin/env node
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

const here = dirname(fileURLToPath(import.meta.url));
const MAIN = fileURLToPath(import.meta.url);

// ---------------------------------------------------------------------------
// Daemon access
// ---------------------------------------------------------------------------

function base(): string {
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
async function daemonRequest(path: string, init: RequestInit = {}): Promise<Response> {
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

async function api<T = any>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers({ "content-type": "application/json" });
  if (process.env.CAFE_TOKEN) headers.set("authorization", `Bearer ${process.env.CAFE_TOKEN}`);
  new Headers(init.headers).forEach((value, key) => headers.set(key, value));
  const res = await daemonRequest(path, { ...init, headers });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(formatApiError(body, res.status));
  return body as T;
}

function orderOwnerKey(): string {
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

function isLocalDaemon(): boolean {
  const host = new URL(base()).hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return host === "localhost" || host === "::1" || /^127\.\d+\.\d+\.\d+$/.test(host);
}

async function cancelOrder(threadId: string, orderId: string | undefined, operator = false): Promise<CancelResult> {
  if (!isLocalDaemon()) throw new Error("run cafe cancel on the Host that owns this Order");
  const thread = encodeURIComponent(threadId);
  const target = orderId ?? (await api<{ meta: ThreadMeta }>(`/api/threads/${thread}`)).meta.orderId;
  if (!target) throw new Error("an exact Order ID is required");
  const headers: Record<string, string> = operator ? { "x-cafe-operator-key": localOperatorKey() } : { "x-cafe-order-owner": orderOwnerKey() };
  return api(`/api/threads/${thread}/orders/${encodeURIComponent(target)}/cancel`, { method: "POST", headers, redirect: "error" });
}

function mcpOwnerKey(): string {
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

function localOperatorKey(): string {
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

type DaemonHealth = { host: string; version?: string; features?: string[] };

/**
 * A mixed-release note (v4-12). `undefined` means the feature is advertised. When the list is
 * absent, say "does not advertise" — a v4-11 build may still support it (support unconfirmed).
 */
function featureWarning(h: DaemonHealth, feature: string, effect: string): string | undefined {
  if (Array.isArray(h.features) && h.features.includes(feature)) return undefined;
  const claim = Array.isArray(h.features) ? "does not support" : "does not advertise";
  return `${h.host} (cafe ${h.version ?? "unknown"}) ${claim} ${feature}; ${effect}. If that Host already runs a newer cafe, restart it there (cafe daemon restart); otherwise upgrade cafe on it first.`;
}

/**
 * Team commands write to `/api/baristas`. A pre-v4-11 Daemon ignores the team selector and may
 * stop unrelated workers, so refuse before any POST/DELETE (v4-12 D7). With no feature list the
 * endpoint itself is the probe (v4-11 has it).
 */
async function requireTeams(): Promise<DaemonHealth> {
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
async function requireTeamSessions(): Promise<DaemonHealth> {
  const h = await requireTeams();
  if (Array.isArray(h.features) && h.features.includes("team-sessions")) return h;
  throw new Error(featureWarning(h, "team-sessions", "team start/stop/sync/remove need the v4-13 front-door semantics"));
}

/** v4-13: refuse a field the daemon cannot honour before creating an Order (never a silent downgrade). */
async function requireFeature(feature: string, used: boolean, effect: string): Promise<void> {
  if (!used) return;
  const h = await api<DaemonHealth>("/api/health");
  if (Array.isArray(h.features) && h.features.includes(feature)) return;
  throw new Error(featureWarning(h, feature, effect));
}

const LOCAL_HEALTH_TIMEOUT_MS = 2000;

async function healthy(): Promise<boolean> {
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
async function ownDaemonRunning(): Promise<boolean> {
  if (process.env.CAFE_DAEMON) return healthy();
  const home = cafeHome();
  if (!configInitialized(home)) {
    throw new Error(`this CAFE_HOME (${home}) is not initialized: there is no config.yml, so it has no daemon to stop.\nnext: check CAFE_HOME, or run \`cafe daemon start\` to create one`);
  }
  return assertNotForeign(home);
}

/** True when a daemon answers on this home's port; throws if it belongs to another home. */
async function assertNotForeign(home: string): Promise<boolean> {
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
function localDaemon(): boolean {
  const target = process.env.CAFE_DAEMON;
  if (!target) return true;
  const host = target.replace(/:\d+$/, "").replace(/^\[|\]$/g, "");
  return host === "127.0.0.1" || host === "localhost" || host === "::1";
}

/**
 * After `barista start`: wait until an Agent from `dir` registers, or a worker for it exits with an
 * error. A worker that fails at once is reported instead of being called "started" (#82).
 */
async function awaitBarista(dir: string, timeoutMs = Number(process.env.CAFE_BARISTA_START_WAIT_MS) || 15_000): Promise<{ agent?: string; failed?: { lastError?: string; log?: string } }> {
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
async function uploadAttachment(file: string) {
  return uploadArtifact(base(), file, process.env.CAFE_TOKEN, daemonRequest);
}

/**
 * Write a config value and apply it. A value the running daemon rejects (an
 * unknown router model) is rolled back, so config and running state stay equal.
 */
/** `config get` and `config set` accept the same keys; a misspelt one fails with suggestions (#94). */
function assertConfigKey(key: string): void {
  if (isConfigKey(key)) return;
  const suggestions = similar(key, [...CONFIG_KEYS]).slice(0, 3);
  throw new Error(`unknown config key '${key}'${suggestions.length ? `; did you mean ${suggestions.join(", ")}?` : ""}`);
}

async function setAndApply(key: string, value: string): Promise<{ human: string; data: any }> {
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
async function ensureDaemon(opts: { root?: boolean } = {}): Promise<void> {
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
  const args = ["--no-warnings", MAIN, "daemon", "run", ...(opts.root ? ["--root"] : [])];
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
async function untilHealthy(ms: number, alive: () => boolean, pid?: number): Promise<boolean> {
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
function lockHolder(home: string): number | undefined {
  try {
    const pid = Number(readFileSync(join(home, "daemon.lock"), "utf8").trim());
    return pid && alivePid(pid) ? pid : undefined;
  } catch {
    return undefined;
  }
}

function alivePid(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** The daemon's own `cafe: …` error line written to daemon.stdout.log since byte `from`, if any. */
function startupReason(file: string, from: number): string | undefined {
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
function out(human: string, data: unknown): void {
  console.log(JSON_OUT ? JSON.stringify(data, null, 2) : human);
}

const time = (ms?: number) => (ms ? new Date(ms).toLocaleTimeString() : "-");

/** #294: the heading suffix for a reply that arrived after its task was cancelled. */
const AFTER_CANCEL = " (arrived after the task was cancelled; not used)";

function describe(env: ThreadEnvelope, agents: Map<string, AgentRecord>, afterCancel = false, recorded?: Map<string, string>): string | undefined {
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
function follow(threadId: string, opts: { quiet?: boolean; orderId?: string; timeoutMs?: number; waitTimeoutMs?: number; warnings?: string[]; waitReport?: boolean; reportGraceMs?: number } = {}): Promise<string> {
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
async function promptLine(question: string, signal: AbortSignal): Promise<string | undefined> {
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
async function submitAnswer(parent: string, child: ThreadMeta, text: string): Promise<void> {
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
function cafeVersion(): string {
  for (const f of [resolve(here, "../package.json"), resolve(here, "../../../package.json")]) {
    try {
      const pkg = JSON.parse(readFileSync(f, "utf8"));
      if (pkg.name !== "@cafe/cli" && pkg.version) return pkg.version;
    } catch {}
  }
  return "0.0.0";
}

/** Per-Host versions when the network runs more than one cafe release. */
function versionLines(daemons: DaemonRecord[]): string[] {
  if (onlineVersions(daemons).length <= 1) return [];
  return [
    "warning:   machines run different cafe versions; install the same release everywhere",
    ...daemons.filter((d) => d.online).map((d) => `           ${d.host}${d.isRoot ? " (root)" : ""}: ${d.version ?? "unknown (older than 0.1.0)"}`),
  ];
}

/** `configured (online via <addr>)` / `(offline, last heard Ns ago)`; the connected address may differ after a move (#104). */
function rootLine(h: { root?: string; rootOnline?: boolean; rootConnected?: string; rootLastSeenAt?: number }): string {
  if (!h.root) return "mDNS discovery";
  if (!h.rootOnline) {
    const ago = h.rootLastSeenAt ? Math.round((Date.now() - h.rootLastSeenAt) / 1000) : undefined;
    return `${h.root} (offline${ago !== undefined ? `, last heard ${ago}s ago` : ""})`;
  }
  return h.rootConnected && h.rootConnected !== h.root ? `${h.root} (online via ${h.rootConnected})` : `${h.root} (online)`;
}

function editDistance(a: string, b: string): number {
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
function similar(word: string, names: string[]): string[] {
  return names
    .map((n) => ({ n, d: n.startsWith(word) || word.startsWith(n) ? 1 : editDistance(word, n) }))
    .filter((x) => x.d <= Math.max(2, Math.floor(word.length / 3)))
    .sort((x, y) => x.d - y.d)
    .map((x) => x.n);
}

const program = new Command("cafe")
  .description("cafe: route a message to the agent(s) on the network that can answer it")
  .version(cafeVersion(), "-V, --version")
  .option("--json", "machine-readable output")
  .hook("preAction", (cmd) => {
    JSON_OUT = !!cmd.opts().json;
  });

program.addHelpText(
  "after",
  `
Quick start:
  cafe init                                  create a .cafe identity in this directory
  cafe daemon start --root                   run this machine as the Root daemon
  cafe extension install                     load the cafe extension in new pi / omp sessions
  cafe skill install                         register the cafe skill for Claude Code / Codex
  cafe mcp install                           let Claude Code / Codex ask questions as a Customer
  cafe barista start --dir <dir>             a pi/omp Barista for that directory
  cafe config set router.model <provider/model>   optional: LLM routing
  open http://127.0.0.1:4777/                the web UI
`,
);

program
  .command("init")
  .argument("[dir]", "directory to initialise (default: the current directory)")
  .description("create a .cafe identity file and print the next step")
  .option("--name <name>", "agent name (default: the directory name)")
  .option("--description <text>", "what this agent owns and can answer")
  .option("--tags <list>", "comma-separated tags")
  .option("--scope <list>", "comma-separated paths this agent covers")
  .option("--role <role>", "barista or customer", "barista")
  .option("--concurrency <n>", "headless worker processes", "1")
  .option("-y, --yes", "use the defaults without asking")
  .option("--force", "replace a standalone identity after saving a backup (preserves team rosters)")
  .option("--gitignore", "add .cafe to this directory's .gitignore")
  .action(async (dir: string | undefined, o) => {
    const res = await (await import("./init.ts")).runInit({ dir, name: o.name, description: o.description, tags: o.tags, scope: o.scope, role: o.role, concurrency: o.concurrency, yes: o.yes, force: o.force, gitignore: o.gitignore });
    const result = res.gitignoreOnly
      ? res.gitignoreFile ? `added ${CAFE_FILE_NAME} to ${res.gitignoreFile}` : `${res.file} is already ignored`
      : res.backupFile ? `replaced ${res.file}\nbackup: ${res.backupFile}` : `created ${res.file}`;
    out(`${result}\n\nnext:\n${res.next.map((s) => `  ${s}`).join("\n")}`, res);
  });

program
  .command("status")
  .description("one screen: daemon, version, router, root, traffic, pending config and the next command")
  .action(async () => {
    if (!(await healthy())) {
      out(`cafe daemon is not running\nnext: cafe daemon start`, { running: false, base: base() });
      process.exitCode = 1;
      return;
    }
    const [h, snap, cfg] = await Promise.all([api<any>("/api/health"), api<any>("/api/snapshot"), api<any>("/api/config").catch(() => undefined)]);
    const pending: Array<{ key: string; mode: string }> = cfg?.pending ?? [];
    const lines = [
      `daemon:  ${h.host}${h.isRoot ? " (root)" : ""} at ${base()}, cafe ${h.version}`,
      `router:  ${h.routerLoading ? "loading (Orders wait for it)" : `${h.router}${h.model ? ` (${h.model})` : ""}`}${h.error ? ` — ${h.error}` : ""}`,
      `root:    ${h.isRoot ? "this machine is the hub" : rootLine(h)}`,
      `tls:     ${tlsLine(h.tls)}`,
      `traffic: ${snap.threads.length} recent thread(s), ${snap.agents.length} agent(s), ${snap.daemons.length} machine(s)`,
    ];
    if (pending.length) {
      lines.push(`pending: ${pending.map((p) => `${p.key} (${p.mode})`).join(", ")}`);
      lines.push("next:    cafe config apply (hot keys) or cafe daemon restart");
    } else {
      lines.push("pending: none; config.yml and the running daemon agree");
    }
    if (snap.webStale) lines.push("web:     the built UI on disk is newer; cafe daemon restart");
    out(lines.join("\n"), { running: true, health: h, threads: snap.threads.length, agents: snap.agents.length, machines: snap.daemons.length, pending, webStale: !!snap.webStale });
  });

const update = program.command("update").description("controlled upgrade and rollback of this machine's cafe (v4-2)");
update
  .command("status")
  .description("current / lastGood / pending release and the running daemon")
  .action(async () => {
    const s = await (await import("./update.ts")).updateStatus(cafeHome(), base());
    const lines = [
      `current:  ${s.current ?? "(none)"}${s.currentTarget ? ` -> ${s.currentTarget}` : ""}`,
      `lastGood: ${s.lastGood ?? "(none)"}`,
      `pending:  ${s.pending ?? "(none)"}`,
      `running:  ${s.running ? `${s.running.version} (pid ${s.running.pid})${s.running.draining ? " [draining]" : ""}` : "not running"}`,
      ...(s.log.length ? [`last:     ${s.log.at(-1)!.action} ${s.log.at(-1)!.ok ? "ok" : `failed: ${s.log.at(-1)!.error ?? ""}`}`] : []),
    ];
    out(lines.join("\n"), s);
  });
update
  .command("check")
  .description("running version vs the latest published version")
  .action(async () => {
    const c = await (await import("./update.ts")).checkUpdate(base());
    out(`running: ${c.running ?? "not running"}\nlatest:  ${c.latest ?? "(npm unreachable)"}\n${c.upToDate ? "up to date" : c.latest ? "an update is available: cafe update apply --version " + c.latest : ""}`, c);
  });
update
  .command("apply")
  .description("stage a release, drain, switch current, start and health-check; rolls back on failure")
  .option("--file <tgz>", "local release tarball (offline)")
  .option("--version <version>", "download this version from npm, then apply it")
  .option("--sha256 <hex>", "expected sha256 of the tarball (optional; warns when absent)")
  .option("--timeout <s>", "drain timeout in seconds", Number, 30)
  .action(async (o) => {
    let file: string | undefined = o.file;
    let tmp: string | undefined;
    if (!file && o.version) {
      tmp = mkdtempSync(join(tmpdir(), "cafe-update-"));
      execFileSync("npm", ["pack", `@blrbiran/cafe@${o.version}`, "--pack-destination", tmp], { stdio: "pipe" });
      const tgz = readdirSync(tmp).find((f) => f.endsWith(".tgz"));
      if (!tgz) throw new Error(`npm pack produced no tarball for ${o.version}`);
      file = join(tmp, tgz);
    }
    if (!file) throw new Error("give --file <tgz> or --version <x>");
    try {
      const r = await (await import("./update.ts")).applyUpdate({ home: cafeHome(), base: base(), file, sha256: o.sha256, drainTimeoutMs: Math.max(0, o.timeout) * 1000 });
      const svc = (await import("./service.ts")).serviceFile({ platform: process.platform, node: process.execPath, bin: "", cafeHome: cafeHome(), path: "" });
      const serviceNote =
        r.ok && existsSync(svc.file) && !readFileSync(svc.file, "utf8").includes(join(cafeHome(), "current", "bin", "cafe.js"))
          ? "\nautostart still points at the old entry; run `cafe daemon install` to point it at current"
          : "";
      out(
        `update ${r.ok ? "ok" : "FAILED"}: ${r.from ?? "?"} → ${r.to}${r.rolledBack ? " (rolled back)" : ""}\nhealth: ${r.health.ok ? r.health.version : r.health.error}${r.warning ? `\n${r.warning}` : ""}${serviceNote}`,
        r,
      );
      if (!r.ok) process.exitCode = 1;
    } finally {
      if (tmp) rmSync(tmp, { recursive: true, force: true });
    }
  });
update
  .command("rollback")
  .description("switch back to the last-known-good release and restart")
  .action(async () => {
    const r = await (await import("./update.ts")).rollbackUpdate({ home: cafeHome(), base: base() });
    out(`rollback ${r.ok ? "ok" : "FAILED"}: → ${r.to}\nhealth: ${r.health.ok ? r.health.version : r.health.error}`, r);
    if (!r.ok) process.exitCode = 1;
  });

program
  .command("protocol-version")
  .description("print the wire protocol version (used by the updater's compatibility check)")
  .action(() => {
    out(String(PROTOCOL_VERSION), { protocolVersion: PROTOCOL_VERSION });
  });

const daemon = program.command("daemon").description("manage the local daemon");
daemon
  .command("run")
  .description("run the daemon in the foreground")
  .option("--root", "run as the Root Daemon")
  .option("--port <port>", "listen port", Number)
  .action(async (o) => {
    const { runDaemon } = await import("@cafe/daemon");
    const running = await runDaemon({ mode: o.root ? "root" : undefined, port: o.port, version: cafeVersion() });
    const stop = async () => {
      await running.stop();
      process.exit(0);
    };
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
  });
daemon
  .command("start")
  .description("start the daemon in the background if not running")
  .option("--root", "run as the Root Daemon (also persisted to config)")
  .action(async (o) => {
    // Never report another CAFE_HOME's daemon on this port as "running" (#88).
    if (!process.env.CAFE_DAEMON) await assertNotForeign(cafeHome());
    if (o.root) setConfigValue("mode", "root");
    await ensureDaemon({ root: o.root });
    const h = await api("/api/health");
    out(`cafe daemon running on ${base()} (host ${h.host}${h.isRoot ? ", root" : ""}, pid ${h.pid})`, h);
  });
daemon
  .command("stop")
  .description("stop the background daemon")
  .action(async () => {
    if (!(await ownDaemonRunning())) return out("cafe daemon is not running", { running: false });
    await api("/api/shutdown", { method: "POST" });
    out("cafe daemon stopping", { stopping: true });
  });
daemon
  .command("restart")
  .description("stop and start the daemon (config changes marked restart required)")
  .action(async () => {
    const cfg = loadConfig();
    if (await ownDaemonRunning()) {
      await api("/api/shutdown", { method: "POST" });
      for (let i = 0; i < 50 && (await healthy()); i++) await new Promise((r) => setTimeout(r, 100));
    }
    await ensureDaemon({ root: cfg.mode === "root" });
    const h = await api("/api/health");
    out(`cafe daemon restarted on ${base()} (host ${h.host}${h.isRoot ? ", root" : ""}, pid ${h.pid})`, h);
  });
daemon
  .command("renew-cert")
  .description("reissue this Host's TLS leaf for every address it has (a running daemon swaps it in place)")
  .option("--san <name>", "also name this address or DNS name (kept in security.tls.sans); repeatable", (v: string, prev: string[]) => [...prev, v], [] as string[])
  .action(async (o: { san: string[] }) => {
    const cfg = loadConfig();
    const tls = readTlsConfig(cfg);
    if (tls.mode !== "tls") throw new Error("TLS is off (security.mode: plaintext); set security.mode: tls and restart first");
    // Extra names are remembered, so the next automatic renewal keeps them (#91).
    const added = o.san.map((s) => s.trim()).filter((s) => s && !cfg.security.tls.sans.includes(s));
    if (added.length) {
      cfg.security.tls.sans = [...cfg.security.tls.sans, ...added];
      saveConfig(cfg, cafeHome());
    }
    const sans = sanList({ host: cfg.host, advertise: cfg.advertise, lan: localAddresses(), extra: cfg.security.tls.sans });
    if (await healthy()) {
      // The running daemon reissues in place and swaps the leaf for new connections; on a child it
      // asks the Root for the leaf.
      const r = await api<{ fingerprint256: string }>("/api/tls/renew", { method: "POST", body: JSON.stringify({ sans, extra: cfg.security.tls.sans }) });
      out(`reissued leaf for ${cfg.host} naming ${sans.join(", ")} (fingerprint ${r.fingerprint256}); new connections use it, no restart needed`, { ...r, sans });
      return;
    }
    const caPath = tls.ca ?? tlsPaths(cafeHome(), cfg.host).caPath;
    const caKeyPath = caPath.endsWith(".crt") ? `${caPath.slice(0, -4)}.key` : `${caPath}.key`;
    if (!existsSync(caPath)) throw new Error(`no CA at ${caPath}; copy the Root's ca.crt here (\`cafe root show\` on the Root prints it) and start the daemon once`);
    const ca = { cert: readFileSync(caPath, "utf8"), key: existsSync(caKeyPath) ? readFileSync(caKeyPath, "utf8") : "", fingerprint256: fingerprintOf(readFileSync(caPath, "utf8")) };
    if (!ca.key) {
      throw new Error(
        `this Host has no CA key (only the Root signs certificates) and its daemon is not running; start it (cafe daemon start) — it asks the Root for a leaf naming ${sans.join(", ")}`,
      );
    }
    // Re-sign the key that is already on disk. A fresh key would change this Host's identity, and a
    // peer that pinned the old key would then refuse it — fail-closed, with no way back but a manual
    // `cafe host pin --clear` on every peer.
    const leaf = await issueLeaf(ca, sans, 90, readLeaf(cafeHome(), cfg.host)?.key);
    writeLeaf(cafeHome(), cfg.host, { cert: leaf.cert, key: leaf.key || readLeaf(cafeHome(), cfg.host)?.key || "" });
    out(`reissued leaf for ${cfg.host} naming ${sans.join(", ")} (fingerprint ${leaf.fingerprint256}); written to ${tlsPaths(cafeHome(), cfg.host).leafCertPath}`, { ...leaf, key: undefined, sans });
  });
daemon
  .command("drain")
  .description("stop accepting new Orders and wait for open ones (for a controlled update); stays drained until restart")
  .option("--timeout <s>", "how long to wait for open Orders", Number, 30)
  .action(async (o) => {
    await ensureDaemon();
    const r = await api<{ waitedMs: number; openThreads: number; retryable: string[] }>("/api/drain", {
      method: "POST",
      body: JSON.stringify({ timeoutMs: Math.max(0, o.timeout) * 1000 }),
    });
    out(
      `drained in ${r.waitedMs}ms; ${r.openThreads} open thread(s)${r.retryable.length ? `; retryable: ${r.retryable.join(", ")}` : ""}\nnext: cafe daemon restart (or cafe update apply) to accept Orders again`,
      r,
    );
  });
daemon
  .command("rename")
  .argument("<host>")
  .argument("<name>")
  .description("Root: change another Daemon's display name (works while it is offline)")
  .action(async (hostName: string, name: string) => {
    const rec = await api<DaemonRecord>("/api/hosts/rename", { method: "POST", body: JSON.stringify({ host: hostName, displayName: name }) });
    out(`renamed ${rec.host} to ${rec.displayName}`, rec);
  });
daemon
  .command("install")
  .description("start the daemon at login and restart it if it crashes (launchd on macOS, systemd --user on Linux)")
  .option("--root", "run as the Root Daemon (persisted to config)")
  .option("--dry-run", "print the service file and commands without installing")
  .action(async (o) => {
    // After a controlled update, `current` is the release the service should run;
    // before any update there is no `current`, so use this CLI's own entry.
    const currentBin = join(cafeHome(), "current", "bin", "cafe.js");
    const f = (await import("./service.ts")).serviceFile({
      platform: process.platform,
      node: process.execPath,
      bin: existsSync(currentBin) ? currentBin : join(here, "..", "bin", "cafe.js"),
      cafeHome: cafeHome(),
      path: (await import("./service.ts")).servicePath(process.env.PATH),
    });
    if (o.dryRun) return out(`# ${f.file}\n${f.content}\n# then: ${f.load.map((c) => c.join(" ")).join(" && ")}`, f);
    if (o.root) setConfigValue("mode", "root");
    // A daemon started by hand would hold the lock; hand over to the service.
    if (await healthy()) {
      await api("/api/shutdown", { method: "POST" });
      for (let i = 0; i < 50 && (await healthy()); i++) await new Promise((r) => setTimeout(r, 100));
    }
    (await import("./service.ts")).installService(f);
    for (let i = 0; i < 50 && !(await healthy()); i++) await new Promise((r) => setTimeout(r, 100));
    out(`installed ${f.file}; daemon ${(await healthy()) ? "running" : "not answering yet, see ~/.cafe/daemon.log"}`, { file: f.file });
  });
daemon
  .command("uninstall")
  .description("stop starting the daemon at login (also stops it)")
  .action(async () => {
    const f = (await import("./service.ts")).serviceFile({ platform: process.platform, node: process.execPath, bin: "", cafeHome: cafeHome(), path: "" });
    out((await import("./service.ts")).uninstallService(f) ? `removed ${f.file}` : "autostart was not installed", { file: f.file });
  });
daemon
  .command("status")
  .description("show daemon status")
  .action(async () => {
    if (!(await healthy())) return out("cafe daemon is not running", { running: false });
    const s = await api("/api/snapshot");
    const h = await api("/api/health");
    const cfg = await api<{ pending?: { key: string; file: unknown; running: unknown; mode: "hot" | "restart-required" }[] }>("/api/config");
    const pending = cfg.pending ?? [];
    const settings = await api<{ web?: { https: string[] } }>("/api/settings").catch(() => ({}) as { web?: { https: string[] } });
    const fmt = (v: unknown) => (v === undefined ? "(not set)" : typeof v === "string" ? v : JSON.stringify(v));
    out(
      [
        `host:      ${s.host}${s.isRoot ? " (root)" : ""}`,
        `mode:      ${s.isRoot ? "root" : "daemon"}`,
        `version:   ${h.version ?? "unknown"}`,
        `url:       ${base()}`,
        `web:       ${webLine(base(), settings.web?.https)}`,
        `advertise: ${loadConfig().advertise ?? "(not set; other machines use any local address)"}`,
        `root:      ${s.isRoot ? "self" : rootLine(h)}`,
        `tls:       ${tlsLine(h.tls)}`,
        `router:    ${h.routerLoading ? "loading (Orders wait for it)" : `${h.router}${h.model ? ` (${h.model})` : ""}`}`,
        `agents:    ${s.agents.length} (registry v${s.registryVersion})`,
        `threads:   ${s.threads.length}`,
        ...(pending.length
          ? [`pending:   ${pending.map((p) => `${p.key}: ${fmt(p.running)} -> ${fmt(p.file)} (${p.mode})`).join(", ")}; ${pending.some((p) => p.mode === "hot") ? "run `cafe config apply` and/or `cafe daemon restart`" : "run `cafe daemon restart`"}`]
          : []),
        ...versionLines(s.daemons),
      ].join("\n"),
      { running: true, ...s, threads: s.threads.length, routerModel: h.model, routerError: h.error, pendingConfig: pending },
    );
  });

program
  .command("ask")
  .description("send an Order and wait for replies")
  .argument("<body...>", "the question or task")
  .option("--to <address>", "explicit Address (name, name@host, name#n@host); skips routing")
  .option("--broadcast", "ask every eligible Barista (skips routing; only when you mean it)")
  .option("--thread <threadId>", "follow-up in an existing thread (goes to whoever answered there)")
  .option("--parent <orderId>", "parent Order reference (links work you own when used with --parent-thread)")
  .option("--parent-thread <threadId>", "link to the Thread holding your original --parent Order")
  .option("--escalate", "clarification needs the registered Barista runtime's cafe_ask tool")
  .option("--delegate", "assign linked work: auto-fill --parent/--parent-thread from --parent-thread's current Order (needs --to and --parent-thread)")
  .option("--channel <name>", "message scope (default: this agent's home channel, else default)")
  .option("--collect <mode>", "any (first answer wins) or all (wait for every target)", "any")
  .option("--replace", "with --thread: cancel the thread's still-open question and ask this one instead")
  .option("--async", "return the thread id immediately")
  .option("--notice", "send a Notice (no reply expected)")
  .option("--deadline <ms>", "broadcast collection deadline", Number)
  .option("--timeout <s>", "stop waiting after this many seconds and cancel the question (0 = no limit); if a member is waiting for your answer, stop without cancelling", Number, 0)
  .option("--wait-timeout <s>", "stop waiting after this many seconds but leave the question running", Number)
  .option("--no-wait-report", "return when the answering Agent closes the question, without waiting for delegated work and its result report")
  .option("--report-wait <s>", "after delegated work has finished, how long to wait for the result report", Number, 120)
  .option("--as <name>", "customer name shown to others", "cli")
  .option("--origin <kind>", "human (default) or agent: who actually asked", "human")
  .option("--via <address>", "with --origin agent: the Agent relaying the request")
  .option("--attach <file>", "attach a file (repeatable; uploaded before the Order)", (v: string, acc: string[]) => [...acc, v], [] as string[])
  .action(async (words: string[], o) => {
    if (o.timeout > 0 && o.waitTimeout !== undefined) throw new Error("choose either --timeout (cancel on timeout) or --wait-timeout (leave the Order running)");
    if (o.waitTimeout !== undefined && (!Number.isFinite(o.waitTimeout) || o.waitTimeout <= 0 || o.waitTimeout * 1000 > 2_147_483_647)) {
      throw new Error("--wait-timeout must be a positive number of seconds no greater than 2147483");
    }
    if (o.origin !== "human" && o.origin !== "agent") throw new Error("--origin must be human or agent");
    await ensureDaemon();
    // v4-13: refuse before the Order exists. A silent downgrade (a team message broadcast, an
    // escalation routed like a normal ask) is worse than an error (#110, #72).
    await requireFeature("channels", !!o.channel, `channel #${o.channel} would be ignored`);
    await requireFeature("collect", o.collect !== "any", "the first answer may close the thread instead of waiting for every target");
    await requireFeature("escalate", !!o.escalate, "the question would become a normal routed ask instead of a sub-Thread");
    if (o.to) {
      const name = String(o.to).replace(/[#@].*$/, "");
      const host = /@([a-zA-Z0-9_.-]+)$/.exec(String(o.to))?.[1];
      const [teams, agents] = await Promise.all([
        api<{ team: string; host: string }[]>("/api/teams").catch(() => []),
        api<{ name: string; address: string; displayName?: string }[]>("/api/agents").catch(() => []),
      ]);
      // An agent name wins over a team name (the daemon's own resolution order), so a v4-12
      // daemon with a team whose name matches an agent must not reject a valid agent target.
      const agentHit = agents.some((a) => a.address === o.to || a.name === name || a.displayName === name);
      const teamHit = !agentHit && teams.some((t) => t.team === name && (!host || t.host === host));
      await requireFeature("team-sessions", teamHit, `to: ${o.to} would reach every member instead of the orchestrator`);
    }
    let replaceOrderId: string | undefined;
    if (o.replace) {
      if (!o.thread) throw new Error("--replace requires --thread");
      await requireFeature("caller-auth-v1", !isLocalDaemon(), "remote replacement requires exact Order authorization");
      replaceOrderId = (await api<{ meta: ThreadMeta }>(`/api/threads/${encodeURIComponent(o.thread)}`)).meta.orderId;
    }
    // #199: --delegate turns this Order into a linked child of the parent Thread's current Order,
    // so the front door does not have to copy two ULIDs. Never --thread: that is a follow-up in the
    // same Thread, not a new sub-Thread.
    let parentOrderId = o.parent as string | undefined;
    let parentThreadId = o.parentThread as string | undefined;
    const warnings: string[] = [];
    // #119: `--channel` names a scope; a brand-new one used to be created silently, so a typo left a
    // junk channel behind. Say plainly that this creates it unless it already exists.
    if (o.channel && !o.thread && !o.notice) {
      // v4-23: `all=1` so a hidden channel (which exists) is not reported as new.
      const existing = await api<Array<{ name: string }>>("/api/channels?all=1").catch(() => []);
      if (existing.length && !existing.some((ch) => ch.name === o.channel)) {
        warnings.push(`channel #${o.channel} does not exist yet; this Order creates it.`);
      }
    }
    if (o.delegate) {
      if (!o.to) throw new Error("--delegate requires --to <address>");
      if (o.thread) throw new Error("--delegate creates a new sub-Thread; it cannot be combined with --thread");
      if (o.broadcast || o.escalate) throw new Error("--delegate cannot be combined with --broadcast or --escalate");
      if (!parentThreadId) throw new Error("--delegate requires --parent-thread <threadId>");
      if (!parentOrderId) parentOrderId = (await api<{ meta: ThreadMeta }>(`/api/threads/${encodeURIComponent(parentThreadId)}`)).meta.orderId;
    } else if (parentOrderId && !parentThreadId) {
      // #198: a --parent without --parent-thread is provenance-only and links nothing; never silent.
      warnings.push(`--parent without --parent-thread records provenance only: this Order will not appear as a linked task. Use --delegate, or pass --parent-thread.`);
    }
    const attachments = [];
    for (const file of o.attach as string[]) attachments.push(await uploadAttachment(file));
    const res = await api("/api/orders", {
      method: "POST",
      headers: { "x-cafe-order-owner": orderOwnerKey() },
      body: JSON.stringify({
        body: words.join(" "),
        to: o.to,
        broadcast: o.broadcast || undefined,
        threadId: o.thread,
        ...(parentOrderId ? { parentOrderId } : {}),
        ...(parentThreadId ? { parentThreadId } : {}),
        ...(o.escalate ? { escalate: true } : {}),
        ...(o.channel ? { channel: o.channel } : {}),
        ...(o.collect !== "any" ? { collect: o.collect } : {}),
        kind: o.notice ? "notice" : "order",
        deadlineMs: o.deadline,
        ...(replaceOrderId ? { replaceOrderId } : {}),
        as: o.as,
        origin: o.origin,
        ...(o.via ? { via: { address: o.via } } : {}),
        ...(attachments.length ? { attachments } : {}),
      }),
    });
    if (res.decision?.targets?.length === 0) {
      // An immediate routing failure is not "thread created"; say so and exit non-zero (#39 review).
      // #278: say everything the person needs on the failure path too (the warnings used to be
      // printed only on success).
      throw new Error(`not delivered${res.decision.failure ? ` (${res.decision.failure})` : ""}: ${res.decision.reason}${warnings.map((w) => `\nwarning: ${w}`).join("")}`);
    }
    // The capability check above already refused a daemon that cannot honour these fields.
    if (o.async || o.notice) return out(`thread ${res.threadId} (order ${res.orderId}) → ${res.decision?.mode ?? "?"}: ${res.decision?.reason ?? ""}${warnings.map((w) => `\nwarning: ${w}`).join("")}`, warnings.length ? { ...res, warnings } : res);
    if (!JSON_OUT) console.log(`thread ${res.threadId}`);
    const status = await follow(res.threadId, {
      orderId: res.orderId,
      ...(o.timeout > 0 ? { timeoutMs: o.timeout * 1000 } : {}),
      ...(o.waitTimeout !== undefined ? { waitTimeoutMs: o.waitTimeout * 1000 } : {}),
      ...(warnings.length ? { warnings } : {}),
      waitReport: o.waitReport !== false,
      reportGraceMs: o.reportWait * 1000,
    });
    process.exitCode = status === "done" || status === "working" ? 0 : 1;
  });

program
  .command("answer")
  .description("answer a clarification from the original conversation")
  .argument("<threadId>")
  .argument("<clarificationThreadId>")
  .argument("<text...>")
  .action(async (parent: string, child: string, words: string[]) => {
    const children = await api<ThreadMeta[]>(`/api/threads?parent=${encodeURIComponent(parent)}`);
    const question = children.find((c) => c.threadId === child)?.clarification;
    if (!question) throw new Error("clarification not found in that conversation");
    const result = await api<{ orderId: string }>(`/api/threads/${encodeURIComponent(parent)}/clarifications/${encodeURIComponent(child)}/answer`, {
      method: "POST",
      headers: { "x-cafe-order-owner": orderOwnerKey() },
      body: JSON.stringify({ clarificationOrderId: question.orderId, text: words.join(" ") }),
    });
    out(`Answer accepted. Check delivery with cafe thread ${parent} --children.`, result);
  });

program
  .command("wait")
  // Round 90 (#319 v7 B6): `ask` exits 0 once the Order was accepted (it may still be working),
  // `wait` exits 0 only when the Order actually reached a terminal status. That difference is
  // deliberate; the help text now says so instead of leaving scripts to discover it.
  .description("follow an Order until it closes (exit 0 only when it reached done/failed/cancelled), and a delegated task until its result report")
  .argument("<threadId>")
  .option("--order <orderId>", "a specific Order in the Thread (default: the latest one)")
  .option("--no-wait-report", "return when the Order closes, without waiting for delegated work and its result report")
  .option("--report-wait <s>", "after delegated work has finished, how long to wait for the result report", Number, 120)
  .action(async (id: string, o) => {
    const status = await follow(id, { orderId: o.order, waitReport: o.waitReport !== false, reportGraceMs: o.reportWait * 1000 });
    process.exitCode = status === "done" ? 0 : 1;
  });

program
  .command("reply")
  .description("submit an operator override on an open Order, attributed to one of its target Baristas")
  .argument("<threadId>")
  .argument("<text...>", "the reply text")
  .requiredOption("--agent <address>", "the target Barista's address (name@host)")
  .option("--order <orderId>", "a specific Order in the Thread (default: the open one)")
  .option("--interim", "send a non-final reply; the Order stays open")
  .option("--attach <file>", "attach a file (repeatable; uploaded before the reply)", (v: string, acc: string[]) => [...acc, v], [] as string[])
  .action(async (id: string, words: string[], o) => {
    await ensureDaemon();
    const operatorKey = localOperatorKey();
    const thread = encodeURIComponent(id);
    const orderId = o.order ?? (await api<{ meta: ThreadMeta }>(`/api/threads/${thread}`)).meta.orderId;
    if (!orderId) throw new Error("an exact Order ID is required");
    const attachments = [];
    for (const file of o.attach as string[]) attachments.push(await uploadAttachment(file));
    const res = await api(`/api/threads/${thread}/orders/${encodeURIComponent(orderId)}/reply`, {
      method: "POST",
      headers: { "x-cafe-operator-key": operatorKey },
      redirect: "error",
      body: JSON.stringify({
        agent: o.agent,
        orderId,
        text: words.join(" "),
        final: !o.interim,
        ...(attachments.length ? { attachments } : {}),
      }),
    });
    out(`operator override recorded for ${id}${attachments.length ? ` with ${attachments.length} attachment(s)` : ""}`, res);
  });

program
  .command("report")
  .description("write the result of a closed human Order back to its Thread (the counterpart of the front door's final reply)")
  .argument("<threadId>")
  .argument("<text...>", "the result text")
  .option("--order <orderId>", "a specific Order in the Thread (default: the Thread's latest Order)")
  .option("--as <member>", "label the report with a registered Barista's name; still an operator report, run only on the Order's Host")
  .action(async (id: string, words: string[], o) => {
    await ensureDaemon();
    const thread = encodeURIComponent(id);
    const orderId = o.order ?? (await api<{ meta: ThreadMeta }>(`/api/threads/${thread}`)).meta.orderId;
    if (!orderId) throw new Error("an exact Order ID is required");
    // Owner key by default; --as needs the local operator credential and must run on the Order's Host.
    const headers: Record<string, string> = o.as ? { "x-cafe-operator-key": localOperatorKey() } : { "x-cafe-order-owner": orderOwnerKey() };
    const res = await api(`/api/threads/${thread}/orders/${encodeURIComponent(orderId)}/report`, {
      method: "POST",
      headers,
      redirect: "error",
      body: JSON.stringify({ text: words.join(" "), ...(o.as ? { as: o.as } : {}) }),
    });
    out(`result reported for Order ${orderId}${res.reported === false ? " (already recorded)" : ""}`, res);
  });

const operator = program.command("operator").description("manage this Host's local operator credential");
operator
  .command("rotate")
  .description("replace the local operator key; the previous key stops working immediately")
  .option("--reset", "recover when the current key is lost; abandons the old operator authority")
  .option("-y, --yes", "confirm the reset")
  .action(async (o: { reset?: boolean; yes?: boolean }) => {
    if (o.reset && !o.yes) throw new Error("--reset abandons the current operator authority; rerun with --yes");
    await ensureDaemon();
    const headers: Record<string, string> = { "x-cafe-operator-reset": o.reset ? "1" : "0" };
    if (!o.reset) headers["x-cafe-operator-key"] = localOperatorKey();
    await api("/api/operator/rotate", { method: "POST", headers, body: JSON.stringify({}) });
    out(o.reset ? "operator key reset; the previous key no longer works" : "operator key rotated; the previous key no longer works", { rotated: true, reset: !!o.reset });
  });

program
  .command("tail")
  .description("follow routed / delivered / acked / replied / closed events across the network")
  .option("--host <host>", "only events originating on this Host")
  .option("--type <types>", "comma-separated event types, e.g. order.routed,order.replied")
  .option("--thread <threadId>", "only this Thread")
  .option("--verbose", "include heartbeats")
  .action(async (o) => {
    await ensureDaemon();
    const agents = new Map((await api<AgentRecord[]>("/api/agents")).map((a) => [a.agentId, a]));
    const params = new URLSearchParams();
    if (o.host) params.set("host", o.host);
    if (o.type) params.set("type", o.type);
    if (o.thread) params.set("thread", o.thread);
    if (o.verbose) params.set("verbose", "1");
    let lastId: string | undefined;
    for (;;) {
      const headers: Record<string, string> = {};
      if (process.env.CAFE_TOKEN) headers.authorization = `Bearer ${process.env.CAFE_TOKEN}`;
      // Ask the daemon to replay what we missed after a dropped connection.
      if (lastId) headers["last-event-id"] = lastId;
      let res: Response;
      try {
        res = await daemonRequest(`/api/events?${params}`, { headers });
      } catch {
        await new Promise((r) => setTimeout(r, 800));
        continue;
      }
      if (!res.ok || !res.body) {
        if (res.status === 401) throw new Error(`cannot stream events: ${res.status}`);
        await new Promise((r) => setTimeout(r, 1000));
        continue;
      }
      const decoder = new CafeSseDecoder();
      for await (const chunk of res.body as any as AsyncIterable<Uint8Array>) {
        for (const { id, data, event: named } of decoder.push(chunk)) {
          if (id !== undefined) lastId = id;
          // A named frame (`gap`) is a control notice, not a Thread envelope.
          if (named !== undefined || data === undefined) continue;
          const env = JSON.parse(data) as ThreadEnvelope;
          if (JSON_OUT) {
            console.log(JSON.stringify(env));
            continue;
          }
          const line = describe(env, agents);
          if (line) console.log(`${time(env.at)} ${env.threadId.slice(-6)} ${line}`);
        }
      }
      // The stream ended (daemon restart or network drop): reconnect with the last id.
      await new Promise((r) => setTimeout(r, 400));
    }
  });

program
  .command("cancel")
  .description("cancel an active thread you started")
  .argument("<threadId>")
  .option("--order <orderId>", "cancel this exact Order")
  .option("--operator", "cancel as the local operator (requires --order)")
  .action(async (id: string, flags: { order?: string; operator?: boolean }) => {
    if (flags.operator && !flags.order) throw new Error("--operator requires --order <orderId>");
    const result = await cancelOrder(id, flags.order, flags.operator);
    out(`cancelled ${id}`, result);
    for (const child of result.cascaded ?? []) console.log(`  cancelled linked task ${child.threadId} (${child.orderId})`);
    for (const child of result.notInThisDaemon ?? []) console.log(`  linked task ${child.threadId} (${child.orderId}) runs on ${child.host}; cancel it there`);
    if (result.partial) console.log("  note: this Host could not enumerate every linked task");
    if (!JSON_OUT) for (const line of cancelWaitingLines(result)) console.log(`  ${line}`);
  });

/** User-added aliases only (legacy names and the stable id are not display candidates). */
function explicitAliases(aliases: string[] | undefined, hide: Array<string | undefined>): string[] {
  const blocked = new Set(hide.filter(Boolean) as string[]);
  return (aliases ?? []).filter((a) => a && !blocked.has(a));
}

/** `name#n@<host label>`: stable name/ordinal, current Host label (alias-first). */
function displayAddress(a: AgentRecord, daemons: DaemonRecord[]): string {
  const d = daemons.find((x) => x.host === a.host);
  const host = d ? (explicitAliases(d.aliases, [d.host, d.displayName]).at(-1) ?? d.displayName ?? d.host) : a.host;
  const at = a.address.indexOf("@");
  const namePart = at >= 0 ? a.address.slice(0, at) : a.name;
  return `${namePart}@${host}`;
}

program
  .command("agents")
  .description("list registered agents")
  .action(async () => {
    await ensureDaemon();
    const [list, snap] = await Promise.all([api<Array<AgentRecord & { currentThread?: string }>>("/api/agents"), api<{ daemons: DaemonRecord[] }>("/api/snapshot")]);
    const lines = list
      .sort((a, b) => a.address.localeCompare(b.address))
      // #207: show the Thread an agent is on, the same projection the Teams page uses.
      .map((a) => `${a.status.padEnd(7)} ${a.role.padEnd(8)} ${runsAs(a).padEnd(12)} ${displayAddress(a, snap.daemons).padEnd(28)} ${a.description}${a.scope.length ? ` [${a.scope.join(", ")}]` : ""}${a.currentThread ? `  ▶ ${a.currentThread}` : ""}${a.waitingFor ? `\n        ⏸ ${waitingText(a.address, a.waitingFor)}` : ""}`);
    out(lines.join("\n") || "(no agents)", list);
  });

/** Short "what runs it" column for `cafe agents`: the agent kind (pi, omp, codex, claude, command), `·tui` when
 * someone is using it in a terminal (`·bg` when that session runs in the background with no terminal),
 * `·ro` / `·rw` for Bridges. Falls back to the mode for agents that do not report a kind. */
function runsAs(a: Pick<AgentRecord, "mode" | "agent" | "access" | "background">): string {
  if (!a.agent) return a.mode;
  return [a.agent, a.mode === "tui" ? (a.background ? "bg" : "tui") : undefined, a.access === "read-only" ? "ro" : a.access === "write" ? "rw" : undefined].filter(Boolean).join("·");
}

const printThreads = (list: ThreadMeta[], agents: Map<string, AgentRecord>, full = false) =>
  list.map((t) => {
    const row = formatThreadRow(t, agents, time);
    if (!full || !t.repliesFull) return row;
    // #123: the whole latest answer, indented under its row, so one Pull answers "what was said".
    const reply = t.replies[0];
    const withReply = reply ? `${row}\n    ↳ ${agents.get(reply.agentId)?.address ?? reply.agentId}: ${reply.text.replace(/\n/g, "\n      ")}` : row;
    // #292: the result report is the conclusion; show it apart from the last reply.
    const report = t.finalReport && t.finalReport.orderId === t.orderId ? t.finalReport : undefined;
    return report ? `${withReply}\n    ↳ ${report.address ?? agents.get(report.agentId)?.address ?? report.agentId} (result report)${report.afterCancel ? AFTER_CANCEL : ""}: ${report.text.replace(/\n/g, "\n      ")}${report.truncated ? `\n      … ${report.length} chars in all: cafe thread ${t.threadId}` : ""}` : withReply;
  }).join("\n") || "(no threads)";

program
  .command("channel")
  .description("channel-scoped views (v4-11)")
  .addCommand(
    new Command("list")
      .description("list channels with Thread counts and teams")
      .option("--all", "include channels hidden with `cafe channel hide`")
      .action(async (o: { all?: boolean }) => {
        await ensureDaemon();
        const list = await api<{ name: string; threads: number; teams: { team: string; host: string }[]; conflict?: boolean; hidden?: boolean }[]>(`/api/channels${o.all ? "?all=1" : ""}`);
        out(
          list
            .map(
              (c) =>
                `#${c.name.padEnd(24)} ${String(c.threads).padStart(4)} thread(s)${c.teams.length ? `  teams: ${c.teams.map((t) => `${t.team}@${t.host}`).join(", ")}` : ""}${c.conflict ? "  ⚠ more than one team uses this channel; a message without to: is ambiguous" : ""}${c.hidden ? "  (hidden)" : ""}`,
            )
            .join("\n") || "(no channels)",
          list,
        );
      }),
  )
  // #119: a mistyped channel can be hidden from the lists; nothing is renamed or deleted, and the
  // channel comes back by itself when it is used again or a team uses it.
  .addCommand(
    new Command("hide")
      .argument("<name>")
      .description("hide a channel from channel lists (its Threads stay; using it again brings it back)")
      .action(async (name: string) => {
        await ensureDaemon();
        const res = await api<{ name: string; hidden: boolean }>(`/api/channels/${encodeURIComponent(name.replace(/^#/, ""))}/hidden`, { method: "POST", body: JSON.stringify({ hidden: true }) });
        out(`#${res.name} is hidden from channel lists. Its Threads are kept; new activity or a team using it shows it again. Undo: cafe channel unhide ${res.name}`, res);
      }),
  )
  .addCommand(
    new Command("unhide")
      .argument("<name>")
      .description("show a hidden channel in channel lists again")
      .action(async (name: string) => {
        await ensureDaemon();
        const res = await api<{ name: string; hidden: boolean }>(`/api/channels/${encodeURIComponent(name.replace(/^#/, ""))}/hidden`, { method: "POST", body: JSON.stringify({ hidden: false }) });
        out(`#${res.name} is listed again.`, res);
      }),
  )
  .addCommand(
    new Command("threads")
      .argument("<name>")
      .option("--after <ms>", "only Threads with activity after this timestamp", Number)
      .option("--before <ms>", "only Threads with activity before this timestamp", Number)
      .option("--cursor <cursor>", "continue from the previous page's nextCursor")
      .option("--limit <n>", "Threads per page", Number, 30)
      .option("--full", "include each Thread's latest full reply (an observer's digest only previews it)")
      .action(async (name: string, o) => {
        await ensureDaemon();
        const q = new URLSearchParams({ limit: String(o.limit) });
        if (o.full) q.set("full", "1");
        if (o.after !== undefined) q.set("after", String(o.after));
        if (o.before !== undefined) q.set("before", String(o.before));
        if (o.cursor) q.set("cursor", o.cursor);
        const res = await api<{ threads: ThreadMeta[]; hasMore: boolean; exists: boolean; nextCursor?: string }>(`/api/channels/${encodeURIComponent(name)}/threads?${q}`);
        if (!res.exists) return out(`channel #${name}: no Threads and no team uses it`, res);
        const agents = new Map((await api<AgentRecord[]>("/api/agents")).map((a) => [a.agentId, a]));
        const more = res.nextCursor ? `\nOlder Threads remain. Keep your filters and add --cursor ${res.nextCursor}.`
          : res.hasMore ? "\nOlder Threads remain. Use --before to narrow the time range." : "";
        out(printThreads(res.threads, agents, !!o.full) + more, res);
      }),
  );

program
  .command("stats")
  .description("how each barista did in the last 7 days (used as a weak routing hint)")
  .action(async () => {
    await ensureDaemon();
    const { learn, hints } = await api<{ learn: boolean; hints: Record<string, RoutingHint> }>("/api/routing/hints");
    const routing = await api<RoutingStats>("/api/routing/stats");
    const rows = Object.values(hints).sort((a, b) => b.answered + b.declined - (a.answered + a.declined) || a.identity.localeCompare(b.identity));
    const lines = rows.map((h) => {
      const topics = Object.keys(h.declinedTopics).slice(0, 6).join(", ");
      return `${h.identity.padEnd(28)} answered ${String(h.answered).padStart(3)}  declined ${String(h.declined).padStart(3)}  undelivered ${String(h.failed).padStart(3)}${topics ? `  declined topics: ${topics}` : ""}`;
    });
    const footer = learn ? "" : "\n(router.learn is off: routing ignores this history)";
    out((lines.join("\n") || "(no answers or declines in the last 7 days)") + footer + `\n\n${formatRoutingStats(routing)}`, { learn, hints, routing });
  });

program
  .command("search")
  .description("find past questions and answers containing some text")
  .argument("<text...>")
  .option("--limit <n>", "max threads", Number, 20)
  .action(async (words: string[], o) => {
    await ensureDaemon();
    const q = words.join(" ");
    const found = await api<{ meta: ThreadMeta; hits: { who: string; text: string; at: number }[] }[]>(`/api/search?${new URLSearchParams({ q, limit: String(o.limit) })}`);
    const lines = found.flatMap((f) => [
      `${f.meta.threadId}  ${time(f.meta.createdAt)}  ${f.meta.summary.replace(/\s+/g, " ").slice(0, 70)}`,
      ...f.hits.slice(0, 3).map((h) => `    ${h.who}: ${h.text.replace(/\s+/g, " ")}`),
    ]);
    out(lines.join("\n") || `(nothing matches "${q}")`, found);
  });

program
  .command("prune")
  .description("delete finished threads and stats older than N days (shows what would go unless --yes)")
  .requiredOption("--older-than <days>", "age in days", Number)
  .option("--yes", "really delete")
  .action(async (o) => {
    await ensureDaemon();
    const r = await api<{ dryRun: boolean; threads: number; bytes: number; agentEvents: number; oldest?: number }>("/api/prune", {
      method: "POST",
      body: JSON.stringify({ olderThanDays: o.olderThan, dryRun: !o.yes }),
    });
    const what = `${r.threads} finished thread(s) (${(r.bytes / 1024).toFixed(1)} KiB${r.oldest ? `, oldest ${new Date(r.oldest).toLocaleDateString()}` : ""}) and ${r.agentEvents} stat row(s) older than ${o.olderThan} day(s)`;
    out(r.dryRun ? `would delete ${what}\nrun again with --yes to delete` : `deleted ${what}`, r);
  });

program
  .command("threads")
  .description("list recent threads")
  .option("--status <status>")
  .option("--channel <name>", "only this channel")
  .option("--limit <n>", "", Number, 30)
  .option("--owned-by <host>", "with --abandon-copies: the Host that owns the open Orders")
  .option("--abandon-copies", "set aside this Host's copies of <host>'s open Orders that wait on it (dry run unless --yes)")
  .option("--yes", "with --abandon-copies: apply")
  .action(async (o) => {
    await ensureDaemon();
    if (o.abandonCopies || o.ownedBy) {
      // v4-20: a retired machine's open Orders stay open here forever; set the copies aside.
      if (!o.abandonCopies || !o.ownedBy) throw new Error("use --owned-by <host> together with --abandon-copies");
      const r = await api<{ host: string; threads: string[]; applied: boolean }>("/api/mirrors/abandon", { method: "POST", body: JSON.stringify({ host: o.ownedBy, yes: !!o.yes }) });
      const head = r.threads.length === 0
        ? `no copies here wait on ${r.host} (a copy qualifies once its owner has been away for a day, or was removed)`
        : r.applied
          ? `set aside ${r.threads.length} cop${r.threads.length === 1 ? "y" : "ies"} of ${r.host}'s open Orders on this Host (nothing was cancelled on ${r.host}; they come back if it reports again)`
          : `would set aside ${r.threads.length} cop${r.threads.length === 1 ? "y" : "ies"} of ${r.host}'s open Orders (dry run; add --yes)`;
      return out([head, ...r.threads.map((id) => `  ${id}`)].join("\n"), r);
    }
    const q = new URLSearchParams({ limit: String(o.limit), ...(o.status ? { status: o.status } : {}), ...(o.channel ? { channel: o.channel } : {}) });
    const list = await api<ThreadMeta[]>(`/api/threads?${q}`);
    const agents = new Map((await api<AgentRecord[]>("/api/agents")).map((a) => [a.agentId, a]));
    out(printThreads(list, agents), list);
  });

program
  .command("inbox")
  .description("threads started from the CLI and their status")
  .option("--as <name>", "customer name", "cli")
  .action(async (o) => {
    await ensureDaemon();
    const list = (await api<ThreadMeta[]>("/api/threads?limit=200")).filter((t) => t.from.address.startsWith(`${o.as}@`));
    const agents = new Map((await api<AgentRecord[]>("/api/agents")).map((a) => [a.agentId, a]));
    out(printThreads(list, agents), list);
  });

program
  .command("thread")
  .description("show a page of a thread's event log, download an attachment, or delete a finished Thread")
  .argument("<threadId>")
  .option("--before <eventId>", "show events older than this event")
  .option("--limit <n>", "events per page", Number)
  .option("--download <attachmentId>", "download this attachment")
  .option("--children", "include linked tasks and a preview of their latest results (open a task for its full text)")
  .option("--children-cursor <threadId>", "with --children: fetch the next page of linked tasks")
  .option("--order <orderId>", "show this exact Order's replies and task result")
  .option("--out <dir>", "download directory", ".")
  .option("--rm", "delete this finished Thread, or a copy you set aside (and its search index, sessions, artifacts)")
  .option("--abandon-copy", "set aside this Host's copy of another Host's open Order whose owner has been away (local only; never cancels it there)")
  .option("--heartbeat", "include old persisted heartbeat events (hidden by default)")
  .action(async (id: string, o) => {
    if (o.order && (o.rm || o.download || o.children || o.before || o.limit !== undefined || o.heartbeat)) {
      throw new Error("--order cannot be combined with --rm, --download, --children, --before, --limit, or --heartbeat");
    }
    if (o.abandonCopy) {
      const r = await api<{ threadId: string; owner: string; at: number }>(`/api/threads/${encodeURIComponent(id)}/abandon-copy`, { method: "POST", body: "{}" });
      return out(`set aside this copy of ${r.owner}'s Order (thread ${r.threadId}); it no longer counts as in progress here. Nothing was cancelled on ${r.owner}; if it reports again, the copy shows its real state. Delete it with: cafe thread ${r.threadId} --rm`, r);
    }
    if (o.rm) {
      const res = await api<{ threadId: string; bytes: number }>(`/api/threads/${encodeURIComponent(id)}`, { method: "DELETE" });
      return out(`deleted thread ${res.threadId} (${res.bytes} bytes)`, res);
    }
    if (o.download) {
      const headers: Record<string, string> = {};
      if (process.env.CAFE_TOKEN) headers.authorization = `Bearer ${process.env.CAFE_TOKEN}`;
      const res = await daemonRequest(`/api/artifacts/${encodeURIComponent(o.download)}`, { headers });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(`download failed: ${formatApiError(body, res.status)}`);
      }
      const bytes = Buffer.from(await res.arrayBuffer());
      const sha = res.headers.get("x-cafe-sha256");
      if (sha && createHash("sha256").update(bytes).digest("hex") !== sha) throw new Error("downloaded file failed its sha256 check");
      const cd = res.headers.get("content-disposition") ?? "";
      const name = (/filename="([^"]+)"/.exec(cd)?.[1] ?? `${o.download}.bin`).replace(/[/\\]/g, "_");
      const dir = resolve(o.out);
      mkdirSync(dir, { recursive: true });
      const path = join(dir, basename(name));
      writeFileSync(path, bytes);
      out(`downloaded ${path} (${bytes.length} bytes${sha ? `, sha256 ${sha}` : ""})`, { path, size: bytes.length, sha256: sha });
      return;
    }
    if (o.order) {
      const result = await api<{
        taskStatus?: ThreadMeta["taskStatus"];
        finalReplyAt?: number;
        replies?: Array<{ agentId: string; address?: string; eventId?: string; text: string; at: number; final: true; source?: string }>;
        reports?: Array<{ agentId: string; text: string }>;
        order?: { from: string; body: string };
      }>(`/api/threads/${encodeURIComponent(id)}/result?orderId=${encodeURIComponent(o.order)}`);
      const replies = result.replies ?? [];
      const reports = result.reports ?? [];
      const agents = new Map((await api<AgentRecord[]>("/api/agents")).map((agent) => [agent.agentId, agent]));
      const taskStatus = result.taskStatus ?? null;
      const lines = [
        `Order ${o.order}`,
        // r55 (#291): what was asked, whole, above its answers.
        ...(result.order ? [`${result.order.from}: ${result.order.body}`] : []),
        `task status: ${taskStatus ?? "none"}`,
        ...(result.finalReplyAt !== undefined ? [`final reply: ${new Date(result.finalReplyAt).toISOString()}`] : []),
        ...replies.flatMap((reply) => ["", `## ${reply.address ?? reply.agentId}${reply.source === "operator" ? " (operator override)" : ""}${reply.eventId ? ` [reply ${reply.eventId}]` : ""}`, reply.text]),
        ...reports.flatMap((report) => ["", `## ${agents.get(report.agentId)?.address ?? report.agentId} (result report)`, report.text]),
      ];
      return out(lines.join("\n"), {
        threadId: id,
        orderId: o.order,
        taskStatus,
        ...(result.order ? { order: result.order } : {}),
        ...(result.finalReplyAt !== undefined ? { finalReplyAt: result.finalReplyAt } : {}),
        replies,
        reports,
      });
    }
    const query = new URLSearchParams();
    if (o.before) query.set("before", o.before);
    if (o.limit !== undefined) query.set("limit", String(o.limit));
    if (o.heartbeat) query.set("heartbeat", "1");
    const t = await api<{ meta: ThreadMeta; events: ThreadEnvelope[]; hasMore?: boolean; hiddenHeartbeats?: number; openingBody?: string }>(`/api/threads/${encodeURIComponent(id)}${query.size ? `?${query}` : ""}`);
    const agents = new Map((await api<AgentRecord[]>("/api/agents")).map((a) => [a.agentId, a]));
    const recorded = recordedAddresses(t.meta);
    const att = t.meta.attachments?.map((a) => `📎 ${a.name} (${a.size} bytes, id ${a.id})`) ?? [];
    // v4-13 (#111): `collect: all` is only useful when the silent member is visible.
    const targets = t.meta.targetStates?.length
      ? `targets: ${t.meta.targetStates.map((s) => `${agents.get(s.agentId)?.address ?? recorded.get(s.agentId) ?? s.agentId} ${s.state}`).join(", ")}`
      : undefined;
    const childPage = o.children || o.childrenCursor
      ? await api<ThreadMeta[] | { children: ThreadMeta[]; hasMore?: boolean; nextCursor?: string }>(
        `/api/threads?parent=${encodeURIComponent(id)}&limit=200&view=1${o.childrenCursor ? `&beforeId=${encodeURIComponent(o.childrenCursor)}` : ""}`,
      ).catch(() => [] as ThreadMeta[])
      : undefined;
    // #134: older daemons return a plain array; a cursor is only offered when the daemon reports one.
    const childList = Array.isArray(childPage) ? childPage : childPage?.children ?? [];
    const childCursor = Array.isArray(childPage) ? undefined : childPage?.hasMore ? childPage.nextCursor : undefined;
    const children = childPage
      ? childList.filter((child) => child.parentThreadId === id)
      : undefined;
    const childView = children ? await api<{ isRoot?: boolean }>("/api/health").catch(() => undefined) : undefined;
    // #291: the summary is a ~200-char title. When this page holds the first Order, print its whole
    // body — the person reading a Thread needs the instructions the member actually received.
    const opening = t.events.find((e) => e.event.type === "order.created" && e.event.order.turn === 1);
    const openingBody = opening?.event.type === "order.created" ? opening.event.order.body : t.openingBody;
    const lines = [
      `${t.meta.from.address}: ${openingBody ?? t.meta.summary}`,
      ...((t.meta.channel ?? "default") !== "default" ? [`channel: #${t.meta.channel}`] : []),
      ...(t.meta.mirror ? [`copy: ${mirrorText(t.meta.mirror)}${t.meta.mirror.state === "waiting" ? ` — set it aside: cafe thread ${id} --abandon-copy` : ""}`] : []),
      ...(targets ? [targets] : []),
      ...(() => { const line = delegationLine(t.meta); return line ? [line.replace("<id>", id)] : []; })(),
      ...att,
      ...((lateIds) => t.events.map((e) => describe(e, agents, lateIds.has(e.eventId), recorded)).filter(Boolean))(afterCancelEventIds(t.events, t.meta.status === "cancelled" && t.meta.closedAt ? { orderId: t.meta.orderId, at: t.meta.closedAt } : undefined)),
      ...(t.hasMore && t.events.length ? [`Older events remain. Run:\n  cafe thread ${id} --before ${t.events[0]!.eventId}`] : []),
      ...(t.hiddenHeartbeats ? [`${t.hiddenHeartbeats} older heartbeat events hidden (add --heartbeat to show them).`] : []),
      ...(children ? ["", "Linked tasks:", ...(childView?.isRoot === false ? ["  This Host's view may omit tasks on other Hosts. Check the Root for the network view."] : []), ...(children.length ? children.flatMap((child) => [
        child.clarification
          ? `  ${child.threadId} [${child.turns === 1 ? (child.clarification.state === "expired" ? (child.clarification.expiredReason === "parent_cancelled" ? "withdrawn: the task was cancelled" : "expired: the asker is offline") : "needs your answer") : child.clarification.acknowledged ? "answer received" : child.status === "failed" ? "answer delivery failed" : "answer accepted"}] ${child.from.address}: ${child.clarification.question}`
          : `  ${child.threadId} [${child.status}] ${child.summary}`,
        ...(child.clarification && child.turns === 1 && child.clarification.state !== "expired" ? [`    cafe answer ${id} ${child.threadId} '<answer>'`] : []),
        ...child.replies.map((reply) => `    ${agents.get(reply.agentId)?.address ?? reply.agentId}: ${reply.text}`),
        // #274: replies in a Thread summary are previews; say where the whole text is.
        ...(child.replies.some((reply) => reply.text.length >= SUBTHREAD_REPLY_CHARS) ? [`    … preview only — full result: cafe thread ${child.threadId}`] : []),
      ]) : ["  (none)"]), ...(childCursor ? [`  More linked tasks exist. Run:\n    cafe thread ${id} --children --children-cursor ${childCursor}`] : [])] : []),
    ];
    out(lines.join("\n"), children ? { ...t, children } : t);
  });

program
  .command("connect")
  .argument("<host:port>")
  .description("join another machine's Root: saves mode, root and token")
  .option("--token <token>", "the Root's token (cafe config get token on the Root)")
  .option("--ca-fingerprint <sha256>", "the Root's CA fingerprint (`cafe root show` on the Root); pins the trust anchor")
  .option("--invite <code>", "one-use invitation from `cafe host invite` on the Root")
  .action(async (addr: string, o: { token?: string; caFingerprint?: string; invite?: string }) => {
    if (!o.token) throw new Error("--token is required (cafe config get token on the Root)");
    // #247: Web join commands spell credentials as placeholders. A literal paste must fail before
    // any write, or the Host records a token that can never authenticate.
    if (/^<[^>]*>$/.test(o.token.trim()) || /^(TOKEN|CODE)$/i.test(o.token.trim())) {
      throw new Error("--token still contains the placeholder (TOKEN); run `cafe config get token` on the Root and pass the real value");
    }
    const clean = assertDaemonAddress(addr);
    // #256: a Root must never be made into a child of itself (or of anyone). Checked before any
    // write so the config cannot drift into "mode: daemon pointing at this machine".
    const pre = loadConfig(cafeHome());
    if (pre.mode === "root") {
      throw new Error("this machine is a Root (config mode: root); cafe connect would demote it to a daemon pointed at another Root. To join another Root, change mode first (cafe config set mode daemon) on a machine that is not the Root.");
    }
    // Validate the pin before writing anything: a bad pin must not leave a half-configured Host.
    let pin: string | undefined;
    if (o.caFingerprint !== undefined) {
      pin = normalizeFingerprint(String(o.caFingerprint));
      if (!/^([0-9A-F]{2}:){31}[0-9A-F]{2}$/.test(pin)) {
        throw new Error("--ca-fingerprint must be a SHA-256 fingerprint (64 hex digits, e.g. from `cafe root show` on the Root)");
      }
    }
    let enrolledHostId: string | undefined;
    let enrolledRootId: string | undefined;
    if (o.invite) {
      // #247: an invitation is one-use. A machine already enrolled with this Root does not need a
      // second one: re-pasting the Web template (with an expired or placeholder CODE) reuses its
      // enrollment. This check is local, so it also works while the Root is briefly unreachable.
      const home = cafeHome();
      const config = loadConfig(home);
      const enrolledRoot = config.security.tls.rootHostId;
      // #247 review: a supplied pin must agree with the CA this Host already trusts. Writing a
      // mismatched pin would "succeed" here and then fail every daemon restart (bootstrapCa).
      if (pin && enrolledRoot) {
        const localCa = await ensureCaAsync(home, { create: false, ...(config.security.tls.ca ? { caPath: config.security.tls.ca } : {}) });
        if (localCa && normalizeFingerprint(localCa.fingerprint256) !== normalizeFingerprint(pin)) {
          throw new Error(`CA fingerprint mismatch: this Host already trusts CA ${localCa.fingerprint256}, but --ca-fingerprint names ${pin}`);
        }
      }
      if (enrolledRoot && config.mode === "daemon" && config.root === clean) {
        setConfigValue("mode", "daemon");
        setConfigValue("root", clean);
        setConfigValue("token", o.token);
        if (pin) setConfigValue("security.tls.caFingerprint", pin);
        out(`already enrolled with Root ${enrolledRoot}; saved root ${clean} and the new token; restart required: cafe daemon restart`, { mode: "daemon", root: clean, restartRequired: true, rootHostId: enrolledRoot, ...(pin ? { caFingerprint: pin } : {}) });
        return;
      }
      if (/^<[^>]*>$/.test(o.invite.trim()) || /^(TOKEN|CODE)$/i.test(o.invite.trim())) throw new Error("--invite still contains the placeholder (CODE); run `cafe host invite` on the Root and pass the real code");
      if (!/^[0-9a-f]{64}$/.test(o.invite)) throw new Error("--invite must be the 64-hex code printed by `cafe host invite`");
      const discovered = await discoverTls(clean, { timeoutMs: 10_000 });
      if (!discovered.ca || !discovered.rootHostId) throw new Error(`the Root at ${clean} does not expose TLS Host identity; upgrade and restart the Root first`);
      const rootCa = discovered.ca;
      const fingerprint = fingerprintOf(rootCa);
      if (enrolledRoot && enrolledRoot !== discovered.rootHostId) {
        throw new Error("this Host is configured for a different Root Host identity");
      }
      if (enrolledRoot === discovered.rootHostId) {
        setConfigValue("mode", "daemon");
        setConfigValue("root", clean);
        setConfigValue("token", o.token);
        if (pin) setConfigValue("security.tls.caFingerprint", pin);
        out(`already enrolled with Root ${discovered.rootHostId}; saved root ${clean} and the new token; restart required: cafe daemon restart`, { mode: "daemon", root: clean, restartRequired: true, rootHostId: discovered.rootHostId, ...(pin ? { caFingerprint: pin } : {}) });
        return;
      }
      const previousPin = pin ?? (config.mode === "daemon" && config.root ? config.security.tls.caFingerprint : undefined);
      if (previousPin && fingerprint !== normalizeFingerprint(previousPin)) throw new Error(`CA fingerprint mismatch: expected ${previousPin}, got ${fingerprint}`);
      if (config.mode === "daemon" && config.root && config.security.tls.rootHostId && config.security.tls.rootHostId !== discovered.rootHostId) {
        throw new Error("this Host is configured for a different Root Host identity");
      }
      const rootTls = await tlsAddressOf(clean, { ca: rootCa });
      const dir = join(home, "tls");
      mkdirSync(dir, { recursive: true });
      // An exact retry must use the same key and SANs, including when the first response was lost.
      const pending = join(dir, `enroll-${createHash("sha256").update(o.invite).digest("hex")}.json`);
      const readPending = () => JSON.parse(readFileSync(pending, "utf8")) as {
        requestId: string; publicKey: string; privateKey: string; sans: string[]; fingerprint: string; rootHostId: string;
      };
      if (!existsSync(pending)) {
        const keys = await generateHostKeyPair();
        const sans = sanList({ host: config.host, advertise: config.advertise, lan: localAddresses(), extra: config.security.tls.sans });
        try {
          writeFileSync(pending, JSON.stringify({ ...keys, sans, requestId: randomBytes(32).toString("hex"), fingerprint, rootHostId: discovered.rootHostId }), { mode: 0o600, flag: "wx", flush: true });
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
        }
      }
      const saved = readPending();
      if (saved.fingerprint !== fingerprint || saved.rootHostId !== discovered.rootHostId) throw new Error("the previous enrollment attempt pinned a different Root");
      const enrolled = await enrollHostFromRoot(rootTls, rootCa, o.token, {
        rootHostId: saved.rootHostId, inviteCode: o.invite, requestId: saved.requestId, publicKey: saved.publicKey, sans: saved.sans,
      });
      if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(enrolled.host) || !enrolled.cert || !enrolled.hostId ||
          hostIdFromCertificate(enrolled.cert) !== enrolled.hostId || !issuedBy(rootCa, enrolled.cert) ||
          keyFingerprintOf(enrolled.cert) !== keyFingerprintOfPublicKey(saved.publicKey)) {
        throw new Error("the Root returned a certificate without the matching Host identity or public key");
      }
      writeLeaf(home, enrolled.host, { cert: enrolled.cert, key: saved.privateKey });
      const caFile = config.security.tls.ca ?? tlsPaths(home, enrolled.host).caPath;
      writeFileSync(caFile, rootCa, { mode: 0o644 });
      config.host = enrolled.host;
      config.mode = "daemon";
      config.root = clean;
      config.token = o.token;
      config.security.mode = "tls";
      config.security.tls.caFingerprint = fingerprint;
      config.security.tls.rootHostId = saved.rootHostId;
      saveConfig(config, home);
      pin = fingerprint;
      enrolledHostId = enrolled.hostId;
      enrolledRootId = saved.rootHostId;
    } else {
      // #256: without an invitation we cannot enrol, so this branch is "an already-enrolled machine
      // points at a new address/token". Writing mode/root/token for a machine that has no leaf or
      // rootHostId would leave a config that looks configured but can never connect (no cert, no CA).
      const home = cafeHome();
      const config = loadConfig(home);
      const enrolledRoot = config.security.tls.rootHostId;
      // A leaf proves a prior enrolment even when an older config predates `rootHostId`.
      const leaf = enrolledRoot ? readLeaf(home, config.host) : undefined;
      if (!enrolledRoot || !leaf) {
        throw new Error("this machine has not joined a Root yet: run `cafe host invite` on the Root, then re-run cafe connect with --invite <code>. Without an invitation there is no certificate to connect with, so nothing was written.");
      }
      setConfigValue("mode", "daemon");
      setConfigValue("root", clean);
      setConfigValue("token", o.token);
      if (pin) setConfigValue("security.tls.caFingerprint", pin);
    }
    out(
      enrolledHostId
        ? `enrolled Host ${enrolledHostId} with Root ${enrolledRootId}; restart required: cafe daemon restart`
        : `saved root ${clean}${pin ? ` with CA pin ${pin}` : ""}; restart required: cafe daemon restart`,
      { mode: "daemon", root: clean, restartRequired: true, ...(pin ? { caFingerprint: pin } : {}), ...(enrolledHostId ? { hostId: enrolledHostId, rootHostId: enrolledRootId } : {}) },
    );
  });

const host = program.command("host").description("this Host's display name and aliases (internal ids and Addresses stay stable)");
host
  .command("rename")
  .argument("<name>")
  .description("change the name shown in the UI and CLI (hot; no restart)")
  .action(async (name: string) => {
    if (await healthy()) {
      const rec = await api<DaemonRecord>("/api/host", { method: "POST", body: JSON.stringify({ displayName: name }) });
      out(`renamed ${rec.host} to ${rec.displayName}`, rec);
    } else {
      setConfigValue("displayName", name);
      out(`${name} (saved; takes effect when the daemon starts)`, { displayName: name });
    }
  });
host
  .command("invite")
  .description("Root only: create a one-use invitation for another Host (printed once; expires in 30 minutes)")
  .option("--name <name>", "the joining Host's routing name")
  .option("--replace <host>", "re-enroll this offline Host after a key change")
  .action(async (o: { name?: string; replace?: string }) => {
    if (!(await healthy())) throw new Error("cafe daemon is not running");
    const r = await api<{ inviteCode: string; hostId: string; host: string; expiresAt: number }>("/api/host/invites", {
      method: "POST",
      headers: { "x-cafe-operator-key": localOperatorKey() },
      body: JSON.stringify({ ...(o.name ? { name: o.name } : {}), ...(o.replace ? { replaceHost: o.replace } : {}) }),
    });
    // #247: the person is on the Root and holds the token, so print the command ready to run.
    const settings = await api<{ join?: { addresses?: string[]; address?: string; caFingerprint?: string } }>("/api/settings").catch(() => ({}) as { join?: undefined });
    const addresses = settings.join?.addresses?.length ? settings.join.addresses : settings.join?.address ? [settings.join.address] : ["<root-address>"];
    // The token this CLI just authenticated with is the Root's (CAFE_TOKEN wins over config, as in api()).
    const token = process.env.CAFE_TOKEN || loadConfig().token || "<token>";
    const [command] = joinCommandsFor({ addresses: addresses.slice(0, 1), token, inviteCode: r.inviteCode, caFingerprint: settings.join?.caFingerprint ?? "<root-ca>" });
    const incomplete = /<[^>]+>/.test(command!);
    const text = inviteText({ host: r.host, expiresAt: r.expiresAt, command: command!, otherAddresses: addresses.slice(1) });
    out(incomplete ? `${text}\nwarning: this Root's address, CA pin or token could not be read; replace the <...> parts (cafe root show).` : text, { ...r, command, otherAddresses: addresses.slice(1), ...(incomplete ? { incomplete: true } : {}) });
  });

host
  .command("identity")
  .description("show this Host's stable Host ID and pinned Root Host ID")
  .action(async () => {
    if (!(await healthy())) throw new Error("cafe daemon is not running");
    const h = await api<{ host: string; hostId?: string; rootHostId?: string; isRoot: boolean }>("/api/health");
    out(`${h.host}\nHost ID: ${h.hostId ?? "(legacy)"}\nRoot Host ID: ${h.rootHostId ?? "(not pinned)"}`, h);
  });

host
  .command("alias")
  .argument("<alias>")
  .description("add a name that still identifies this Host in addresses")
  .action(async (alias: string) => {
    if (await healthy()) {
      const rec = await api<DaemonRecord>("/api/host", { method: "POST", body: JSON.stringify({ aliases: [alias] }) });
      out(`aliases: ${rec.aliases.join(", ") || "(none)"}`, rec);
    } else {
      const c = loadConfig();
      saveConfig({ ...c, aliases: [...new Set([...c.aliases, alias])] }, cafeHome());
      out(`${alias} (saved; takes effect when the daemon starts)`, { alias });
    }
  });

host
  .command("unalias")
  .argument("<alias>")
  .description("remove a user-added Host alias (legacy names stay routable)")
  .action(async (alias: string) => {
    if (!(await healthy())) throw new Error("cafe daemon is not running");
    const rec = await api<DaemonRecord>("/api/host", { method: "POST", body: JSON.stringify({ removeAliases: [alias] }) });
    out(`aliases: ${rec.aliases.join(", ") || "(none)"}`, rec);
  });

host
  .command("address")
  .argument("<host>")
  .argument("[url]")
  .description("Root only: set (or with --clear, forget) the host:port other Hosts use to reach <host>")
  .option("--clear", "forget the pinned address and go back to what the Host reports")
  .action(async (hostName: string, url: string | undefined, o: { clear?: boolean }) => {
    if (!(await healthy())) throw new Error("cafe daemon is not running");
    if (!o.clear && !url) throw new Error("give a host:port address, or pass --clear");
    const rec = await api<DaemonRecord>("/api/hosts/address", { method: "POST", body: JSON.stringify({ host: hostName, url: o.clear ? null : url }) });
    out(`${rec.host}: ${rec.url || "(no address)"}`, rec);
  });

host
  .command("forget")
  .argument("<host>")
  .description("Root only: remove an offline machine and its agents from the network (conversations are kept; it reappears if it connects again)")
  .action(async (hostName: string) => {
    if (!(await healthy())) throw new Error("cafe daemon is not running");
    const r = await api<{ host: string; agents: number; config: string[]; openCopies?: number }>("/api/hosts/forget", { method: "POST", body: JSON.stringify({ host: hostName }) });
    out(
      `removed ${r.host} (${r.agents} agent${r.agents === 1 ? "" : "s"}); conversations are kept, and it reappears if it connects again.\n` +
        (r.openCopies ? `${r.openCopies} open Order${r.openCopies === 1 ? "" : "s"} ${r.host} started still show as open here; set them aside with: cafe threads --owned-by ${r.host} --abandon-copies --yes\n` : "") +
        "to keep it out for good, change the network token (cafe config set token <new>); every machine then reconnects with it",
      r,
    );
  });

host
  .command("pin")
  .argument("[peer]")
  .description("list the per-peer leaf-key pins another Host is held to (host:port); with --clear, forget one")
  .option("--clear", "forget this peer's pin so the next connection pins its current key (TOFU again)")
  .action(async (peer: string | undefined, o: { clear?: boolean }) => {
    const pins = loadConfig().security.tls.pins;
    if (!peer) {
      const rows = Object.entries(pins);
      out(rows.length ? rows.map(([k, v]) => `${k}  ${v}`).join("\n") : "(no peer pins yet; each is recorded on first contact)", rows);
      if (o.clear) throw new Error("name the peer to clear (e.g. cafe host pin hub:4778 --clear)");
      return;
    }
    if (!o.clear) {
      const v = pins[peer];
      out(v ? `${peer}  ${v}` : `${peer} is not pinned`, { peer, pin: v ?? null });
      return;
    }
    // A running daemon reads the pins from its own config object, so it must clear them in memory too;
    // otherwise the next connection would still compare against the stale pin until a restart.
    if (await healthy()) {
      await api("/api/tls/pins", { method: "POST", body: JSON.stringify({ peer, clear: true }) });
    }
    if (peer in pins) {
      const next = loadConfig();
      delete next.security.tls.pins[peer];
      saveConfig(next, cafeHome());
    }
    out(`cleared the pin for ${peer}; the next connection pins its current key`, { peer, cleared: true });
  });

const agent = program.command("agent").description("display names and aliases for Agents (agentId and Address stay stable)");
agent
  .command("rename")
  .argument("<address>")
  .argument("<name>")
  .description("change an Agent's display name; the old name keeps resolving")
  .action(async (address: string, name: string) => {
    const rec = await api<AgentRecord>("/api/agents/rename", { method: "POST", body: JSON.stringify({ address, displayName: name }) });
    out(`${rec.address} is now ${rec.displayName}`, rec);
  });
agent
  .command("alias")
  .argument("<address>")
  .argument("<alias>")
  .description("add another name that resolves to this Agent")
  .action(async (address: string, alias: string) => {
    const rec = await api<AgentRecord>("/api/agents/rename", { method: "POST", body: JSON.stringify({ address, alias }) });
    out(`aliases: ${rec.aliases.join(", ") || "(none)"}`, rec);
  });
agent
  .command("unalias")
  .argument("<address>")
  .argument("<alias>")
  .description("remove a user-added Agent alias (legacy names stay routable)")
  .action(async (address: string, alias: string) => {
    const rec = await api<AgentRecord>("/api/agents/rename", { method: "POST", body: JSON.stringify({ address, removeAlias: alias }) });
    out(`aliases: ${rec.aliases.join(", ") || "(none)"}`, rec);
  });

const root = program.command("root").description("Root Daemon address");
root
  .command("set")
  .argument("<host:port>")
  .description("point this daemon at a (moved) Root; updates config.yml and the live connection")
  .action(async (addr: string) => {
    // Validate before writing: a bad address used to land in config.yml first and only the live API
    // (when one was running) refused it, leaving a stopped daemon pointed at an unparsable Root (#76).
    const clean = assertDaemonAddress(addr);
    setConfigValue("root", clean);
    if (await healthy()) await api("/api/root", { method: "POST", body: JSON.stringify({ root: clean }) });
    out(`root set to ${clean}`, { root: clean });
  });
root
  .command("discover")
  .description("look for Root Daemons on the local network (mDNS)")
  .option("--timeout <ms>", "how long to listen", Number, 2000)
  .action(async (o) => {
    const { discoverRoots } = await import("../../daemon/src/discovery.ts");
    const found = await discoverRoots(o.timeout);
    out(
      found.length ? found.map((r) => `${r.host.padEnd(20)} ${r.addr}    cafe root set ${r.addr}`).join("\n") : "(no root found on the local network)",
      found,
    );
  });
root
  .command("show")
  .description("print the Root this Daemon uses and the TLS CA fingerprint to enrol other Hosts")
  .action(async () => {
    const c = loadConfig();
    const tls = readTlsConfig(c);
    const caPath = tls.ca ?? join(cafeHome(), "tls", "ca.crt");
    const haveCa = existsSync(caPath);
    const where = c.mode === "root" ? "this host is the root" : (c.root ?? "(no root configured)");
    if (!haveCa && tls.mode === "tls" && tls.caFingerprint) {
      // A child that has not joined yet: the fingerprint it will accept is the one to compare with the
      // Root's `cafe root show` (doctor's "compare the CA fingerprint", #94).
      out(`${where}\nsha256:${tls.caFingerprint} (expected; this Host has not joined the network yet, so it has no CA — compare with \`cafe root show\` on the Root)`, {
        mode: c.mode,
        root: c.root,
        security: tls.mode,
        ca: null,
        expectedFingerprint: tls.caFingerprint,
      });
      return;
    }
    if (!haveCa) {
      out(`${where}\nsha256: (no CA on this Host — TLS is ${tls.mode}${tls.mode === "tls" ? " but the CA is not written yet; start the daemon once" : ""})`, {
        mode: c.mode,
        root: c.root,
        security: tls.mode,
        ca: null,
      });
      return;
    }
    const fingerprint = fingerprintOf(readFileSync(caPath, "utf8"));
    // On the Root: the command another machine runs to join (the token is read here, never printed).
    // Every candidate address unless `advertise` pins one (#95).
    let candidates = joinAddresses({ advertise: c.advertise, port: c.port, tlsPort: tls.mode === "tls" ? tls.port : undefined, lan: localAddresses() });
    if (c.mode === "root" && tls.mode === "tls" && tls.port === 0 && /^http:\/\/(?:127\.0\.0\.1|localhost):\d+$/.test(base())) {
      try {
        const signal = AbortSignal.timeout(500);
        const health = await fetch(`${base()}/api/health`, { signal }).then((response) => response.json());
        if (health.isRoot && health.homeId === homeId()) {
          const settings = await fetch(`${base()}/api/settings`, { signal }).then((response) => response.json());
          if (settings.join?.addresses?.length) candidates = settings.join;
        }
      } catch {
        // If the daemon is not reachable, the configured main address is the discovery endpoint.
      }
    }
    const joinInfo = c.mode === "root" ? joinText({ ...candidates, fingerprint, invitationRequired: tls.mode === "tls" }) : undefined;
    const howTo = joinInfo ? `\n${joinInfo.text}` : "";
    out(`${where}\nsha256:${fingerprint}${howTo}`, {
      mode: c.mode,
      root: c.root,
      security: tls.mode,
      ca: caPath,
      fingerprint256: fingerprint,
      ...(joinInfo ? { join: joinInfo.commands[0], joinCommands: joinInfo.commands } : {}),
    });
  });
root
  .command("test")
  .description("do a token-authenticated handshake with the configured Root")
  .action(async () => {
    const c = loadConfig();
    if (!c.root) throw new Error("no root configured; use `cafe root discover` or `cafe connect <host:port> --token <token>`");
    const tls = readTlsConfig(c);
    try {
      // A TLS Root is reached over https; the CA is applied so the probe verifies rather than skips.
      if (tls.mode === "tls" && tls.caFingerprint) {
        const caPath = tls.ca ?? join(cafeHome(), "tls", "ca.crt");
        if (existsSync(caPath)) trustCaForClient(readFileSync(caPath, "utf8"));
      }
      const res = await fetch(`${daemonHttpUrl(c.root, { tls: tls.mode === "tls" })}/api/health`, {
        headers: { authorization: `Bearer ${c.token}` },
        signal: AbortSignal.timeout(2000),
      });
      if (res.status === 401) throw new Error("unauthorized: the token differs from the Root's (`cafe config get token` on both hosts)");
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const info: any = await res.json();
      out(`root ${c.root} online (${info.host}${info.isRoot ? ", root" : ""}${info.version ? `, cafe ${info.version}` : ""})`, info);
    } catch (err) {
      throw new Error(`root ${c.root}: ${(err as Error).message}`);
    }
  });

const config = program.command("config").description("~/.cafe/config.yml");
config
  .command("get")
  .argument("[key]")
  .option("--reveal", "with no key: print the whole file, including the token")
  .description("print one value (no key: the whole file, token redacted); an unset value prints (not set)")
  .action((key: string | undefined, o: { reveal?: boolean }) => {
    const c = loadConfig() as Record<string, any>;
    if (!key) {
      // The token is a full-access credential: showing the whole config must not leak it by default.
      const shown = o.reveal ? c : { ...c, ...(typeof c.token === "string" ? { token: "<redacted; `cafe config get token` or --reveal to show>" } : {}) };
      out(JSON.stringify(shown, null, 2), shown);
      return;
    }
    assertConfigKey(key);
    const v = configKeyPath(key).reduce((o, k) => o?.[k], c);
    if (v === undefined) {
      out("(not set)", null);
      return;
    }
    out(typeof v === "string" ? v : JSON.stringify(v, null, 2), v);
  });
config
  .command("set")
  .argument("<key>")
  .argument("<value>")
  .description("set a value (e.g. router.model anthropic/claude-haiku-4-5) and reload the running daemon")
  .action(async (key: string, value: string) => {
    const r = await setAndApply(key, value);
    out(r.human, r.data);
  });
config
  .command("diff")
  .description("compare config.yml with the running daemon; mark each change hot or restart-required")
  .action(async () => {
    const file = loadConfig();
    if (!(await healthy())) {
      out("daemon is not running; config.yml will be used on the next start", { running: false });
      return;
    }
    const running = await api<any>("/api/config");
    const rows = diffConfig(file, running);
    if (!rows.length) {
      out("no differences: the running daemon uses config.yml", rows);
      return;
    }
    const fmt = (v: unknown) => (v === undefined ? "(not set)" : typeof v === "string" ? v : JSON.stringify(v));
    out(rows.map((r) => `${r.key}: ${fmt(r.file)} -> ${fmt(r.running)} (${r.mode})`).join("\n"), rows);
  });
config
  .command("apply")
  .description("apply hot changes (router/root) to the running daemon and list what still needs a restart")
  .action(async () => {
    if (!(await healthy())) throw new Error("daemon is not running; start it with `cafe daemon start`");
    const res = await api<any>("/api/reload", { method: "POST" });
    const running = await api<any>("/api/config");
    const pending = diffConfig(loadConfig(), running).filter((r) => r.mode === "restart-required");
    const lines = [`router: ${res.router}${res.model ? ` (${res.model})` : ""}`];
    lines.push(pending.length ? `restart required for: ${pending.map((r) => r.key).join(", ")}; run \`cafe daemon restart\`` : "no restart-required changes");
    out(lines.join("\n"), { ...res, pending });
  });

const router = program.command("router").description("LLM routing: pick a model and see what is actually running");
router
  .command("models")
  .argument("[search]")
  .description("list the provider/model ids pi knows (optionally filtered)")
  .action(async (search?: string) => {
    const { listRouterModels } = await import("../../daemon/src/router.ts");
    const models = await listRouterModels(search);
    out(models.join("\n") || "(no models found)", models);
  });
router
  .command("set")
  .argument("<model>")
  .description("validate and apply a model; a failure leaves the old router in place")
  .action(async (model: string) => {
    const r = await setAndApply("router.model", model);
    out(r.human, r.data);
  });
router
  .command("status")
  .description("show the configured router and the one actually running")
  .action(async () => {
    const c = loadConfig();
    const running: any = (await healthy()) ? await api("/api/health") : { router: "daemon not running" };
    const lines = [
      `configured: ${c.router.model ? `llm (${c.router.model})` : "rules"}`,
      `running:    ${running.routerLoading ? "loading (Orders wait for it)" : `${running.router}${running.model ? ` (${running.model})` : ""}`}`,
      ...(running.error ? [`last error: ${running.error}`] : []),
    ];
    out(lines.join("\n"), { configured: c.router.model ?? null, running });
  });
router
  .command("apply")
  .description("apply the configured router to the running daemon")
  .action(async () => {
    const res = await api<any>("/api/reload", { method: "POST" });
    out(`router: ${res.router}${res.model ? ` (${res.model})` : ""}${res.error ? `\nlast error: ${res.error}` : ""}`, res);
    if (!res.ok) process.exitCode = 1;
  });

const barista = program.command("barista").description("headless Baristas supervised by the daemon (pi, omp, codex, claude)");
barista
  .command("start")
  .description("start a Barista for a directory and let the daemon supervise it")
  .option("--dir <dir>", "directory to run in (its .cafe defines identity)", process.cwd())
  .option("--member <name>", "start this roster member (reads the team .cafe)")
  .option("--team-dir <dir>", "directory holding the roster .cafe (with --member)")
  .option("--agent <name>", "pi (default), omp (oh-my-pi), codex (codex app-server) or claude (claude -p)")
  .option("--write", "allow editing files in --dir (default: read-only)")
  .option("--model <model>", "codex / claude only: model to use")
  .option("--tui", "codex only: attach to the Codex TUI session already running in --dir (this command does not open a UI)")
  .option("--thread <id>", "with --tui: the Codex thread to use (required when --dir has more than one idle session)")
  .action(async (o) => {
    const native = BRIDGED_AGENTS.includes(o.agent);
    if (o.model && !native) throw new Error("--model is for --agent codex or claude");
    if (o.tui && o.agent !== "codex") throw new Error("--tui is for --agent codex; for Claude Code run `cafe claude install`");
    if (o.thread && !o.tui) throw new Error("--thread needs --tui");
    if (o.tui && (o.write || o.model)) throw new Error("--tui uses the session's own model and permissions; drop --write / --model");
    await ensureDaemon();
    const dir = resolve(o.dir);
    // A TUI Barista is only useful next to a running Codex session. Check here, where the person is
    // looking, instead of only inside the supervised worker whose error nobody sees (#82). A remote
    // daemon's directory is not on this machine, so only a local daemon is checked here.
    if (o.tui && localDaemon()) {
      const engine = new (await import("./bridge/codex-tui.ts")).CodexTuiEngine({ dir, thread: o.thread, access: "read-only" });
      const probe = await engine.probe();
      await engine.close().catch(() => {});
      if (!probe.ok) throw new Error(`cannot start a Codex TUI barista: ${probe.error}\nnext: start codex in ${dir} (or pass --thread <id>) and run this command again`);
    }
    // The daemon accepts only cafe's own agents (#65), so the agent name is what it gets — never a
    // free-form executable path.
    const spec = {
      ...(o.agent ? { agent: o.agent } : {}),
      ...(o.write ? { access: "workspace-write" } : {}),
      ...(native && o.model ? { model: o.model } : {}),
      ...(native && o.tui ? { tui: true } : {}),
      ...(native && o.thread ? { thread: o.thread } : {}),
      ...(o.member ? { member: o.member } : {}),
      ...(o.teamDir ? { teamDir: resolve(o.teamDir) } : {}),
    };
    if (o.member) await requireTeamSessions();
    const ws = await api("/api/baristas", { method: "POST", body: JSON.stringify({ dir, ...spec }) });
    const how = o.tui ? " (answers in the running Codex session)" : native ? (o.write ? " (may edit files)" : " (read-only)") : "";
    // A member's cwd is the roster entry's dir, not --dir; that check belongs to `cafe team status`.
    if (o.member) {
      out(`started ${ws.length} worker(s) in ${dir}${how}`, ws);
      return;
    }
    // "started" must mean it came up: wait for it to register, or report how it failed (#82).
    const outcome = await awaitBarista(dir);
    if (outcome.failed) {
      await api(`/api/baristas?dir=${encodeURIComponent(dir)}`, { method: "DELETE" }).catch(() => {});
      throw new Error(`the ${o.agent ?? "pi"} Barista in ${dir} could not start:\n${outcome.failed.lastError ?? "it exited at once"}\nlog: ${outcome.failed.log}`);
    }
    const ready = outcome.agent ? `; registered as ${outcome.agent}` : "; not registered yet (check `cafe barista list` and `cafe agents`)";
    const warnings = Array.isArray(ws) ? ws.map((worker: { warning?: string }) => worker.warning).filter(Boolean) as string[] : [];
    out(`started ${ws.length} ${o.agent ?? "pi"} worker(s) in ${dir}${how}${ready}${warnings.length ? `\nwarning: ${warnings.join("; ")}` : ""}`, ws);
  });
barista
  .command("stop")
  .description("stop the Baristas supervised for one directory")
  .option("--dir <dir>", "directory whose Baristas should stop", process.cwd())
  .action(async (o) => out("stopped", await api(`/api/baristas?dir=${encodeURIComponent(resolve(o.dir))}`, { method: "DELETE" })));
barista
  .command("list")
  .alias("ls")
  .description("list supervised headless workers (not all agents; see `cafe agents`)")
  .action(async () => {
    const ws = await api<WorkerInfo[]>("/api/baristas");
    if (ws.length) {
      const line = (w: WorkerInfo) => {
        // #242: a worker waiting on a transient probe failure says it is retrying, not just "waiting".
        const state = `${w.state ?? (w.running ? "running" : "waiting")}${w.probeRetries ? ` (probe retry ${w.probeRetries}/${w.probeRetryLimit ?? "?"})` : ""}`;
        const head = `${state} ${String(w.agent ?? "pi").padEnd(6)} pid=${w.pid ?? "-"} restarts=${w.restarts} ${w.dir}#${w.slot}`;
        // A failed or restarting worker says why, in its own words, and where the full log is (#82).
        const why = !w.running && w.lastError ? `\n    ${String(w.lastError).split("\n").join("\n    ")}\n    log: ${w.log}` : "";
        const observation = w.dialogCancellations;
        const notice = observation ? `\n    ${headlessDialogCancellationText(w.member ?? `worker #${w.slot}`, observation.count)} (last at ${time(observation.at)})` : "";
        return head + notice + why;
      };
      out(ws.map(line).join("\n"), ws);
      return;
    }
    // A TUI / session-host Agent is registered directly, not supervised: say so instead of a bare (none).
    const registered = await api<any[]>("/api/agents").then((as) => as.filter((a) => a.role === "barista").length).catch(() => 0);
    out(`(no supervised workers)${registered ? `\n${registered} registered barista(s) are connected; run \`cafe agents\` to list them` : ""}`, ws);
  });
barista
  .command("run")
  .description("run a Codex / Claude Code Barista in the foreground (what `barista start --agent codex|claude` supervises)")
  .requiredOption("--agent <name>", "codex or claude")
  .option("--dir <dir>", "directory whose .cafe gives the identity (and where the agent works)", process.cwd())
  .option("--write", "allow editing files in --dir (default: read-only)")
  .option("--model <model>", "model to use")
  .option("--tui", "codex only: attach to the Codex TUI session already running in --dir (this command does not open a UI)")
  .option("--thread <id>", "with --tui: the Codex thread to use (required when --dir has more than one idle session)")
  .option("--member <name>", "register as this roster member")
  .option("--team-dir <dir>", "directory holding the roster .cafe (with --member)")
  .action(async (o) => {
    if (!BRIDGED_AGENTS.includes(o.agent)) throw new Error(`--agent must be ${BRIDGED_AGENTS.join(" or ")}`);
    if (!process.env.CAFE_DAEMON) await ensureDaemon();
    if (o.member) process.env.CAFE_TEAM_MEMBER = o.member;
    if (o.teamDir) process.env.CAFE_TEAM_DIR = resolve(o.teamDir);
    const { stop } = await runBridge({
      agent: o.agent as AgentKind,
      dir: o.dir,
      daemon: base().replace(/^https?:\/\//, ""),
      token: process.env.CAFE_TOKEN,
      access: o.write ? "workspace-write" : "read-only",
      model: o.model,
      tui: !!o.tui,
      thread: o.thread,
    });
    let quitting = false;
    const quit = async () => {
      if (quitting) return;
      quitting = true;
      await stop();
      process.exit(0);
    };
    process.on("SIGINT", quit);
    process.on("SIGTERM", quit);
  });


const rosterAt = (dir: string, teamDir?: string) => {
  const rosterDir = resolve(teamDir ?? dir);
  const file = join(rosterDir, ".cafe");
  const ignored: string[] = [];
  const doc = readCafeFile(file, { onIgnoredTuiAccess: (member) => ignored.push(member) });
  if (!doc.team) throw new Error(`${file} has no team block; add one (see README)`);
  return { rosterDir, team: doc.team, ignored };
};
const rosterAtFromCwd = (dir: string) => {
  const found = discoverTeamRoster(dir);
  if (!found.rosterDir || !found.team) throw teamRosterNotFound(dir, found.skipped);
  const warning = skippedTeamRosterWarning(found.rosterDir, found.skipped);
  if (warning) console.error(warning);
  return { rosterDir: found.rosterDir, team: found.team, ignored: found.ignored };
};
/** v4-31: this Host's running teams, best effort (an older or stopped daemon gives none). */
const fetchSyncedRosters = () => api<SyncedRoster[]>("/api/team-rosters").then((r) => (Array.isArray(r) ? r : [])).catch(() => [] as SyncedRoster[]);
/**
 * v4-31 (#302): find the roster for a team command. An explicit --dir is used as given. Otherwise the
 * nearest .cafe upward, unless it is a copy of a running team's roster (a git worktree inside it): then
 * `read` uses the running roster with a note and `change` refuses with both --dir choices. The synced
 * (running) team is returned too; a roster whose file is missing or unreadable still has it.
 */
async function locateRoster(o: { dir?: string; teamDir?: string }, purpose: "read" | "change") {
  const synced = await fetchSyncedRosters();
  const explicit = o.teamDir ?? o.dir;
  const fromFile = (dir: string) => {
    const running = syncedRosterAt(dir, synced);
    try {
      return { ...rosterAt(dir), running };
    } catch (error) {
      if (!running || purpose === "change") throw error;
      return { rosterDir: resolve(dir), team: { name: running.team, channel: running.channel, agent: running.agent, members: running.members } as LocalTeamRoster, ignored: [] as string[], running };
    }
  };
  if (explicit) return fromFile(explicit);
  const found = discoverTeamRoster(process.cwd());
  // v4-31 (review): a running team's root at or above here wins over a file further up, even when
  // its own .cafe is missing or unreadable (that is exactly when the person needs to see it).
  const here = (() => { try { return realpathSync(process.cwd()); } catch { return resolve(process.cwd()); } })();
  const nearestRunning = synced
    .map((r) => ({ r, root: (() => { try { return realpathSync(r.rosterDir); } catch { return resolve(r.rosterDir); } })() }))
    .filter(({ root }) => here === root || here.startsWith(`${root}${sep}`))
    .sort((a, b) => b.root.length - a.root.length)[0];
  if (nearestRunning && (!found.rosterDir || nearestRunning.root.length > (() => { try { return realpathSync(found.rosterDir!); } catch { return resolve(found.rosterDir!); } })().length)) {
    if (nearestRunning.r.file.state === "missing" || nearestRunning.r.file.state === "unreadable") return fromFile(nearestRunning.r.rosterDir);
  }
  const root = found.rosterDir ? copyOfSyncedRoot({ rosterDir: found.rosterDir, team: found.team }, synced) : undefined;
  if (root) {
    const copy = join(found.rosterDir!, ".cafe");
    if (purpose === "change") throw new Error(`${copy} looks like a copy of the team roster at ${root.rosterDir} (for example a git worktree); pass --dir ${quoteShellArg(root.rosterDir)}, or --dir ${quoteShellArg(found.rosterDir!)} if this really is a separate roster`);
    console.error(`note: ${copy} is a copy (for example a git worktree); using the team roster at ${root.rosterDir}`);
    return fromFile(root.rosterDir);
  }
  const located = rosterAtFromCwd(process.cwd());
  return { ...located, running: syncedRosterAt(located.rosterDir, synced) };
}
const trackedRosterWarning = (rosterDir: string) => cafeFileIsGitTracked(rosterDir)
  ? "warning: .cafe is tracked by git; a branch merge can rewrite this roster. Use `cafe init --gitignore`, then `git rm --cached .cafe`."
  : undefined;

/**
 * #189: ask the daemon to start (or sync) roster members by NAME; the roster is read from disk.
 * A daemon from before this change refuses the `members` field, so retry once with the older
 * roster-shaped `team` body (same selection).
 */
async function startTeamMembers(dir: string, body: { members: string[]; sync?: boolean }, legacy: Record<string, unknown>): Promise<unknown> {
  try {
    return await api("/api/baristas", { method: "POST", body: JSON.stringify({ dir, ...body }) });
  } catch (err) {
    if (!/unknown field\(s\): members/.test((err as Error).message)) throw err;
    return api("/api/baristas", { method: "POST", body: JSON.stringify({ dir, ...legacy }) });
  }
}

const team = program.command("team").description("agent teams declared in .cafe (v4-11)");
team
  .command("trust-path <rosterDir> <member> <path>")
  .description("allow this team's member to use its declared external directory on this Host")
  .action(async (rosterDir: string, member: string, path: string) => {
    const key = localOperatorKey();
    const grant = await api<{ grantId: string; realPath: string }>("/api/team-paths", {
      method: "POST", headers: { "x-cafe-operator-key": key }, redirect: "error",
      body: JSON.stringify({ rosterDir: resolve(rosterDir), member, path }),
    });
    out(`allowed ${member} to use ${grant.realPath} (grant ${grant.grantId})`, grant);
  });
team
  .command("revoke-path <grantId>")
  .description("revoke a local team directory grant and stop its managed member")
  .action(async (grantId: string) => {
    const key = localOperatorKey();
    const revoked = await api<{ state: string; member: string; target: string }>(`/api/team-paths/${encodeURIComponent(grantId)}`, {
      method: "DELETE", headers: { "x-cafe-operator-key": key }, redirect: "error",
    });
    out(`${revoked.member}: ${revoked.target} (${revoked.state})`, revoked);
  });
team
  .command("release-tui <reservationId>")
  .description("release a stale directory reservation after closing its terminal")
  .requiredOption("--closed", "confirm the old terminal is closed")
  .action(async (reservationId: string) => {
    const key = localOperatorKey();
    const result = await api(`/api/team-tui-reservations/${encodeURIComponent(reservationId)}`, {
      method: "DELETE", headers: { "x-cafe-operator-key": key }, redirect: "error",
    });
    out(`released terminal reservation ${reservationId}`, result);
  });
team
  .command("paths [rosterDir]")
  .description("list this Host's external team directory grants")
  .option("--stale", "list stale terminal directory reservations")
  .action(async (rosterDir: string | undefined, options: { stale?: boolean }) => {
    const key = localOperatorKey();
    if (options.stale) {
      if (rosterDir) throw new Error("use cafe team paths --stale without a directory");
      const reservations = await api<Array<{ reservationId: string; member: string; path: string }>>("/api/team-tui-reservations", {
        headers: { "x-cafe-operator-key": key },
      });
      return out(reservations.map((entry) => `${entry.member}: ${entry.path} (${entry.reservationId})`).join("\n") || "no stale terminal reservations", reservations);
    }
    const query = rosterDir ? `?rosterDir=${encodeURIComponent(resolve(rosterDir))}` : "";
    const grants = await api<Array<{ grantId: string; team: string; member: string; target: string; state: string }>>(`/api/team-paths${query}`, {
      headers: { "x-cafe-operator-key": key }, redirect: "error",
    });
    out(grants.map((grant) => `${grant.team}/${grant.member}: ${grant.target} (${grant.state}, ${grant.grantId})`).join("\n") || "no external team directory grants", grants);
  });
team
  .command("start")
  .argument("[members...]", "only these roster members")
  .option("--dir <dir>", "directory holding the roster .cafe")
  .option("--team-dir <dir>", "same as --dir (explicit roster)")
  .option("--dry-run", "print the plan")
  .option("--force", "start a headless member even if an unowned same-name agent is online")
  .action(async (names: string[], o) => {
    await ensureDaemon();
    await requireTeamSessions();
    const { rosterDir, team: spec, ignored } = await locateRoster(o, "change");
    const trackedWarning = trackedRosterWarning(rosterDir);
    if (trackedWarning) console.error(trackedWarning);
    if (ignored.length) console.error(tuiAccessNotice(ignored));
    const accessNotice = defaultAccessNotice(spec.members, rosterDir);
    if (accessNotice) console.error(accessNotice);
    const unknown = names.filter((n) => !spec.members.some((m) => m.name === n));
    if (unknown.length) throw new Error(`unknown member(s): ${unknown.join(", ")}; roster: ${spec.members.map((m) => m.name).join(", ")}`);
    const selected = names.length ? spec.members.filter((m) => names.includes(m.name)) : spec.members;
    const health = await api<{ host: string }>("/api/health");
    const agents = await api<AgentRecord[]>("/api/agents");
    const workers = await api<{ rosterDir?: string; member?: string; state?: string }[]>("/api/baristas");
    // Presence must be local: a same-named member on another Host is not this Host's process.
    const onlineAny = new Set(agents.filter((a) => a.team === spec.name && a.member).map((a) => a.member!));
    const onlineHere = new Set(agents.filter((a) => a.host === health.host && a.team === spec.name && a.member).map((a) => a.member!));
    // A failed worker is not present: `team start` is how the person retries it (v4-11 review).
    const canonicalRosterDir = realpathSync(rosterDir);
    const supervised = new Set(workers.filter((w) => w.rosterDir === canonicalRosterDir && w.member && w.state !== "failed").map((w) => w.member!));
    const missingHeadless = selected.filter((m) => m.mode !== "tui" && (o.force || (!onlineHere.has(m.name) && !supervised.has(m.name))));
    const missingTui = selected.filter((m) => m.mode === "tui" && !onlineHere.has(m.name));
    const plan = {
      rosterDir,
      team: spec.name,
      channel: spec.channel,
      present: selected.filter((m) => onlineAny.has(m.name) || supervised.has(m.name)).map((m) => m.name),
      start: missingHeadless.map((m) => m.name),
      tui: missingTui.map((m) => m.name),
    };
    if (o.dryRun) return out(JSON.stringify(plan, null, 2), plan);
    // The daemon publishes the roster from disk even when only TUI members remain, so a team that
    // has not registered yet still shows up (and `to: <team>` resolves) (v4-11 review).
    const publish = selected;
    if (publish.length) {
      await startTeamMembers(rosterDir, { members: publish.map((m) => m.name) }, { team: { ...spec, members: publish } });
    }
    const requested = new Set(missingHeadless.map((m) => m.name));
    const launched = requested.size
      ? await api<Array<{ rosterDir?: string; member?: string; state: string; lastError?: string }>>("/api/baristas").catch(() => [])
      : [];
    const states = launched.filter((w) => w.rosterDir === canonicalRosterDir && w.member && requested.has(w.member));
    const readiness = new Map<string, boolean>();
    const extensionReady = (kind: string): boolean => {
      if (kind !== "pi" && kind !== "omp") return false;
      if (!readiness.has(kind)) {
        let ok = false;
        try {
          const source = defaultExtensionPath();
          ok = kind === "pi" ? piExtensionState(homedir(), source).installed : ompExtensionState(source).installed;
        } catch { /* unknown: keep the hint */ }
        readiness.set(kind, ok);
      }
      return readiness.get(kind)!;
    };
    const lines = [
      `${spec.name} (#${spec.channel}) in ${rosterDir}`,
      ...(requested.size ? [`requested start for ${requested.size} headless member(s): ${[...requested].join(", ")}`] : []),
      ...states.map((w) => `${w.member}: ${w.state}${w.lastError ? ` — ${w.lastError}` : ""}`),
      ...missingTui.map((m) => {
        const dir = resolve(rosterDir, m.dir);
        const agent = m.agent ?? spec.agent ?? "pi";
        const quote = (value: string) => `'${value.replaceAll("'", "'\"'\"'")}'`;
        if (agent === "codex") {
          return `start ${m.name}: cafe barista run --agent codex --tui --dir ${quote(dir)} --member ${m.name} --team-dir ${quote(rosterDir)}`;
        }
        const runner = agent === "claude" ? agent : m.bin ?? agent;
        const command = `cd ${quote(dir)} && CAFE_TEAM_MEMBER=${m.name} CAFE_TEAM_DIR=${quote(rosterDir)} ${runner}`;
        const prerequisite = runner === "claude" ? "cafe claude install" : "cafe extension install";
        // r55: say "first-time setup" only when it is still needed (the same check as cafe doctor),
        // once per runtime kind per command.
        const ready = extensionReady(runner === "claude" ? "claude" : basename(runner));
        return `start ${m.name}: ${command}${ready ? "" : `\n  First-time setup: ${prerequisite}`}`;
      }),
    ];
    out(lines.join("\n"), plan);
  });
team
  .command("status [team]")
  .description("show team status by published name or local roster")
  .option("--all", "list all published teams")
  .option("--host <host>", "select a published team on this Host")
  .option("--channel <channel>", "select a published team in this channel")
  .option("--dir <dir>", "directory holding the roster .cafe")
  .option("--team-dir <dir>", "same as --dir (explicit roster)")
  .action(async (name: string | undefined, o) => {
    const explicitDir = o.teamDir ?? o.dir;
    if ((name && (o.all || explicitDir)) || (o.all && explicitDir) || (!name && (o.host || o.channel))) {
      throw new Error("use team status <team> [--host <host>] [--channel <channel>], team status --all, or team status [--dir <dir>]");
    }
    await ensureDaemon();
    await requireTeamSessions();
    const all = await api<any[]>("/api/teams");
    const published = all.filter((t) => t.authoritative);
    const heading = (t: typeof all[number]) =>
      `team ${t.team} (#${t.channel}) on ${t.host}: ${t.online}/${t.total} online, ${t.openThreads} open${threadOutcome(t)}${t.partial ? " (partial: this Host's view)" : ""}${t.revision ? ` · revision ${t.revision}` : ""}`;
    if (o.all) return out(published.map(heading).join("\n") || "(no published teams)", published);

    let t: typeof all[number];
    // #127: members whose `.cafe` access was dropped because they run in a terminal (TUI). Known when
    // the roster file is read here (--dir or the current directory), so status can say it per member.
    let ignoredAccess: string[] = [];
    // v4-24: what each member may do, judged from the roster on this Host's disk; a published roster
    // from another Host may be run differently (an older daemon), so it gets no access column.
    let localMembers: Array<import("@cafe/protocol").AccessMember & { agent?: string; bin?: string; description?: string }> | undefined;
    let localTeamAgent: string | undefined;
    let running: SyncedRoster | undefined;
    let statusRosterDir: string | undefined;
    if (name) {
      const matches = published.filter((entry) => entry.team === name && (!o.host || entry.host === o.host) && (!o.channel || entry.channel === o.channel));
      if (!matches.length) {
        const known = [...new Set(published.map((entry) => entry.team))].sort();
        throw new Error(`team '${name}' is not published${o.host ? ` on ${o.host}` : ""}${known.length ? `; known teams: ${known.join(", ")}` : ""}. See cafe team status --all.`);
      }
      if (matches.length > 1) {
        const choices = matches.map((entry) => `${entry.host} (#${entry.channel})`).join(", ");
        throw new Error(`team '${name}' matches ${choices}. Narrow the lookup with --host or --channel, or use --dir for a local roster.`);
      }
      t = matches[0];
      // v4-31 (#301): a team that runs on this Host says how its file differs here too.
      const localHost = (await api<{ host: string }>("/api/health").catch(() => ({ host: "" }))).host;
      if (t.host === localHost) {
        running = (await fetchSyncedRosters()).find((r) => r.team === t.team && r.channel === t.channel);
        statusRosterDir = running?.rosterDir;
      }
    } else {
      const found = await locateRoster(o, "read");
      const spec = found.team;
      ignoredAccess = found.ignored;
      // v4-31 (#301): a running team is described by its last sync, never by the file on disk; the
      // file's differences are listed instead of merged in.
      running = found.running;
      statusRosterDir = found.rosterDir;
      localMembers = running?.members ?? spec.members;
      localTeamAgent = running ? running.agent : spec.agent;
      const name = running?.team ?? spec.name;
      const channel = running?.channel ?? spec.channel;
      const local = (await api<{ host: string }>("/api/health")).host;
      const matchingRoster = all.filter((entry) => entry.team === name && entry.channel === channel);
      t = matchingRoster.find((entry) => entry.host === local) ?? matchingRoster[0];
      if (!t) return out(`team ${name}: no roster published yet (run cafe team sync or cafe team start)`, null);
    }
    const accessFields = (memberName: string) => {
      const local = localMembers!.find((entry) => entry.name === memberName);
      if (!local) return {};
      const { access } = memberAccess(local, localMembers!);
      return access === "host-managed" ? {} : { access, accessNote: memberAccessNote(local, localMembers!, local.bin ?? local.agent ?? localTeamAgent ?? "pi") };
    };
    const rows = t.roster.map((m: any) => ({
      member: m.name,
      duty: m.duty ?? "-",
      mode: m.run === "terminal" ? "tui" : m.mode,
      run: m.run,
      dir: m.dir,
      status: m.status ?? "offline",
      address: m.address ?? "-",
      ...(m.observer ? { observer: true } : {}),
      ...(m.currentThread ? { currentThread: m.currentThread } : {}),
      ...(m.registeredAt ? { registeredAt: m.registeredAt } : {}),
      ...(m.processStartedAt ? { processStartedAt: m.processStartedAt } : {}),
      ...(m.agent ? { agent: m.agent } : {}),
      ...(m.toolProblem ? { toolProblem: m.toolProblem } : {}),
      ...(m.waitingFor ? { waitingFor: m.waitingFor } : {}),
      ...(m.mode === "tui" && ignoredAccess.includes(m.name) ? { accessIgnored: true } : {}),
      ...(localMembers && m.mode !== "tui" && m.run !== "terminal" ? accessFields(m.name) : {}),
      // #296 (r55): every member's playbook quotes its own description; status shows the same text.
      ...((d) => (d ? { description: d } : {}))(localMembers?.find((entry) => entry.name === m.name)?.description?.trim().replace(/\s+/g, " ")),
    }));
    // #200: show when each member's process registered, so a terminal started before the last
    // extension/CLI change is visible instead of guessed from behaviour. A member that started
    // before the extension file's mtime is running an older tool surface — label it stale.
    // #268: stale is judged by the PROCESS start only. `registeredAt` moves on every reconnect, so it
    // is shown as "connected", never compared with the extension; a client that does not report its
    // start is "unknown", never fresh.
    const extFresh = extensionFreshness(defaultExtensionPath());
    const started = (r: any) => (r.processStartedAt ? ` started ${time(r.processStartedAt)}` : r.registeredAt ? ` connected ${time(r.registeredAt)}` : "");
    const staleNote = (r: any) => memberFreshnessNote(r, extFresh?.missing ? undefined : extFresh?.mtime);
    const memberRunNotes: Partial<Record<import("@cafe/protocol").MemberRunState, string>> = {
      stopped: "stopped by you — cafe team start brings it back",
      held: "held after a safety stop — run cafe team sync",
      terminal: "returns to the background after the terminal closes if enabled",
      starting: "background worker is starting or waiting to retry",
      failed: "background worker could not start — retry with cafe team start",
    };
    const lines = rows.map((r: any) => `${r.status.padEnd(8)} ${r.member.padEnd(16)} ${r.duty.padEnd(14)} ${r.mode.padEnd(8)} ${r.address}${r.mode === "tui" ? (r.accessIgnored ? " (access in .cafe not enforced: this terminal's own permissions apply)" : " (permissions managed by terminal)") : ""}${r.accessNote ?? ""}${memberRunNotes[r.run as keyof typeof memberRunNotes] ? ` (${memberRunNotes[r.run as keyof typeof memberRunNotes]})` : ""}${r.observer ? " (observer)" : ""}${r.currentThread ? `  thread ${r.currentThread}` : ""}${r.status !== "offline" ? started(r) : ""}${staleNote(r)}${r.status !== "offline" && r.toolProblem ? ` [${toolProblemNote(r.toolProblem)}]` : ""}${r.waitingFor ? `\n         ⏸ ${waitingText(r.member, r.waitingFor)}` : ""}${r.description ? `\n         description: ${r.description.length > 300 ? `${r.description.slice(0, 299)}… (whole text: cafe team context ${r.member}${explicitDir ? ` --dir ${quoteShellArg(resolve(explicitDir))}` : ""})` : r.description}` : ""}`);
    const drift = running && running.file.state !== "matches" ? running.file : undefined;
    out(
      [
        heading(t),
        ...(drift ? rosterDriftBlock(statusRosterDir!, drift) : []),
        ...lines,
      ].join("\n"),
      // v4-24: a local roster's members carry their effective access in JSON too.
      localMembers ? { ...t, ...(running ? { rosterDrift: running.file } : {}), roster: t.roster.map((m: any) => {
        const { accessNote: _note, ...fields } = m.mode !== "tui" && m.run !== "terminal" ? accessFields(m.name) as { access?: string; accessNote?: string } : {};
        return { ...m, ...fields };
      }) } : t,
    );
  });
team
  .command("stop")
  .argument("[members...]")
  .option("--dir <dir>", "directory holding the roster .cafe (default: found from the current directory)")
  .option("--team-dir <dir>", "same as --dir (explicit roster)")
  .action(async (names: string[], o) => {
    await ensureDaemon();
    await requireTeamSessions();
    const explicit = o.teamDir ?? o.dir;
    const synced = await fetchSyncedRosters();
    let rosterDir: string;
    let known: string[];
    if (explicit) {
      const local = syncedRosterAt(explicit, synced);
      rosterDir = resolve(explicit);
      const members = local?.members ?? (names.length && existsSync(join(rosterDir, ".cafe")) ? rosterAt(rosterDir).team.members : undefined);
      // Explicit single-member stops also work against older daemons after the roster file is gone.
      if (!members && names.length > 1) throw new Error("cannot validate member names without a saved roster; stop one member at a time or stop the whole team");
      known = members?.map((member) => member.name) ?? names;
    } else {
      const found = await locateRoster(o, "change").catch((error: Error) => {
        if (/looks like a copy/.test(error.message)) throw error;
        if (discoverTeamRoster(process.cwd()).rosterDir) throw error;
        return undefined;
      });
      if (found) {
        rosterDir = found.rosterDir;
        known = (found.running?.members ?? found.team.members).map((member) => member.name);
      } else {
        const matches = names.length === 1 ? synced.filter((roster) => roster.team === names[0]) : [];
        if (matches.length !== 1) {
          const choices = matches.map((roster) => `--dir ${quoteShellArg(roster.rosterDir)}`).join(", ");
          throw new Error(choices ? `team ${names[0]} matches several rosters: ${choices}` : "no team roster found here; pass --dir or give a local team name");
        }
        rosterDir = matches[0]!.rosterDir;
        known = [];
        names = [];
        console.error(`stopping team ${matches[0]!.team} (roster ${rosterDir})`);
      }
    }
    const unknown = names.filter((name) => !known.includes(name));
    if (unknown.length) {
      const hints = synced.filter((roster) => roster.team && unknown.includes(roster.team))
        .map((roster) => `cafe team stop --dir ${quoteShellArg(roster.rosterDir)}`);
      throw new Error(`unknown team member(s): ${unknown.join(", ")}; roster: ${known.join(", ")}${hints.length ? `. To stop the whole team: ${hints.join(" or ")}` : ""}`);
    }
    let stopped = 0;
    if (names.length) {
      for (const m of names) {
        const r = (await api(`/api/baristas?dir=${encodeURIComponent(rosterDir)}&team=1&member=${encodeURIComponent(m)}`, { method: "DELETE" })) as { stopped: number };
        stopped += r.stopped;
      }
    } else {
      stopped = ((await api(`/api/baristas?dir=${encodeURIComponent(rosterDir)}&team=1`, { method: "DELETE" })) as { stopped: number }).stopped;
    }
    out(`stopped ${stopped} supervised member worker(s); TUI sessions are untouched`, { stopped });
  });
team
  .command("sync")
  .description("apply the .cafe roster and start, restart or stop its headless members")
  .option("--dry-run", "show which members would start, restart or stop without applying the roster")
  .option("--dir <dir>", "directory holding the roster .cafe")
  .option("--team-dir <dir>", "same as --dir (explicit roster)")
  .action(async (o) => {
    if (!o.dryRun) await ensureDaemon();
    const health = await requireTeamSessions();
    const rosterPath = o.teamDir ?? o.dir;
    let rosterDir = resolve(rosterPath ?? process.cwd());
    const safetyOnly = rosterPath === undefined;
    let located = false;
    try {
      const selected = await locateRoster(o, "change");
      rosterDir = selected.rosterDir;
      located = true;
      const { team: spec, ignored } = selected;
      if (o.dryRun) {
        const plan = await api<{ stopped: string[]; restarted: string[]; started: string[]; staysStopped: string[] }>("/api/baristas", {
          method: "POST", body: JSON.stringify({ dir: rosterDir, members: spec.members.map((member) => member.name), sync: true, dryRun: true }),
        }).catch((error: unknown) => {
          // Older daemons reject unknown fields before applying the roster. Never retry without dryRun.
          if (error instanceof Error && /^bad_request: unknown field\(s\): dryRun;/.test(error.message)) {
            throw new Error(`${health.host} does not support team sync previews yet. Upgrade cafe on that Host and restart its daemon (cafe daemon restart).`);
          }
          throw error;
        });
        const lines = [
          ["would stop", plan.stopped], ["would restart", plan.restarted], ["would start", plan.started], ["stays stopped", plan.staysStopped],
        ].flatMap(([label, names]) => Array.isArray(names) && names.length ? [`${label}: ${names.join(", ")}`] : []);
        return out(lines.join("\n") || "no member process changes", plan);
      }
      const trackedWarning = trackedRosterWarning(rosterDir);
      if (trackedWarning) console.error(trackedWarning);
      if (ignored.length) console.error(tuiAccessNotice(ignored));
      // v4-31 (#301): say before applying which running members the file no longer names.
      const leaving = selected.running?.file.state === "differs" ? selected.running.file.onlyRunning : [];
      if (leaving.length) console.error(`this sync stops ${leaving.join(", ")}: not in the .cafe file`);
      const result = await startTeamMembers(rosterDir, { members: spec.members.map((m) => m.name), sync: true }, { team: spec, sync: true }) as {
        publishPending?: boolean; desired?: string[]; stopped?: string[]; restarted?: string[]; started?: string[]; notStarted?: Array<{ member: string; reason: string }>;
      };
      const desired = result.desired ? new Set(result.desired) : undefined;
      const accessNotice = defaultAccessNotice(spec.members, rosterDir, desired);
      if (accessNotice) console.error(accessNotice);
      const restarted = new Set(result.restarted ?? []);
      const lines = [
        `roster ${spec.name} (#${spec.channel}) synced locally${result.publishPending ? "; Root publication pending" : ""} from ${rosterDir}`,
        ...((result.stopped ?? []).filter((n) => !restarted.has(n)).length ? [`stopped: ${(result.stopped ?? []).filter((n) => !restarted.has(n)).join(", ")}`] : []),
        ...(restarted.size ? [`restarted (settings changed): ${[...restarted].join(", ")}`] : []),
        ...(result.started?.length ? [`started: ${result.started.join(", ")}`] : []),
        ...(result.notStarted ?? []).map((n) => `could not start ${n.member}: ${n.reason}`),
      ];
      out(lines.join("\n"), result);
    } catch (error) {
      // v4-31 (review): a refused copy is the person's choice to make, not a broken roster.
      if (located || o.dryRun || /looks like a copy of the team roster/.test((error as Error).message)) throw error;
      // Let the Daemon safety-stop workers/TUIs even when a local roster cannot be parsed.
      await api("/api/team-sync", { method: "POST", body: JSON.stringify({ rosterDir, ...(safetyOnly ? { discoverInvalidOwner: true } : {}) }) }).catch(() => undefined);
      throw error;
    }
  });
team
  .command("relocate <oldRosterDir> <newRosterDir>")
  .description("move this Host's saved roster owner to another local roster directory")
  .option("--yes", "confirm the canonical source and destination")
  .action(async (oldRosterDir: string, newRosterDir: string, options: { yes?: boolean }) => {
    const source = realpathSync(resolve(oldRosterDir));
    const destination = realpathSync(resolve(newRosterDir));
    if (!options.yes) throw new Error(`relocation stops managed workers and moves local ownership from ${source} to ${destination}; repeat with --yes to confirm`);
    const oldSpec = rosterAt(source).team;
    const newSpec = rosterAt(destination).team;
    if (oldSpec.name !== newSpec.name || oldSpec.channel !== newSpec.channel) throw new Error("destination must keep the same saved team name and channel");
    await ensureDaemon();
    await requireTeamSessions();
    const result = await api<{ relocated: boolean; pending: string[]; publishPending: boolean; staleTuiReservations: Array<{ reservationId: string; member: string; path: string }> }>("/api/team-relocate", {
      method: "POST", headers: { "x-cafe-operator-key": localOperatorKey() }, redirect: "error",
      body: JSON.stringify({ oldRosterDir: source, newRosterDir: destination }),
    });
    const lines = [`relocated ${oldSpec.name} (#${oldSpec.channel}) from ${source} to ${destination}`,
      ...(result.staleTuiReservations.length ? [`old terminal scopes remain reserved: ${result.staleTuiReservations.map((entry) => `${entry.member} ${entry.path} (${entry.reservationId})`).join(", ")}`] : []),
      ...(result.publishPending ? ["local relocation is complete; roster publication is pending"] : [])];
    out(lines.join("\n"), result);
  });
team
  .command("context")
  .argument("[member]", "roster member (default: CAFE_TEAM_MEMBER)")
  .description("print the playbook a team member receives at registration")
  .option("--dir <dir>", "directory holding the roster .cafe (default: found from the current directory)")
  .option("--team-dir <dir>", "same as --dir (explicit roster)")
  .action(async (memberArg: string | undefined, o) => {
    await ensureDaemon();
    await requireTeamSessions();
    // v4-31: the running team (last sync) is what the member was given; the file only when never synced.
    const located = await locateRoster(o, "read");
    const { rosterDir } = located;
    const spec = located.running
      ? { name: located.running.team, channel: located.running.channel, ...(located.running.agent ? { agent: located.running.agent } : {}), members: located.running.members } as typeof located.team
      : located.team;
    const name = memberArg ?? process.env.CAFE_TEAM_MEMBER;
    const self = name ? spec.members.find((m) => m.name === name) : undefined;
    if (!self) {
      throw new Error(`${name ? `unknown member '${name}'` : "member is required (or set CAFE_TEAM_MEMBER)"}; roster: ${spec.members.map((m) => m.name).join(", ")}`);
    }
    const all = await api<any[]>("/api/teams");
    const local = (await api<{ host: string }>("/api/health")).host;
    const t = all.find((x) => x.team === spec.name && x.host === local) ?? all.find((x) => x.team === spec.name);
    // v4-24: access is judged from this roster on disk (the file the daemon launches from).
    const accessOf = (name: string) => {
      const local = spec.members.find((m) => m.name === name);
      const access = local ? memberAccess(local, spec.members).access : undefined;
      return access === "read-only" || access === "write" ? { access } : {};
    };
    const roster = (t?.roster ?? spec.members).map((m: any) => ({
      name: m.name,
      ...(m.duty ? { duty: m.duty } : {}),
      ...(m.dutyAliases?.length ? { dutyAliases: m.dutyAliases } : {}),
      online: m.status ? m.status !== "offline" : false,
      ...(m.observer ? { observer: true } : {}),
      ...accessOf(m.name),
    }));
    const orch = roster.find((m: any) => isOrchestratorDuty(m.duty));
    if (!orch) throw new Error(`team ${spec.name} has no orchestrator`);
    const selfEntry = roster.find((m: any) => m.name === self.name);
    const text = renderTeamPlaybook({
      team: spec.name!,
      channel: spec.channel!,
      self: { name: self.name, ...(self.duty ? { duty: self.duty } : {}), online: true, ...(selfEntry?.observer ? { observer: true } : {}), ...accessOf(self.name) },
      orchestrator: orch.name,
      roster,
      runtime: (self as { bin?: string }).bin ?? self.agent ?? spec.agent ?? "pi",
      // #296: the same description and roster directory the member receives at registration.
      ...(self.description?.trim() ? { selfDescription: self.description } : {}),
      rosterDir,
    });
    out(text, { team: spec.name, channel: spec.channel, member: self.name, ...(self.description?.trim() ? { description: self.description.trim() } : {}), rosterDir, roster });
  });
team
  .command("remove")
  .argument("<team>", "team name")
  .description("remove a roster from the network (stop its workers first)")
  .option("--host <host>", "Host whose roster to remove (default: this Host)")
  .action(async (name: string, o) => {
    await ensureDaemon();
    await requireTeamSessions();
    const host = o.host ?? (await api<{ host: string }>("/api/health")).host;
    const r = await api<{ removed?: number; stopped?: number; alreadyRemoved?: boolean; releasedPins?: number }>(`/api/teams?team=${encodeURIComponent(name)}&host=${encodeURIComponent(host)}`, { method: "DELETE" });
    // #264: deleting an already deleted team is a success, not an error.
    out(r.alreadyRemoved
      ? `team ${name} on ${host} was already removed${r.releasedPins ? `; released ${r.releasedPins} directory pin(s), so \`cafe team prune\` can clear it` : " (nothing to do)"}`
      : `removed team ${name} on ${host}${r.stopped ? `; stopped ${r.stopped} supervised member worker(s)` : ""}`, r);
  });
team
  .command("prune")
  .description("clear removed-team tombstones that nothing still uses (#264)")
  .option("--dry-run", "list what would be cleared without changing anything")
  // Round 90 (#319 v7 B6): no local --json here. A child option with the same long name as the
  // root's made Commander parse `--json` at the root, so `o.json` was undefined and this action
  // printed human lines after the JSON. Read the global JSON_OUT instead.
  .action(async (o) => {
    await ensureDaemon();
    await requireTeamSessions();
    const r = await api<{ purged: string[]; wouldPurge: string[]; skipped: Array<{ team: string; channel: string; reason: string }> }>("/api/teams/prune", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ dryRun: !!o.dryRun }),
    });
    if (JSON_OUT) return out("", r);
    const list = o.dryRun ? r.wouldPurge : r.purged;
    if (!list.length) console.log("no tombstones to clear");
    else for (const name of list) console.log(`${o.dryRun ? "would clear" : "cleared"} ${name}`);
    for (const skip of r.skipped) console.log(`kept ${skip.team} (#${skip.channel}): ${skip.reason}`);
    if (o.dryRun && list.length) console.log("run `cafe team prune` without --dry-run to clear them");
  });
program
  .command("session-host", { hidden: true })
  .description("serve Orders to a running interactive session (run by the cafe Claude Code plugin); JSON lines on stdout")
  .requiredOption("--agent <name>", "which agent hosts the session, e.g. claude")
  .option("--dir <dir>", "the session's working directory", process.cwd())
  .option("--pid <pid>", "pid of the session (default: the parent process)")
  .action(async (o) => {
    const send = (m: HostMessage) => {
      try {
        process.stdout.write(JSON.stringify(m) + "\n");
      } catch {
        void quit();
      }
    };
    let stop: (() => Promise<void>) | undefined;
    let quitting = false;
    const quit = async () => {
      if (quitting) return;
      quitting = true;
      await stop?.().catch(() => {});
      process.exit(0);
    };
    process.on("SIGINT", quit);
    process.on("SIGTERM", quit);
    process.stdout.on("error", () => void quit()); // the session went away
    // The session that started us exited (we were re-parented): leave the network.
    const parent = process.ppid;
    setInterval(() => {
      if (process.ppid !== parent) void quit();
    }, 2000).unref();
    if (!process.env.CAFE_DAEMON) await ensureDaemon();
    ({ stop } = await (await import("./bridge/session-host.ts")).runSessionHost({
      agent: o.agent,
      dir: o.dir,
      daemon: base().replace(/^https?:\/\//, ""),
      token: process.env.CAFE_TOKEN,
      pid: o.pid ? Number(o.pid) : parent,
      send,
    }));
  });

const mcp = program
  .command("mcp")
  .description("run cafe as an MCP server on stdio (tools: cafe_agents, cafe_ask, cafe_wait, cafe_cancel)")
  .option("--as <name>", "customer name shown to others (default: the MCP client's name)")
  .option("--operator", "enable local cafe_reply operator overrides")
  .action(async (o) => {
    await (await import("./mcp.ts")).runMcp({ base: base(), request: daemonRequest, token: process.env.CAFE_TOKEN, ownerKey: mcpOwnerKey(), orderOwnerKey: orderOwnerKey(), ...(o.operator ? { operatorKey: localOperatorKey() } : {}), ensure: ensureDaemon, as: o.as, version: cafeVersion() });
  });
mcp
  .command("install")
  .description("register `cafe mcp` with Claude Code and/or Codex (user scope)")
  .option("--client <name>", "claude, codex or all", "all")
  .option("--dry-run", "print the commands without running them")
  .action(async (o) => {
    if (!["claude", "codex", "all"].includes(o.client)) throw new Error("--client must be claude, codex or all");
    const cmds = (await import("./mcp.ts")).mcpInstallCommands([process.execPath, join(here, "..", "bin", "cafe.js"), "mcp"]);
    const chosen = (o.client === "all" ? ["claude", "codex"] : [o.client]) as ("claude" | "codex")[];
    const results: { client: string; command: string; status: string }[] = [];
    for (const c of chosen) {
      const cmd = cmds[c];
      const shown = cmd.map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(" ");
      if (o.dryRun) {
        results.push({ client: c, command: shown, status: "dry-run" });
        continue;
      }
      const status = (await import("./mcp.ts")).runMcpInstall(c, cmd, (argv) => spawnSync(argv[0]!, argv.slice(1), { encoding: "utf8" }));
      results.push({ client: c, command: shown, status });
    }
    out(results.map((r) => `${r.client}: ${r.status}\n  ${r.command}`).join("\n"), results);
  });

const claudeCmd = program.command("claude").description("the cafe Claude Code plugin: running Claude Code sessions answer questions for their directory's .cafe");
claudeCmd
  .command("install")
  .description("install the cafe plugin into Claude Code (user scope, from a local marketplace in CAFE_HOME)")
  .option("--dry-run", "print what would be written and run")
  .action(async (o) => {
    const plan = (await import("./claude-plugin.ts")).claudePluginPlan(cafeHome(), [process.execPath, join(here, "..", "bin", "cafe.js")]);
    const shown = plan.commands.map((c) => c.join(" "));
    if (o.dryRun) return out([`write ${plan.marketplace} (plugin from ${(await import("./claude-plugin.ts")).pluginSource()}, cafe.json argv ${plan.argv.join(" ")})`, ...shown].join("\n"), { ...plan, dryRun: true });
    (await import("./claude-plugin.ts")).writeClaudePlugin(plan);
    const results: string[] = [`wrote ${plan.marketplace}`];
    let failed = 0;
    for (const cmd of plan.commands) {
      const r = spawnSync(cmd[0]!, cmd.slice(1), { encoding: "utf8" });
      const msg = (r.stderr || r.stdout || "").trim().split("\n").at(-1) ?? "";
      if (r.error) throw new Error(`${cmd[0]} not found; install Claude Code first`);
      const ok = r.status === 0 || /already/i.test(msg);
      if (!ok) failed++;
      results.push(`${ok ? (r.status === 0 ? "ok" : "ok (already)") : `failed: ${msg}`}  ${cmd.join(" ")}`);
    }
    if (failed) {
      // `claude plugin ...` failing means the plugin is NOT registered; a bare exit 0 hid that (#55).
      process.exitCode = 1;
      results.push(
        `${failed} of ${plan.commands.length} claude plugin command(s) failed; the plugin is not registered.`,
        "Check `claude plugin list`; if Claude Code itself is broken, reinstall it, then rerun `cafe claude install`.",
      );
    } else {
      results.push("New Claude Code sessions in a directory with a Barista .cafe now answer cafe questions; in open sessions run /reload-plugins. /cafe-barista off pauses a session.");
    }
    out(results.join("\n"), { ...plan, results, failed });
  });
claudeCmd
  .command("uninstall")
  .description("remove the cafe plugin from Claude Code")
  .action(() => {
    const results: string[] = [];
    for (const cmd of [
      ["claude", "plugin", "uninstall", `${CLAUDE_PLUGIN}@${CLAUDE_MARKETPLACE}`],
      ["claude", "plugin", "marketplace", "remove", CLAUDE_MARKETPLACE],
    ]) {
      const r = spawnSync(cmd[0]!, cmd.slice(1), { encoding: "utf8" });
      results.push(`${r.status === 0 ? "ok" : `failed: ${(r.stderr || r.stdout || String(r.error)).trim().split("\n").at(-1)}`}  ${cmd.join(" ")}`);
    }
    out(results.join("\n"), results);
  });

program
  .command("serve")
  .description("be a Barista by running a command per question (prompt on stdin, answer on stdout)")
  .option("--exec <cmd>", "shell command; use {prompt_file} to get the prompt as a file instead of stdin")
  .option("--preset <name>", `ready-made command: ${Object.keys(PRESETS).join(", ")} (read-only unless --write)`)
  .option("--dir <dir>", "directory whose .cafe gives the identity (and where the command runs)", process.cwd())
  .option("--write", "with --preset: let the agent edit files in --dir (default: read-only)")
  .option("--timeout <ms>", "kill the command after this long (default: no limit)", Number)
  .action(async (o) => {
    if (o.write && !o.preset) throw new Error("--write is for --preset; a custom --exec command defines its own access");
    const cmd = o.exec ?? (o.preset ? presetCommand(o.preset, !!o.write) : undefined);
    if (!cmd) throw new Error(`pass --exec "<cmd>" or --preset ${Object.keys(PRESETS).join("|")}`);
    await ensureDaemon();
    const { stop } = await serve({ exec: cmd, dir: o.dir, daemon: base().replace(/^https?:\/\//, ""), token: process.env.CAFE_TOKEN, timeoutMs: o.timeout });
    const quit = () => {
      stop();
      process.exit(0);
    };
    process.on("SIGINT", quit);
    process.on("SIGTERM", quit);
  });

program
  .command("pi-extension-path")
  .description("print the path of the cafe pi extension (for `pi -e` / `omp -e` or the extensions list)")
  .action(() => out(defaultExtensionPath(), { path: defaultExtensionPath() }));

const extension = program.command("extension").description("install the cafe extension so new pi / omp sessions load it automatically");
extension
  .command("install")
  .description("add the extension to pi's settings and link it with omp")
  .option("--agent <name>", "pi, omp or all", "all")
  .option("--dry-run", "print what would change without writing")
  .option("--force", "reinstall / relink")
  .action((o) => {
    if (!["pi", "omp", "all"].includes(o.agent)) throw new Error("--agent must be pi, omp or all");
    const source = defaultExtensionPath();
    const chosen = (o.agent === "all" ? ["pi", "omp"] : [o.agent]) as ("pi" | "omp")[];
    const results: string[] = [];
    for (const agent of chosen) {
      if (agent === "pi") {
        const r = installPiExtension(homedir(), source, { dryRun: o.dryRun });
        // #313: an old src/index.ts entry is replaced (or dropped when the package form already loads cafe).
        const migrate = r.migratedFrom
          ? r.alreadyInstalled
            ? `${o.dryRun ? "would remove" : "removed"} the old entry ${r.migratedFrom} from ${r.settingsPath} (already installed via ${r.via.join(" and ")})`
            : `${o.dryRun ? "would replace" : "replaced"} the old entry ${r.migratedFrom} with ${resolve(source)} in ${r.settingsPath}`
          : undefined;
        results.push(`pi: ${migrate ?? (r.alreadyInstalled ? `already installed via ${r.via.join(" and ")}` : o.dryRun ? `would add ${resolve(source)} to ${r.settingsPath}` : `added ${resolve(source)} to ${r.settingsPath}`)}`);
      } else {
        const target = extensionPackageDir(source) ?? source;
        const cmd = ompExtensionCommand("install", target, { dryRun: o.dryRun, force: o.force });
        if (o.dryRun) {
          results.push(`omp: would run ${cmd.join(" ")}`);
          continue;
        }
        const r = spawnSync(cmd[0]!, cmd.slice(1), { encoding: "utf8" });
        results.push(`omp: ${r.error ? "omp not found on PATH" : r.status === 0 ? "installed" : `failed: ${summarizeProcessError(r.stderr ?? "", r.stdout ?? "")}`}`);
      }
    }
    out(results.join("\n"), results);
  });
extension
  .command("status")
  .description("show whether pi / omp load the cafe extension")
  .action(async () => {
    const source = defaultExtensionPath();
    const pi = piExtensionState(homedir(), source);
    const omp = ompExtensionState(source);
    const fresh = source ? extensionFreshness(source) : undefined;
    // #222: a terminal running an extension older than this CLI behaves like the old build; show the
    // extension's build time so that is visible rather than guessed from behaviour.
    const built = fresh && !fresh.missing && fresh.mtime ? ` (built ${new Date(fresh.mtime).toLocaleString()})` : fresh?.missing ? " (file missing)" : "";
    // #222: whether a registered member is older than the file, and what to do about it, needs the
    // members' start times — which the stale flag alone (never set here) could not tell.
    let advice: string | undefined;
    if (fresh?.mtime) {
      const agents = await api<AgentRecord[]>("/api/agents").catch(() => [] as AgentRecord[]);
      // #222/#268: the process start only; an older client without it is reported as unknown.
      advice = freshnessAdvice(fresh, agents.filter(loadsExtension).map((a) => ({ mode: a.mode, startedAt: a.processStartedAt ?? undefined })));
    }
    const lines = [
      // #314: pi loads cafe from extensions[] and/or packages[]; say which. #313: an old entry is named.
      `pi:  ${describePiInstall(pi)} (${pi.settingsPath})`,
      `omp: ${omp.available ? (omp.installed ? "installed" : "not installed") : `unavailable (${omp.detail})`}`,
      ...(omp.available ? [] : ["     next: run `omp --version`; reinstall @oh-my-pi/pi-coding-agent"]),
      ...(source ? [`extension: ${source}${built}`] : []),
      ...(advice ? [`     ${advice}`] : []),
    ];
    out(lines.join("\n"), { source, fresh, pi, omp });
  });
extension
  .command("uninstall")
  .description("remove the extension from pi's settings and unlink it from omp")
  .option("--agent <name>", "pi, omp or all", "all")
  .action((o) => {
    if (!["pi", "omp", "all"].includes(o.agent)) throw new Error("--agent must be pi, omp or all");
    const source = defaultExtensionPath();
    const chosen = (o.agent === "all" ? ["pi", "omp"] : [o.agent]) as ("pi" | "omp")[];
    const results: string[] = [];
    for (const agent of chosen) {
      if (agent === "pi") {
        const r = removePiExtension(homedir(), source);
        // #314: both lists pi loads from; naming them shows the uninstall was complete.
        const from = [...(r.removed.extensions ? ["extensions"] : []), ...(r.removed.packages ? ["packages"] : [])].join(" and ");
        results.push(`pi: ${r.changed ? `removed from ${from} in ${r.settingsPath}` : "not installed"}`);
      } else {
        const target = extensionPackageDir(source) ?? source;
        const cmd = ompExtensionCommand("uninstall", target, {});
        const r = spawnSync(cmd[0]!, cmd.slice(1), { encoding: "utf8" });
        results.push(`omp: ${r.error ? "omp not found on PATH" : r.status === 0 ? "uninstalled" : `failed: ${(r.stderr || r.stdout).trim().split("\n").at(-1)}`}`);
      }
    }
    out(results.join("\n"), results);
  });

const commandsCmd = program.command("commands").description("slash-command entry points for pi / omp / Claude Code / Codex");
commandsCmd
  .command("status")
  .description("show each host's /cafe or $cafe entry point and whether it is installed")
  .action(async () => {
    const rows = commandsStatus({ userHome: homedir(), claudePlugin: (await import("./claude-plugin.ts")).claudePluginState() });
    out(rows.map((r) => `${r.agent.padEnd(7)} ${r.entry.padEnd(10)} ${r.status.padEnd(11)} ${r.detail}`).join("\n"), rows);
  });

commandsCmd
  .command("install")
  .description("install the /cafe command for Claude Code (agents/ask/status/thread, same as pi/omp; replaces the old /cafe-ask)")
  .requiredOption("--agent <agent>", "pi | omp | claude | codex")
  .option("--dry-run", "print what would change")
  .option("--force", "replace a command file cafe does not own")
  .action((o) => {
    if (o.agent !== "claude") {
      const hint = o.agent === "codex" ? "Codex uses the `$cafe` skill: run `cafe skill install`." : `${o.agent} gets /cafe from the cafe extension: run \`cafe extension install --agent ${o.agent}\`.`;
      out(hint, { agent: o.agent, manual: true });
      return;
    }
    const r = installClaudeCommand(homedir(), { dryRun: o.dryRun, force: o.force });
    const action = r.dryRun ? "would write" : "wrote";
    const replaced = r.replaced ? `\nreplaced:\n${r.replaced}` : "";
    out(`${action} ${r.path}${r.dryRun ? " (dry run)" : ""}${replaced}`, r);
  });

commandsCmd
  .command("uninstall")
  .description("remove the /cafe command file (never a person's own command)")
  .requiredOption("--agent <agent>", "pi | omp | claude | codex")
  .action((o) => {
    if (o.agent !== "claude") {
      out(`${o.agent} has no cafe-managed command file; ${o.agent === "codex" ? "$cafe comes from the skill" : "/cafe comes from the extension"}.`, { agent: o.agent, removed: false });
      return;
    }
    const r = uninstallClaudeCommand(homedir());
    out(r.removed ? `removed ${r.path}` : `${r.path} was not installed`, r);
  });

const artifacts = program
  .command("artifacts")
  .description("report and collect attachment blobs no Thread points at (#186)");
artifacts
  .command("report")
  .description("list orphan attachment files (read-only)")
  .action(async () => {
    await ensureDaemon();
    const r = await api<{ dir: string; files: string[]; bytes: number }>("/api/artifacts/orphans");
    out(r.files.length ? `${r.files.length} orphan file(s), ${r.bytes} bytes under ${r.dir}\n${r.files.join("\n")}` : `no orphan attachment files under ${r.dir}`, r);
  });
artifacts
  .command("gc")
  .description("delete orphan attachment files an explicit person asked to reclaim")
  .option("--yes", "actually delete (without it, only reports)")
  .action(async (o) => {
    await ensureDaemon();
    if (!o.yes) {
      const r = await api<{ dir: string; files: string[]; bytes: number }>("/api/artifacts/orphans");
      out(r.files.length ? `${r.files.length} orphan file(s), ${r.bytes} bytes would be removed; re-run with --yes` : "no orphan attachment files to remove", r);
      return;
    }
    const r = await api<{ removed: number; bytes: number }>("/api/artifacts/orphans", { method: "DELETE" });
    out(`removed ${r.removed} orphan file(s), ${r.bytes} bytes`, r);
  });

program
  .command("doctor")
  .description("check daemon, identity, extension, skill and root; print the next command")
  .action(async () => {
    const res = await (await import("./doctor.ts")).runDoctor({ base: base(), home: cafeHome(), cwd: process.cwd(), token: process.env.CAFE_TOKEN ?? loadConfig().token });
    const lines = res.checks.map((c) => `${c.level.padEnd(4)} ${c.name.padEnd(9)} ${c.detail}${c.next ? `\n     next: ${c.next}` : ""}`);
    lines.push((await import("./doctor.ts")).doctorSummary(res.checks));
    out(lines.join("\n"), { ok: res.ok, checks: res.checks });
    if (!res.ok) process.exitCode = 1;
  });

function lstatSafe(p: string) {
  try {
    return lstatSync(p);
  } catch {
    return undefined;
  }
}

program
  .command("skill")
  .description("manage the cafe skill for Claude Code / Codex / pi")
  .command("install")
  .description("symlink it into ~/.claude/skills/cafe and ~/.agents/skills/cafe")
  .option("--dry-run", "print what would change")
  .option("--force", "replace an existing link or directory cafe did not create")
  .action((o) => {
    // Published package: dist/cli.js with ../skills/cafe; repo: packages/cli/src → ../../../skills/cafe.
    const src = [resolve(here, "../skills/cafe"), resolve(here, "../../../skills/cafe")].find((d) => existsSync(join(d, "SKILL.md")))!;
    const targets = [join(homedir(), ".claude/skills/cafe"), join(homedir(), ".agents/skills/cafe")];
    const done: string[] = [];
    for (const t of targets) {
      const existing = lstatSafe(t);
      if (existing) {
        const isLink = existing.isSymbolicLink();
        const target = isLink ? readlinkSync(t) : undefined;
        if (target === src) {
          done.push(`${t} (already linked)`);
          continue;
        }
        // A stale link to another checkout (repo moved) is safe to repoint.
        if (isLink && !o.force) {
          if (o.dryRun) {
            done.push(`${t} -> ${src} (would repoint from ${target})`);
          } else {
            rmSync(t, { force: true });
            symlinkSync(src, t);
            done.push(`${t} -> ${src} (repointed from ${target})`);
          }
          continue;
        }
        if (o.force && !o.dryRun) {
          rmSync(t, { recursive: true, force: true });
          symlinkSync(src, t);
          done.push(`${t} -> ${src} (replaced; was ${target ?? "a directory"})`);
          continue;
        }
        done.push(`${t} (exists${isLink ? ` -> ${target}` : ""}, skipped — rerun with --force to replace)`);
        continue;
      }
      if (!o.dryRun) {
        mkdirSync(dirname(t), { recursive: true });
        symlinkSync(src, t);
      }
      done.push(o.dryRun ? `${t} -> ${src} (dry run)` : `${t} -> ${src}`);
    }
    out(done.join("\n"), { targets: done, dryRun: !!o.dryRun });
  });

// Out-of-process Customer connectors live in their own namespace, separate from
// the pi/omp Barista extensions (`cafe extension`).
addConnectorCommands(program, out, base);

// --json is read from argv here because an error can happen before any action's preAction hook
// sets JSON_OUT (a misspelt command never reaches one).
const WANTS_JSON = process.argv.slice(2).includes("--json");

/** Under --json every failure is one JSON object on stdout (#87); otherwise text on stderr. */
function fail(error: string, message: string, extra: { suggestions?: string[]; hint?: string } = {}): never {
  if (WANTS_JSON) {
    console.log(JSON.stringify({ error, message, ...(extra.suggestions ? { suggestions: extra.suggestions } : {}) }));
  } else {
    console.error(`cafe: ${message}${extra.hint ? `\n${extra.hint}` : ""}`);
  }
  process.exit(1);
}

// Commander falls back to the top-level help (exit 0) for `cafe <typo> --help`.
// Check the first positional ourselves so a misspelt command always fails.
const commandNames = new Set(program.commands.flatMap((c) => [c.name(), ...c.aliases()]));
for (const arg of process.argv.slice(2)) {
  if (["--json", "-V", "--version", "-h", "--help"].includes(arg) || arg.startsWith("-")) continue;
  if (arg !== "help" && !commandNames.has(arg)) {
    const suggestions = similar(arg, program.commands.map((c) => c.name()));
    fail("unknown_command", `unknown command '${arg}'`, {
      suggestions,
      hint: `${suggestions.length ? `  did you mean: ${suggestions.map((n) => `cafe ${n}`).join(", ")}\n` : ""}next: cafe --help`,
    });
  }
  break;
}

// Commander's own parse errors (a misspelt subcommand, a missing argument) become JSON under
// --json instead of plain text. Text mode keeps Commander's wording, including "Did you mean".
if (WANTS_JSON) {
  const quiet = (c: Command): void => {
    c.exitOverride();
    c.configureOutput({ writeErr: () => {}, outputError: () => {} });
    c.commands.forEach(quiet);
  };
  quiet(program);
}

// Accept the documented `thread show <id>` spelling alongside `thread <id>`.
const argv = process.argv.slice(2);
const commandIndex = argv.findIndex((arg) => !arg.startsWith("-"));
if (argv[commandIndex] === "thread" && argv[commandIndex + 1] === "show") argv.splice(commandIndex + 1, 1);
program.parseAsync(argv, { from: "user" }).catch((err) => {
  if (err instanceof CommanderError) {
    if (err.exitCode === 0) process.exit(0); // --help / --version under exitOverride
    const raw = err.message.replace(/^error: /, "");
    const message = raw.split("\n")[0];
    const suggestions = [...raw.matchAll(/Did you mean (?:one of )?([^?]+)\?/g)].flatMap((m) => m[1].split(",").map((x) => x.trim()));
    fail(err.code === "commander.unknownCommand" ? "unknown_command" : err.code.replace(/^commander\./, ""), message, suggestions.length ? { suggestions } : {});
  }
  fail("failed", (err as Error).message);
});
