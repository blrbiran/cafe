import type { SqliteDb } from "./core.ts";

/**
 * Round 96 (#319 v12 §3): the daemon's own state — Barista specs and live process groups, team sync
 * states, write scopes, relocations, rosters and member-path grants — one table per kind, in
 * `cafe.db`, which is its only copy. These used to be eight JSON files, each with its own read,
 * validation and atomic write, and no transaction across them.
 *
 * Two shapes, chosen by what the code actually keys on (review C1):
 *   - a list (`pos` key): ordered, may hold entries that share any field; rewritten whole;
 *   - a map (text key): one value per key, in insertion order; written by difference.
 * Statements only: callers run them inside `Store.durably`, which commits before it returns.
 */
export const STATE_LISTS = ["barista_specs", "team_write_scopes", "team_path_grants"] as const;
export const STATE_MAPS = ["barista_runtime", "team_sync", "team_relocated_roots", "team_rosters", "task_stops", "withdrawal_outbox", "withdrawn_orders", "owner_links", "barista_last", "replication_refusals"] as const;
export type StateList = (typeof STATE_LISTS)[number];
export type StateMap = (typeof STATE_MAPS)[number];

export function stateSchema(): string {
  return [
    ...STATE_LISTS.map((t) => `CREATE TABLE IF NOT EXISTS state_${t} (pos INTEGER PRIMARY KEY, value TEXT NOT NULL);`),
    // Ordinary rowid tables on purpose: a map reads back in insertion order (an upsert keeps the
    // row), which is the order the JSON objects had and the order `restore` starts rosters in.
    ...STATE_MAPS.map((t) => `CREATE TABLE IF NOT EXISTS state_${t} (key TEXT PRIMARY KEY, value TEXT NOT NULL);`),
    "CREATE TABLE IF NOT EXISTS state_team_sync_dropped (at INTEGER NOT NULL, value TEXT NOT NULL);",
  ].join("\n");
}

/** The state files a home may still hold, migrated once by `state-files.ts`. */
export type StateFile = "baristas.json" | "baristas.runtime.json" | "team-write-scopes.json" | "team-sync.json" | "team-sync.dropped.json" | "team-relocations.json" | "teams.json" | "team-path-grants.json";

const utf8 = new TextDecoder();

/**
 * A map key read back whole. Keys may hold NUL (`task_stops` is keyed `threadId\0orderId`), and
 * Node 22's `node:sqlite` returns a TEXT column as a C string, cut at the first NUL (Node 24 does
 * not). The stored bytes are always whole, so reading the key as a BLOB is enough on every version.
 */
function textOf(key: Uint8Array): string {
  return utf8.decode(key);
}

export class DaemonState {
  private readonly db: SqliteDb;
  /**
   * Review C1/I1 (§3.8): a read cache is valid while nothing has written state since it was filled —
   * `epoch` moves on every state write in this process and on every `durably` rollback, `PRAGMA
   * data_version` moves when another connection commits — and never while a `durably` body runs
   * (its reads may see its own uncommitted rows).
   */
  private epoch = 0;
  writing = false;
  /** Set by `Store.close()`: a late callback during shutdown gets the last value read, never the closed handle. */
  closed = false;
  private readonly cache = new Map<string, { epoch: number; version: number; value: unknown }>();

  constructor(db: SqliteDb) {
    this.db = db;
  }

  /** Something changed or was rolled back: every cached read is stale. */
  invalidate(): void {
    this.epoch++;
  }

  /** `read()`'s result, reused until any state write (here or on another connection). */
  cached<T>(key: string, read: () => T): T {
    if (this.writing) return read();
    if (this.closed) {
      const last = this.cache.get(key);
      if (last) return last.value as T;
      throw new Error("the store is closed");
    }
    const version = (this.db.prepare("PRAGMA data_version").get() as { data_version: number }).data_version;
    const hit = this.cache.get(key);
    if (hit && hit.epoch === this.epoch && hit.version === version) return hit.value as T;
    const value = read();
    this.cache.set(key, { epoch: this.epoch, version, value });
    return value;
  }

