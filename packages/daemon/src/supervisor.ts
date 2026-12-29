import { shellWord } from "@cafe/protocol/shell";
import { workerBaseEnv, workerEnv } from "./proc/worker-env.ts";
import { defaultCliBin, defaultExtensionPath } from "./paths.ts";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { findCafeFile, loadAgentIdentity, loadIdentity, readCafeFile } from "@cafe/protocol/cafe-file";
import { sameJson, TeamLaunchSpec, type AgentRecord, type HeadlessDialogCancellation, type MemberRunState, type TeamMember, type TeamRestoreFailure, type TeamSpec, type TeamSyncRecovery, type TeamSyncRecoveryState } from "@cafe/protocol";
import type { SupervisedWorker, WorkerStartup } from "@cafe/protocol/views";
import { RpcError } from "@cafe/protocol/peer";
import { Store } from "./store.ts";
import { TeamPathError, canonicalPathOrMissing, declaredMemberAccess, effectiveMemberAccess, validateMemberPath } from "./team-paths.ts";
import { openWorkerLog, type RotatingLog } from "./proc/cappedLog.ts";
import { WorkerLogFilter } from "./proc/logFilter.ts";
import { RpcDialogCanceller } from "./rpc-ui.ts";
import { probeGroup, processExists, readProcessGroup, readProcessStart, readProcessStartSync, signalGroup } from "./proc/processStart.ts";
import type { LeftoverProcess } from "@cafe/protocol/views";
import { leftoverProcesses } from "./proc/leftover.ts";
import { MemberFiles, type Leaving } from "./proc/member-files.ts";
import { sleep, killVerifiedGroup, waitGone } from "./proc/process-group.ts";
import { type DirIdentity, captureDirIdentity, sameDir } from "./teams/dir-identity.ts";
import { type WriteScope, ancestorIndex, captureWriteScope, overlapFix, sameWriteDirectory, writeScopesOverlap } from "./teams/write-scope.ts";
import { findExecutable } from "./proc/executable.ts";
import { isolationArgs, READONLY_TOOLS, readonlyToolArgs } from "./proc/readonly-tools.ts";
import { observeRuntimeLaunch, runtimeChange, runtimeOf, type RuntimeChange, type RuntimeLaunch } from "./proc/runtime-freshness.ts";

// #506: a start refused because of another worker has a code a script can branch on, and the way out.
const overlapError = (message: string) => new RpcError("write_scope_overlap", `${message}\nnext: cafe barista list shows who works where; use another directory, start it read-only, or stop the other one`);
const retiringError = (message: string) => new RpcError("writer_retiring", `${message}\nnext: retry in a few seconds`);
export const syncRequired = (message: string, dir: string) => new RpcError("team_sync_required", `${message}\nnext: cafe team sync --dir ${shellWord(dir)}`);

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
  /**
   * Round 162: started because the Codex session `thread` joined (`cafe codex install`), not by a person.
   * `parent` is the Codex process that ran the hook (its shared app-server, or the TUI itself): when it is
   * gone the session is gone, even if no `SessionEnd` came (spec 2026-12-19 codex session join §3.3).
   */
  session?: { parent?: { pid: number; lstart: string } };
  /**
   * v4-11: this spec starts one worker per roster member; `dir` is the roster directory.
   * v4-24: `roster` is the full roster `spec` was taken from; access defaults are judged against it.
   */
  team?: { rosterDir: string; spec: TeamSpec; roster?: TeamSpec["members"] };
}

export type WorkerFailureCode = "not_found" | "unsupported_runtime";

export interface Worker {
  spec: BaristaSpec;
  instanceId: string;
  guardGeneration?: number;
  registration?: { address: string; online: () => boolean };
  slot: number;
  /** Roster member this worker runs (team specs only). */
  member?: string;
  /** The member's own working directory (may differ from spec.dir). */
  cwd?: string;
  /** Canonical directory reserved at admission for a managed writer. */
  writeScope?: WriteScope;
  /** #335: the directory object a team worker was launched in (memory only; workers never outlive the daemon). */
  dirIdentity?: DirIdentity;
  rosterDir?: string;
  child?: ChildProcess;
  dialogCancellations?: { at: number; count: number; launchId: string; pending?: number; team?: string; channel?: string };
  /** `ps lstart` of the guard (process-group leader), recorded for reaping after a crash. */
  startedAt?: string;
  restarts: number;
  launchedAt?: number;
  runtimeLaunch?: RuntimeLaunch;
  retry?: { timer: ReturnType<typeof setTimeout>; at: number };
  stopping: boolean;
  /** Consecutive exits soon after launch; resets after a healthy run. */
  quickFailures: number;
  /** Gave up restarting (#82); `start()` again replaces it. */
  failed: boolean;
  /** A user-facing diagnostic attached to this worker's start result. */
  warning?: string;
  /** The worker's own explanation of its last failure (its last stderr lines). */
  lastError?: string;
  /** Why it gave up, when the exit says so; for the CLI and the API. */
  failureCode?: WorkerFailureCode;
  /** Recent output lines, to explain a failure. */
  tail: string[];
  logPath: string;
  /** Set after the live log rotated at its cap (#125): the newest lines are in the current file. */
  logRotated?: boolean;
  /**
   * #469: a plain worker's agent, the realpath of the `.cafe` its directory resolves to (absent when
   * there is none). One agent per `.cafe`: start, stop and the memory find a worker by this key.
   */
  cafe?: string;
}

export interface WorkerInfo extends SupervisedWorker {
  state: "running" | "waiting" | "failed";
  instanceId: string;
  startup: WorkerStartup;
  /** The live log rotated at its cap at least once (#125); older lines are in `<log>.1`. */
  logRotated?: boolean;
  /** Last observed response, and count for this process launch; not an Order outcome. */
  dialogCancellations?: { at: number; count: number };
}

/**
 * Round 167 (#461): how a plain agent last ran, written when a person stops it and kept after the stop,
 * keyed by the realpath of its `.cafe` (spec 2026-12-20 remembered agents §7).
 */
export interface RememberedAgent {
  /** Where it last ran. */
  dir: string;
  agent?: "codex" | "claude";
  bin?: "omp";
  access?: "workspace-write";
  model?: string;
  tui?: true;
  /**
   * Walkthrough P2-7: why its last start failed, when it was stopped after giving up (the CLI removes a
   * Barista that could not start). Hints then address the failure instead of repeating the same start.
   */
  failure?: StartFailure;
}

/** A start that gave up: its own words (`lastError`, at most 800 chars) and the failure code if any. */
export interface StartFailure {
  reason: string;
  code?: string;
}

/** A remembered agent with nothing running for its `.cafe` (`GET /api/baristas/stopped`). */
export interface StoppedAgent {
  dir: string;
  /** The realpath of its `.cafe`: the key the memory is kept under (compare with this, not `dir`). */
  cafe: string;
  /** The `.cafe` name; absent when the file cannot be read right now. */
  name?: string;
  /** pi, omp, codex or claude. */
  agent: string;
  access?: "workspace-write";
  model?: string;
  tui?: true;
  failure?: StartFailure;
}

/** pi, omp, codex or claude: the runtime a remembered configuration names. */
export function rememberedRuntime(r: Pick<RememberedAgent, "agent" | "bin">): "pi" | "omp" | "codex" | "claude" {
  return r.agent ?? (r.bin === "omp" ? "omp" : "pi");
}

/**
 * #461 (spec 2026-12-20 remembered agents §7.6): the options a plain start runs with. The runtime
 * defaults to the one this agent last ran with; with no option at all it starts exactly as last time,
 * #469 where it last ran included: `dir` only locates the agent. So remembered write access only ever
 * comes back with its own directory, and a write scope cannot move or widen. The result is validated
 * like any explicit request.
 */
export function resumeOptions<T extends { dir?: unknown; agent?: unknown; access?: unknown; model?: unknown; tui?: unknown; thread?: unknown }>(given: T, last: RememberedAgent | undefined): T {
  if (!last) return given;
  const none = given.agent === undefined && given.access === undefined && given.model === undefined && given.tui === undefined && given.thread === undefined;
  if (none) return { ...given, dir: last.dir, agent: rememberedRuntime(last), access: last.access, model: last.model, tui: last.tui };
  return given.agent !== undefined ? given : { ...given, agent: rememberedRuntime(last) };
}

/** #469: the key a plain worker is found by (see `Worker.cafe`). */
const teamIdentity = (rosterDir: string, member: string): string => MemberFiles.id([rosterDir, member]);
function identityOf(w: Worker): string {
  return w.rosterDir && w.member ? teamIdentity(w.rosterDir, w.member) : MemberFiles.id([workerKey(w)]);
}

function workerKey(w: Worker): string {
  return w.cafe ?? w.spec.dir;
}

function readCafeName(file: string): string | undefined {
  try { return readCafeFile(file).name; } catch { return undefined; }
}

function rememberOf(spec: BaristaSpec): RememberedAgent {
  return {
    dir: spec.dir,
    ...(spec.agent ? { agent: spec.agent } : spec.bin === "omp" ? { bin: "omp" as const } : {}),
    ...(spec.access === "workspace-write" ? { access: "workspace-write" as const } : {}),
    ...(spec.model ? { model: spec.model } : {}),
    ...(spec.tui ? { tui: true as const } : {}),
  };
}

/** One live worker group as persisted in the database (`barista_runtime`). */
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
  /**
   * Round 96 (#319 v12 §3): where the Supervisor's state lives — the daemon passes its own Store (one
   * connection per process). Without one (standalone tests, the fixture process) the Supervisor
   * opens the home's Store itself, migrates any state files there, and closes it in `stopAll`.
   */
  store?: Store;
  daemonAddr: string;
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
  /** A committed team roster or process state can change the Web roster view. */
  onTeamRunChanged?: () => void;
  /** End the Orders a member that left had received; `file` is its state file. False: not possible yet. */
  onMemberLeft?: (file: string, reason: string) => boolean;
  /**
   * Tests only: launch a read-only worker whose binary is not a supported Pi/OMP runtime.
   * Production never sets this; an unknown read-only binary stays refused.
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
/** Round 162: how often a joined Codex session's parent process is checked. */
const SESSION_CHECK_MS = 30_000;

/** A terminal session that joined as a member. The start time tells a reused process ID apart. */
type TerminalSession = { pid: number; startedAt?: string };

