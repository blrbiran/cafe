import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { stopRequested } from "../../daemon/src/daemon-stop.ts";
import { join } from "node:path";
import { compareVersions, preferRelease } from "@cafe/protocol/version";
import type { FollowOutcome } from "../../daemon/src/release/follow.ts";
import type { UpdateHealth } from "../../daemon/src/release/health.ts";
import { rollbackTarget } from "../../daemon/src/release/commands.ts";
import { acquireDaemonLease } from "../../daemon/src/release/maintenance-lock.ts";
import { describeInstall, describeRelease } from "../../daemon/src/release/stage.ts";
import { currentTarget, diskSchema, logEntry, readUpdateState, releasesDir, restorableBackup, restoreDatabase, updateState, type UpdateLogEntry } from "../../daemon/src/release/state.ts";
import { promote } from "../../daemon/src/release/trial.ts";
import { processAlive } from "@cafe/protocol/local-daemon";
import { installVersion } from "./launch.ts";
import { api, ensureDaemon, localOperatorKey, ownDaemonRunning } from "./context.ts";
import { CliError } from "./errors.ts";
import { holdLine, hubCheckFailure, updateProgressLine } from "./update-line.ts";

/**
 * Controlled update / rollback (#27). Round 172 (A2): the daemon updates itself in place (spec
 * 2026-12-21-cafe-in-place-handover-design.md); these commands ask it and wait for the outcome. The one
 * offline path is a rollback while no daemon runs (the repair path for one that cannot start).
 */

type Health = { version?: string; protocolVersion?: number; pid?: number; isRoot?: boolean; rootExpected?: boolean; draining?: boolean; update?: UpdateHealth };

/** What an update ended as, read from update.json (the log entry or hold it wrote) and /api/health. */
export interface UpdateOutcome {
  ok: boolean;
  action: "follow" | "apply" | "rollback";
  from?: string;
  to: string;
  error?: string;
  warning?: string;
  /** What a person has to do to finish it. */
  next?: string;
  /** Still running after the wait (a person can check later with cafe update status). */
  pending?: boolean;
}

export async function updateStatus(home: string): Promise<ReturnType<typeof readUpdateState> & { currentTarget?: string; running?: { version?: string; pid?: number; draining: boolean }; update?: UpdateHealth; runningUnconfirmed?: string }> {
  const state = { ...readUpdateState(home), currentTarget: currentTarget(home) };
  if (!(await ownDaemonRunning())) return { ...state, running: undefined, runningUnconfirmed: "the daemon is not running" };
  const h = await api<Health>("/api/health").catch(() => undefined);
  if (!h) return { ...state, running: undefined, runningUnconfirmed: "no valid Health response" };
  return { ...state, running: { version: h.version, pid: h.pid, draining: !!h.draining }, update: h.update, runningUnconfirmed: undefined };
}

type HubRelation = "current" | "follow" | "held" | "updating" | "local_preferred" | "older_hub_protocol" | "protocol_mismatch";

type UpdateCheck = {
  running?: string;
  latest?: string;
} & (
  | { source: "npm"; upToDate: boolean }
  | { source: "hub"; upToDate: boolean | null; hub?: string; protocolVersion?: number; update?: UpdateHealth; hubRelation?: HubRelation }
);

export async function checkUpdate(configuredUsesHub: boolean): Promise<UpdateCheck> {
  const h = (await ownDaemonRunning()) ? await api<Health>("/api/health", {}, { probe: true }).catch(() => undefined) : undefined;
  let latest: string | undefined;
  try {
    latest = execFileSync("npm", ["view", "@blrbiran/cafe", "version"], { encoding: "utf8", timeout: 15_000, stdio: ["ignore", "pipe", "pipe"] }).trim() || undefined;
  } catch {
    latest = undefined;
  }
  const running = h?.version;
  const update = h?.update;
  const hub = update?.hub;
  // A live daemon knows if it uses a hub (including a previously discovered one). Use config when it cannot say.
  const usesHub = !h?.isRoot && (h?.rootExpected ?? (hub !== undefined || configuredUsesHub));
  if (!usesHub) return { source: "npm", running, latest, upToDate: !!latest && !!running && compareVersions(running, latest) >= 0 };

  const protocolVersion = h?.protocolVersion;
  const hubUnconfirmed = !!(update?.lastError || update?.blocked);
  let hubRelation: HubRelation | undefined;
  if (hub && running && protocolVersion !== undefined) {
    const own = { version: running, protocol: protocolVersion };
    const target = { version: hub.version, protocol: hub.protocolVersion };
    const shouldFollow = preferRelease(target, own, { builds: true });
    if (update?.updating?.to === target.version) hubRelation = "updating";
    // A known failed attempt still explains what to do, even when the hub cannot be confirmed now.
    else if (update?.hold?.version === target.version && (shouldFollow || hubUnconfirmed)) hubRelation = "held";
    else if (!hubUnconfirmed) {
      if (shouldFollow) hubRelation = "follow";
      else if (target.protocol < own.protocol) hubRelation = "older_hub_protocol";
      else if (target.protocol !== own.protocol) hubRelation = "protocol_mismatch";
      else hubRelation = target.version === own.version ? "current" : "local_preferred";
    }
  }
  return { source: "hub", running, latest, hub: hub?.version, protocolVersion, update, hubRelation, upToDate: hubRelation && !hubUnconfirmed ? hubRelation === "current" : null };
}

