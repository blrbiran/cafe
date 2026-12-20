import type { SqliteDb } from "./core.ts";
import type { DaemonState } from "./daemon-state.ts";

/** One linked device: the person (owner-key digest) it acts as, and when it was linked. */
export interface OwnerLink {
  person: string;
  linkedAt: number;
}

/**
 * Spec 2026-12-19 one person §4.1: which owner credentials are one person on this Home. Each row
 * links a device's owner-key digest (a browser or phone) to the person's digest (the CLI key that
 * minted its pair code). Links are one level: a person is never itself a linked device, so
 * `person()` needs no chain walk.
 *
 * Kept in the `owner_links` state map. The daemon's Store creates missing maps on every open (Round
 * 167); a CLI or Connector opening an old Home first may not find it, so reads tolerate its absence. No
 * writer floor: an older release ignores the table, so links go dormant on a rollback and devices
 * act as themselves again. The rows (a handful per Home) are held in memory.
 */
export class OwnerLinks {
  private readonly links = new Map<string, OwnerLink>();
  private readonly db: SqliteDb;
  private readonly state: DaemonState;
  private readonly durably: <T>(fn: () => T) => T;

  /** `exists`: the table is there (an existing Home has none until its first link). */
  constructor(db: SqliteDb, state: DaemonState, durably: <T>(fn: () => T) => T, exists: boolean) {
    this.db = db;
    this.state = state;
    this.durably = durably;
    if (!exists) return;
    for (const [device, link] of Object.entries(this.state.map<OwnerLink>("owner_links"))) this.links.set(device, link);
  }

  /** The person a credential digest acts as (itself when not linked). */
  person(digest: string): string {
    return this.links.get(digest)?.person ?? digest;
  }

  /** Every credential digest of one person: the person and its linked devices. */
  digestsOf(person: string): string[] {
    const out = [person];
    for (const [device, link] of this.links) if (link.person === person) out.push(device);
    return out;
  }

  linked(device: string): boolean {
    return this.links.has(device);
  }

  /**
   * Link `device` to `person` (already canonical). `same`: the device is the person. `conflict`: it is
   * linked to someone else, or it is itself a person with devices; never replaced silently.
   */
  link(device: string, person: string, now = Date.now()): "linked" | "same" | "conflict" {
    if (device === person) return "same";
    // One level, enforced: a device is never anyone's person.
    if (this.links.has(person)) return "conflict";
    const current = this.links.get(device);
    if (current) return current.person === person ? "linked" : "conflict";
    if (this.digestsOf(device).length > 1) return "conflict";
    const link = { person, linkedAt: now };
    this.durably(() => {
      this.db.exec("CREATE TABLE IF NOT EXISTS state_owner_links (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
      this.state.put("owner_links", device, link);
    });
    this.links.set(device, link);
    return "linked";
  }

  unlink(device: string): boolean {
    if (!this.links.has(device)) return false;
    this.durably(() => this.state.delete("owner_links", device));
    this.links.delete(device);
    return true;
  }

  /** Remove every device of `person` (a lost phone); returns how many. */
  unlinkAll(person: string): number {
    const devices = this.digestsOf(person).slice(1);
    if (!devices.length) return 0;
    this.durably(() => { for (const device of devices) this.state.delete("owner_links", device); });
    for (const device of devices) this.links.delete(device);
    return devices.length;
  }
}