/**
 * A directory that a committed roster gives to a terminal member or to a member that can write. Once the
 * roster no longer does, the entry stays (`stale`) while a terminal that worked there still runs (#558).
 */
type RosterWriteScope = { rosterDir: string; team?: string; member: string; scope: WriteScope; tui?: true; stale?: true; terminals?: TerminalSession[] };

function terminalRuns({ pid, startedAt }: TerminalSession): boolean {
  if (!processExists(pid)) return false;
  const now = startedAt ? readProcessStartSync(pid) : null;
  // One that cannot be read may still be the same process.
  return now === null || now === startedAt;
}

const runningTerminal = (entry: RosterWriteScope) => entry.terminals?.find(terminalRuns);

/** Whether this entry keeps others out. The process is only looked at when the roster no longer decides. */
const occupied = (entry: RosterWriteScope) => !entry.stale || !!runningTerminal(entry);

function terminalOpenError(who: string, entry: RosterWriteScope): TeamPathError {
  const pid = runningTerminal(entry)?.pid;
  return new TeamPathError("terminal_open", entry.member,
    `${who} cannot use the directory yet: ${entry.member}'s terminal${pid ? ` (process ${pid})` : ""} is still open in ${entry.scope.path}\nnext: close that terminal, then try again`);
}

function restoreBlock(error: unknown): Omit<TeamRestoreFailure, "members"> {
  return error instanceof TeamPathError ? { code: error.code, blocker: error.member } : { code: "see_log" };
}

interface TeamSyncIntent {
  rosterRootId: string;
  fromPath: string;
  toPath?: string;
  committedHash: string;
  targetHash: string;
  phase: "stopping" | "stop-pending" | "committing" | "relocating";
  affectedGroups: Array<{ member: string; pid: number; startedAt?: string; scope?: WriteScope }>;
}
interface TeamSyncState {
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
  phase: "relocating" | "stop-pending" | "committing";
}
interface TeamRelocationState {
  pending?: TeamRelocation;
  relocatedRoots: Record<string, string>;
}

function agentKind(bin: string): "pi" | "omp" | undefined {
  const name = basename(bin).toLowerCase();
  return name === "pi" ? "pi" : name === "omp" ? "omp" : undefined;
}
/**
 * Keeps headless Baristas alive: one `pi --mode rpc` (or one `cafe barista run --agent codex|claude`) per concurrency slot, restarted with exponential
 * backoff. Registration and Order handling happen inside pi (cafe extension); the supervisor only owns
 * process lifetime.
 *
 * Each worker runs as `node guard.mjs pi …` in its own process group. The guard watches an fd-3 pipe from
 * this process and stops the group when the daemon dies, so workers never outlive it (no duplicates after
 * a restart). As a second line of defence, live groups are recorded with their start time in
 * the database, and `restore()` reaps any that survived (exact pid + start-time match only).
 */
export class Supervisor {
  private workers: Worker[] = [];
  private readonly skippedTeamRestores = new Map<string, Map<string, Omit<TeamRestoreFailure, "members">>>();
  private readonly interruptedTeamRestores = new Map<string, TeamSyncRecoveryState>();
  private readonly store: Store;
  private readonly ownsStore: boolean;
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
  private readonly onTeamRunChanged?: () => void;
  private readonly onMemberLeft?: (file: string, reason: string) => boolean;
  private readonly home: string;
  private readonly files: MemberFiles;
  private readonly trustUnverifiedRuntime: boolean;
  private shuttingDown = false;