/** Text and JSON use the same reference and comparison. npm is never the child's reference. */
export function describeUpdateCheck(c: UpdateCheck, opts: { checkout?: boolean } = {}): string {
  if (c.source === "hub") {
    const u = c.update;
    const lastKnown = c.hub && (u?.lastError || u?.blocked);
    const lines = [`running: ${c.running ?? "not running"}`, `hub:     ${c.hub ? `${c.hub}${lastKnown ? " (last known)" : ""}` : "(unknown)"}`, `npm:     ${c.latest ?? "(unreachable)"}`];
    if (u?.lastError && !(c.hubRelation === "held" && u.hold?.error === u.lastError.error)) lines.push(hubCheckFailure(u.lastError));
    if (u?.blocked) lines.push(`cannot follow the hub automatically: ${u.blocked.replace(/\n/g, "; ")}`);
    const hubProtocol = u?.hub?.protocolVersion;
    if (c.hubRelation === "current") lines.push("runs its hub's release");
    else if (c.hubRelation === "held" && u?.hold) lines.push(holdLine(u.hold));
    else if (c.hubRelation === "updating") lines.push(updateProgressLine(u?.updating) ?? "update in progress (cafe update status)");
    else if (c.hubRelation === "follow") {
      lines.push(c.protocolVersion === hubProtocol
        ? `will follow the hub to ${c.hub} by itself once no agent here is working (cafe update follow does it now)`
        : `will follow the hub to ${c.hub} (protocol ${hubProtocol}) by itself`);
    } else if (c.hubRelation === "local_preferred") {
      lines.push("runs a release newer than its hub's; upgrade the hub (this machine does not downgrade)");
    } else if (c.hubRelation === "older_hub_protocol" || c.hubRelation === "protocol_mismatch") {
      const next = c.hubRelation === "older_hub_protocol"
        ? "upgrade the hub (this machine does not downgrade)" : "install the build that speaks the hub's protocol";
      lines.push(`this machine speaks protocol ${c.protocolVersion}, but the hub speaks protocol ${hubProtocol}; ${next}`);
    } else if (!u?.blocked) {
      lines.push(!c.hub
        ? `could not confirm the hub's release; ${c.running ? "check the connection (cafe doctor) or upgrade the hub" : "start the daemon (cafe daemon start) to check it"}`
        : lastKnown ? "check the hub connection or upgrade the hub before comparing releases (cafe doctor)"
          : "cannot compare releases without both running versions and protocols (cafe daemon status)");
    }
    if (c.hubRelation && c.hubRelation !== "updating" && !lastKnown && c.latest && c.hub && compareVersions(c.latest, c.hub) > 0) {
      lines.push(`${c.latest} is on npm: upgrade the hub first to use it on this network`);
    }
    return lines.join("\n");
  }
  const lines = [`running: ${c.running ?? "not running"}`, `latest:  ${c.latest ?? "(npm unreachable)"}`];
  if (!c.running || !c.latest) return lines.join("\n");
  if (c.upToDate) lines.push(compareVersions(c.running, c.latest) > 0 ? `this machine runs a release newer than the latest on npm (${c.latest})` : "up to date");
  else if (opts.checkout) lines.push(`${c.latest} is on npm; this cafe runs from a Git checkout: git pull && npm ci there, then run any cafe command (it restarts the daemon on the new build)`);
  else lines.push(`a newer release is on npm: npm install -g @blrbiran/cafe@${c.latest}, then run any cafe command (it restarts the daemon on the new release)`);
  return lines.join("\n");
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Wait for the handover to `to` that began at `since` to end: the new release answering with no update
 * in progress, or update.json recording the failure (a log entry, a hold). The daemon is briefly gone
 * while it replaces itself; that is not a failure.
 */
export async function waitForUpdate(home: string, action: UpdateOutcome["action"], from: string | undefined, to: string, since: number, timeoutMs = 240_000): Promise<UpdateOutcome> {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    const state = readUpdateState(home);
    const entry: UpdateLogEntry | undefined = state.log.findLast((e) => e.at >= since && e.to === to);
    if (!state.trial && entry) {
      if (entry.action === action && entry.ok) return { ok: true, action, from, to };
      if (!entry.ok) return { ok: false, action, from, to, error: entry.error ?? "the update did not finish" };
    }
    if (!state.trial && state.hold?.version === to && state.hold.at >= since) return { ok: false, action, from, to, error: state.hold.error ?? "the update did not finish" };
    // The trial's process is gone and nothing restarted it (no service job): start the daemon, whose
    // start settles the record (code review I6), then read the outcome on the next turn.
    if (state.trial?.phase === "stopped" || stopRequested(home)) return { ok: false, action, from, to, error: "the daemon was stopped; run cafe daemon start to resume it" };
    if (state.trial && !processAlive(state.trial.pid)) await ensureDaemon().catch(() => {});
    const h = await api<Health>("/api/health", {}, { probe: true }).catch(() => undefined);
    if (h && !h.update?.updating && !state.trial && entry === undefined && h.version !== to && h.update?.lastError && h.update.lastError.at >= since) {
      return { ok: false, action, from, to, error: h.update.lastError.error };
    }
    await sleep(500);
  }
  return { ok: false, action, from, to, pending: true, error: "the update is still running; check it with cafe update status" };
}

