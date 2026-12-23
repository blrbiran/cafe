import { join } from "node:path";
import { RpcError } from "@cafe/protocol/peer";
import { maintenanceHeld, tryMaintenanceLock } from "./maintenance-lock.ts";
import { preflight, type StagedRelease } from "./stage.ts";
import { backUpDatabase, logEntry, updateState, type HandoverReason } from "./state.ts";

/** What the handover needs from the running daemon process (injected: tests run it without one). */
export interface HandoverHost {
  home: string;
  /** The version this process runs, and the highest schema its code opens. */
  version: string;
  schema: number;
  /** This code's own `bin/cafe.js` and the `daemon run` options it was started with (spec §3.1). */
  fromBin: string;
  options: string[];
  /** No Order this daemon owns is open and no local agent is busy (spec §3.5). */
  quiet(): boolean;
  /** Refuse new Orders and wait for open ones (bounded). */
  drain(timeoutMs: number): Promise<unknown>;
  /** The shutdown sequence, keeping the PID marker; `whileLeaseHeld` runs once the database is closed. */
  shutdownForHandover(whileLeaseHeld: () => void): Promise<void>;
  /** A person asked this process to stop (SIGTERM, /api/shutdown) at any point so far. */
  stopRequested(): boolean;
  execve(file: string, args: string[]): never;
  exit(code: number): never;
  log(message: string): void;
  /** Wait (cancellable by a stop); tests pass a fast one. */
  sleep(ms: number): Promise<void>;
}

export type HandoverStatus =
  | { state: "idle" }
  | { state: "preparing"; reason: HandoverReason }
  | { state: "waiting"; to: string; why: "busy" | "maintenance"; since: number }
  | { state: "committing"; to: string };

const QUIET_POLL_MS = 30_000;
const DRAIN_MS = 30_000;

/** Whether this Node can replace the process image (Node ≥ 22.15; experimental). */
export const canExecve = (): boolean => typeof (process as { execve?: unknown }).execve === "function";

/**
 * Round 172 (#27 A2, spec §3.3): hand this daemon over to another staged release in place. One at a
 * time. `start` resolves once the release is staged and passed preflight (nothing has stopped yet); the
 * rest runs in the background and ends in `execve` (or, on a stop or a failure before the commit, in
 * a normal stop or an idle daemon).
 */
export class Handover {
  status: HandoverStatus = { state: "idle" };
  private readonly host: HandoverHost;

  constructor(host: HandoverHost) {
    this.host = host;
  }

  /** The version this process runs. */
  get version(): string {
    return this.host.version;
  }

  /** Draining for a handover: the daemon refuses new Orders. */
  get committing(): boolean {
    return this.status.state === "committing";
  }

  async start(prepare: () => Promise<StagedRelease>, opts: { reason: HandoverReason; waitQuiet: boolean; onFailed?: (error: Error) => void }): Promise<{ to: string }> {
    if (!canExecve()) throw new RpcError("update_unsupported", `this Node (${process.versions.node}) cannot update cafe in place; install the release by hand`);
    if (this.status.state !== "idle") throw new RpcError("update_busy", "an update of this machine is already in progress");
    if (maintenanceHeld(this.host.home)) throw new RpcError("update_busy", "another cafe maintenance step (an update or a connector install) is running on this machine; try again shortly");
    this.status = { state: "preparing", reason: opts.reason };
    let release: StagedRelease;
    try {
      release = await prepare();
      if (release.version === this.host.version) throw new RpcError("bad_request", `this machine already runs cafe ${release.version}`);
      preflight(this.host.home, release);
    } catch (error) {
      this.status = { state: "idle" };
      throw error;
    }
    void this.commit(release, opts).catch((error: unknown) => {
      this.status = { state: "idle" };
      this.host.log(`update to ${release.version} did not start: ${(error as Error).message}`);
      opts.onFailed?.(error as Error);
    });
    return { to: release.version };
  }

  private async commit(release: StagedRelease, opts: { reason: HandoverReason; waitQuiet: boolean }): Promise<void> {
    const { host } = this;
    const to = release.version;
    const since = Date.now();
    let releaseLock: (() => void) | undefined;
    for (;;) {
      if (host.stopRequested()) throw new Error("this daemon is stopping");
      if (opts.waitQuiet && !host.quiet()) {
        this.status = { state: "waiting", to, why: "busy", since };
      } else if (!(releaseLock = tryMaintenanceLock(host.home))) {
        // Taken only now, after the quiet moment (review N3): starters must not wait through it.
        this.status = { state: "waiting", to, why: "maintenance", since };
      } else break;
      await host.sleep(QUIET_POLL_MS);
    }
    this.status = { state: "committing", to };
    host.log(`updating in place to cafe ${to}: draining`);
    let recorded = false;
    try {
      await host.drain(DRAIN_MS);
      // The copy and the trial record are written while this process still holds the writer lease, so
      // no starter can take the Home between them and the exec (code review M1).
      await host.shutdownForHandover(() => {
        if (host.stopRequested()) return;
        const backup = backUpDatabase(host.home, to, host.version);
        updateState(host.home, (s) => ({
          ...s,
          trial: { to, from: host.version, fromBin: host.fromBin, fromSchema: host.schema, pid: process.pid, reason: opts.reason, phase: "handover", at: Date.now(), ...(backup ? { backup } : {}), options: host.options },
        }));
        recorded = true;
      });
      if (host.stopRequested() || !recorded) {
        if (recorded) updateState(host.home, (s) => ({ ...s, trial: undefined }));
        return host.exit(0);
      }
    } catch (error) {
      // After the shutdown began there is no daemon left to return to: record why (the CLI waiting for
      // the outcome reads it, code review I6), exit, and let the next start run what ran before.
      const message = `stopped before the switch: ${(error as Error).message}`;
      host.log(`update to cafe ${to} ${message}`);
      try {
        updateState(host.home, (s) => ({ ...s, trial: undefined, log: logEntry(s, { at: Date.now(), action: opts.reason, ok: false, from: host.version, to, error: message }) }));
      } catch { /* the log line above stays */ }
      return host.exit(1);
    }
    try {
      host.execve(process.execPath, [process.execPath, ...process.execArgv, join(release.dir, "bin", "cafe.js"), "daemon", "run", ...host.options]);
    } catch (error) {
      updateState(host.home, (s) => ({ ...s, trial: undefined }));
      host.log(`could not start cafe ${to}: ${(error as Error).message}`);
      releaseLock?.();
      return host.exit(1);
    }
  }
}