  constructor(opts: SupervisorOptions) {
    this.ownsStore = !opts.store;
    this.store = opts.store ?? new Store(opts.home, { migrate: false });
    this.logDir = join(opts.home, "logs");
    this.piBin = opts.piBin ?? process.env.CAFE_PI_BIN ?? "pi";
    this.extension = resolve(opts.extension ?? defaultExtensionPath());
    this.graceMs = opts.graceMs ?? 5000;
    this.backoffBaseMs = opts.backoffBaseMs ?? 1000;
    this.cliBin = opts.cliBin ?? defaultCliBin();
    this.log = opts.log ?? (() => {});
    this.failAfter = opts.failAfter ?? 3;
    this.quickExitMs = opts.quickExitMs ?? 30_000;
    this.onTeamMemberStopping = opts.onTeamMemberStopping;
    this.onTeamRunChanged = opts.onTeamRunChanged;
    this.onMemberLeft = opts.onMemberLeft;
    this.home = opts.home;
    this.files = new MemberFiles(opts.home);
    this.trustUnverifiedRuntime = opts.trustUnverifiedRuntime === true;
    this.env = workerBaseEnv({ addr: opts.daemonAddr, graceMs: this.graceMs });
  }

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
    this.skippedTeamRestores.clear();
    this.interruptedTeamRestores.clear();
    for (const [rosterDir, state] of Object.entries(this.syncStates())) {
      const { spec } = state;
      if (!spec.name || !skipRemoved?.(spec, !!state.intent)) continue;
      for (const dir of this.dropTeamRecords(spec.name, spec.channel, rosterDir)) result.notes.push(`${dir}: archived the inactive team ${spec.name}`);
    }
    const states = this.syncStates();
    for (const [dir, state] of Object.entries(states)) {
      if (!state.intent || this.isRelocatedRoot(dir)) continue;
      const waiting = () => {
        this.interruptedTeamRestores.set(dir, { state: "waiting" });
        result.skipped.push(`${dir}: previous team processes are not confirmed stopped`);
      };
      const blocked = (error: unknown) => {
        this.interruptedTeamRestores.set(dir, { state: "blocked", reason: restoreBlock(error) });
        result.skipped.push(`${dir}: sync recovery failed: ${String((error as Error).message)}`);
      };
      if (state.intent.affectedGroups.some((group) => probeGroup(group.pid) !== "gone")) {
        waiting();
        continue;
      }
      const pendingSpec = state.pendingSpec;
      if (pendingSpec || state.intent.phase === "committing") {
        try { validateRoster?.(dir, pendingSpec ?? state.spec); }
        catch (error) {
          blocked(error);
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
          blocked(error);
        }
      } else if (pendingSpec) {
        try {
          const outcome = await this.syncTeam(dir, pendingSpec, () => validateRoster?.(dir, pendingSpec));
          if (outcome.pending.length) waiting();
        } catch (error) {
          blocked(error);
        }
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
    const relocating = this.relocationState.pending;
    if (relocating) {
      const pending = relocating;
      const live = pending.affectedGroups.filter((group) => probeGroup(group.pid) !== "gone");
      if (live.length) {
        for (const group of live) result.skipped.push(`${pending.fromPath}#${group.member}: relocation stop pending`);
      } else {
        try {
          // One transaction: the moved scopes and the phase that says they moved (§3.4).
          const scopes = this.finishRelocationScopes(pending);
          this.store.durably(() => {
            this.writeScopes(scopes);
            this.writePendingRelocation({ ...pending, phase: "committing" });
          });
        } catch (error) {
          result.skipped.push(`${pending.fromPath}: relocation recovery failed: ${(error as Error).message}`);
        }
      }
    }
    const goneSessions: BaristaSpec[] = [];
    {
      try {
        const savedStates = this.syncStates();
        const fenced = new Set(Object.values(savedStates).filter((state) => state.intent).map((state) => state.rosterDir));
        for (const spec of this.store.state.list<BaristaSpec>("barista_specs")) {
          if (spec.team && (skipRemoved?.(spec.team.spec) || fenced.has(spec.team.rosterDir))) continue;
          // v4-31: a synced roster is restored from its last sync below, whatever this spec says (#298).
          if (spec.team && savedStates[spec.team.rosterDir]) continue;
          if (spec.team && this.isRelocatedRoot(resolve(spec.team.rosterDir))) continue;
          // Round 162: a joined Codex session whose Codex process is gone (a reboot) is not brought back.
          const parent = spec.session?.parent;
          if (spec.session && (!parent || (await readProcessStart(parent.pid)) !== parent.lstart)) {
            result.notes.push(`${spec.dir}: Codex session ${spec.thread} ended while cafe was down; its member is not restored`);
            goneSessions.push(spec);
            this.leave(MemberFiles.id([this.cafeFileOf(spec.dir) ?? spec.dir]), { reason: "its Codex session ended", forget: true });
            continue;
          }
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
    // from it; a `.cafe` that differs is logged, not a reason to drop the team.
    const synced = this.syncStates();
    for (const [dir, state] of Object.entries(synced)) {
      // An intent still set here did not finish (live groups, failed check): leave the roster fenced.
      // A finished one was cleared above; starting its members again is a no-op for running ones.
      if (state.intent || this.isRelocatedRoot(dir) || skipRemoved?.(state.spec)) continue;
      const desired = new Set(this.desiredMembers(state, dir));
      const wanted = state.spec.members.filter((member) => desired.has(member.name));
      if (!wanted.length) continue;
      const skipRoster = (reason: string, block: Omit<TeamRestoreFailure, "members">) => {
        this.skippedTeamRestores.set(dir, new Map(wanted.map((member) => [member.name, block])));
        result.skipped.push(`${dir}: ${reason}`);
      };
      if (!existsSync(dir)) {
        skipRoster("team directory no longer exists; next: restore the directory or use cafe team relocate if it moved", { code: "directory_unavailable" });
        continue;
      }
      let note: string | undefined;
      try {
        note = validateRestore?.(dir, state.spec);
        this.commitRosterWriteScopes(dir, state.spec, { preserveCommittedWriterIdentity: true });
      } catch (error) {
        skipRoster((error as Error).message, restoreBlock(error));
        continue;
      }
      // One by one (review r57): a member that cannot start does not keep the others down.
      const skipped = new Map<string, Omit<TeamRestoreFailure, "members">>();
      for (const member of wanted) {
        try { this.startTeam(dir, { ...state.spec, members: [member] }, false, state.spec.members); }
        catch (error) {
          skipped.set(member.name, restoreBlock(error));
          result.skipped.push(`${dir}#${member.name}: ${(error as Error).message}`);
        }
      }
      if (skipped.size) this.skippedTeamRestores.set(dir, skipped);
      else if (note) result.notes.push(note);
    }
    if (goneSessions.length) {
      this.persistQuietly("Barista specs", () => this.store.state.replaceList("barista_specs",
        this.store.state.list<BaristaSpec>("barista_specs").filter((spec) => !goneSessions.some((gone) => sameJson(gone, spec)))));
    }
    this.watchSessions();
    return result;
  }

  /** v4-31/v4-32: this Host's synced rosters, for drift reports and discovery. */
  syncedRosters(): Array<{ rosterDir: string; spec: TeamSpec; desired: string[]; stopped: string[]; held: string[]; terminal: string[]; run: Record<string, MemberRunState>; restoreFailures?: TeamRestoreFailure[]; syncRecovery?: TeamSyncRecovery }> {
    let states: Record<string, TeamSyncState>;
    try { states = this.syncStates(); } catch { return []; }
    const workersByRoster = new Map<string, Map<string, Worker>>();
    for (const worker of this.workers) {
      if (!worker.rosterDir || !worker.member) continue;
      let members = workersByRoster.get(worker.rosterDir);
      if (!members) workersByRoster.set(worker.rosterDir, (members = new Map()));
      if (!members.has(worker.member)) members.set(worker.member, worker);
    }
    return Object.entries(states)
      .filter(([dir]) => !this.isRelocatedRoot(dir))
      .map(([dir, state]) => {
        const desired = this.desiredMembers(state, dir);
        const skipped = this.skippedTeamRestores.get(dir);
        const byReason = new Map<Omit<TeamRestoreFailure, "members">, string[]>();
        for (const member of desired) {
          const reason = skipped?.get(member);
          if (!reason) continue;
          const members = byReason.get(reason);
          if (members) members.push(member);
          else byReason.set(reason, [member]);
        }
        const restoreFailures = Array.from(byReason, ([reason, members]) => ({ ...reason, members }));
        const interrupted = state.intent ? this.interruptedTeamRestores.get(dir) : undefined;
        const affected: string[] = [];
        const intended = interrupted && state.pendingSpec
          ? new Set(state.pendingSpec.members.filter((member) => member.mode !== "tui").map((member) => member.name)) : undefined;
        const wanted = interrupted ? new Set(desired) : undefined;
        const workers = workersByRoster.get(dir);
        const terminal = this.terminalHolds.get(dir);
        const stopped = new Set(state.stopped);
        const held = new Set(state.held);
        const names = new Set(state.spec.members.map((member) => member.name));
        const run = Object.fromEntries(state.spec.members.filter((member) => member.mode !== "tui").map((member) => {
          const name = member.name;
          const worker = workers?.get(name);
          let status: MemberRunState = terminal?.has(name) ? "terminal"
            : stopped.has(name) ? "stopped"
            : held.has(name) ? "held"
            : worker ? (worker.failed ? "failed" : worker.child?.pid ? "running" : "starting")
            : skipped?.has(name) ? "failed" : "starting";
          if (interrupted && wanted?.has(name) && (!intended || intended.has(name)) &&
              (status === "starting" || status === "failed")) {
            affected.push(name);
            status = interrupted.state === "waiting" ? "held" : "failed";
          }
          return [name, status];
        }));
        return {
          rosterDir: dir, spec: state.spec, desired, run,
          ...(restoreFailures.length ? { restoreFailures } : {}),
          ...(interrupted ? { syncRecovery: { ...interrupted, members: affected } } : {}),
          stopped: (state.stopped ?? []).filter((name) => names.has(name)),
          held: (state.held ?? []).filter((name) => names.has(name)),
          terminal: this.terminalHeld(dir),
        };
      });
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
    const directories = new Set(dropped.map(([dir]) => dir));
    const saved = this.store.state.list<BaristaSpec>("barista_specs");
    const remaining = saved.filter((spec) => !spec.team || !directories.has(canonicalPathOrMissing(spec.team.rosterDir)));
    for (const dir of directories) delete states[dir];
    // One transaction: the archive, the saved specs and the sync states (the file version could
    // archive and then fail halfway).
    this.store.durably(() => {
      const at = Date.now();
      for (const [, state] of dropped) this.store.state.appendDropped(at, state);
      if (remaining.length !== saved.length) this.store.state.replaceList("barista_specs", remaining);
      this.store.state.replaceMap("team_sync", states);
    });
    this.onTeamRunChanged?.();
    this.releaseRosterScopes(directories);
    for (const dir of directories) {
      this.skippedTeamRestores.delete(dir);
      this.interruptedTeamRestores.delete(dir);
    }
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

  async retireTeamWorkers(rosterDir: string, member: string | undefined, why: Leaving): Promise<{ stopped: number; pending: boolean }> {
    const dir = canonicalPathOrMissing(rosterDir);
    const members = member === undefined ? this.backgroundMembers(dir) : [member];
    this.markTeamLeft(dir, members, why);
    const stopped = this.killTeam(dir, member);
    const groups = [...this.retiringTeamGroups].filter(([, group]) => group.dir === dir && (!member || group.member === member));
    await Promise.all(groups.map(([pid]) => waitGone(pid, this.graceMs + 500)));
    const pending = this.hasRetiringTeamGroup(dir, member);
    if (!pending) await Promise.all(members.map((name) => this.leaving.get(teamIdentity(dir, name))));
    return { stopped, pending };
  }

  /** Background members of the last sync, and any other one that still has a worker. */
  private backgroundMembers(dir: string): string[] {
    return [...new Set([
      ...(this.syncStates()[dir]?.spec.members ?? []).filter((member) => member.mode !== "tui").map((member) => member.name),
      ...this.workers.flatMap((worker) => worker.rosterDir === dir && worker.member ? [worker.member] : []),
    ])];
  }

  private markTeamLeft(dir: string, members: readonly string[], why: Leaving): void {
    for (const member of members) this.leave(teamIdentity(dir, member), why);
  }

  /** Process groups told to stop, by the member each one was. */
  private readonly stoppingIdentities = new Map<number, string>();
  private readonly leaving = new Map<string, Promise<void>>();

  private stoppingGroup(identity: string): number | undefined {
    for (const [pgid, id] of this.stoppingIdentities) {
      if (probeGroup(pgid) === "gone") this.stoppingIdentities.delete(pgid);
      else if (id === identity) return pgid;
    }
    return undefined;
  }

  /**
   * Round 192: this member does not come back by itself (a restart does, and never calls this). It is
   * marked before anything is signalled. Once its process is gone the daemon ends the Orders it had
   * received, and only then may it start again. A mark that outlives the daemon is finished at its next start.
   */
  private leave(identity: string, why: Leaving): void {
    if (!this.files.known(identity)) return;
    try { this.files.markLeft(identity, why); }
    catch (error) { this.log(`could not record that a member was stopped: ${(error as Error).message}`); return; }
    this.finishLeave(identity);
  }

  private finishLeave(identity: string): void {
    if (this.leaving.has(identity)) return;
    const done = (async () => {
      // The caller signals the process right after the mark.
      await sleep(0);
      for (;;) {
        const pgid = this.stoppingGroup(identity);
        if (pgid === undefined) break;
        await waitGone(pgid, this.graceMs + 500);
      }
      const why = this.files.left(identity);
      if (this.shuttingDown || !why) return;
      if (this.onMemberLeft?.(this.files.state(identity), why.reason) === false) return;
      this.files.clearLeft(identity);
    })().catch((error: Error) => this.log(`could not end the Orders of a stopped member: ${error.message}`))
      .finally(() => this.leaving.delete(identity));
    this.leaving.set(identity, done);
  }

  /** After Order recovery: members stopped by a daemon that ended before it could finish. */
  finishLeaving(): void {
    for (const identity of this.files.allLeft()) this.finishLeave(identity);
  }

  restoreTeamMember(rosterDir: string, name: string): void {
    const dir = canonicalPathOrMissing(rosterDir);
    const state = this.syncStates()[dir];
    if (!state || state.intent || this.relocationFenceBlocks(dir) || !this.desiredMembers(state, dir).includes(name)) return;
    const member = state.spec.members.find((entry) => entry.name === name)!;
    if (this.hasRetiringTeamGroup(dir, name)) throw retiringError(`${name}'s previous worker is still stopping`);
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
    if (this.store.getKv<boolean>("rosterWriteScopesBootstrapped") === true) return;
    let scopes: RosterWriteScope[] = [];
    for (const { directory, team } of rosters) {
      // v4-24 (review r50): one roster that cannot be reserved (a default writer meeting another
      // roster's scope) must not disable the supervisor for every roster.
      try { scopes = this.prepareRosterWriteScopes(directory, team, scopes); }
      catch (error) { this.log(`roster ${directory}: write scopes not reserved: ${(error as Error).message}`); }
    }
    this.saveRosterWriteScopes(scopes);
  }

  /** Keep all configured managed write scopes, including members omitted from a partial start. */
  commitRosterWriteScopes(rosterDir: string, team: TeamSpec, options?: { preserveCommittedWriterIdentity?: boolean; dryRun?: boolean }): void {
    const next = this.prepareRosterWriteScopes(rosterDir, team, this.rosterWriteScopes, options);
    if (!options?.dryRun) this.saveRosterWriteScopes(next);
  }

  private prepareRosterWriteScopes(rosterDir: string, team: TeamSpec, current: RosterWriteScope[],
    { stopping, preserveCommittedWriterIdentity }: { stopping?: ReadonlySet<string>; preserveCommittedWriterIdentity?: boolean } = {}): RosterWriteScope[] {
    const root = realpathSync(rosterDir);
    const own = current.filter((entry) => entry.rosterDir === root && !entry.stale);
    let left = current.filter((entry) => entry.rosterDir === root && entry.terminals?.length);
    const others = current.filter((entry) => entry.rosterDir !== root && occupied(entry));
    const scopes: RosterWriteScope[] = [];
    const kept = new Set<string>();
    const frontDoor = team.members.find((member) => member.duty?.trim().toLowerCase() === "orchestrator")?.name;
    const allowedTuiNesting = (a: RosterWriteScope, b: RosterWriteScope): boolean => {
      if (!a.tui || !b.tui) return false;
      const [front, child] = a.member === frontDoor ? [a, b] : [b, a];
      return front.member === frontDoor && front.scope.path === root && ancestorIndex(child.scope, front.scope) >= 1;
    };
    for (const member of team.members) {
      if (member.mode !== "tui" && effectiveMemberAccess(member, team.members) !== "write") continue;
      const scope = captureWriteScope(validateMemberPath(this.store, root, member.name, member.dir).realPath);
      // A start or ordinary restore cannot refresh a committed writer's directory like a sync can.
      if (preserveCommittedWriterIdentity && member.mode !== "tui") {
        const committed = own.find((entry) => !entry.tui && entry.member === member.name);
        if (committed && !sameWriteDirectory(committed.scope, scope)) {
          throw new TeamPathError("directory_changed", member.name, `${member.name}'s write directory changed since the roster was committed: ${scope.path}; next: verify the directory, then run cafe team sync from the roster directory`);
        }
      }
      const tui = member.mode === "tui";
      // The same member in the same place goes on; with it the terminals that are open there.
      // A terminal that another team left open here is not this member's.
      const same = (entry: RosterWriteScope) => entry.member === member.name && (!entry.stale || entry.team === team.name) && !!entry.tui === tui && sameWriteDirectory(entry.scope, scope);
      const terminals = left.filter(same).flatMap((entry) => entry.terminals!).filter(({ pid }) => processExists(pid));
      left = left.filter((entry) => !same(entry));
      if (own.some(same)) kept.add(member.name);
      const candidate: RosterWriteScope = { rosterDir: root, team: team.name, member: member.name, scope, ...(tui ? { tui } : {}), ...(terminals.length ? { terminals } : {}) };
      const conflict = others.find((entry) => writeScopesOverlap(entry.scope, scope)) ??
        scopes.find((entry) => writeScopesOverlap(entry.scope, scope) && !allowedTuiNesting(entry, candidate));
      if (conflict?.stale) throw terminalOpenError(member.name, conflict);
      if (conflict) throw overlapError(`${member.name} would overlap a ${conflict.tui ? "terminal directory" : "write scope"} reserved by ${conflict.member} in ${conflict.scope.path}${overlapFix(member, team.name)}`);
      const retiring = this.reservedWriter(scope);
      if (retiring) throw retiringError(`${member.name} would overlap a write-enabled worker still stopping in ${retiring.path}`);
      const active = this.workers.find((worker) => !(worker.rosterDir === root && (worker.member === member.name || stopping?.has(worker.member!))) &&
        worker.writeScope && writeScopesOverlap(worker.writeScope, scope));
      if (active) throw overlapError(`${member.name} would overlap an existing write-enabled worker in ${active.writeScope!.path}${overlapFix(member)}`);
      scopes.push(candidate);
    }
    // What a terminal still holds although the roster gives it to nobody or to someone else now.
    left = left.filter((entry) => runningTerminal(entry));
    // A front door's terminal that did not change keeps the overlap it already had with a nested one that
    // leaves, so removing that member can succeed.
    for (const entry of left) {
      const conflict = scopes.find((scope) => !(scope.tui && kept.has(scope.member)) && writeScopesOverlap(scope.scope, entry.scope));
      if (conflict) throw terminalOpenError(conflict.member, entry);
    }
    return [...others, ...scopes, ...left.map((entry): RosterWriteScope => ({ ...entry, stale: true }))];
  }

  /** A terminal joined as this member: its directory stays taken while that process runs. */
  terminalOpened(rosterDir: string, member: string, pid: number): void {
    const root = canonicalPathOrMissing(rosterDir);
    const scopes = this.rosterWriteScopes;
    const entry = scopes.find((e) => !e.stale && e.rosterDir === root && e.member === member);
    if (!entry) return;
    entry.terminals = [...(entry.terminals ?? []).filter((t) => t.pid !== pid && processExists(t.pid)), { pid }];
    this.saveRosterWriteScopes(scopes);
    void readProcessStart(pid).then((startedAt) => {
      if (!startedAt || this.store.isClosed) return;
      const latest = this.rosterWriteScopes;
      const known = latest.find((e) => e.rosterDir === root && e.member === member && e.terminals?.some((t) => t.pid === pid && !t.startedAt));
      if (!known) return;
      known.terminals = known.terminals!.map((t) => t.pid === pid ? { pid, startedAt } : t);
      this.saveRosterWriteScopes(latest);
    }).catch((error) => this.log(`could not record a terminal of ${member}: ${(error as Error).message}`));
  }

  /** These rosters are gone: nothing keeps their directories but a terminal that still runs in one. */
  releaseRosterScopes(rosterDirs: Iterable<string>): void {
    const gone = new Set(rosterDirs);
    const scopes = this.rosterWriteScopes;
    if (!scopes.some((entry) => gone.has(entry.rosterDir))) return;
    this.saveRosterWriteScopes(scopes.flatMap((entry): RosterWriteScope[] => !gone.has(entry.rosterDir) ? [entry]
      : runningTerminal(entry) ? [{ ...entry, stale: true }] : []));
  }

  /** The terminals still open in a directory that the roster here no longer gives them. */
  leftTerminals(rosterDir: string): Array<{ member: string; path: string; pid: number }> {
    return this.rosterWriteScopes.flatMap((entry) => {
      const terminal = entry.stale && entry.rosterDir === rosterDir ? runningTerminal(entry) : undefined;
      return terminal ? [{ member: entry.member, path: entry.scope.path, pid: terminal.pid }] : [];
    });
  }

  start(spec: BaristaSpec, persist = true): WorkerInfo[] {
    const dir = resolve(spec.dir);
    if (spec.team) return this.startTeam(dir, spec.team.spec, persist, spec.team.roster);
    // #469: one agent per `.cafe`, from any directory of its tree. A Barista that gave up (#82) is
    // replaced by a new start; a live one is not.
    const cafeFile = this.cafeFileOf(dir);
    const key = cafeFile ?? dir;
    const existing = this.workers.filter((w) => !w.rosterDir && workerKey(w) === key);
    const live = existing.find((w) => !w.failed);
    if (live) {
      const who = live.cafe ? readCafeName(live.cafe) ?? "this agent" : "a barista";
      const joined = live.spec.session && live.spec.thread ? ` (joined from Codex session ${live.spec.thread}; \`cafe barista stop\` frees it)` : "";
      throw new RpcError("already_running", `${who} is already running in ${live.spec.dir}${joined}\nnext: ask it (cafe agents shows its address), or stop it first: cafe barista stop --dir ${shellWord(live.spec.dir)}`);
    }
    const writeScope = !spec.tui && spec.access === "workspace-write" ? captureWriteScope(realpathSync(dir)) : undefined;
    const configured = writeScope && this.rosterWriteScopes.find((entry) => writeScopesOverlap(writeScope, entry.scope) && occupied(entry));
    if (configured?.stale) throw terminalOpenError(dir, configured);
    if (configured) throw overlapError(`${dir} overlaps a write scope reserved by ${configured.member} in ${configured.scope.path}`);
    const retiring = writeScope && this.reservedWriter(writeScope);
    if (retiring) throw retiringError(`${dir} would overlap a write-enabled worker still stopping in ${retiring.path}`);
    const active = writeScope ? this.workers.find((worker) => !existing.includes(worker) && worker.writeScope && writeScopesOverlap(writeScope, worker.writeScope)) : undefined;
    if (active) throw overlapError(`${dir} would overlap an existing write-enabled worker in ${active.writeScope!.path}`);
    // A person's start is refused over a file it cannot use. A restore is not: the worker reports the
    // problem itself and stays listed, so the agent is not dropped from the saved list.
    const concurrency = (() => {
      try { return loadIdentity(writeScope?.path ?? dir).cafe.concurrency; }
      catch (error) { if (persist) throw error; return 1; }
    })();
    for (const w of existing) this.kill(w);
    if (existing.length) this.workers = this.workers.filter((w) => !existing.includes(w));
    const name = dir.split(/[\\/]/).filter(Boolean).pop() ?? "barista";
    // The leaf name alone collided for /a/work and /b/work (#102): keep it for readability and add a
    // short hash of the full path so two workers never interleave in one log.
    const tag = createHash("sha256").update(dir).digest("hex").slice(0, 8);
    const warning = concurrency > 1
      ? `configured concurrency ${concurrency}; Cafe sessions are serial, so only one worker is running`
      : undefined;
    if (warning) this.log(warning);
    // One process owns one Cafe identity and one serial session. Distinct workers need distinct identities and directories.
    for (let slot = 1; slot <= 1; slot++) {
      const w: Worker = { instanceId: randomUUID(), spec: { ...spec, dir }, ...(cafeFile ? { cafe: cafeFile } : {}), writeScope, slot, ...(warning ? { warning } : {}), restarts: 0, stopping: false, quickFailures: 0, failed: false, tail: [], logPath: join(this.logDir, `barista-${name}-${tag}-${slot}.log`) };
      this.workers.push(w);
      this.launch(w);
    }
    if (persist) this.save();
    return this.list().filter((w) => w.dir === dir && !w.member);
  }

  /**
   * The applied team states, cached until any state write here or on another connection (read on every
   * Agent registration and team operation). Every caller gets its own copy, because callers edit the
   * result and write it back.
   */
  private syncStates(): Record<string, TeamSyncState> {
    const states = this.store.state.cached("team_sync", () => this.store.state.map<TeamSyncState>("team_sync"));
    return structuredClone(states);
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
    if (set.has(member)) return;
    set.add(member);
    this.terminalHolds.set(dir, set);
    this.onTeamRunChanged?.();
  }
  releaseTerminalHold(rosterDir: string, member: string): void {
    const dir = canonicalPathOrMissing(rosterDir);
    const set = this.terminalHolds.get(dir);
    if (!set?.delete(member)) return;
    if (!set.size) this.terminalHolds.delete(dir);
    this.onTeamRunChanged?.();
  }
  terminalHeld(rosterDir: string): string[] {
    return [...(this.terminalHolds.get(canonicalPathOrMissing(rosterDir)) ?? [])];
  }

  private writeSyncStates(states: Record<string, TeamSyncState>): void {
    this.store.durably(() => this.store.state.replaceMap("team_sync", states));
    this.onTeamRunChanged?.();
  }

  private registrationChanged(before: TeamSpec, old: TeamMember, after: TeamSpec, next: TeamMember): boolean {
    const fields = (team: TeamSpec, member: TeamMember) => ({
      team: team.name, channel: team.channel, description: member.description, duty: member.duty,
      tags: member.tags, scope: member.scope, observer: !!member.observer, channels: member.channels ?? [team.channel],
    });
    return !sameJson(fields(before, old), fields(after, next));
  }

  /** #335: the directory a running team worker was launched in is no longer the one at its path. */
  private directoryReplaced(worker: Worker, path: string): boolean {
    if (!worker.dirIdentity) return false;
    try { return !sameDir(worker.dirIdentity, captureDirIdentity(path)); }
    catch { return true; }
  }

  /**
   * #335: what the roster declares for a launch, nothing about the directory object (that is checked
   * by identity, `dirIdentity`). Compared live, never against a stored copy: a running worker's own
   * spec is the record of how it was launched.
   */
  private launchHash(team: TeamSpec, member: TeamMember, canonicalDir: string): string {
    return createHash("sha256").update(JSON.stringify({
      agent: member.agent ?? team.agent ?? "pi",
      bin: member.bin,
      model: (member as TeamMember & { model?: string }).model,
      mode: member.mode,
      dir: canonicalDir,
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
    for (const member of team.members) validateMemberPath(this.store, rosterDir, member.name, member.dir);
    // #335: no stored launch hash; older releases read the empty map and use the worker's spec.
    const members = {};
    const spec = { ...prior?.spec, ...team, members: [...merged.values()] } as TeamSpec;
    const stopped = new Set((prior?.stopped ?? []).filter((name) => !selected.has(name)));
    if (!prior && fullRoster) for (const member of fullRoster) if (member.mode !== "tui" && !selected.has(member.name)) stopped.add(member.name);
    const committedHash = createHash("sha256").update(JSON.stringify(spec)).digest("hex");
    states[rosterDir] = {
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
  private prepareTeamStart(rosterDir: string, team: TeamSpec, persist: boolean, fullRoster?: TeamSpec["members"]) {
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
    if (persist && syncState?.intent) throw syncRequired(`team ${dir} has a pending reconciliation`, dir);
    const selected = new Set(team.members.map((member) => member.name));
    const held = syncState?.held?.filter((name) => selected.has(name)) ?? [];
    if (persist && held.length) throw syncRequired(`${held.join(", ")} held after a safety stop`, dir);
    const terminal = this.terminalHolds.get(dir);
    if (terminal) team = { ...team, members: team.members.filter((member) => !terminal.has(member.name)) };
    for (const member of team.members) {
      if (member.mode !== "tui" && this.hasRetiringTeamGroup(dir, member.name)) throw retiringError(`${member.name} has a worker still stopping`);
    }
    const validatedPaths = new Map(team.members.map((member) => [member.name, validateMemberPath(this.store, dir, member.name, member.dir).realPath]));
    for (const member of team.members) {
      const running = this.workers.find((worker) => worker.rosterDir === dir && worker.member === member.name && !worker.failed);
      if (!running) continue;
      const previousTeam = running.spec.team?.spec;
      const previousMember = previousTeam?.members.find((entry) => entry.name === member.name);
      if (previousTeam && previousMember && (this.launchHash(previousTeam, previousMember, running.cwd ?? dir) !== this.launchHash(team, member, validatedPaths.get(member.name)!) || this.registrationChanged(previousTeam, previousMember, team, member))) {
        throw syncRequired(`${member.name}'s launch settings changed while its worker is running`, dir);
      }
      if (this.directoryReplaced(running, validatedPaths.get(member.name)!)) {
        throw syncRequired(`${member.name}'s directory was replaced while its worker is running`, dir);
      }
      // v4-24: same hash, different access (a default changed): the worker must be restarted by sync.
      if (member.mode !== "tui" && running.spec.access !== (accessOf(member) === "write" ? "workspace-write" : "read-only")) {
        throw syncRequired(`${member.name}'s access changed while its worker is running (${accessOf(member) === "write" ? "it can now run commands and change files" : "it is now read-only"})`, dir);
      }
    }
    const writes = team.members.filter((member) => accessOf(member) === "write");
    const writeScopes = new Map(writes.map((member) => [member.name, captureWriteScope(validatedPaths.get(member.name)!)]));
    for (const [index, member] of writes.entries()) {
      const target = writeScopes.get(member.name)!;
      const committed = this.rosterWriteScopes.find((entry) => !entry.stale && entry.rosterDir === dir && entry.member === member.name);
      if (committed && !sameWriteDirectory(committed.scope, target)) {
        throw syncRequired(`${member.name}'s write directory changed since the roster was committed`, dir);
      }
      const reserved = this.rosterWriteScopes.find((entry) => (entry.stale || entry.rosterDir !== dir || entry.member !== member.name) && writeScopesOverlap(target, entry.scope) && occupied(entry));
      if (reserved?.stale) throw terminalOpenError(member.name, reserved);
      if (reserved) throw overlapError(`${member.name} would overlap a write scope reserved by ${reserved.member} in ${reserved.scope.path}${overlapFix(member)}`);
      const conflict = writes.slice(0, index).find((other) => writeScopesOverlap(target, writeScopes.get(other.name)!));
      if (conflict) throw overlapError(`${member.name} and ${conflict.name} would write to overlapping directories${overlapFix(member)}`);
      const retiring = this.reservedWriter(target);
      if (retiring) throw retiringError(`${member.name} would overlap a write-enabled worker still stopping in ${retiring.path}`);
      const active = this.workers.find((other) => !(other.rosterDir === dir && other.member === member.name) &&
        other.writeScope && writeScopesOverlap(target, other.writeScope));
      if (active) throw overlapError(`${member.name} would overlap an existing write-enabled worker in ${active.writeScope!.path}${overlapFix(member)}`);
    }
    return { team, roster, dir, selected, accessOf, validatedPaths, writeScopes };
  }

  /** Preview and start use the same launch validation; only start commits and creates processes. */
  previewTeamStart(rosterDir: string, team: TeamSpec, fullRoster: TeamSpec["members"], terminals: ReadonlySet<string>) {
    const plan = this.prepareTeamStart(rosterDir, team, true, fullRoster);
    const workers = new Set(this.workers.filter((w) => w.rosterDir === plan.dir && !w.failed).map((w) => w.member));
    const launch = new Set(plan.team.members.map((m) => m.name));
    return {
      present: team.members.filter((m) => !launch.has(m.name) || (m.mode === "tui" ? terminals.has(m.name) : workers.has(m.name))).map((m) => m.name),
      start: plan.team.members.filter((m) => m.mode !== "tui" && !workers.has(m.name)).map((m) => m.name),
      tui: plan.team.members.filter((m) => m.mode === "tui" && !terminals.has(m.name)).map((m) => m.name),
    };
  }

  startTeam(rosterDir: string, request: TeamSpec, persist = true, fullRoster?: TeamSpec["members"], beforeStart?: () => void): WorkerInfo[] {
    const { team, roster, dir, selected, accessOf, validatedPaths, writeScopes } = this.prepareTeamStart(rosterDir, request, persist, fullRoster);
    beforeStart?.();
    const rosterTag = createHash("sha256").update(dir).digest("hex").slice(0, 8);
    // v4-32: only a person's start (`persist`) changes the stopped list; a restore or sync start does not.
    if (persist) this.persistExplicitStarts(dir, team, fullRoster, selected);
    // Each worker keeps only its own member definition; save() unions them per roster. A partial
    // `team start` must never overwrite the set that a later restart restores (v4-11 review).
    for (const w of this.workers) {
      if (w.rosterDir !== dir) continue;
      const own = team.members.find((m) => m.name === w.member) ?? w.spec.team?.spec.members.find((m) => m.name === w.member);
      w.spec = { ...w.spec, team: { rosterDir: dir, spec: { ...team, members: own ? [own] : [] }, ...(roster ? { roster } : {}) } };
    }
    const skipped = this.skippedTeamRestores.get(dir);
    for (const member of team.members) {
      if (member.mode === "tui") continue;
      skipped?.delete(member.name);
      const already = this.workers.find((w) => w.rosterDir === dir && w.member === member.name);
      if (already && !already.failed) continue;
      if (already) {
        this.kill(already);
        this.workers = this.workers.filter((w) => w !== already);
      }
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
        instanceId: randomUUID(),
        spec: base,
        slot: 1,
        member: member.name,
        cwd: memberDir,
        dirIdentity: captureDirIdentity(memberDir),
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
    if (skipped?.size === 0) this.skippedTeamRestores.delete(dir);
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
      const previousHash = old && oldMember ? this.launchHash(old, oldMember, worker.cwd ?? dir) : undefined;
      if (previousHash !== this.launchHash(spec, next, paths.get(name)!) || this.directoryReplaced(worker, paths.get(name)!) ||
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
    const paths = new Map(spec.members.map((member) => [member.name, validateMemberPath(this.store, dir, member.name, member.dir).realPath]));
    const plan = this.teamSyncChanges(dir, spec, this.syncStates()[dir], paths);
    this.prepareRosterWriteScopes(dir, spec, this.rosterWriteScopes, { stopping: new Set([...plan.stopped, ...plan.restarted]) });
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
        const oldPath = validateMemberPath(this.store, dir, name, oldMember.dir);
        if (oldPath.realPath !== worker.cwd || this.directoryReplaced(worker, oldPath.realPath)) {
          revoked.add(name);
        }
      } catch { revoked.add(name); }
      if (next) {
        try { validateMemberPath(this.store, dir, next.name, next.dir); }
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
        rosterRootId: createHash("sha256").update(dir).digest("hex"), rosterDir: dir, committedHash: oldHash,
        spec: { members: [] }, members: {},
      };
      // v4-32 (2.2/2.4): a safety revocation is held — durable even if the preflight below fails — and is
      // released only by a committed sync. An ordinary (settings-changed) stop leaves no trace.
      const held = new Set(state.held ?? []);
      for (const name of names) if (revoked.has(name)) held.add(name);
      latestStates[dir] = { ...state, ...(held.size ? { held: [...held] } : {}), intent: {
        rosterRootId: state.rosterRootId, fromPath: dir, committedHash: oldHash, targetHash,
        phase, affectedGroups,
      }, pendingSpec: targetSpec };
      this.writeSyncStates(latestStates);
      this.interruptedTeamRestores.delete(dir);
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
      resolved = new Map(team.members.map((member) => [member.name, validateMemberPath(this.store, dir, member.name, member.dir).realPath]));
      const writers = team.members.filter((member) => member.mode !== "tui" && effectiveMemberAccess(member, team.members) === "write");
      for (const [index, member] of writers.entries()) {
        const scope = captureWriteScope(resolved.get(member.name)!);
        const conflict = writers.slice(0, index).find((other) => writeScopesOverlap(scope, captureWriteScope(resolved.get(other.name)!)));
        if (conflict) throw overlapError(`${member.name} and ${conflict.name} would write to overlapping directories${overlapFix(member)}`);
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
    this.prepareRosterWriteScopes(dir, team, this.rosterWriteScopes, { stopping: ordinaryStopNames });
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
    // #335: no stored launch hash (see persistExplicitStarts).
    const members: Record<string, { launchHash: string }> = {};
    const committedHash = createHash("sha256").update(JSON.stringify(team)).digest("hex");
    // v4-32: the sync keeps the person's stops and clears the safety holds (the file is applied).
    const stoppedNow = currentState?.stopped ?? [];
    const state: TeamSyncState = {
      rosterRootId: currentState?.rosterRootId ?? createHash("sha256").update(dir).digest("hex"),
      rosterDir: dir, committedHash, spec: team, members,
      ...(stoppedNow.length ? { stopped: stoppedNow } : {}),
    };
    const commitStates = this.syncStates();
    commitStates[dir] = { ...state, intent: {
      rosterRootId: state.rosterRootId, fromPath: dir, committedHash: currentState?.committedHash ?? "",
      targetHash: committedHash, phase: "committing", affectedGroups: [],
    }, pendingSpec: team };
    // Members the file no longer runs in the background; the others are only restarted. Before the new
    // file is the record of who was a member: a sync that fails after that would never find them again.
    this.markTeamLeft(dir, [...oldMembers.values()].filter((old) => old.mode !== "tui" && (!desired.has(old.name) || desired.get(old.name)!.mode === "tui")).map((old) => old.name),
      { reason: "the member was removed from the team", forget: true });
    this.writeSyncStates(commitStates);
    try { this.commitRosterWriteScopes(dir, team); }
    catch (error) {
      // The new durable intent supersedes any observation of the old stop phase.
      this.interruptedTeamRestores.set(dir, { state: "blocked", reason: restoreBlock(error) });
      throw error;
    }
    this.interruptedTeamRestores.delete(dir);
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
    this.interruptedTeamRestores.delete(dir);
    return { committedHash, restarted, stopped: [...stopped], started, pending: [], desired: [...desiredNow], ...(notStarted.length ? { notStarted } : {}) };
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
      relocation = {
        id: randomUUID(), rosterRootId: input.rosterRootId, ownerKey: input.ownerKey, fromPath, toPath,
        committedHash: input.committedHash, targetHash: input.targetHash, targetSpec,
        affectedGroups, phase: "relocating",
      };
      this.savePendingRelocation(relocation);
    }
    input.quarantineSource?.();
    const selected = this.workers.filter((worker) => worker.rosterDir === fromPath);
    this.markTeamLeft(fromPath, this.backgroundMembers(fromPath), { reason: "the team moved to another directory", forget: true });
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
      this.savePendingRelocation(relocation);
      return { pending, relocation };
    }
    const scopes = this.finishRelocationScopes(relocation);
    relocation.phase = "committing";
    const committing = relocation;
    this.store.durably(() => {
      this.writeScopes(scopes);
      this.writePendingRelocation(committing);
    });
    return { pending, relocation };
  }

  pendingTeamRelocation(): TeamRelocation | undefined { return this.relocationState.pending; }

  completeTeamRelocation(id: string): void {
    const relocation = this.relocationState.pending;
    if (!relocation || relocation.id !== id || relocation.phase !== "committing") throw new Error("team relocation is not ready to commit");
    const states = this.syncStates();
    const state = states[relocation.fromPath];
    if (state) {
      for (const member of relocation.targetSpec.members) validateMemberPath(this.store, relocation.toPath, member.name, member.dir);
      const members = {};
      states[relocation.toPath] = { ...state, rosterDir: relocation.toPath, spec: relocation.targetSpec, committedHash: relocation.targetHash, members };
      delete states[relocation.fromPath];
    }
    // One transaction: the moved sync state, the relocated root and the end of the pending relocation.
    this.store.durably(() => {
      if (state) this.store.state.replaceMap("team_sync", states);
      this.store.state.put("team_relocated_roots", relocation.fromPath, relocation.toPath);
      this.writePendingRelocation(undefined);
    });
    this.onTeamRunChanged?.();
  }

  relocationFenceBlocks(path: string): boolean {
    return this.isRelocatedRoot(path) || this.relocationState.pending?.toPath === path;
  }

  /**
   * Round 96 (#319 v12 §3.3/§3.8 I4): read from cafe.db (cached until any state write), returned as a
   * copy: a method takes it once, builds the next state and writes it with `durably`.
   */
  private get relocationState(): TeamRelocationState {
    return structuredClone(this.store.state.cached("team_relocations", () => ({
      relocatedRoots: this.store.state.map<string>("team_relocated_roots"),
      pending: this.store.getKv<TeamRelocation>("teamRelocationPending"),
    })));
  }

  private get rosterWriteScopes(): RosterWriteScope[] {
    return structuredClone(this.store.state.cached("team_write_scopes", () =>
      this.store.state.list<Omit<RosterWriteScope, "tui"> & { tui?: true | { stale: boolean } }>("team_write_scopes").flatMap(({ tui, ...entry }): RosterWriteScope[] =>
        // Before Round 197 a person released a stale entry by hand; it names no terminal, so none holds it.
        typeof tui === "object" && tui.stale ? [] : [{ ...entry, ...(tui ? { tui: true } : {}) }])));
  }

  /** Every write of the scopes also records that they exist (it was the file's existence, review I3). */
  private writeScopes(next: RosterWriteScope[]): void {
    this.store.state.replaceList("team_write_scopes", next);
    this.store.setKv("rosterWriteScopesBootstrapped", true);
  }

  private saveRosterWriteScopes(next: RosterWriteScope[]): void {
    this.store.durably(() => this.writeScopes(next));
  }

  private writePendingRelocation(pending: TeamRelocation | undefined): void {
    if (pending) this.store.setKv("teamRelocationPending", pending);
    else this.store.deleteKv("teamRelocationPending");
  }

  private savePendingRelocation(pending: TeamRelocation | undefined): void {
    this.store.durably(() => this.writePendingRelocation(pending));
  }

  private isRelocatedRoot(path: string): boolean {
    return Object.hasOwn(this.relocationState.relocatedRoots, path) || this.relocationState.pending?.fromPath === path;
  }

  /** The write scopes after a relocation (written by the caller with the relocation's phase). */
  private finishRelocationScopes(relocation: TeamRelocation): RosterWriteScope[] {
    // A member that keeps its directory keeps its open terminal too.
    const moved = this.rosterWriteScopes.map((entry): RosterWriteScope =>
      entry.rosterDir === relocation.fromPath ? { ...entry, rosterDir: relocation.toPath, stale: true } : entry);
    return this.prepareRosterWriteScopes(relocation.toPath, relocation.targetSpec, moved);
  }

  /**
   * v4-32: a person stopped these members — the intent survives a restart and a temporary absence from
   * the file. Without names it stops every headless member of the synced spec.
   */
  personStop(rosterDir: string, ...members: string[]): number {
    const dir = canonicalPathOrMissing(rosterDir);
    const states = this.syncStates();
    const state = states[dir];
    if (state) {
      const stopped = new Set(state.stopped ?? []);
      const names = members.length ? members : state.spec.members.filter((m) => m.mode !== "tui").map((m) => m.name);
      for (const name of names) stopped.add(name);
      state.stopped = [...stopped];
      states[dir] = state;
      this.writeSyncStates(states);
    }
    this.markTeamLeft(dir, members.length ? members : this.backgroundMembers(dir), { reason: "the member was stopped", forget: true });
    return this.killTeamWorkers(dir, members);
  }

  /**
   * The programs that outlived the background agents that started them (#553); `undefined` when that is
   * not known. Agents told to stop end first, so a command their runtime is about to end is not listed.
   */
  async leftovers(): Promise<LeftoverProcess[] | undefined> {
    await Promise.all([...this.stoppingIdentities.keys()].map((pid) => waitGone(pid, this.graceMs + 500)));
    return leftoverProcesses(this.home, new Map(this.workers.flatMap((w) => (this.live(w) ? [[identityOf(w), w.child!.pid!] as const] : []))));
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
  killTeam(rosterDir: string, member?: string, exactPath?: string, why?: Leaving): number {
    return this.killTeamWorkers(rosterDir, member ? [member] : [], exactPath, why);
  }

  private killTeamWorkers(rosterDir: string, members: readonly string[], exactPath?: string, why?: Leaving): number {
    const target = resolve(rosterDir);
    const matching = (dir: string) => this.workers.filter((w) => w.rosterDir === dir && (!members.length || members.includes(w.member!)) && (!exactPath || w.cwd === exactPath));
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
    for (const w of ws) {
      if (why) this.leave(identityOf(w), why);
      this.kill(w);
    }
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
    // #469: the agent of `dir`'s `.cafe`, wherever in its tree it runs (a joined session's member too).
    // Its exact directory still matches when the `.cafe` changed under a running worker (review I2).
    const key = this.agentKey(dir);
    const target = resolve(dir);
    const ws = this.workers.filter((w) => !w.rosterDir && (workerKey(w) === key || w.spec.dir === target));
    // Round 162: a person stopping a joined session's member keeps that session out (a new session joins).
    for (const w of ws) if (w.spec.session && w.spec.thread) this.stoppedSessions.add(w.spec.thread);
    // #461: a stop pauses the agent; how it ran is kept for the next `cafe barista start` (one writer).
    const remembered = ws.flatMap((w) => (w.cafe && !w.spec.session ? [[w.cafe, {
      ...rememberOf(w.spec),
      ...(w.failed && w.lastError ? { failure: { reason: w.lastError.slice(0, 800), ...(w.failureCode ? { code: w.failureCode } : {}) } } : {}),
    }] as const] : []));
    if (remembered.length) this.persistQuietly("agent memory", () => { for (const [key, value] of remembered) this.store.state.put("barista_last", key, value); });
    for (const w of ws) {
      this.leave(identityOf(w), { reason: "the agent was stopped", forget: true });
      this.kill(w);
    }
    this.workers = this.workers.filter((w) => !ws.includes(w));
    this.save();
    return ws.length;
  }

  /**
   * #461: how the agent of `dir`'s `.cafe` last ran, if a person stopped it here before. A worker still
   * listed for it (one that gave up, #82) ran after that stop, so it is what "last ran" means (review I1).
   */
  remembered(dir: string): RememberedAgent | undefined {
    const key = this.cafeFileOf(resolve(dir));
    if (!key) return undefined;
    const listed = this.workers.find((w) => !w.rosterDir && !w.spec.session && w.cafe === key);
    if (listed) return rememberOf(listed.spec);
    // A Supervisor on a Store the daemon did not open (tests, fixtures) may meet an old Home without the map.
    try { return this.store.state.get<RememberedAgent>("barista_last", key); } catch { return undefined; }
  }

  /**
   * #461: remembered agents with nothing running for their `.cafe`. An entry whose `.cafe` is gone
   * (ENOENT) is forgotten here; one that cannot be read right now is kept and listed without a name.
   */
  stoppedAgents(): StoppedAgent[] {
    const running = new Set(this.workers.filter((w) => !w.rosterDir).map((w) => w.cafe));
    const out: StoppedAgent[] = [];
    const gone: string[] = [];
    for (const [key, r] of Object.entries(this.store.state.map<RememberedAgent>("barista_last"))) {
      if (running.has(key)) continue;
      let name: string | undefined;
      try {
        statSync(key);
        name = readCafeFile(key).name;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") { gone.push(key); continue; }
        // Unreadable or mid-edit right now: listed without a name, never forgotten.
      }
      out.push({ dir: r.dir, cafe: key, ...(name ? { name } : {}), agent: rememberedRuntime(r), ...(r.access ? { access: r.access } : {}), ...(r.model ? { model: r.model } : {}), ...(r.tui ? { tui: r.tui } : {}), ...(r.failure ? { failure: r.failure } : {}) });
    }
    if (gone.length) this.persistQuietly("agent memory", () => { for (const key of gone) this.store.state.delete("barista_last", key); });
    return out;
  }

  /** Round 162: Codex threads whose joined member a person stopped (`cafe barista stop`); for the daemon's life. */
  private readonly stoppedSessions = new Set<string>();
  /** Round 162: the latest hook time seen per Codex thread (insertion order = age; at most 256). */
  private readonly sessionEventAt = new Map<string, number>();
  private sessionWatch?: ReturnType<typeof setInterval>;

  /**
   * Round 162: a Codex TUI session started or ended in `dir` (its hook, spec 2026-12-19 codex session join
   * §3.3). The identity is the one a Claude Code session would take there; the member's directory is its
   * `.cafe`'s. Only members a session started are rebound or ended: one someone started is never taken over.
   */
  codexSession(r: { event: "start" | "end"; thread: string; dir: string; at: number; parent?: { pid: number; lstart: string } }): { joined: boolean; member?: string; reason?: string } {
    // Each hook event runs in its own process: an event older than the last one seen for its thread lost
    // a race (a late end after a resume, a start delivered after its end) and changes nothing.
    const last = this.sessionEventAt.get(r.thread);
    if (last !== undefined && r.at < last) return { joined: false, reason: "an older event for this session" };
    this.sessionEventAt.delete(r.thread);
    this.sessionEventAt.set(r.thread, r.at);
    if (this.sessionEventAt.size > 256) this.sessionEventAt.delete(this.sessionEventAt.keys().next().value!);
    let identity: ReturnType<typeof loadAgentIdentity>;
    try {
      identity = loadAgentIdentity(r.dir);
    } catch (err) {
      return { joined: false, reason: (err as Error).message };
    }
    const { file } = identity;
    if (!file) return { joined: false, reason: `no .cafe in ${r.dir} or its parents` };
    if (identity.roster || identity.team) return { joined: false, reason: `${file} is a team roster; team members start with cafe team` };
    if (identity.identity.role !== "barista") return { joined: false, reason: `${file} is not a barista` };
    const cafe = realpathSync(file);
    const dir = dirname(cafe);
    const member = identity.identity.name;
    const current = this.workers.find((w) => !w.rosterDir && w.cafe === cafe);
    const bound = current?.spec.session && current.spec.thread === r.thread;
    if (r.event === "end") {
      if (bound) this.dropSession(current!, "its Codex session ended");
      return { joined: false, member, reason: bound ? "the session ended" : "not this session's member" };
    }
    // A joined member always has a Codex process to watch, or a lost SessionEnd would leave it forever.
    if (!r.parent) return { joined: false, member, reason: "the hook could not identify the Codex process to watch; not joining" };
    if (this.stoppedSessions.has(r.thread)) return { joined: false, member, reason: "its member was stopped with cafe barista stop; a new Codex session joins again" };
    if (bound && !current!.failed) {
      const old = current!.spec.session?.parent;
      if (old?.pid !== r.parent.pid || old.lstart !== r.parent.lstart) {
        current!.spec.session = { parent: r.parent };
        this.save();
      }
      return { joined: true, member };
    }
    // A Barista someone started is never taken over, even after it gave up: their spec would be lost.
    if (current && !current.spec.session) {
      return { joined: false, member, reason: `a ${current.spec.agent ?? "pi"} Barista someone started already serves ${current.spec.dir}` };
    }
    if (current) this.dropSession(current, `a newer Codex session (${r.thread}) joined`, true);
    this.start({ dir, agent: "codex", tui: true, thread: r.thread, session: { parent: r.parent } });
    this.watchSessions();
    return { joined: true, member };
  }

  /** #469: the agent `dir` names: its `.cafe`'s realpath, or the directory itself when it has none. */
  agentKey(dir: string): string {
    return this.cafeFileOf(resolve(dir)) ?? resolve(dir);
  }

  private cafeFileOf(dir: string): string | undefined {
    try {
      const file = findCafeFile(dir);
      return file ? realpathSync(file) : undefined;
    } catch {
      return undefined;
    }
  }

  private dropSession(w: Worker, why: string, replaced = false): void {
    this.log(`codex session ${w.spec.thread} in ${w.spec.dir}: ${why}; its member leaves`);
    if (!replaced) this.leave(identityOf(w), { reason: why, forget: true });
    this.kill(w);
    this.workers = this.workers.filter((x) => x !== w);
    if (!replaced) this.save();
  }

  /**
   * A joined session whose Codex parent is gone (reboot, crashed Codex daemon, a TUI run embedded that
   * died) ends without a `SessionEnd`: checked on restore and every 30 s while any joined member runs.
   */
  async checkSessions(): Promise<number> {
    const joined = this.workers.filter((w) => w.spec.session?.parent && !w.stopping);
    let dropped = 0;
    for (const w of joined) {
      const parent = w.spec.session!.parent!;
      const alive = (await readProcessStart(parent.pid)) === parent.lstart;
      // A rebind during the await replaced the worker or its parent: judge it at the next check.
      if (alive || !this.workers.includes(w) || w.spec.session?.parent !== parent) continue;
      this.dropSession(w, "its Codex process is gone");
      dropped++;
    }
    if (!this.workers.some((w) => w.spec.session?.parent)) this.unwatchSessions();
    return dropped;
  }

  private watchSessions(): void {
    if (this.sessionWatch || !this.workers.some((w) => w.spec.session?.parent)) return;
    this.sessionWatch = setInterval(() => void this.checkSessions(), SESSION_CHECK_MS);
    this.sessionWatch.unref?.();
  }

  private unwatchSessions(): void {
    clearInterval(this.sessionWatch);
    this.sessionWatch = undefined;
  }

  /** On-demand diagnostics only; executable and package paths stay inside this Host. */
  runtimeChanges(): RuntimeChange[] {
    return this.workers.flatMap((w) => {
      if (w.stopping || !w.child?.pid || w.child.exitCode !== null || w.child.signalCode !== null || !w.runtimeLaunch) return [];
      return runtimeChange(w.runtimeLaunch) ?? [];
    });
  }

  private guardGeneration = 0;
  private readonly guards = new Map<number, Worker>();

  /** Local registration evidence, for display only. No process lookups on a list read. */
  async observeRegistration(record: AgentRecord, current: () => boolean, online: () => boolean): Promise<void> {
    if (!record.supervisedSession || !record.pid || !record.agent || this.guards.size === 0) return;
    const before = this.guardGeneration;
    const pgid = await readProcessGroup(record.pid);
    const w = pgid === undefined ? undefined : this.guards.get(pgid);
    const team = w?.spec.team?.spec;
    if (!w || !w.guardGeneration || w.guardGeneration > before || w.stopping || !this.live(w) || !current()) return;
    if (record.agent !== (w.spec.agent ?? w.runtimeLaunch?.agent ?? this.runtimeKind(w)) ||
        record.team !== team?.name || record.teamChannel !== team?.channel || (team && (record.member ?? record.name) !== w.member)) return;
    w.registration = { address: record.address, online };
  }

  private live(w: Worker): boolean {
    return !!w.child && w.child.exitCode === null && w.child.signalCode === null;
  }

  private startup(w: Worker): WorkerStartup {
    if (w.retry) return { phase: "retrying", retryAt: w.retry.at };
    if (w.failed) return { phase: "needs_attention" };
    if (this.live(w) && w.registration?.online()) return { phase: "online", address: w.registration.address };
    return { phase: "starting" };
  }

  list(): WorkerInfo[] {
    return this.workers.map((w) => ({
      instanceId: w.instanceId,
      startup: this.startup(w),
      dir: w.spec.dir,
      ...(w.cwd || w.writeScope ? { cwd: w.cwd ?? w.writeScope?.path } : {}),
      ...(w.member ? { member: w.member } : {}),
      ...(w.rosterDir ? { rosterDir: w.rosterDir } : {}),
      ...(w.spec.session && w.spec.thread ? { joinedThread: w.spec.thread } : {}),
      agent: w.spec.agent ?? (w.spec.bin ?? this.piBin).split(/[\\/]/).pop()!,
      ...(w.spec.access === "workspace-write" ? { access: "workspace-write" as const } : {}),
      slot: w.slot,
      pid: w.child?.pid,
      restarts: w.restarts,
      startedAt: w.launchedAt,
      running: !!w.child && w.child.exitCode === null && w.child.signalCode === null,
      state: w.failed ? ("failed" as const) : w.child && w.child.exitCode === null && w.child.signalCode === null ? ("running" as const) : ("waiting" as const),
      ...(w.warning ? { warning: w.warning } : {}),
      ...(w.lastError ? { lastError: w.lastError } : {}),
      ...(w.failureCode ? { failureCode: w.failureCode } : {}),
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
    this.shuttingDown = true;
    this.unwatchSessions();
    const groups = this.workers.map((w) => w.child?.pid).filter((p): p is number => !!p);
    for (const w of this.workers) this.kill(w);
    const deadline = Date.now() + this.graceMs + 500;
    while (groups.some((g) => probeGroup(g) === "present") && Date.now() < deadline) await sleep(50);
    // A Store this Supervisor opened for itself (no daemon) closes with it; later process callbacks
    // see it closed and skip their snapshot writes.
    if (this.ownsStore) this.store.close();
  }

  // ---------------------------------------------------------------------------

  private scheduleLaunch(w: Worker, delay: number): void {
    clearTimeout(w.retry?.timer);
    const timer = setTimeout(() => {
      delete w.retry;
      if (w.stopping || this.shuttingDown) return;
      this.launch(w);
    }, delay);
    timer.unref?.();
    w.retry = { timer, at: Date.now() + delay };
  }

  /** Start it again after a delay, or give up after `failAfter` failed starts in a row. */
  private relaunch(w: Worker, failedStart: boolean, note?: (msg: string) => void, code?: WorkerFailureCode): void {
    const said = w.lastError?.split("\n")[0] ?? "no output";
    if (failedStart && ++w.quickFailures >= this.failAfter) {
      // Same failure every time: retrying forever only hides it (#82).
      w.failed = true;
      w.failureCode = code;
      note?.(`gave up after ${w.quickFailures} failed starts`);
      this.log(`barista ${w.spec.dir}#${w.slot} gave up after ${w.quickFailures} failed starts: ${said} (log: ${w.logPath})`);
      return;
    }
    if (failedStart && w.quickFailures === 1) this.log(`barista ${w.spec.dir}#${w.slot} failed to start: ${said}; retrying (log: ${w.logPath})`);
    this.scheduleLaunch(w, Math.min(60_000, this.backoffBaseMs * 2 ** w.restarts++));
  }

  private launch(w: Worker): void {
    if (this.shuttingDown || w.stopping) return;
    if (w.rosterDir) this.onTeamRunChanged?.();
    // Two processes never use one identity, and what a stopped member left is ended first.
    const identity = identityOf(w);
    const left = this.files.left(identity);
    if (left || this.stoppingGroup(identity) !== undefined) {
      if (left) this.finishLeave(identity);
      this.scheduleLaunch(w, EXIT_DRAIN_MS);
      return;
    }
    if (w.writeScope) {
      const scope = w.writeScope;
      const retiring = this.reservedWriter(scope);
      if (retiring) {
        this.scheduleLaunch(w, EXIT_DRAIN_MS);
        return;
      }
      try {
        const current = captureWriteScope(realpathSync(scope.path));
        if (!sameWriteDirectory(scope, current) ||
          this.workers.some((other) => other !== w && other.writeScope && writeScopesOverlap(current, other.writeScope))) {
          throw new Error("the write-enabled worker's directory changed or overlaps another writer");
        }
      } catch (err) {
        w.failed = true;
        w.lastError = `${(err as Error).message}. Check ${scope.path} and start the worker again.`;
        return;
      }
    }
    let bin = this.workerBin(w);
    const runtime = this.runtimeKind(w);
    // Only the cafe extension in Pi/OMP holds a read-only worker to its tools; any other binary would
    // run with its default ones. A test-only fixture binary is trusted as it is.
    if (!runtime && !w.spec.agent && w.spec.access !== "workspace-write" && !this.trustUnverifiedRuntime) {
      w.failed = true;
      w.failureCode = "unsupported_runtime";
      w.lastError = `read-only worker binary '${bin}' is not a supported Pi/OMP runtime. Use pi, omp, or a native Codex/Claude worker; a custom read-only binary is never launched with the default tool set.`;
      this.log(`worker ${bin}: unsupported read-only runtime`);
      this.save();
      return;
    }
    if (runtime) {
      const found = findExecutable(bin, this.env.PATH ?? "");
      if (!found) {
        // It may be in the middle of an update, so this gets the same few tries as any failed start.
        w.lastError = `${runtime} was not found: no '${bin}' executable on the daemon's PATH`;
        this.relaunch(w, true, undefined, "not_found");
        return;
      }
      bin = found;
    }
    this.spawn(w, bin, runtime);
  }

  /** #344: Pi or OMP by executable name, else by the installed package that owns the executable. */
  private runtimeKind(w: Worker): "pi" | "omp" | undefined {
    if (w.spec.agent) return undefined;
    const bin = this.workerBin(w);
    return agentKind(bin) ?? runtimeOf(bin, w.writeScope?.path ?? w.cwd ?? w.spec.dir, this.env.PATH);
  }

  private workerBin(w: Worker): string {
    return w.spec.agent ? process.execPath : (w.spec.bin ?? this.piBin);
  }

  /** The runtime argv after the binary and GUARD. */
  private runtimeArgs(w: Worker, kind = this.runtimeKind(w), extension = this.extension): string[] {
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
    const tools = !kind ? ["-e", extension]
      : w.spec.access === "workspace-write" ? isolationArgs(kind, extension) : readonlyToolArgs(kind, extension);
    // A member goes on with its conversation after a restart. Only Pi and OMP are known to have one.
    const session = kind ? ["--session-dir", this.files.conversation(identityOf(w), [kind, workDir, w.spec.access ?? "read-only"]), "--continue"] : ["--no-session"];
    return ["--mode", "rpc", ...session, ...tools, ...(w.spec.args ?? [])];
  }

  private spawn(w: Worker, bin: string, runtime: "pi" | "omp" | undefined): void {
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
    const args = [GUARD, bin, ...this.runtimeArgs(w, runtime)];
    const env = workerEnv(this.env, {
      ...(w.member && w.spec.team ? {
        CAFE_TEAM_MEMBER: w.member, CAFE_TEAM_DIR: w.rosterDir!, CAFE_TEAM_LAUNCH_SPEC: JSON.stringify(w.spec.team.spec),
      } : {}),
      // Where the agent belongs, for `leftoverProcesses`: encoded, as a path may hold a space.
      CAFE_AGENT_DIR: encodeURIComponent(w.rosterDir ?? w.spec.dir),
      CAFE_AGENT_RESUME_FILE: this.files.state(identityOf(w)),
      ...(runtime && w.spec.access !== "workspace-write" ? { CAFE_READONLY_TOOLS: READONLY_TOOLS[runtime] } : {}),
    });
    w.runtimeLaunch = runtime ? observeRuntimeLaunch(runtime, bin, workDir, env.PATH) : undefined;
    // fd 3 is the guard's parent-death pipe: we keep our end open and never write to it.
    const child = spawn(process.execPath, args, { cwd: workDir, env, stdio: ["pipe", "pipe", "pipe", "pipe"], detached: true });
    w.child = child;
    w.guardGeneration = ++this.guardGeneration;
    if (child.pid) this.guards.set(child.pid, w);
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
      note(message ?? `exited code=${code} signal=${signal}`);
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
      if (pgid && this.guards.get(pgid) === w) this.guards.delete(pgid);
      delete w.registration;
      w.child = undefined;
      if (w.rosterDir) this.onTeamRunChanged?.();
      delete w.runtimeLaunch;
      delete w.dialogCancellations;
      w.startedAt = undefined;
      this.saveRuntime();
      if (w.stopping) return;
      const failedStart = (code ?? 1) !== 0 && !!w.launchedAt && Date.now() - w.launchedAt < this.quickExitMs;
      if (message) w.lastError = message;
      else if (code !== 0 || signal) {
        w.lastError = explain(w.tail, `exited code=${code} signal=${signal}`);
      }
      if (!failedStart) w.quickFailures = 0;
      // Reset backoff after a healthy minute; never hot-loop (a missing binary backs off like any crash).
      if (w.launchedAt && Date.now() - w.launchedAt > 60_000) w.restarts = 0;
      this.relaunch(w, failedStart, note);
    };
    // A spawn error (missing binary, bad cwd) has no `exit`; without this path the record stayed
    // "waiting" forever and later `team start` calls considered the member present (v4-11 review).
    child.on("error", (err) => retire(null, null, `spawn error: ${err.message}`));
    child.on("exit", (code, signal) => retire(code, signal));
  }

  private kill(w: Worker): void {
    w.stopping = true;
    clearTimeout(w.retry?.timer);
    delete w.retry;
    delete w.registration;
    const child = w.child;
    if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
    const pgid = child.pid;
    this.stoppingIdentities.set(pgid, identityOf(w));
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
    const entries: RuntimeEntry[] = Object.values(this.store.state.map<RuntimeEntry>("barista_runtime"));
    try {
      for (const state of Object.values(this.syncStates())) for (const group of state.intent?.affectedGroups ?? []) {
        if (!entries.some((entry) => entry.pid === group.pid)) entries.push({ dir: state.intent!.fromPath, slot: 1, pid: group.pid, startedAt: group.startedAt, writeScope: group.scope });
      }
    } catch {
      skipped.push(`team sync states: unreadable`);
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
    this.persistQuietly("worker groups", () => this.store.state.replaceMap("barista_runtime", Object.fromEntries([...entries].map(([pid, entry]) => [String(pid), entry]))));
  }

  /**
   * The saved specs and live process groups are snapshots rewritten on every change, often from a
   * process callback (an exit, a probe result) where a throw would be an uncaught exception (review
   * I6). A failed write is logged and the next change writes the whole snapshot again; after the
   * Store is closed (shutdown) there is nothing to write to.
   */
  private persistQuietly(what: string, write: () => void): void {
    if (this.store.isClosed) return;
    try {
      this.store.durably(write);
    } catch (error) {
      this.log(`cannot save ${what}: ${(error as Error).message}`);
    }
  }

  private save(): void {
    // Plain workers keep one spec per directory. Team workers collapse to one spec per roster whose
    // members are exactly the workers this supervisor owns right now: stopping dev1 must not leave
    // dev1 in dev2's saved spec, and a partial `team start` must not shrink the restored set.
    const plain = new Map<string, BaristaSpec>();
    const teams = new Map<string, { meta: TeamSpec; members: TeamMember[] }>();
    for (const w of this.workers) {
      if (!w.rosterDir) {
        plain.set(workerKey(w), w.spec);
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
    this.persistQuietly("Barista specs", () => this.store.state.replaceList("barista_specs", specs));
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
