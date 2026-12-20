import type { ThreadEnvelope } from "@cafe/protocol";
import type { DaemonState } from "./store/daemon-state.ts";

/** One event another Host sent that this Host refused: history this Home does not have. */
export interface Refusal {
  eventId: string;
  threadId?: string;
  type?: string;
  code: string;
  message: string;
  /** The Host it came from. */
  from?: string;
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
 * and `cafe doctor` can name it. A refusal goes when the same event is stored after all (a repair,
 * a re-read). At most `max` are kept; the oldest go first.
 *
 * The rows are mirrored in memory (normally none), so the per-event check is one Map lookup and
 * health reads no rows.
 */
export class ReplicationRefusals {
  readonly max: number;
  private readonly rows = new Map<string, Refusal>();
  private readonly state: DaemonState;
  /** Run a write: in the caller's transaction when there is one, else in its own. */
  private readonly write: (fn: () => void) => void;

  constructor(state: DaemonState, write: (fn: () => void) => void, max = 1000) {
    this.state = state;
    this.write = write;
    this.max = max;
    for (const [eventId, refusal] of Object.entries(state.map<Refusal>("replication_refusals"))) this.rows.set(eventId, refusal);
  }

  note(env: ThreadEnvelope | undefined, code: string, message: string, from?: string): void {
    if (EXPECTED.has(code) || typeof env?.eventId !== "string") return;
    const refusal: Refusal = {
      eventId: env.eventId,
      ...(typeof env.threadId === "string" ? { threadId: env.threadId } : {}),
      ...(typeof env.event?.type === "string" ? { type: env.event.type } : {}),
      code, message: message.slice(0, 300), ...(from ? { from } : {}), at: Date.now(),
    };
    this.write(() => {
      this.state.put("replication_refusals", refusal.eventId, refusal);
      if (!this.rows.has(refusal.eventId) && this.rows.size >= this.max) {
        for (const gone of this.state.trimMap("replication_refusals", this.max)) this.rows.delete(gone);
      }
    });
    // A repeat keeps its place (an upsert keeps the row), as in the table.
    this.rows.set(refusal.eventId, refusal);
  }

  /** The event is stored here now: it is no longer missing. */
  resolve(eventId: string): void {
    if (!this.rows.has(eventId)) return;
    this.write(() => this.state.delete("replication_refusals", eventId));
    this.rows.delete(eventId);
  }

  summary(): RefusalSummary {
    const byCode: Record<string, number> = {};
    for (const r of this.rows.values()) byCode[r.code] = (byCode[r.code] ?? 0) + 1;
    return { count: this.rows.size, byCode, recent: [...this.rows.values()].slice(-RECENT) };
  }
}