/** Ask this Home's daemon to update itself (`follow`, `apply`, `rollback`), then wait for the outcome. */
export async function requestUpdate(home: string, action: UpdateOutcome["action"], body: Record<string, unknown> = {}): Promise<UpdateOutcome | (FollowOutcome & { kind: "current" | "newer_here" | "held" })> {
  await ensureDaemon({ explicit: true });
  const before = await api<Health>("/api/health");
  const since = Date.now();
  const r = await api<{ to?: string; warning?: string; kind?: string }>(`/api/update/${action}`, {
    method: "POST", headers: { "x-cafe-operator-key": localOperatorKey() }, body: JSON.stringify(body), redirect: "error",
  });
  if (action === "follow" && r.kind !== "started") return r as FollowOutcome & { kind: "current" | "newer_here" | "held" };
  const to = r.to!;
  // The daemon gives open work up to 30 s before it switches; say so instead of going quiet (walkthrough P2-6).
  process.stderr.write(`cafe: updating this machine to cafe ${to}; open work gets up to 30 s to finish first\n`);
  const outcome = await waitForUpdate(home, action, before.version, to, since);
  return r.warning ? { ...outcome, warning: r.warning } : outcome;
}

/**
 * `cafe update rollback` with no daemon running: the repair path for a release that cannot start
 * (spec §3.7). Holds the writer lease, checks that the previous release opens this database (with
 * `restore`, puts back the copy taken before the current release, losing what was written since),
 * switches, then starts the daemon on that release (walkthrough P1: never on the CLI's own files, which
 * are the release just left). The release before the first update is this machine's installed cafe.
 */
export async function rollbackOffline(home: string, opts: { restore?: boolean; installBin: string }): Promise<UpdateOutcome> {
  if (await ownDaemonRunning()) throw new CliError("daemon_running", "the daemon is running: cafe update rollback (without --restore) rolls back through it\nnext: cafe daemon stop first to restore the database copy");
  const { bin, ...outcome } = await switchBack(home, opts);
  if (!bin) return outcome;
  const r = spawnSync(process.execPath, [bin, "daemon", "start"], { env: process.env, encoding: "utf8", timeout: 120_000 });
  const started = r.status === 0;
  return { ok: true, action: "rollback", from: outcome.from, to: outcome.to, ...(started ? {} : { warning: `the daemon did not start: ${`${r.stdout ?? ""}${r.stderr ?? ""}`.trim().split("\n").at(-1)}; next: cafe daemon start` }) };
}

