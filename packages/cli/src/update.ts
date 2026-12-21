import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { compareVersions } from "@cafe/protocol/version";
import type { FollowOutcome } from "../../daemon/src/release/follow.ts";
import type { UpdateHealth } from "../../daemon/src/release/health.ts";
import { rollbackTarget } from "../../daemon/src/release/commands.ts";
import { acquireDaemonLease } from "../../daemon/src/release/maintenance-lock.ts";
import { describeInstall, describeRelease } from "../../daemon/src/release/stage.ts";
import { currentTarget, diskSchema, logEntry, preUpdateBackup, readUpdateState, releasesDir, restoreDatabase, updateState, type UpdateLogEntry } from "../../daemon/src/release/state.ts";
import { promote } from "../../daemon/src/release/trial.ts";
import { processAlive } from "@cafe/protocol/local-daemon";
import { api, ensureDaemon, localOperatorKey, ownDaemonRunning } from "./context.ts";
import { CliError } from "./errors.ts";

/**
 * Controlled update / rollback (#27). Round 172 (A2): the daemon updates itself in place (spec
 * 2026-12-21-cafe-in-place-handover-design.md); these commands ask it and wait for the outcome. The one
 * offline path is a rollback while no daemon runs (the repair path for one that cannot start).
 */

type Health = { version?: string; pid?: number; draining?: boolean; update?: UpdateHealth };

/** What an update ended as, read from update.json (the log entry or hold it wrote) and /api/health. */
export interface UpdateOutcome {
  ok: boolean;
  action: "follow" | "apply" | "rollback";
  from?: string;
  to: string;
  error?: string;
  warning?: string;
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

export async function checkUpdate() {
  const h = (await ownDaemonRunning()) ? await api<Health>("/api/health").catch(() => undefined) : undefined;
  let latest: string | undefined;
  try {
    latest = execFileSync("npm", ["view", "@blrbiran/cafe", "version"], { encoding: "utf8", timeout: 15_000, stdio: ["ignore", "pipe", "pipe"] }).trim();
  } catch {
    latest = undefined;
  }
  const hub = (h as { update?: { hub?: { version?: string } } } | undefined)?.update?.hub?.version;
  return { running: h?.version, latest, ...(hub ? { hub } : {}), upToDate: !!latest && !!h?.version && compareVersions(h.version, latest) >= 0 };
}

/**
 * The text of `cafe update check` (Round 171, walkthrough P1-1). Never offers an older release, and
 * never `cafe update apply`: almost every release changes the protocol, which `apply` cannot cross.
 * A machine that uses a hub runs the hub's release, so its step is upgrading the hub.
 */
export function describeUpdateCheck(c: { running?: string; latest?: string; hub?: string }, opts: { usesHub: boolean; checkout?: boolean }): string {
  // Walkthrough P3-9 (Round 173): on a child the release that matters is the hub's.
  if (opts.usesHub && c.running && c.hub) {
    const lines = [`running: ${c.running}`, `hub:     ${c.hub}`, `npm:     ${c.latest ?? "(unreachable)"}`];
    const vsHub = compareVersions(c.running, c.hub);
    if (vsHub === 0) lines.push("runs its hub's release");
    else if (vsHub < 0) lines.push(`will follow the hub to ${c.hub} by itself once no agent here is working (cafe update follow does it now)`);
    else lines.push(`runs a release newer than its hub's (cafe update status says why); cafe update follow returns to the hub's release`);
    if (c.latest && compareVersions(c.latest, c.hub) > 0) lines.push(`${c.latest} is on npm: upgrade the hub, and this machine follows it by itself`);
    return lines.join("\n");
  }
  const lines = [`running: ${c.running ?? "not running"}`, `latest:  ${c.latest ?? "(npm unreachable)"}`];
  if (!c.running || !c.latest) return lines.join("\n");
  const order = compareVersions(c.running, c.latest);
  if (order > 0) lines.push(`this machine runs a release newer than the latest on npm (${c.latest})`);
  else if (order === 0) lines.push("up to date");
  else if (opts.usesHub) lines.push(`${c.latest} is on npm; this machine runs its hub's release: upgrade the hub, and this machine follows it by itself`);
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
    if (state.trial && !processAlive(state.trial.pid)) await ensureDaemon({ explicit: true }).catch(() => {});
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
  const outcome = await switchBack(home, opts);
  const r = spawnSync(process.execPath, [outcome.bin, "daemon", "start"], { env: process.env, encoding: "utf8", timeout: 120_000 });
  const started = r.status === 0;
  return { ok: true, action: "rollback", from: outcome.from, to: outcome.to, ...(started ? {} : { warning: `the daemon did not start: ${`${r.stdout ?? ""}${r.stderr ?? ""}`.trim().split("\n").at(-1)}; next: cafe daemon start` }) };
}

/**
 * The switch of an offline rollback (no daemon runs; the writer lease proves it). To the previous
 * managed release, or, after the first update, back to the installed cafe (`installBin`): `current` is
 * removed, so the launcher runs the install. Returns the `bin/cafe.js` to start.
 */
export async function switchBack(home: string, opts: { restore?: boolean; installBin?: string } = {}): Promise<UpdateOutcome & { bin: string }> {
  const state = readUpdateState(home);
  const managed = rollbackTarget(state);
  const dir = managed && join(releasesDir(home), managed);
  const toManaged = !!dir && existsSync(dir);
  if (!toManaged && !(state.current && opts.installBin)) throw new CliError("no_rollback", "there is no earlier release on this machine to roll back to");
  const target = toManaged ? await describeRelease(dir!, home) : await describeInstall(opts.installBin!, home);
  const to = toManaged ? managed! : target.version;
  const from = state.current ?? state.lastGood ?? "?";
  const releaseLease = acquireDaemonLease(home);
  try {
    const schema = diskSchema(join(home, "cafe.db"));
    if (schema !== undefined && schema > target.schema) {
      const backup = state.current ? preUpdateBackup(home, state.current) : undefined;
      const usable = backup && existsSync(join(backup, "cafe.db")) && (diskSchema(join(backup, "cafe.db")) ?? Infinity) <= target.schema ? backup : undefined;
      if (!opts.restore || !usable) {
        throw new CliError("schema_too_new", `this database is at schema ${schema} and cafe ${to} opens at most ${target.schema}` +
          (usable ? `\nnext: cafe update rollback --restore puts back the copy taken before ${from} (${usable}); what was written since is lost` : "\nno compatible copy from before the update was found; keep this release and recover forward"));
      }
      restoreDatabase(home, usable);
    }
    if (toManaged) {
      promote(home, { to, from, fromBin: "", fromSchema: target.schema, pid: process.pid, reason: "rollback", phase: "running", at: Date.now(), options: [] });
    } else {
      rmSync(join(home, "current"), { force: true });
      updateState(home, (s) => ({
        ...s, current: undefined, lastGood: undefined, previousGood: undefined, followed: undefined,
        hold: { version: from, reason: "rolled_back", at: Date.now() },
        log: logEntry(s, { at: Date.now(), action: "rollback", ok: true, from, to }),
      }));
    }
  } finally {
    releaseLease();
  }
  return { ok: true, action: "rollback", from, to, bin: toManaged ? join(home, "current", "bin", "cafe.js") : opts.installBin! };
}
