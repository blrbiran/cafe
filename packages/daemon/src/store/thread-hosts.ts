import type { ThreadEnvelope } from "@cafe/protocol";
import type { SqliteDb } from "./core.ts";

/**
 * #319 v16 §3.2/§3.3: a change to the relevance cache, recorded in the open transaction's journal and
 * applied by the commit hook in order (a rollback drops it with the journal).
 * - `add`: a `thread_hosts` row this transaction inserted, with its `since` (stage 2's commit hook
 *   frames a row of this commit before the join as history, not as an entry; rev.7 I7, rev.8 M-1).
 * - `fill`: keys read inside the transaction (`whole`: the Thread's whole set, from a table read, which
 *   may include this transaction's rows) or another key of a Host already known (an alias).
 * - `drop`: the Thread was deleted.
 */
export type RelevanceEntry =
  | { kind: "add"; threadId: string; host: string; since: number }
  | { kind: "fill"; threadId: string; hosts: readonly string[]; whole: boolean }
  | { kind: "drop"; threadId: string };

/** How the module sees the Store's open transaction (the journal lives on the Store). */
export interface RelevanceJournal {
  inTransaction(): boolean;
  push(entry: RelevanceEntry): void;
  entries(): readonly RelevanceEntry[];
}

/** Threads whose Host set is cached (LRU). */
const CACHE_MAX = 4096;

/**
 * #319 v16 §3.3: which Hosts take part in a Thread (`thread_hosts`), durable so a Root's fan-out does
 * not depend on its in-memory registry. Only a Root writes it, in the transaction of the event that
 * made a Host relevant; a key is a Host's hostId when it has a binding, else its name, and this Host
 * is never written. Reads answer from an LRU cache plus the open transaction's journal; a miss reads
 * the table once (inside a transaction, through the journal, so nothing uncommitted is cached).
 */
export class ThreadHosts {
  private readonly db: SqliteDb;
  private readonly journal: RelevanceJournal;
  private readonly cache = new Map<string, Set<string>>();
  /** Threads whose Host set is cached (LRU); tests shrink it to evict (N6). */
  cacheMax = CACHE_MAX;
  /** Whether this Host writes rows (a Root); a child's events never make it read them. */
  enabled = false;
  /** This Host's keys (its name and hostId): never a row. */
  private readonly self = new Set<string>();
  /** The Host of a Thread's parent Order, when it has one (the daemon resolves it; §3.3 I6). */
  parentHostOf?: (threadId: string, env: ThreadEnvelope) => string | undefined;

  constructor(db: SqliteDb, journal: RelevanceJournal) {
    this.db = db;
    this.journal = journal;
  }

  setSelf(...keys: Array<string | undefined>): void {
    for (const key of keys) if (key) this.self.add(key);
  }

  isSelf(key: string): boolean {
    return this.self.has(key);
  }

  /** This Host's keys (its name, and its hostId once bound). */
  selfKeys(): string[] {
    return [...this.self];
  }

  /**
   * The keys of every Host relevant to a Thread: the cache and this transaction's adds and fills, or
   * one read of the table on a miss. Keys may be names, hostIds or both for one Host.
   */
  hostsOf(threadId: string): ReadonlySet<string> {
    let known = this.cache.get(threadId);
    if (known) {
      // LRU: a hit moves to the end.
      this.cache.delete(threadId);
      this.cache.set(threadId, known);
    }
    const pending = this.journal.inTransaction() ? this.pendingOf(threadId) : undefined;
    if (!known && !pending?.dropped) {
      const rows = (this.db.prepare("SELECT host FROM thread_hosts WHERE thread_id = ?").all(threadId) as Array<{ host: string }>).map((r) => r.host);
      if (this.journal.inTransaction()) this.journal.push({ kind: "fill", threadId, hosts: rows, whole: true });
      else this.remember(threadId, new Set(rows));
      known = new Set(rows);
      if (pending) for (const host of pending.hosts) known.add(host);
      return known;
    }
    if (!pending) return known ?? new Set();
    const merged = new Set(pending.dropped ? [] : known ?? []);
    for (const host of pending.hosts) merged.add(host);
    return merged;
  }

  /**
   * Make these Hosts relevant to a Thread, at the Root's rowid of the event doing it (inside that
   * event's transaction). A key already known under either of a Host's two keys writes nothing.
   */
  note(threadId: string, hosts: Iterable<string | undefined>, since: number): void {
    if (!this.enabled) return;
    let known: ReadonlySet<string> | undefined;
    for (const key of hosts) {
      if (!key || this.self.has(key)) continue;
      known ??= this.hostsOf(threadId);
      if (known.has(key)) continue;
      const identity = this.db.prepare("SELECT host_id AS hostId, host FROM host_identities WHERE host = ? OR host_id = ?").get(key, key) as { hostId: string; host: string } | undefined;
      const canonical = identity?.hostId ?? key;
      if (this.self.has(canonical) || (identity && this.self.has(identity.host))) continue;
      if (known.has(canonical) || (identity && known.has(identity.host))) {
        // Known under the Host's other key: remember this one too, so the next event asks nothing.
        this.journal.push({ kind: "fill", threadId, hosts: [key], whole: false });
      } else {
        this.db.prepare("INSERT OR IGNORE INTO thread_hosts(thread_id, host, since) VALUES (?, ?, ?)").run(threadId, canonical, since);
        this.journal.push({ kind: "add", threadId, host: canonical, since });
        if (canonical !== key) this.journal.push({ kind: "fill", threadId, hosts: [key], whole: false });
      }
      known = this.hostsOf(threadId);
    }
  }

  /** The Thread is being deleted (in the deleting transaction): its cache entry goes at COMMIT. */
  drop(threadId: string): void {
    this.journal.push({ kind: "drop", threadId });
  }

  /** The commit hook's first step: apply this transaction's entries to the cache, in order. */
  apply(entries: Iterable<RelevanceEntry>): void {
    for (const entry of entries) {
      if (entry.kind === "drop") {
        this.cache.delete(entry.threadId);
        continue;
      }
      const hosts = entry.kind === "add" ? [entry.host] : entry.hosts;
      const known = this.cache.get(entry.threadId);
      if (known) for (const host of hosts) known.add(host);
      // An add or alias for a Thread not cached is not the whole set: the next read fills it.
      else if (entry.kind === "fill" && entry.whole) this.remember(entry.threadId, new Set(hosts));
    }
  }

  /** The commit hook failed: nothing cached can be trusted, so every Thread is read again. */
  invalidateAll(): void {
    this.cache.clear();
  }

  /** Test surface: whether a Thread's Host set is cached, and with which keys. */
  cached(threadId: string): ReadonlySet<string> | undefined {
    return this.cache.get(threadId);
  }

  private remember(threadId: string, hosts: Set<string>): void {
    this.cache.delete(threadId);
    this.cache.set(threadId, hosts);
    if (this.cache.size > this.cacheMax) this.cache.delete(this.cache.keys().next().value!);
  }

  /** This transaction's entries for one Thread: the keys it added or read, and whether it dropped it. */
  private pendingOf(threadId: string): { hosts: Set<string>; dropped: boolean } | undefined {
    let found: { hosts: Set<string>; dropped: boolean } | undefined;
    for (const entry of this.journal.entries()) {
      if (entry.threadId !== threadId) continue;
      found ??= { hosts: new Set(), dropped: false };
      if (entry.kind === "drop") {
        found.hosts.clear();
        found.dropped = true;
      } else if (entry.kind === "add") found.hosts.add(entry.host);
      else for (const host of entry.hosts) found.hosts.add(host);
    }
    return found;
  }
}
