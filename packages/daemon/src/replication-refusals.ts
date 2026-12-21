import type { ThreadEnvelope } from "@cafe/protocol";
import type { DaemonState } from "./store/daemon-state.ts";
import type { LinkMode } from "./store/log-links.ts";

/** A closed Order's skipped route needs exact history evidence, even if the same page comes again. */
export const CLOSED_HISTORY = "closed_history";

/** One event another Host sent that this Host refused: history this Home does not have. */
export interface Refusal {
  eventId: string;
  threadId?: string;
  orderId?: string;
  type?: string;
  code: string;
  message: string;
  /** The Host it came from. */
  from?: string;
  /** The log link it came over; absent for a live relay. */
  mode?: LinkMode;
  at: number;
}

export interface RefusalSummary {
  count: number;
  byCode: Record<string, number>;
  /** The newest few, oldest first. */
  recent: Refusal[];
}

/** Skips that are expected, not lost history: a deleted Thread, a Thread this Host never joined. */
const EXPECTED = new Set(["tombstoned", "orphan", "orphan_expired"]);
const RECENT = 5;

/**
 * Round 169: the events this Host refused from other Hosts, kept in `cafe.db`
 * (`state_replication_refusals`, keyed by eventId, oldest first) so the evidence survives a restart
 * and `cafe doctor` can name it. A refusal goes when:
 * - the same event is stored after all; the daemon reads each refusing log link again from its start
 *   on every start while refusals of that link remain (`modes()`), so a release that accepts the
 *   event stores it then;
 * - its Thread is deleted here;
 * - it is older than the retention window (`sweep()`).
 * At most `max` are kept; the oldest go first. The rows are mirrored in memory (normally none), so
 * the per-event check is one Map lookup and health reads no rows.
 */
export class ReplicationRefusals {
  readonly max: number;
  private readonly rows = new Map<string, Refusal>();
  private readonly byCode = new Map<string, number>();
  private readonly state: DaemonState;
  /** Run a write in the current write group (a savepoint inside a transaction). */
  private readonly write: (fn: () => void) => void;

  constructor(state: DaemonState, write: (fn: () => void) => void, max = 1000) {
    this.state = state;
    this.write = write;
    this.max = max;
    for (const refusal of Object.values(state.map<Refusal>("replication_refusals"))) this.add(refusal);
  }

  note(env: ThreadEnvelope | undefined, code: string, message: string, from?: string, mode?: LinkMode): boolean {
    if (EXPECTED.has(code) || typeof env?.eventId !== "string") return false;
    const held = this.rows.get(env.eventId);
    // A historical comparison must not replace a validation refusal or disable its normal retry.
    if (code === CLOSED_HISTORY && held && held.code !== CLOSED_HISTORY) return false;
    const refusal: Refusal = {
      eventId: env.eventId,
      ...(typeof env.threadId === "string" ? { threadId: env.threadId } : {}),
      ...(code === CLOSED_HISTORY && typeof env.orderId === "string" ? { orderId: env.orderId } : {}),
      ...(typeof env.event?.type === "string" ? { type: env.event.type } : {}),
      code, message: message.slice(0, 300), ...(from ? { from } : {}), ...(mode ? { mode } : {}), at: Date.now(),
    };
    const gone: string[] = [];
    this.write(() => {
      // A repeat moves to the newest place, in the table (a new row) as in memory.
      this.state.delete("replication_refusals", refusal.eventId);
      this.state.put("replication_refusals", refusal.eventId, refusal);
      gone.push(...this.state.trimMap("replication_refusals", this.max));
    });
    this.remove(refusal.eventId);
    this.add(refusal);
    for (const eventId of gone) this.remove(eventId);
    return true;
  }

  /** A consumed delivery can mean the close gate skipped it again. */
  resolve(eventId: string, consumed = false): void {
    const row = this.rows.get(eventId);
    if (!row || (consumed && row.code === CLOSED_HISTORY)) return;
    this.write(() => this.state.delete("replication_refusals", eventId));
    this.remove(eventId);
  }

  /** These Threads were deleted here: their refused events are not missing any more. */
  resolveThreads(threadIds: readonly string[]): void {
    if (!this.rows.size) return;
    const ids = new Set(threadIds);
    for (const r of [...this.rows.values()]) if (r.threadId && ids.has(r.threadId)) this.resolve(r.eventId);
  }

  /** At start: forget refusals past the retention window or of a Thread deleted here. */
  sweep(isDeleted: (threadId: string) => boolean, retentionDays: number | undefined, now = Date.now()): void {
    const cutoff = retentionDays ? now - retentionDays * 24 * 3600_000 : undefined;
    for (const r of [...this.rows.values()]) {
      if ((cutoff !== undefined && r.at < cutoff) || (r.threadId && isDeleted(r.threadId))) this.resolve(r.eventId);
    }
  }

  /** The log links that refused something still missing: read again from their start. */
  modes(): Set<LinkMode> {
    return new Set([...this.rows.values()].flatMap((r) => (r.mode && r.code !== CLOSED_HISTORY ? [r.mode] : [])));
  }

  summary(): RefusalSummary {
    if (!this.rows.size) return { count: 0, byCode: {}, recent: [] };
    return { count: this.rows.size, byCode: Object.fromEntries(this.byCode), recent: [...this.rows.values()].slice(-RECENT) };
  }

  private add(refusal: Refusal): void {
    this.rows.set(refusal.eventId, refusal);
    this.byCode.set(refusal.code, (this.byCode.get(refusal.code) ?? 0) + 1);
  }

  private remove(eventId: string): void {
    const r = this.rows.get(eventId);
    if (!r) return;
    this.rows.delete(eventId);
    const n = (this.byCode.get(r.code) ?? 1) - 1;
    if (n > 0) this.byCode.set(r.code, n);
    else this.byCode.delete(r.code);
  }
}