  /**
   * Review C2 (§3.8): a state file that could not be migrated keeps failing exactly where reading it
   * failed before, with its own message, until it is fixed and the daemon restarts.
   */
  check(file: StateFile): void {
    const row = this.db.prepare("SELECT value FROM kv WHERE key = ?").get(`stateFile:${file}`) as { value: string } | undefined;
    const mark = row ? JSON.parse(row.value) as string : undefined;
    if (mark?.startsWith("corrupt:")) throw new Error(mark.slice("corrupt:".length));
  }

  list<T>(table: StateList): T[] {
    return (this.db.prepare(`SELECT value FROM state_${table} ORDER BY pos`).all() as { value: string }[]).map((r) => JSON.parse(r.value) as T);
  }

  /** Replace the whole list (these lists are a team's members in size). */
  replaceList(table: StateList, values: readonly unknown[]): void {
    this.epoch++;
    this.db.prepare(`DELETE FROM state_${table}`).run();
    const insert = this.db.prepare(`INSERT INTO state_${table}(pos, value) VALUES (?, ?)`);
    values.forEach((value, pos) => insert.run(pos, JSON.stringify(value)));
  }

  map<T>(table: StateMap): Record<string, T> {
    const out: Record<string, T> = {};
    for (const row of this.db.prepare(`SELECT CAST(key AS BLOB) AS key, value FROM state_${table} ORDER BY rowid`).all() as { key: Uint8Array; value: string }[]) out[textOf(row.key)] = JSON.parse(row.value) as T;
    return out;
  }

  get<T>(table: StateMap, key: string): T | undefined {
    const row = this.db.prepare(`SELECT value FROM state_${table} WHERE key = ?`).get(key) as { value: string } | undefined;
    return row ? JSON.parse(row.value) as T : undefined;
  }

  put(table: StateMap, key: string, value: unknown): void {
    this.epoch++;
    this.db.prepare(`INSERT INTO state_${table}(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(key, JSON.stringify(value));
  }

  delete(table: StateMap, key: string): void {
    this.epoch++;
    this.db.prepare(`DELETE FROM state_${table} WHERE key = ?`).run(key);
  }

  /** Keep only the newest `keep` rows of a map (insertion order); the keys that went. */
  trimMap(table: StateMap, keep: number): string[] {
    this.epoch++;
    return (this.db.prepare(`DELETE FROM state_${table} WHERE rowid IN (SELECT rowid FROM state_${table} ORDER BY rowid DESC LIMIT -1 OFFSET ?) RETURNING CAST(key AS BLOB) AS key`).all(keep) as { key: Uint8Array }[]).map((r) => textOf(r.key));
  }

  /** Make the map equal `next`: rewrite the values that changed, delete the keys that went. */
  replaceMap(table: StateMap, next: Readonly<Record<string, unknown>>): void {
    const current = new Map((this.db.prepare(`SELECT CAST(key AS BLOB) AS key, value FROM state_${table}`).all() as { key: Uint8Array; value: string }[]).map((r) => [textOf(r.key), r.value]));
    for (const [key, value] of Object.entries(next)) {
      const json = JSON.stringify(value);
      if (current.get(key) !== json) this.put(table, key, value);
      current.delete(key);
    }
    for (const key of current.keys()) this.delete(table, key);
  }

  /** The team-sync archive: append only. */
  appendDropped(at: number, value: unknown): void {
    this.epoch++;
    this.db.prepare("INSERT INTO state_team_sync_dropped(at, value) VALUES (?, ?)").run(at, JSON.stringify(value));
  }

  dropped<T>(): Array<{ at: number; state: T }> {
    return (this.db.prepare("SELECT at, value FROM state_team_sync_dropped ORDER BY rowid").all() as { at: number; value: string }[]).map((r) => ({ at: r.at, state: JSON.parse(r.value) as T }));
  }
}
