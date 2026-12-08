import { readFileSync } from "node:fs";
import { TeamRecord } from "@cafe/protocol";
import { persistRosterFile, rosterKey, rosterSupersedes, teamContentHash } from "../teams/roster-store.ts";

/**
 * Round 92 (#319 v9 Teams): the stored roster records and `teams.json`. Owns the records map, the
 * file, and whether a saved file was read at start (a legacy sync with no record is only trusted
 * when there was nothing to read). Readers get a read-only view; writes go through `put` (the
 * supersede rule), `replace` (durable: persisted before memory changes) or `delete` + `save`.
 */
export class RosterBook {
  private records = new Map<string, TeamRecord>();
  private readonly file: string;
  private readonly log: (message: string) => void;
  /** A saved `teams.json` was read at start. */
  loaded = false;

  constructor(file: string, log: (message: string) => void) {
    this.file = file;
    this.log = log;
  }

  /** Read `teams.json`; a missing or malformed file leaves the book empty and `loaded` false. */
  load(): void {
    try {
      const saved: unknown = JSON.parse(readFileSync(this.file, "utf8"));
      if (!Array.isArray(saved)) throw new Error("expected saved team records");
      const records = new Map<string, TeamRecord>();
      for (const record of saved) {
        const t = TeamRecord.parse(record);
        records.set(rosterKey(t), t);
      }
      this.records = records;
      this.loaded = true;
    } catch {
      // no saved rosters yet
    }
  }

  /** The live map, read-only. A later `replace` swaps it, so do not hold it across writes. */
  get view(): ReadonlyMap<string, TeamRecord> {
    return this.records;
  }

  get(key: string): TeamRecord | undefined {
    return this.records.get(key);
  }

  values(): IterableIterator<TeamRecord> {
    return this.records.values();
  }

  /** A snapshot of the entries, safe to iterate while deleting or storing. */
  entries(): Array<[string, TeamRecord]> {
    return [...this.records];
  }

  /**
   * Store `rec` when it supersedes the stored record (identical content and older revisions lose).
   * Durable: persisted before memory changes, and a write failure throws. Otherwise a failed save is
   * logged and memory keeps the record. Returns the replaced and stored records, or undefined.
   */
  put(rec: TeamRecord, durable = false): { current?: TeamRecord; next: TeamRecord } | undefined {
    const key = rosterKey(rec);
    const current = this.records.get(key);
    const contentHash = teamContentHash(rec);
    if (!rosterSupersedes(current, rec, contentHash)) return undefined;
    const next: TeamRecord = { ...rec, contentHash };
    if (durable) {
      const records = new Map(this.records);
      records.set(key, next);
      this.replace(records);
    } else {
      this.records.set(key, next);
      this.save();
    }
    return { current, next };
  }

  /** Persist `next` as the complete set, then adopt it. Throws (memory unchanged) when the write fails. */
  replace(next: Map<string, TeamRecord>): void {
    this.persist([...next.values()]);
    this.records = next;
  }

  /** Drop a record from memory; call `save()` after a batch. */
  delete(key: string): boolean {
    return this.records.delete(key);
  }

  /** Best-effort write of the current set; a failure is logged, not thrown. */
  save(): void {
    try {
      this.persist([...this.records.values()]);
    } catch (err) {
      this.log(`cannot save teams.json: ${(err as Error).message}`);
    }
  }

  /** The single write path (tests replace it to simulate a full disk). */
  persist(records: TeamRecord[]): void {
    persistRosterFile(this.file, records);
  }
}
