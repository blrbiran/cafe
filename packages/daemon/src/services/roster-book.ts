import type { TeamRecord } from "@cafe/protocol";
import type { DaemonState } from "../store/daemon-state.ts";
import { rosterKey, rosterSupersedes, teamContentHash } from "../teams/roster-store.ts";

/** What the book needs of the Store (#319 v9 rule 2: a service gets a narrow interface). */
export interface RosterStore {
  readonly state: DaemonState;
  durably<T>(fn: () => T): T;
  getKv<T>(key: string): T | undefined;
  setKv(key: string, value: unknown): void;
}

/**
 * Round 92 (#319 v9 Teams): the stored roster records. Round 96 (#319 v12 §3): they live in
 * `cafe.db` (`state_team_rosters`, keyed by `rosterKey`), which is their only copy. Every write commits before it returns (`Store.durably`), so
 * nothing is announced for a record that is not stored. Readers get a read-only view, cached until
 * any state write (`DaemonState.cached`): routing reads it several times per decision.
 */
export class RosterBook {
  private readonly store: RosterStore;
  private readonly log: (message: string) => void;
  private readonly onCommit?: () => void;
  /**
   * A saved roster set existed when the daemon started (review I3: read once, at `load`). A legacy
   * sync with no record is only trusted when there was nothing to read.
   */
  loaded = false;

  constructor(store: RosterStore, log: (message: string) => void, onCommit?: () => void) {
    this.store = store;
    this.log = log;
    this.onCommit = onCommit;
  }

  load(): void {
    this.loaded = this.store.getKv<boolean>("rosterBookLoaded") === true;
  }

  /** The stored records, read-only. Do not hold it across a write. */
  get view(): ReadonlyMap<string, TeamRecord> {
    return this.store.state.cached("team_rosters", () => new Map(Object.entries(this.store.state.map<TeamRecord>("team_rosters"))));
  }

  get(key: string): TeamRecord | undefined {
    return this.view.get(key);
  }

  values(): IterableIterator<TeamRecord> {
    return this.view.values();
  }

  /** A snapshot of the entries, safe to iterate while writing. */
  entries(): Array<[string, TeamRecord]> {
    return [...this.view];
  }

  /**
   * Store `rec` when it supersedes the stored record (identical content and older revisions lose).
   * Returns the replaced and stored records, or undefined. `durable`: a failed write throws.
   * Otherwise it is logged and nothing is stored (review I2: the database is the only copy, so a
   * record kept "in memory" would be announced without existing).
   */
  put(rec: TeamRecord, durable = false): { current?: TeamRecord; next: TeamRecord } | undefined {
    const key = rosterKey(rec);
    const current = this.view.get(key);
    const contentHash = teamContentHash(rec);
    if (!rosterSupersedes(current, rec, contentHash)) return undefined;
    const next: TeamRecord = { ...rec, contentHash };
    try {
      this.persist(() => this.store.state.put("team_rosters", key, next));
    } catch (err) {
      if (durable) throw err;
      this.log(`cannot save the team roster ${key}: ${(err as Error).message}`);
      return undefined;
    }
    return { current, next };
  }

  /** Make `next` the complete set (a roster CAS). Throws, storing nothing, when the write fails. */
  replace(next: ReadonlyMap<string, TeamRecord>): void {
    this.persist(() => this.store.state.replaceMap("team_rosters", Object.fromEntries(next)));
  }

  /** Drop records, in one commit. A failure is logged; the records stay. */
  deleteMany(keys: readonly string[]): void {
    if (!keys.length) return;
    try {
      this.persist(() => { for (const key of keys) this.store.state.delete("team_rosters", key); });
    } catch (err) {
      this.log(`cannot drop team rosters: ${(err as Error).message}`);
    }
  }

  /** The single write path (tests replace it to simulate a full disk). */
  persist(write: () => void): void {
    this.store.durably(() => {
      write();
      this.store.setKv("rosterBookLoaded", true);
    });
    this.onCommit?.();
  }
}
