import { Methods, type AgentRecord, type RoutingHint } from "@cafe/protocol";
import type { Peer } from "@cafe/protocol/peer";
import { HINT_WINDOW_MS, hintsFromSummary, identityOf } from "../hints.ts";

/** How long this Host's own hints are reused before a recompute even when nothing changed. */
const HINTS_MAX_AGE_MS = 3600_000;

/**
 * Everything the hints service reads from the Daemon. Each member is evaluated on every call
 * (#319 v9 rule 6): the Daemon's role, links and stop state change after construction.
 */
export interface RoutingHintsDeps {
  outcomeSummary(since: number): Parameters<typeof hintsFromSummary>[0];
  role(): { isRoot: boolean; rootOnline: boolean };
  children(): Iterable<Peer>;
  learn(): boolean;
  stopped(): boolean;
  log(message: string): void;
  intervalMs(): number;
}

/**
 * Round 92 (#319 v9 S3): routing hints (docs/specs/v2-1-routing-hints.md) — this Host's own hints
 * from its outcome history, the Root's network-wide hints on a child, and the Root's push of its
 * hints to children. Split out of `daemon.ts` with the state it alone owns.
 */
export class RoutingHints {
  private readonly deps: RoutingHintsDeps;
  /** Routing hints computed from this Daemon's own outcomes (agent_events). */
  private localHints: Record<string, RoutingHint> = {};
  private localHintsAt = 0;
  private dirty = true;
  /** Child side: the network-wide hints last pushed by the Root. */
  private rootHints?: Record<string, RoutingHint>;
  private pushed = "";
  private timer?: ReturnType<typeof setInterval>;
  /** Cost of the last recompute, for `/api/health` metrics. */
  private lastMs = 0;
  private lastRows = 0;

  constructor(deps: RoutingHintsDeps) {
    this.deps = deps;
  }

  /** Root: push hints to children every interval when they changed. */
  start(): void {
    if (!this.deps.role().isRoot) return;
    this.timer = setInterval(() => {
      try {
        this.push();
      } catch (err) {
        this.deps.log(`hints push failed: ${(err as Error).message}`);
      }
    }, this.deps.intervalMs());
    this.timer.unref?.();
  }

  stop(): void {
    clearInterval(this.timer);
  }

  /** An outcome was recorded or a Thread deleted: the next read recomputes. */
  invalidate(): void {
    this.dirty = true;
  }

  /** Child: the Root's hints (`undefined` when the uplink is gone). */
  setRootHints(hints: Record<string, RoutingHint> | undefined): void {
    this.rootHints = hints;
  }

  /** The last recompute's cost, for the health metrics. */
  cost(): { ms: number; rows: number } {
    return { ms: this.lastMs, rows: this.lastRows };
  }

  /** Hints from this Daemon's own outcomes, recomputed lazily. */
  own(): Record<string, RoutingHint> {
    const now = Date.now();
    if (!this.dirty && now - this.localHintsAt < HINTS_MAX_AGE_MS) return this.localHints;
    // Grouped in SQL (#68): pulling every row of the last week into JS blocked the event loop for a
    // quarter second on a busy Root, every 30 seconds, whether or not anything had changed.
    const started = performance.now();
    const rows = this.deps.outcomeSummary(now - HINT_WINDOW_MS);
    this.localHints = hintsFromSummary(rows, now);
    this.lastMs = performance.now() - started;
    this.lastRows = rows.length;
    this.localHintsAt = now;
    this.dirty = false;
    return this.localHints;
  }

  /** Hints by identity: the Root's network-wide view while it is online, else our own. */
  current(): Record<string, RoutingHint> {
    const { isRoot, rootOnline } = this.deps.role();
    if (!isRoot && rootOnline && this.rootHints) return this.rootHints;
    return this.own();
  }

  /** The hints for these routing candidates, keyed by agent id (`undefined` when learning is off or none apply). */
  hintsFor(candidates: AgentRecord[]): Map<string, RoutingHint> | undefined {
    if (!this.deps.learn()) return undefined;
    const all = this.current();
    const out = new Map<string, RoutingHint>();
    for (const c of candidates) {
      const h = all[identityOf(c)];
      if (h) out.set(c.agentId, h);
    }
    return out.size ? out : undefined;
  }

  /** Root: push hints to every child when they changed, or to one newly connected child (`force`). */
  push(force?: Peer): void {
    if (!this.deps.role().isRoot) return;
    if (this.deps.stopped()) return; // #227: a tick that races stop() must not touch the closed store
    const hints = this.own();
    if (force) return force.notify(Methods.hintsUpdate, { hints });
    const json = JSON.stringify(hints);
    if (json === this.pushed) return;
    this.pushed = json;
    for (const child of this.deps.children()) child.notify(Methods.hintsUpdate, { hints });
  }
}