/**
 * The switch of an offline rollback (no daemon runs; the writer lease proves it). To the previous
 * managed release, or, after the first update, back to the installed cafe (`installBin`): `current` is
 * removed, so the launcher runs the install. Returns the `bin/cafe.js` to start; none when npm replaced
 * the earlier release: only its database can be put back, and `next` says how to install it again.
 */
export async function switchBack(home: string, opts: { restore?: boolean; installBin?: string } = {}): Promise<UpdateOutcome & { bin?: string }> {
  const state = readUpdateState(home);
  const installed = opts.installBin && installVersion(opts.installBin);
  // The launcher's rule: a newer install runs instead of `current`, unless a person rolled back to that.
  const pinned = state.pinned?.to === state.current && state.pinned?.install === installed;
  const onInstall = !!installed && (!state.current || (!pinned && compareVersions(installed, state.current) > 0));
  const from = onInstall ? installed : state.current ?? state.lastGood ?? "?";
  const managed = rollbackTarget(state, from);
  const dir = managed && join(releasesDir(home), managed);
  const toManaged = !!dir && existsSync(dir);
  if (!toManaged && onInstall) return restoreReplaced(home, from, !!opts.restore);
  if (!toManaged && !(state.current && opts.installBin)) throw new CliError("no_rollback", "there is no earlier release on this machine to roll back to");
  const target = toManaged ? await describeRelease(dir!, home) : await describeInstall(opts.installBin!, home);
  const to = toManaged ? managed! : target.version;
  const releaseLease = acquireDaemonLease(home);
  try {
    const schema = diskSchema(join(home, "cafe.db"));
    if (schema !== undefined && schema > target.schema) {
      const usable = restorableBackup(home, from, target.schema);
      if (!opts.restore || !usable) {
        throw new CliError("schema_too_new", `this database is at schema ${schema} and cafe ${to} opens at most ${target.schema}` +
          (usable ? `\nnext: cafe update rollback --restore puts back the copy taken before ${from} (${usable.dir}); what was written since is lost` : "\nno compatible copy from before the update was found; keep this release and recover forward"));
      }
      restoreDatabase(home, usable.dir);
    }
    if (toManaged) {
      promote(home, { to, from, fromBin: "", fromSchema: target.schema, pid: process.pid, reason: "rollback", phase: "running", at: Date.now(), options: [] });
    } else {
      leaveManaged(home, from, to);
    }
  } finally {
    releaseLease();
  }
  return { ok: true, action: "rollback", from, to, bin: toManaged ? join(home, "current", "bin", "cafe.js") : opts.installBin! };
}

/** No managed release runs from here on: the installed cafe does, and `from` is not followed again by itself. */
function leaveManaged(home: string, from: string, to: string): void {
  rmSync(join(home, "current"), { force: true });
  updateState(home, (s) => ({
    ...s, current: undefined, lastGood: undefined, previousGood: undefined, followed: undefined,
    hold: { version: from, reason: "rolled_back", at: Date.now() },
    log: logEntry(s, { at: Date.now(), action: "rollback", ok: true, from, to }),
  }));
}

/** `npm install -g` replaced the earlier release in place: put its database back; a person installs it again. */
function restoreReplaced(home: string, from: string, restore: boolean): UpdateOutcome {
  const releaseLease = acquireDaemonLease(home);
  try {
    const schema = diskSchema(join(home, "cafe.db"));
    const copy = schema === undefined ? undefined : restorableBackup(home, from, schema - 1);
    const to = copy?.from ?? "<the earlier version>";
    const install = `npm install -g @blrbiran/cafe@${to}, then cafe daemon start`;
    if (!copy) throw new CliError("no_rollback", `there is no earlier release on this machine to roll back to, and cafe ${from} did not change the database\nnext: ${install}`);
    if (!restore) throw new CliError("no_rollback", `npm replaced the release before ${from}, which cannot open the database as it is now\nnext: cafe update rollback --restore puts back the copy taken before ${from} (${copy.dir}); what was written since is lost`);
    restoreDatabase(home, copy.dir);
    leaveManaged(home, from, to);
    return { ok: true, action: "rollback", from, to, next: install };
  } finally {
    releaseLease();
  }
}
