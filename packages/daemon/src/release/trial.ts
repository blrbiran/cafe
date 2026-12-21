import { existsSync } from "node:fs";
import { join } from "node:path";
import { collectReleases } from "./stage.ts";
import { diskSchema, logEntry, readUpdateState, restoreDatabase, switchCurrent, updateState, type Trial, type UpdateState } from "./state.ts";

/**
 * Round 172 (#27 A2, spec §3.4): what `daemon run` does with a handover record, decided before the
 * store opens. Pure, so every branch is tested without processes.
 * - `trial`: this process is the trial (its PID, its version).
 * - `recover`: another start found a trial that is not its own live one (the trial died, lost the race,
 *   or a person stopped it); it holds the writer lease and settles the record.
 * - `none`: no handover.
 */
export type TrialDecision = { kind: "trial"; trial: Trial } | { kind: "recover"; trial: Trial } | { kind: "none" };

export function decideTrial(state: UpdateState, pid: number, version: string): TrialDecision {
  const trial = state.trial;
  if (!trial) return { kind: "none" };
  if (trial.pid === pid && trial.to === version) return { kind: "trial", trial };
  return { kind: "recover", trial };
}

/** A recovery's outcome: go on starting, or `execve` this release instead (it alone opens the database). */
export type Recovery = { kind: "start"; note?: string } | { kind: "forward"; to: string; note: string };

/**
 * Settle a trial that is not this process's live one. `ceiling`: the highest schema the release that
 * will run next opens (this release when it recovers at start; `trial.fromSchema` when the trial itself
 * failed and falls back). The caller holds the writer lease and the database is closed.
 *
 * - `stopped`, or `handover` while its process is still alive (it lost the race for the lease and is
 *   leaving): cleared, nothing recorded as failed.
 * - `handover` with its process gone: it died before it could take the lease (a release that cannot
 *   even load): held like a failure; nothing to restore, it never opened the database.
 * - `running`: failed before any Host link: restore its backup when the next release cannot open the
 *   migrated database (only the trial's own local writes are lost); hold the release.
 * - `networked`: peers may hold its events, so never restored. Next release can open it: hold, go on.
 *   Cannot: recover forward (the trial's release is the only one that opens it), promoted with a hold.
 */
export function recoverTrial(home: string, trial: Trial, ceiling: number, error = "the update did not finish starting", alive: (pid: number) => boolean = () => false): Recovery {
  const diedLoading = trial.phase === "handover" && trial.pid !== process.pid && !alive(trial.pid);
  const failed = trial.phase === "running" || trial.phase === "networked" || diedLoading;
  const schema = diskSchema(join(home, "cafe.db"));
  const tooNew = schema !== undefined && schema > ceiling;
  if (failed && tooNew && trial.phase === "networked" && existsSync(join(home, "releases", trial.to))) {
    const note = `the update to ${trial.to} failed its start check after it joined the network and was kept, because the previous release cannot open the migrated database (schema ${schema}); cafe update rollback --restore goes back to the copy from before it, losing what was written since`;
    promote(home, trial, { hold: note });
    return { kind: "forward", to: trial.to, note };
  }
  let restored = false;
  if (failed && tooNew && trial.backup && existsSync(trial.backup)) {
    restoreDatabase(home, trial.backup);
    restored = true;
  }
  updateState(home, (s) => ({
    ...s,
    trial: undefined,
    ...(failed ? {
      hold: { version: trial.to, reason: "failed" as const, at: Date.now(), error },
      log: logEntry(s, { at: Date.now(), action: "trial", ok: false, from: trial.from, to: trial.to, error: `${error}${restored ? "; the database copy from before it was restored" : ""}` }),
    } : {}),
  }));
  if (!failed) return { kind: "start", ...(trial.phase === "stopped" ? { note: `the update to ${trial.to} was stopped before it finished; running ${trial.from}` } : {}) };
  return { kind: "start", note: `the update to ${trial.to} failed (${error})${restored ? "; restored the database copy from before it" : ""}; running the previous release` };
}

/**
 * The trial serves: make it this Home's release (spec §3.4 promote). `current` → `releases/<to>`,
 * `lastGood`, `previousGood`, `followed` for a follow, the log; the trial and any hold cleared (or a
 * hold set when recovering forward); old releases collected.
 */
export function promote(home: string, trial: Trial, opts: { hold?: string } = {}): UpdateState {
  switchCurrent(home, trial.to);
  const next = updateState(home, (s) => {
    const previousGood = s.lastGood === trial.to ? s.previousGood : s.lastGood;
    // A rollback returns to a release this Home may have followed: it keeps that standing.
    const followed = trial.reason === "follow" || (trial.reason === "rollback" && s.log.some((e) => e.action === "follow" && e.ok && e.to === trial.to));
    const hold = opts.hold ? { version: trial.to, reason: "failed" as const, at: Date.now(), error: opts.hold }
      // The release rolled back from is not followed again by itself (review I6).
      : trial.reason === "rollback" ? { version: trial.from, reason: "rolled_back" as const, at: Date.now() } : undefined;
    return {
      ...s,
      current: trial.to,
      lastGood: trial.to,
      previousGood,
      pending: undefined,
      followed: followed ? trial.to : undefined,
      trial: undefined,
      hold,
      log: logEntry(s, { at: Date.now(), action: trial.reason, ok: !opts.hold, from: trial.from, to: trial.to, ...(opts.hold ? { error: opts.hold } : {}) }),
    };
  });
  collectReleases(home, next);
  return next;
}

/** Record a trial's phase (the trial process only). */
export function markTrial(home: string, phase: Trial["phase"]): void {
  updateState(home, (s) => (s.trial ? { ...s, trial: { ...s.trial, phase } } : s));
}

export { readUpdateState };
