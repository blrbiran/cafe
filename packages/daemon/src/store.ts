import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, statSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { eventAssignments, orderReplyView, unresolvedAcceptedReply, type AgentRecord, type Order, type OrderAssignment, type OrderAssignmentReference, type ThreadEnvelope, type ThreadMeta } from "@cafe/protocol";
import { cacheStatements, envelopesOf, parseEnvelope } from "./store/core.ts";
import { CallerPrincipals } from "./store/principals.ts";
import { OwnerDeliveryData } from "./store/owner-delivery.ts";
import { PendingEvents, type MissingEventAuthority } from "./store/pending.ts";
import { PendingRelays } from "./store/pending-relays.ts";
import { LogReceived, ThreadRepairs, type LinkMode } from "./store/log-links.ts";
import { HISTORY_ROWS_SQL, LogScan } from "./store/log-scan.ts";
import { SearchIndex } from "./store/search.ts";
import { AgentRecords } from "./store/agents.ts";
import { ArtifactRecords } from "./store/artifacts.ts";
import { HostDirectory } from "./store/hosts.ts";
import { RecipientInbox } from "./store/inbox.ts";
import { orderOwnerSql, ThreadRows } from "./store/threads.ts";
import { OwnerLinks } from "./store/owner-links.ts";
import { DaemonState, stateSchema } from "./store/daemon-state.ts";
import { assertUsable, openSchema, SCHEMA_VERSION, type SchemaRun } from "./store/schema.ts";
import type { RecipientAssignmentReceipt, RecipientAssignmentRecord } from "./store/inbox.ts";
import { orderCloseView } from "./event-preparation.ts";
import { rememberEncoding } from "./wire.ts";
import { JournalMirror, type MirrorRow } from "./journal-mirror.ts";
import { InvariantError, PendingFull, StorageConflict } from "./store/errors.ts";
import { ThreadHosts, type RelevanceEntry } from "./store/thread-hosts.ts";
import { SqlOrderFacts, type OrderFacts } from "./order-facts.ts";
import { EVENT_COLUMN_NAMES, eventColumns, eventColumnValues } from "./event-columns.ts";

/** #410: one stopped task (never pruned; one small row per stopped task). */
export type TaskStopRecord = {
  threadId: string; orderId: string; requestedAt: number; requestedBy: string; operationId: string; applied?: true;
  /** Forwarded rows: the task's Home (the authenticated origin). Absent: this Home's own task. */
  host?: string;
  /** On the task's Home: the other Homes that reported Stopped. */
  confirmed?: string[];
  /** On the task's Home: every involved Home confirmed, so a restart forwards nothing. */
  settled?: true;
};
/** #401: Orders this Home deleted that other Homes must hear about, by Thread. */
export type WithdrawalOutbox = { threadId: string; orderIds: string[]; hosts: string[]; queuedAt: number };
/** #401: an Order its creator Home deleted, as that Home told this one. */
export type WithdrawnOrder = { host: string; at: number };
export { SCHEMA_VERSION };
/** #319 v16 §3.1: rowids per log epoch (an epoch's rows are `[n·EPOCH, (n+1)·EPOCH)`). */
const EPOCH = 2 ** 32;
/** Epoch numbers stay below this, so every rowid is an exact JS number (`n·EPOCH < 2^53`). */
const EPOCH_LIMIT = 2 ** 21;
/** An epoch this close to full opens the next one before the next unit (more than any unit inserts). */
const EPOCH_MARGIN = 2 ** 20;
/** At start, a home this close to the last epoch number renumbers its log first (§3.1). */
const EPOCH_START_RESERVE = 16;
/** The partial unique index on an origin's positions (`events_thread_origin_seq`) refused a row. */
const ORIGIN_SEQ_CONFLICT = /UNIQUE constraint failed: events\.thread_id, events\.origin_host, events\.origin_seq/;
/** The one statement that inserts an event row (§3.1: every insert goes through `insertEventRow`). */
const INSERT_EVENT_SQL = `INSERT INTO events(rowid, event_id, thread_id, order_id, seq, at, host, event_host_id, json, origin_host, origin_seq, ${EVENT_COLUMN_NAMES.join(", ")}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ${EVENT_COLUMN_NAMES.map(() => "?").join(", ")})`;
/** Round 93: how long new events wait before the search index catches up (one FTS transaction per burst). */
const SEARCH_CATCH_UP_MS = 100;
const SEARCH_PAGE = 500;

/** #319 v17 §3.A: the tombstone row read at `armLog` / after a delete, in memory. */
function tombstoneOf(row: { deletedAt: number; reason: string; orders: string | null }): Tombstone {
  let orders: string[] = [];
  if (row.orders) {
    try { const parsed = JSON.parse(row.orders); if (Array.isArray(parsed)) orders = parsed.filter((id): id is string => typeof id === "string"); } catch { /* a corrupt marker names no Orders */ }
  }
  return { deletedAt: row.deletedAt, reason: row.reason === "manual" ? "manual" : "retention", orders: new Set(orders) };
}

/**
 * Open `cafe.db` once it is known to be usable. Round 85 (#319 review): the Connector CLI opens its own
 * Store while the daemon runs; without a timeout the second writer fails instead of waiting.
 */
function openUsable(file: string, leased: boolean, beforeUpdate?: () => void): DatabaseSync {
  const open = () => {
    const db = new DatabaseSync(file, { timeout: 5000 });
    try {
      // One read transaction: another process may be creating this database right now.
      db.exec("BEGIN");
      const usable = assertUsable(db, leased);
      db.exec("COMMIT");
      return { db, ...usable };
    } catch (error) { db.close(); throw error; }
  };
  const first = open();
  if (!first.bridge || !beforeUpdate) return first.db;
  // Copying a SQLite file drops this process's locks on it, so no connection may be open meanwhile.
  first.db.close();
  beforeUpdate();
  return open().db;
}

/** The assignments an envelope claims, by the append conflict check's own rule. */
function assignmentsOf(env: ThreadEnvelope): Array<OrderAssignment | OrderAssignmentReference> {
  const event = env.event;
  // A creation names assignments only for the Order it creates (v14 L9: `order.created` may carry them).
  if ((event.type === "order.created" || event.type === "order.replaced") && (event.order.orderId !== env.orderId || event.order.threadId !== env.threadId)) return [];
  return eventAssignments(event);
}

export type { RecipientAssignmentReceipt, RecipientAssignmentRecord };
export { InvariantError, PendingFull, StorageConflict };

/** #319 v16 §3.2: one event row a transaction inserted (origin from the columns, not the JSON). */
export interface JournalRow {
  rowid: number;
  threadId: string;
  originHost: string;
  originSeq: number | null;
  json: string;
  /** The event's own time (`env.at`; the `joinAt` of a frame's `prior`, rev.8 M-2). */
  at: number;
  /** #319 v16 §4.2: the Host link this row was received over (absent for a row written here). */
  via?: object;
}

/** #319 v16 §3.1, §4.4: the sender's log identity — its id and its current epoch, if it ever opened one. */
export interface LogIdentity {
  id: string;
  epoch?: { n: number; run: string };
}

export interface StoreOptions {
  /**
   * Only the daemon passes it, after it holds the writer lease: it may bring an older database to this
   * release's schema. Every opener creates a new one whole.
   */
  migrate?: boolean;
  /** Runs before an older database is changed, with no connection open (the daemon copies the files). */
  beforeUpdate?: () => void;
  /** This Host's name (the daemon's), so the steps that must skip this Host can (§3.3). */
  host?: string;
  /** Tests only: smaller epochs, a lower epoch-number limit and margin, to reach their edges (§3.1). */
  epoch?: { size?: number; limit?: number; margin?: number };
}
export type { MissingEventAuthority };

/**
 * #319 v17 §3.A (schema v7): why a Thread was deleted here, and (for a person's delete) the Orders
 * that existed at the deletion. A `retention` tombstone is a local space decision — another Host's
 * later activity may repair the history back. A `manual` one is a person saying "this content is
 * unwanted": rows of the Orders listed in `orders` are refused however late they arrive, and the
 * tombstone is never pruned by the retention sweep.
 */
export type TombstoneReason = "retention" | "manual";
export interface Tombstone {
  deletedAt: number;
  reason: TombstoneReason;
  /** Order ids that existed at a manual deletion (`[]` for a retention prune). */
  orders: ReadonlySet<string>;
}


/** The exact-Order history markers, read together (Round 82). */
export interface OrderResultMarkers {
  reported: boolean;
  /** When the latest report was written. */
  reportedAt?: number;
  reportedChildren?: string[];
  finalReplyAt: number | undefined;
  /** Round 97: child Orders whose `subthread.closed` this Order recorded, and those before its last final. */
  closedChildren: string[] | undefined;
  finalReplyChildren: string[] | undefined;
  /** Round 120 (#304): the exact Order's latest final reply declared that no result exists yet. */
  resultPending?: true;
}

export interface StoredOrderAssignment {
  orderId: string;
  threadId: string;
  assignment: OrderAssignment | OrderAssignmentReference;
}

// Fail closed at capacity; evicting a receipt could let a replay inject accepted work twice.
const RECIPIENT_ASSIGNMENTS_MAX = 5000;
/** Wait conservatively past owner time so clock skew cannot erase a live acceptance receipt. */
const RECIPIENT_ASSIGNMENT_CLOCK_SKEW_MS = 5 * 60_000;

/**
 * The daemon's one authority (Round 95, #319 v11): every event, Thread row and piece of daemon state
 * lives in `cafe.db`. The per-Thread JSONL files under `sessions/` are a one-way mirror of `events`
 * (`journal-mirror.ts`), written asynchronously and never read back (ADR-0003 as amended).
 */
export class Store {
  private db: DatabaseSync;
  /** Round 91 (#319 v8 C): the recipient-side assignment inbox, its own domain module. */
  private readonly inbox: RecipientInbox;
  /** Round 92 (#319 v9 C): Host identities, invites and their redemptions. */
  readonly hosts: HostDirectory;
  /** Round 92 (#319 v9 C): attachment blob metadata (the blobs themselves live under `artifacts/`). */
  readonly artifacts: ArtifactRecords;
  /** Round 92 (#319 v9 C): per-Agent outcomes, external session mappings and the registry cache. */
  readonly agents: AgentRecords;
  /**
   * Round 92 (#319 v9 C): Thread metadata rows and everything derived from them — lists, channel
   * counters, the participant index, follow-up projection progress.
   */
  readonly threads: ThreadRows;
  /**
   * #319 v16 §3.3: which Hosts take part in each Thread (`thread_hosts`, written by a Root), with its
   * cache. Its entries ride this Store's journal, so a rollback never leaves them cached.
   */
  readonly threadHosts: ThreadHosts;
  /** #319 v16 §3.7: how far this Host has read each peer's log (stage 2's receiving side). */
  readonly logReceived: LogReceived;
  /** #319 v16 §3.7, §4.5: orphan repairs under way or interrupted. */
  readonly threadRepairs: ThreadRepairs;
  /** #319 v16 §4.4–§4.6: the log-shipping statements over `events` (page scan, `since`, batched holds). */
  readonly logScan: LogScan;
  /** Round 92 (#319 v9 C): which principal a caller credential (human / connector / operator) maps to. */
  readonly principals: CallerPrincipals;
  /** Round 92 (#319 v9 C): the owner's private delivery records (assignments, variants). */
  readonly ownerDelivery: OwnerDeliveryData;
  /** Round 92 (#319 v9 C): authenticated events waiting for their Order/assignment evidence. */
  readonly pending: PendingEvents;
  /** #319 v18 §3.F (protocol 7): relayed targets whose creation/assignment rows have not arrived yet. */
  readonly pendingRelays: PendingRelays;
  /** Round 96 (#319 v12 §3): the daemon's own state (Supervisor, rosters, path grants), one table each. */
  readonly state: DaemonState;
  /** Spec 2026-12-19 one person: which owner credentials are one person on this Home. */
  ownerLinks!: OwnerLinks;
  /**
   * Round 95 (#319 v11 §3): the one-way JSONL mirror. Only a Store that appends (the daemon's, under
   * the writer lease) ever schedules it; its cursor rides the next transaction (`flushMirrorCursor`).
   */
  readonly mirror: JournalMirror;
  /** The mirror file of each Thread this process appended to (memory only, Round 96 A6). */
  private readonly mirrorFiles = new Map<string, string>();
  private mirrorCursorDirty = false;
  /** A mirror kick is already queued for the open transaction's COMMIT. */
  private mirrorKickQueued = false;
  /** Open SAVEPOINT depth inside the outermost transaction (names stay unique). */
  private savepoints = 0;
  /** After-commit actions queued by the open transaction, in order (§3.2). */
  private readonly committed: Array<() => void> = [];
  /**
   * #319 v16 §3.2: the open outermost transaction's row journal — the event rows it inserted, in
   * order — and its relevance-cache entries (`store/thread-hosts.ts`). Both are cut back with
   * `committed` (one helper, `dropQueued`) and handed to the commit hook once the COMMIT succeeds.
   */
  private journal: JournalRow[] = [];
  private relevance: RelevanceEntry[] = [];
  /**
   * #319 v16 §3.2: called after a successful COMMIT with exactly that transaction's event rows,
   * after the relevance cache has taken its entries and before the gate opens and after-commit
   * actions run. Stage 2's link layer frames `log/append` from it (§4.3): it also gets the
   * transaction's relevance entries (a Host made relevant in this commit, at its `since`, rev.8 M-1)
   * and whether this was a group's COMMIT (the daemon releases its outbox itself after a standalone
   * transaction, which opens no gate).
   */
  onCommitted?: (journal: readonly JournalRow[], relevance: readonly RelevanceEntry[], grouped: boolean) => void;
  /** The commit hook threw (after its COMMIT): the link layer sends every live link back to paging. */
  onCommitHookFailed?: (grouped: boolean) => void;
  /**
   * #319 v16 §4.7: statements that ride the next outermost transaction, run right after its BEGIN in
   * a savepoint of their own (the log receiver writes its changed positions here).
   */
  onBegin?: () => void;
  /**
   * #319 v16 §4.2: the event being applied from a Host link, set by the daemon around the apply. The
   * row inserted for exactly this event records the link it came over (`via`); rows the apply writes
   * for other events (this Host's own, written in reaction) do not.
   */
  receiving?: { eventId: string; via: object };
  private commitHookFailures = 0;
  private afterCommitFailures = 0;
  private grouped = false;
  private draining = false;
  /**
   * #319 v18 §3.A: COMMIT wall time, for the daemon's ops histograms. Time is taken around the
   * `COMMIT` statement only (the durability point); a failed COMMIT is not sampled.
   */
  commitTiming?: (ms: number) => void;
  /** The daemon opens its outbound gate here, right after the group's COMMIT. */
  onGroupCommitted?: () => void;
  /** The daemon's fail-stop when a group's COMMIT fails. */
  onGroupFailed?: (error: Error) => void;
  private sink?: (message: string) => void;
  /** Messages from the constructor (schema rebuilds), held until a sink is set. */
  private readonly earlyLog: string[] = [];
  /** Optional diagnostic sink; the daemon passes its logger. Setting it writes the held messages. */
  get logMessage(): ((message: string) => void) | undefined {
    return this.sink ?? ((message) => { if (this.earlyLog.length < 100) this.earlyLog.push(message); });
  }
  set logMessage(sink: ((message: string) => void) | undefined) {
    this.sink = sink;
    if (sink) for (const message of this.earlyLog.splice(0)) sink(message);
  }
  readonly home: string;
  /** What this open did to the schema: `/api/health` tells an updated Home from a fresh one. */
  readonly schemaRun: SchemaRun;

  /** Whether this is the daemon's Store, under its writer lease (it may update the schema and arm the log). */
  private readonly migrate: boolean;
  /** This Host's name, from the daemon: `thread_hosts` never names it (§3.3). */
  private readonly selfHost: string | undefined;
  private readonly epochSize: number;
  private readonly epochLimit: number;
  private readonly epochMargin: number;
  /** #319 v16 §3.1: `armLog()` ran (the daemon's Store, under the writer lease). */
  private logArmed = false;
  /** An epoch is open for this run: `nextRowid` is the next rowid an inserted event gets. */
  private logOpen = false;
  private epochBase = 0;
  private nextRowid = 0;
  /**
   * #319 v16 §3.5 (rev.5 M-5): the tombstones, `threadId → { deletedAt, reason, orders }`. A miss
   * (almost every event) costs no statement; so does an event written after the deletion.
   * Round 103 (#319 v17 §3.A, schema v7): `reason` tells a retention prune (repairable) from a
   * person's delete ("this content is unwanted"); `orders` is the set of Orders that existed at a
   * manual deletion — a row of one of those is refused however late it arrives.
   */
  private readonly tombstones = new Map<string, Tombstone>();
  /** #319 v16 §4.5 (rev.9 CRIT-B): the repair marks, `threadId → "peer\0mode"` (read at `armLog()`). */
  private readonly repairs = new Map<string, Set<string>>();
  /**
   * #319 v18 §3.B.3: the next seq a Thread's append will take, and the next origin position, cached
   * across the two `MAX(...)` seeks every append used to run (14.5 µs of the grouped append). Only
   * `appendEvent` reads and advances them — `lastSeq` stays a committed-state query for its other
   * readers. Cleared on every rollback and every path that changes a Thread's rows outside append.
   */
  private readonly seqCache = new Map<string, number>();
  private readonly originSeqCache = new Map<string, number>();
  /** The daemon's fail-stop for an invariant the Store cannot continue past (rowid reuse, epochs used up). */
  onFatal?: (error: Error) => void;

  constructor(home: string, opts: StoreOptions = {}) {
    this.home = home;
    this.migrate = opts.migrate === true;
    this.epochSize = opts.epoch?.size ?? EPOCH;
    this.epochLimit = opts.epoch?.limit ?? EPOCH_LIMIT;
    this.epochMargin = opts.epoch?.margin ?? EPOCH_MARGIN;
    mkdirSync(join(home, "sessions"), { recursive: true });
    const file = join(home, "cafe.db");
    this.db = cacheStatements(openUsable(file, this.migrate, opts.beforeUpdate));
    this.hosts = new HostDirectory(this.db);
    this.artifacts = new ArtifactRecords(this.db);
    this.agents = new AgentRecords(this.db);
    this.threads = new ThreadRows(this.db);
    this.threadHosts = new ThreadHosts(this.db, {
      inTransaction: () => this.db.isTransaction,
      push: (entry) => { this.relevance.push(entry); },
      entries: () => this.relevance,
    });
    this.selfHost = opts.host;
    this.threadHosts.setSelf(opts.host);
    this.logReceived = new LogReceived(this.db);
    this.threadRepairs = new ThreadRepairs(this.db);
    this.logScan = new LogScan(this.db);
    this.principals = new CallerPrincipals(this.db);
    this.ownerDelivery = new OwnerDeliveryData(this.db);
    this.pending = new PendingEvents(this.db);
    this.pendingRelays = new PendingRelays(this.db);
    this.state = new DaemonState(this.db);
    this.inbox = new RecipientInbox(this.db, {
      get: <T>(key: string) => this.getKv<T>(key),
      set: (key: string, value: unknown) => this.setKv(key, value),
    });
    try {
      this.setPragmas();
      this.schemaRun = openSchema(this.db, this.migrate);
      // Round 167: a state map added in a later release needs no schema step: the daemon creates any
      // that are missing on every open (`IF NOT EXISTS`).
      if (this.migrate) this.db.exec(stateSchema());
    } catch (error) {
      try { this.db.close(); } catch { /* preserve the schema failure */ }
      throw error;
    }
    this.ownerLinks = new OwnerLinks(this.db, this.state, (fn) => this.durably(fn), this.hasTable("owner_links"));
    this.mirror = new JournalMirror(this.mirrorSource(), this.getKv<number>("journalMirrorRowid") ?? 0, {
      log: (m) => this.logMessage?.(m),
      onCursor: () => { this.mirrorCursorDirty = true; },
    });
  }

  /** What the JSONL mirror reads: short indexed statements, each its own implicit read. */
  private mirrorSource() {
    return {
      busy: () => this.db.isTransaction,
      rowsAfter: (rowid: number, limit: number) =>
        this.db.prepare("SELECT rowid AS r, thread_id AS threadId, seq, json FROM events WHERE rowid > ? ORDER BY rowid LIMIT ?").all(rowid, limit) as unknown as MirrorRow[],
      threadRowsAfter: (threadId: string, seq: number, limit: number) =>
        this.db.prepare("SELECT rowid AS r, thread_id AS threadId, seq, json FROM events WHERE thread_id = ? AND seq > ? ORDER BY seq LIMIT ?").all(threadId, seq, limit) as unknown as MirrorRow[],
      fileOf: (threadId: string) => this.mirrorFileOf(threadId),
      seqOf: (threadId: string, eventId: string) => this.seqOf(threadId, eventId),
      end: () => this.eventsEnd(),
      rowsPast: (rowid: number) => this.rowsPast(rowid),
    };
  }

  /**
   * #319 v16 §3.1 (rev.2 MINOR 4): rows committed after `rowid`. Within the newest row's epoch the
   * difference of rowids is the count; a cursor left in an older epoch adds the rows between it and
   * that epoch's base, counted once (health reads only, never on the commit path).
   */
  private rowsPast(rowid: number): number {
    const end = this.eventsEnd();
    if (end <= rowid) return 0;
    const base = Math.floor(end / this.epochSize) * this.epochSize;
    if (rowid >= base - 1) return end - rowid;
    const older = (this.db.prepare("SELECT COUNT(*) AS n FROM events WHERE rowid > ? AND rowid < ?").get(rowid, base) as { n: number }).n;
    return end - (base - 1) + older;
  }

  /**
   * Round 96 (#319 v12 A6): a Thread's mirror file is its row's `meta.file`. Appends only remember it
   * in memory (no write per Thread per process).
   */
  private mirrorFileOf(threadId: string): string | undefined {
    const known = this.mirrorFiles.get(threadId);
    if (known) return known;
    const row = (this.db.prepare("SELECT json_extract(meta, '$.file') AS file FROM threads WHERE thread_id = ?").get(threadId) as { file: string | null } | undefined);
    if (row?.file && this.fileThreadId(row.file) === threadId) return row.file;
    // Review I6: events can commit before their Thread row (a replacement appends before the row is
    // written); after a crash in between, the file follows from the first event's day, the same
    // place `threadFile` puts it. No events: the Thread is gone.
    const first = this.db.prepare("SELECT at FROM events WHERE thread_id = ? ORDER BY seq LIMIT 1").get(threadId) as { at: number } | undefined;
    return first ? this.threadFile(threadId, first.at) : undefined;
  }

  /** Write the mirror's cursor (inside the transaction being opened, or on close). */
  private flushMirrorCursor(): void {
    if (!this.mirrorCursorDirty || !this.mirror) return;
    this.mirrorCursorDirty = false;
    this.setKv("journalMirrorRowid", this.mirror.cursor);
  }

  /** The daemon's start: write a mirror backlog a crash left, without waiting for the next append. */
  startJournal(): void {
    if (this.mirror.lag > 0) this.mirror.kick(0);
  }

  /** Resolve once every committed event has reached its JSONL file (tests, shutdown). */
  drainJournal(): Promise<void> {
    return this.mirror.drain();
  }

  private setPragmas(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      -- Round 90 (#319 v7 A4), restated in Round 95 (#319 v11 §3.6): this database is the only
      -- authority (the JSONL files are an unsynced mirror). With WAL at NORMAL a process crash loses
      -- nothing committed and nothing can corrupt; an OS crash or power loss may lose the last
      -- committed groups. See the v11 spec §3.6 for the FULL measurement.
      PRAGMA synchronous = NORMAL;
      -- 64 MiB page cache and a 256 MiB mmap keep the hot index pages resident without growing the
      -- process heap with SQLite's per-page allocations.
      PRAGMA cache_size = -64000;
      PRAGMA mmap_size = 268435456;
      PRAGMA temp_store = MEMORY;
    `);
  }

  /**
   * #319 v16 §3.3 (rev.2 M6, rev.4 I-B/M4): every Host already relevant to a Thread, from three
   * sources — the origins it holds, its assignments' target Hosts, and the Host of its parent Order —
   * keyed by hostId where a binding exists, never this Host, `since = 0`. Idempotent (`INSERT OR
   * IGNORE`). Run by a Root whose home has no complete table (a new one, or one that ran as a child
   * since); sets `threadHostsComplete` in the same transaction. The origins come from `events`; the
   * predicate is the partial index's, so this reads the index only.
   */
  private backfillThreadHosts(): void {
    const started = Date.now();
    const identities = this.db.prepare("SELECT host_id AS hostId, host FROM host_identities").all() as Array<{ hostId: string; host: string }>;
    const byName = new Map(identities.map((i) => [i.host, i.hostId]));
    const self = new Set<string>();
    if (this.selfHost) {
      self.add(this.selfHost);
      const own = byName.get(this.selfHost);
      if (own) self.add(own);
    }
    const insert = this.db.prepare("INSERT OR IGNORE INTO thread_hosts(thread_id, host, since) VALUES (?, ?, 0)");
    let rows = 0;
    const add = (threadId: string, key: string | null | undefined) => {
      if (!key) return;
      const canonical = byName.get(key) ?? key;
      if (self.has(key) || self.has(canonical)) return;
      rows += Number(insert.run(threadId, canonical).changes);
    };
    for (const r of this.db.prepare("SELECT DISTINCT thread_id AS threadId, origin_host AS host FROM events WHERE origin_host IS NOT NULL AND origin_seq IS NOT NULL").all() as Array<{ threadId: string; host: string }>) add(r.threadId, r.host);
    for (const r of this.db.prepare("SELECT e.thread_id AS threadId, e.json FROM events e WHERE e.event_id IN (SELECT event_id FROM event_assignments)").all() as Array<{ threadId: string; json: string }>) {
      const env = parseEnvelope(r.json);
      if (env) for (const a of this.assignmentsIn(env)) add(r.threadId, a.targetHostId);
    }
    const parents = this.db.prepare(`SELECT t.thread_id AS threadId, e.json FROM threads t
      JOIN events e ON e.thread_id = t.parent_thread_id AND e.order_id = t.parent_order_id AND e.type IN ('order.created', 'order.replaced')
      WHERE t.parent_thread_id IS NOT NULL AND t.parent_order_id IS NOT NULL`).all() as Array<{ threadId: string; json: string }>;
    for (const r of parents) {
      const env = parseEnvelope(r.json);
      if (env) add(r.threadId, env.eventHostId ?? env.host);
    }
    this.setKv("threadHostsComplete", true);
    if (rows) this.logMessage?.(`thread_hosts: backfilled ${rows} row(s) (${Date.now() - started} ms)`);
  }

  /**
   * #319 v16 §3.3 (rev.4 I-B): the daemon's start, before `armLog`. A child's events write no
   * `thread_hosts`, so a child drops `threadHostsComplete` (once); a Root that finds it missing (its
   * home ran as a child since the last backfill) backfills again before its first write.
   */
  prepareThreadHosts(root: boolean): void {
    const complete = this.getKv<boolean>("threadHostsComplete") === true;
    if (root && !complete) this.transaction(() => this.backfillThreadHosts());
    else if (!root && complete) this.transaction(() => this.deleteKv("threadHostsComplete"));
    this.threadHosts.enabled = root;
  }

  /**
   * Round 92 (#319 v9): the composition root's transaction primitive. Domain modules issue
   * statements and never `BEGIN` (v8 C); a write that spans several statements runs here so it is
   * one commit, not one WAL commit per statement.
   *
   * Round 93 (events/journal core §3.1): a nested call is a SAVEPOINT, so a body that catches a
   * nested write's exception (best-effort steps such as the search index) keeps none of that write's
   * partial statements. Only the outermost call commits; after-commit actions run then (§3.2).
   */
  transaction<T>(fn: () => T): T {
    if (this.db.isTransaction) {
      const name = `s${++this.savepoints}`;
      const queued = this.queuedMark();
      this.control(`SAVEPOINT ${name}`);
      try {
        const result = fn();
        this.control(`RELEASE ${name}`);
        return result;
      } catch (error) {
        this.dropQueued(queued);
        // SQLite may already have rolled the whole transaction back (SQLITE_FULL, IOERR): then
        // there is no savepoint left, and the original error is the one to report.
        if (this.db.isTransaction) {
          this.control(`ROLLBACK TO ${name}`);
          this.pending.invalidate();
          this.control(`RELEASE ${name}`);
        } else {
          this.lostWholeTransaction(error as Error);
        }
        throw error;
      } finally {
        this.savepoints--;
      }
    }
    this.control("BEGIN IMMEDIATE");
    let result: T;
    try {
      this.flushMirrorCursor();
      this.runBeginHook();
      result = fn();
      this.timedCommit();
    } catch (error) {
      this.dropQueued();
      this.pending.invalidate();
      if (this.db.isTransaction) this.control("ROLLBACK");
      throw error;
    }
    this.runCommitHook(false);
    this.mirror?.committed();
    this.runAfterCommit();
    return result;
  }

  /**
   * #319 v16 §4.7: right after an outermost BEGIN, the writes that ride the next transaction (the log
   * receiver's positions). A failure confined to the savepoint is only reported. If SQLite rolls
   * back the outer transaction, propagate the failure before its caller can write in autocommit.
   */
  private runBeginHook(): void {
    const hook = this.onBegin;
    if (!hook) return;
    try {
      this.transaction(hook);
    } catch (error) {
      if (!this.db.isTransaction) throw error;
      this.logMessage?.(`a write riding the transaction failed: ${(error as Error).message}`);
    }
  }

  /** Where a savepoint starts in the queues a rollback cuts back (after-commit actions, journal). */
  private queuedMark(): [number, number, number] {
    return [this.committed.length, this.journal.length, this.relevance.length];
  }

  /**
   * #319 v16 §3.2 (R7): the one place a rollback cuts the queued work back — the after-commit actions,
   * the row journal and the relevance entries together — to a savepoint's mark, or to nothing (a
   * ROLLBACK, a failed COMMIT, a transaction SQLite rolled back underneath us).
   */
  private dropQueued(mark: readonly [number, number, number] = [0, 0, 0]): void {
    this.committed.length = mark[0];
    this.journal.length = mark[1];
    this.relevance.length = mark[2];
    this.mirrorKickQueued = false;
    // #319 v18 §3.B.3: a rollback (or a lost whole transaction) un-does the rows the cached seq
    // counters were advanced past; recompute from the table next time.
    this.clearAppendCaches();
  }

  /** Drop both append caches (#319 v18 §3.B.3): the Thread seq and the per-origin position. */
  private clearAppendCaches(): void {
    this.seqCache.clear();
    this.originSeqCache.clear();
  }

  /** Forget one Thread's cached append counters (its rows were deleted or rebuilt). */
  private forgetAppendCache(threadId: string): void {
    this.seqCache.delete(threadId);
    const prefix = `${threadId}\u0000`;
    for (const key of this.originSeqCache.keys()) if (key.startsWith(prefix)) this.originSeqCache.delete(key);
  }

  /**
   * #319 v16 §3.2: right after a successful COMMIT. The relevance cache takes this transaction's
   * entries first (R1), then the hook sees its rows; the journal is empty afterwards either way. A
   * hook that throws costs the cache (every Thread is read again), never the committed data.
   */
  private runCommitHook(grouped: boolean): void {
    const journal = this.journal;
    const relevance = this.relevance;
    if (!journal.length && !relevance.length) return;
    this.journal = [];
    this.relevance = [];
    try {
      if (relevance.length) this.threadHosts.apply(relevance);
      if (journal.length) this.onCommitted?.(journal, relevance, grouped);
    } catch (error) {
      this.commitHookFailures++;
      this.threadHosts.invalidateAll();
      this.logMessage?.(`commit hook failed: ${(error as Error).message}`);
      // §3.2 (N28, stage 2): frames of this commit may be missing; live links page from their position.
      try {
        this.onCommitHookFailed?.(grouped);
      } catch { /* the hook's own failure is already reported */ }
    }
  }

  /** Commit hooks that threw since this Store opened (health). */
  get commitHookFailed(): number {
    return this.commitHookFailures;
  }

  /**
   * v10 review I1: SQLite rolled the whole transaction back underneath a savepoint (SQLITE_FULL,
   * IOERR). Everything queued after-commit is gone with it. Inside a group, the in-memory state of
   * every event of the group has already moved and its frames are held, so this is the same failure
   * as a failed group COMMIT: fail-stop. Leaving `grouped` set would let the next `group()` open a
   * fresh transaction that the queued `commitGroup` then commits, releasing frames for lost events.
   */
  private lostWholeTransaction(error: Error): void {
    this.dropQueued();
    this.pending.invalidate();
    if (!this.grouped) return;
    this.grouped = false;
    this.onGroupFailed?.(error);
  }

  /**
   * Transaction control through the statement cache: `exec` parses its SQL on every call, and with
   * savepoints a recorded event issues several of these (measured: `exec` was the top self-time item).
   * Savepoint names are per depth (`s1`, `s2`, …), so the cached set stays small.
   */
  private control(sql: string): void {
    this.db.prepare(sql).run();
  }

  /** Whether a transaction is open on this Store's connection (publication must wait for COMMIT). */
  get inTransaction(): boolean {
    return this.db.isTransaction;
  }

  /** Whether a group commit is open: outbound I/O is held by the daemon's gate until it commits. */
  get inGroup(): boolean {
    return this.grouped;
  }

  /** COMMIT with the ops timing around it (#319 v18 §3.A). A throw is not sampled. */
  private timedCommit(): void {
    const started = performance.now();
    this.control("COMMIT");
    this.commitTiming?.(performance.now() - started);
  }

  /**
   * #319 group commit (docs/superpowers/specs/2026-12-08-group-commit-design.md): run `fn` as one
   * savepoint of the current group, opening the group if none is open. The group commits in a
   * microtask, once the current callback's synchronous work is done, so several recorded events of
   * one callback share one COMMIT. Writes issued while the after-commit queue drains do not open a
   * group (review C1): they commit on their own, as before.
   */
  group<T>(fn: () => T): T {
    if (!this.db.isTransaction && !this.draining && !this.closed) {
      this.control("BEGIN IMMEDIATE");
      this.grouped = true;
      queueMicrotask(() => this.commitGroup());
      try {
        this.flushMirrorCursor();
        this.runBeginHook();
      } catch (error) {
        // Nothing of the group has run yet; give the lock back and report the write as failed.
        this.grouped = false;
        if (this.db.isTransaction) this.control("ROLLBACK");
        throw error;
      }
    }
    return this.transaction(fn);
  }

  /**
   * Commit the open group. A failed COMMIT is fail-stop (user decision, Round 93): in-memory state of
   * every event in the group has moved and nothing has left the process, so the daemon exits and
   * recovery rebuilds from what is durable. No after-commit action runs and the gate is not opened.
   */
  commitGroup(): boolean {
    if (!this.grouped) return true;
    this.grouped = false;
    try {
      this.timedCommit();
    } catch (error) {
      this.dropQueued();
      this.pending.invalidate();
      try {
        if (this.db.isTransaction) this.control("ROLLBACK");
      } catch { /* the original error is the one that matters */ }
      this.onGroupFailed?.(error as Error);
      return false;
    }
    // The gate opens as soon as the COMMIT is done: the contract is "nothing leaves before its
    // COMMIT", and the JSONL export is not the authority. Releasing only after the after-commit
    // drain made the first frame of a group wait for every export in it (measured up to 50 ms
    // under load, which tripped 300 ms test ack timeouts).
    this.runCommitHook(true);
    this.onGroupCommitted?.();
    this.mirror.committed();
    this.draining = true;
    try {
      this.runAfterCommit();
    } finally {
      this.draining = false;
    }
    return true;
  }

  /** Finish any preceding group before deciding a synchronous operation that must return after COMMIT. */
  flushBeforeDurableWrite(): void {
    if (this.closed) throw new Error("the store is closed");
    if (!this.db.isTransaction) return;
    if (!this.grouped || this.savepoints > 0) throw new Error("a durable write cannot run inside an open transaction body");
    if (!this.commitGroup()) throw new Error("the open group failed to commit");
  }

  /**
   * Round 96 (#319 v12 §3.4): run `fn` and have it committed by the time this returns — for the
   * daemon's own state, where a process side effect (spawn, kill, a reply naming the result) follows
   * the write, as it followed the old atomic file write. Outside a transaction this is
   * `transaction(fn)`. Between two units of an open group it commits the group first (the outbound
   * gate opens that much earlier; still nothing leaves before its COMMIT); a failed group COMMIT
   * throws here so the side effect does not happen. Called inside a transaction body it throws: the
   * caller would act before its write is durable.
   */
  durably<T>(fn: () => T): T {
    this.flushBeforeDurableWrite();
    this.state.writing = true;
    try {
      return this.transaction(fn);
    } catch (error) {
      this.state.invalidate();
      throw error;
    } finally {
      this.state.writing = false;
    }
  }

  /**
   * #319 v16 §3.1: allow this Store to open the event log. Only the daemon calls it, after the writer
   * lease and the Store's construction; it opens no epoch (`ensureLogOpen` does, on demand). A home
   * whose epoch numbers are nearly used up is renumbered first (rev.4 M1).
   */
  armLog(): void {
    if (!this.migrate) throw new InvariantError("log_not_open", "only the daemon's Store (opened with migrate) arms the event log");
    if (this.logArmed) return;
    const last = (this.db.prepare("SELECT COALESCE(MAX(n), 0) AS n FROM log_epochs").get() as { n: number }).n;
    if (last >= this.epochLimit - EPOCH_START_RESERVE) this.renumberLog();
    // rev.4 M4: only the daemon's Store holds the tombstones in memory (one read at arm time).
    for (const row of this.db.prepare("SELECT thread_id AS threadId, deleted_at AS deletedAt, reason, orders FROM deleted_threads WHERE origin_host = ''").all() as Array<{ threadId: string; deletedAt: number; reason: string; orders: string | null }>) {
      this.tombstones.set(row.threadId, tombstoneOf(row));
    }
    for (const mark of this.threadRepairs.all()) this.rememberRepair(mark.threadId, mark.peer, mark.mode);
    this.logArmed = true;
  }

  /**
   * #319 v16 §3.1 (rev.3 I2, rev.4 M2): open this run's log epoch if it is not open (or is nearly
   * full). Every entry point that inserts events calls it before it opens or joins a unit — before the
   * unit's first write. Open, it compares a flag and an integer and asserts where it was called.
   */
  ensureLogOpen(): void {
    if (!this.logArmed) throw new InvariantError("log_not_open", "the event log is not armed (only the daemon's Store inserts events)");
    if (this.db.isTransaction && (!this.grouped || this.savepoints > 0)) {
      throw new InvariantError("log_open_in_transaction", "ensureLogOpen must run before the unit opens, not inside a transaction body");
    }
    if (this.logOpen && this.nextRowid <= this.epochBase + this.epochSize - this.epochMargin) return;
    if (this.db.isTransaction) {
      // Between two units of an open group: the epoch's FULL commit cannot share a transaction.
      if (!this.commitGroup()) throw new Error("the open group failed to commit");
      // An after-commit action of that group may have recorded an event, opening the epoch already.
      if (this.logOpen && this.nextRowid <= this.epochBase + this.epochSize - this.epochMargin) return;
    }
    this.openEpoch();
  }

  /**
   * #319 v16 §4.4 (rev.8 I-6): the highest rowid epoch `n` handed out, as recorded (undefined: no
   * epoch row, or not recorded yet). The open epoch's is in memory, not here.
   */
  epochHi(n: number): number | undefined {
    const row = this.db.prepare("SELECT hi FROM log_epochs WHERE n = ?").get(n) as { hi: number | null } | undefined;
    return row?.hi ?? undefined;
  }

  /**
   * §4.4 (rev.8 I-6): the highest rowid epoch `k` handed out — the open epoch's from memory, a closed
   * one's as recorded (or, unrecorded, the highest that exists in its range). Undefined: none.
   */
  handedOutHi(k: number): number | undefined {
    if (this.logOpen && Math.floor(this.epochBase / this.epochSize) === k) return this.nextRowid > this.epochBase ? this.nextRowid - 1 : undefined;
    const recorded = this.epochHi(k);
    if (recorded !== undefined) return recorded;
    const row = this.db.prepare("SELECT MAX(rowid) AS hi FROM events WHERE rowid >= ? AND rowid < ?").get(k * this.epochSize, (k + 1) * this.epochSize) as { hi: number | null };
    return row.hi ?? undefined;
  }

  /** §4.4 (rev.8 I-6): record what the open epoch handed out so far (a clean stop, a deletion). */
  private recordOpenEpochHi(): void {
    if (this.logOpen && this.nextRowid > this.epochBase) this.raiseEpochHi(Math.floor(this.epochBase / this.epochSize), this.nextRowid - 1);
  }

  /** Record that epoch `n` handed out rowid `hi`; never lowers what is recorded (a deletion cannot). */
  raiseEpochHi(n: number, hi: number): void {
    this.db.prepare("UPDATE log_epochs SET hi = ? WHERE n = ? AND (hi IS NULL OR hi < ?)").run(hi, n, hi);
  }

  /**
   * #319 v16 §4.4: this log's identity for a page or a frame — the id, and the current epoch (the
   * highest `log_epochs.n`, this run's once it opened one; none while the home never opened one,
   * rev.7 I1). Cached: only this Store opens epochs, and only `renumberLog` (at arm time) changes the id.
   */
  logIdentity(): LogIdentity {
    if (!this.identity) {
      const id = this.getKv<string>("logId");
      if (id === undefined) throw new InvariantError("log_not_open", "this home has no log id (the daemon's Store creates it)");
      const top = this.db.prepare("SELECT n, run FROM log_epochs ORDER BY n DESC LIMIT 1").get() as { n: number; run: string } | undefined;
      this.identity = { id, ...(top ? { epoch: { n: top.n, run: top.run } } : {}) };
    }
    return this.identity;
  }

  /** §4.4 (rev.3 S2-C1): the `run` of epoch `n` in this log's history (one key read), if it has one. */
  epochRun(n: number): string | undefined {
    return (this.db.prepare("SELECT run FROM log_epochs WHERE n = ?").get(n) as { run: string } | undefined)?.run;
  }

  /** Rowids per epoch (`EPOCH`; smaller in tests). */
  get logEpochSize(): number {
    return this.epochSize;
  }

  /** The cached `logIdentity()`; dropped when an epoch opens or the log is renumbered. */
  private identity?: LogIdentity;

  /**
   * Open the next epoch: a FULL commit of its `log_epochs` row makes everything before it durable, so
   * no rowid an earlier opening handed out (even one lost with a WAL tail) is handed out again.
   */
  private openEpoch(): void {
    this.control("PRAGMA synchronous = FULL");
    try {
      this.transaction(() => {
        const n = (this.db.prepare("SELECT COALESCE(MAX(n), 0) + 1 AS n FROM log_epochs").get() as { n: number }).n;
        if (n >= this.epochLimit) {
          // Renumbering rewrites `events`; it runs at the next start, never under open links and groups.
          const error = new InvariantError("epoch_exhausted", `log epoch ${n} is past the limit; restart to renumber the log`);
          this.onFatal?.(error);
          throw error;
        }
        const base = n * this.epochSize;
        const end = this.eventsEnd();
        if (end >= base) throw new InvariantError("epoch_behind", `events reach rowid ${end}, at or past the new epoch's base ${base}`);
        // §4.4 (rev.8 I-6, N45): the previous epoch's `hi` — what this run handed out when it switches
        // epochs while running; otherwise (the last run did not close it) the highest rowid that
        // survived, which is what a lost WAL tail left. Never lowered.
        if (n > 1) {
          if (this.logOpen) this.raiseEpochHi(n - 1, this.nextRowid - 1);
          else this.db.prepare("UPDATE log_epochs SET hi = (SELECT MAX(rowid) FROM events WHERE rowid >= ? AND rowid < ?) WHERE n = ? AND hi IS NULL")
            .run((n - 1) * this.epochSize, n * this.epochSize, n - 1);
        }
        const run = randomBytes(8).toString("hex");
        this.db.prepare("INSERT INTO log_epochs(n, run) VALUES (?, ?)").run(n, run);
        this.epochBase = base;
        this.identity = undefined;
      });
    } finally {
      this.control("PRAGMA synchronous = NORMAL");
    }
    this.nextRowid = this.epochBase;
    this.logOpen = true;
  }

  /**
   * #319 v16 §3.1 (rev.3 I2, rev.4 M1, rev.5 M-1): the epoch numbers are nearly used up. In one
   * transaction, at start (no links, no groups): renumber `events` from 1 in rowid order, restart
   * `log_epochs` from a seed row past the renumbered rows, give the log a new id, and move the two
   * rowid watermarks (mirror, search) to the new numbering. Nothing else stores an events rowid.
   */
  private renumberLog(): void {
    const started = Date.now();
    let mirrorCursor: number | undefined;
    // #319 v18 §3.B.3: seq values survive the renumbering, but a rebuilt table is not worth trusting
    // a cache across; the next append re-reads once.
    this.clearAppendCaches();
    this.db.exec("PRAGMA legacy_alter_table = ON");
    try {
      this.transaction(() => {
        const count = (rowid: number) => (this.db.prepare("SELECT COUNT(*) AS n FROM events WHERE rowid <= ?").get(rowid) as { n: number }).n;
        const mirror = this.getKv<number>("journalMirrorRowid");
        const search = this.getKv<number>("searchRowid");
        const table = (this.db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'events'").get() as { sql: string }).sql;
        const dependents = (this.db.prepare("SELECT sql FROM sqlite_master WHERE type IN ('index', 'trigger') AND tbl_name = 'events' AND sql IS NOT NULL ORDER BY type").all() as Array<{ sql: string }>).map((r) => r.sql);
        const cols = (this.db.prepare("PRAGMA table_info(events)").all() as Array<{ name: string }>).map((c) => c.name).join(", ");
        this.db.exec(table.replace(/^CREATE TABLE\s+"?events"?/i, "CREATE TABLE events__renumber"));
        const rows = Number(this.db.prepare(`INSERT INTO events__renumber(rowid, ${cols}) SELECT ROW_NUMBER() OVER (ORDER BY rowid), ${cols} FROM events ORDER BY rowid`).run().changes);
        if (typeof mirror === "number") this.setKv("journalMirrorRowid", (mirrorCursor = count(mirror)));
        if (typeof search === "number") this.setKv("searchRowid", count(search));
        this.db.exec("DROP TABLE events");
        this.db.exec("ALTER TABLE events__renumber RENAME TO events");
        for (const sql of dependents) this.db.exec(sql);
        this.db.exec("DELETE FROM log_epochs");
        // rev.5 M-1: `since` is a rowid too. Every receiver starts the new log id from 0, where a
        // row with `since = 0` is relevant from the start, like a backfilled one.
        this.db.exec("UPDATE thread_hosts SET since = 0");
        // rev.8 (I-6, M-7): the seed row has handed out every renumbered rowid, and the old id is
        // retired, not lost — a peer that asks by it does not arm own-origin recovery (§4.4 case 1).
        this.db.prepare("INSERT INTO log_epochs(n, run, hi) VALUES (?, ?, ?)").run(Math.floor(rows / this.epochSize), randomBytes(8).toString("hex"), rows);
        const retired = this.getKv<string>("logId");
        if (retired !== undefined) this.setKv("retiredLogIds", [...(this.getKv<string[]>("retiredLogIds") ?? []), retired]);
        this.setKv("logId", randomBytes(16).toString("hex"));
        this.logMessage?.(`store: log epochs nearly used up; renumbered ${rows} event(s) under a new log id (${Date.now() - started} ms)`);
      });
    } finally {
      this.db.exec("PRAGMA legacy_alter_table = OFF");
    }
    if (mirrorCursor !== undefined && this.mirror) this.mirror.cursor = mirrorCursor;
    this.identity = undefined;
  }

  /**
   * #319 v16 §3.1: the one place an event row is inserted, at an explicit rowid of the open epoch.
   * Rowids never go back (a rolled-back insert leaves a harmless hole) and never repeat across runs.
   */
  private insertEventRow(env: ThreadEnvelope, threadId: string, seq: number, json: string, originHost: string, originSeq: number | null, assignments: ReadonlyArray<OrderAssignment | OrderAssignmentReference>): number {
    if (!this.logOpen) throw new InvariantError("log_not_open", "an event was inserted with no log epoch open (call ensureLogOpen before the unit)");
    const rowid = this.nextRowid;
    if (rowid >= this.epochBase + this.epochSize) throw new InvariantError("epoch_full", `rowid ${rowid} is past the open epoch`);
    this.nextRowid = rowid + 1;
    try {
      this.db.prepare(INSERT_EVENT_SQL).run(rowid, env.eventId, threadId, env.orderId, seq, env.at, env.host, env.eventHostId ?? null, json, originHost, originSeq, ...eventColumnValues(eventColumns(env)));
    } catch (error) {
      // A rowid already taken means the epoch invariant is broken: nothing can be trusted to continue.
      if (/UNIQUE constraint failed: events\.rowid/.test((error as Error).message)) {
        const fatal = new InvariantError("rowid_reused", `events rowid ${rowid} is already taken: ${(error as Error).message}`);
        this.onFatal?.(fatal);
        throw fatal;
      }
      throw error;
    }
    const receiving = this.receiving;
    this.journal.push(receiving?.eventId === env.eventId ? { rowid, threadId, originHost, originSeq, json, at: env.at, via: receiving.via } : { rowid, threadId, originHost, originSeq, json, at: env.at });
    // #319 v18 §3.B.3: an event that carries its sender's position (a relay) still raises this
    // Thread's high-water mark for that origin, or a later locally-numbered event would reuse it.
    if (originSeq !== null) {
      const key = `${threadId}\u0000${originHost}`;
      const known = this.originSeqCache.get(key);
      if (known === undefined || originSeq > known) this.originSeqCache.set(key, originSeq);
    }
    // #319 v16 §3.3: on a Root, the Hosts this event makes relevant, in its own transaction: its
    // origin (a creation's is the creator), its assignments' targets and the parent Order's Host.
    if (this.threadHosts.enabled) {
      const hosts: Array<string | undefined> = [originHost];
      for (const a of assignments) hosts.push(a.targetHostId);
      hosts.push(this.threadHosts.parentHostOf?.(threadId, env));
      this.threadHosts.note(threadId, hosts, rowid);
    }
    return rowid;
  }

  /** Whether `close()` ran (state writes from late process callbacks then become logged no-ops). */
  get isClosed(): boolean {
    return this.closed;
  }

  /**
   * Run `fn` once the outermost transaction commits (at once when none is open); dropped on
   * ROLLBACK. A failing action is logged and counted: the data it follows has already committed, so
   * its caller must not see an error (§3.2).
   */
  afterCommit(fn: () => void): void {
    if (!this.db.isTransaction) return this.runAction(fn);
    this.committed.push(fn);
  }

  private runAfterCommit(): void {
    // An action may open its own transaction (and queue more); drain until nothing is left.
    while (this.committed.length) this.runAction(this.committed.shift()!);
  }

  private runAction(fn: () => void): void {
    try {
      fn();
    } catch (error) {
      this.afterCommitFailures++;
      this.logMessage?.(`after-commit action failed: ${(error as Error).message}`);
    }
  }

  /**
   * Persist an authenticated event that is waiting for its Order/assignment evidence. Round 86
   * (review): the check-then-insert runs in one `BEGIN IMMEDIATE`, since the Connector CLI opens its
   * own Store while the daemon runs and two callers could both pass the count and the id check.
   */
  stagePendingEvent(env: ThreadEnvelope, missing: MissingEventAuthority): void {
    this.pending.validate(env, missing);
    this.transaction(() => this.pending.stage(env, missing));
  }

  /** Round 92 (#319 v9 C): the enrollment transition runs in one transaction the root owns. */
  commitHostEnrollment(...args: Parameters<HostDirectory["enroll"]>): ReturnType<HostDirectory["enroll"]> {
    return this.transaction(() => this.hosts.enroll(...args));
  }

  /** Reclaim rows only after the owner deadline plus the cross-Host clock-skew allowance. */
  reclaimExpiredRecipientAssignments(now = Date.now()): number {
    return this.transaction(() => {
      const removed = this.inbox.removeExpired(now - RECIPIENT_ASSIGNMENT_CLOCK_SKEW_MS);
      return removed;
    });
  }

  putRecipientAssignment(record: RecipientAssignmentRecord): RecipientAssignmentRecord {
    const existing = this.inbox.get(record.assignmentId);
    if (existing) {
      if (!isDeepStrictEqual(existing, record)) throw new Error(`recipient assignment conflict: ${record.assignmentId}`);
      return existing;
    }
    return this.transaction(() => {
      // Recheck under the write lock so parallel retries cannot exceed the bounded inbox.
      const raced = this.inbox.get(record.assignmentId);
      if (raced) {
        if (!isDeepStrictEqual(raced, record)) throw new Error(`recipient assignment conflict: ${record.assignmentId}`);
        return raced;
      }
      this.inbox.removeExpired(Date.now() - RECIPIENT_ASSIGNMENT_CLOCK_SKEW_MS);
      if (record.deadlineAt !== undefined && record.deadlineAt <= this.inbox.fence()) {
        throw new Error("recipient assignment is at or before a reclaimed deadline");
      }
      if (this.inbox.count() >= RECIPIENT_ASSIGNMENTS_MAX) throw new Error(`recipient assignment inbox is full (${RECIPIENT_ASSIGNMENTS_MAX})`);
      this.inbox.insert(record);
      return record;
    });
  }

  keepRecipientAssignment(assignmentId: string, expiresAt: number): void {
    // Called on every heartbeat: a read, and at most one write an hour.
    if (this.inbox.expiresBefore(assignmentId, expiresAt - 60 * 60_000)) this.transaction(() => this.inbox.keepUntil(assignmentId, expiresAt));
  }

  getRecipientAssignment(assignmentId: string): RecipientAssignmentRecord | undefined {
    return this.inbox.get(assignmentId);
  }

  getRecipientAssignmentReceipt(assignmentId: string): RecipientAssignmentReceipt | undefined {
    return this.inbox.getReceipt(assignmentId);
  }

  putRecipientAssignmentReceipt(receipt: RecipientAssignmentReceipt): RecipientAssignmentReceipt {
    return this.transaction(() => {
      const assignment = this.inbox.get(receipt.assignmentId);
      if (!assignment) throw new Error(`recipient assignment not found: ${receipt.assignmentId}`);
      const existing = this.inbox.getReceipt(receipt.assignmentId);
      if (existing) {
        if (!isDeepStrictEqual(existing, receipt)) throw new Error(`recipient receipt conflict: ${receipt.assignmentId}`);
        return existing;
      }
      if (assignment.targetAgentId !== receipt.agentId) throw new Error("recipient receipt Agent does not match assignment target Agent");
      this.inbox.insertReceipt(receipt);
      return receipt;
    });
  }

  /**
   * Look up one journaled assignment by both its owning Order ID and immutable assignment ID.
   *
   * `event_assignments` holds every claim (including the array a replacement carries), so the
   * candidate rows are an indexed lookup. The answer is still decided over **every** row that claims
   * the id, because "ambiguous" is a property of the whole Thread, not of the key row.
   */
  getOrderAssignment(file: string, orderId: string, assignmentId: string): StoredOrderAssignment | undefined {
    const threadId = this.requireThreadId(file);
    const rows = this.db.prepare(
      "SELECT e.json FROM event_assignments a JOIN events e ON e.event_id = a.event_id WHERE a.thread_id = ? AND a.assignment_id = ? ORDER BY e.seq",
    ).all(threadId, assignmentId) as { json: string }[];
    return this.findAssignment(envelopesOf(rows), orderId, assignmentId);
  }

  private findAssignment(envelopes: ThreadEnvelope[], orderId: string, assignmentId: string): StoredOrderAssignment | undefined {
    let found: StoredOrderAssignment | undefined;
    for (const env of envelopes) {
      if (!env || typeof env !== "object" || env.orderId !== orderId) continue;
      for (const assignment of this.assignmentsIn(env)) {
        if (assignment.assignmentId !== assignmentId) continue;
        const candidate = { orderId, threadId: env.threadId, assignment };
        if (found && !isDeepStrictEqual(found, candidate)) {
          throw new Error(`assignment ID is ambiguous within Order ${orderId}: ${assignmentId}`);
        }
        found = candidate;
      }
    }
    return found;
  }

  /** The assignments a journal envelope can prove, tolerating malformed lines. */
  private assignmentsIn(env: ThreadEnvelope): Array<OrderAssignment | OrderAssignmentReference> {
    try {
      if (!env.event || typeof env.event !== "object") return [];
      return assignmentsOf(env);
    } catch {
      return [];
    }
  }

  private readonly dayDirs = new Set<string>();

  threadFile(threadId: string, createdAt: number): string {
    const day = new Date(createdAt).toISOString().slice(0, 10);
    const dir = join(this.home, "sessions", day);
    // Round 95: one synchronous mkdir per day directory per process (it was one per new Thread).
    if (!this.dayDirs.has(dir)) {
      mkdirSync(dir, { recursive: true });
      this.dayDirs.add(dir);
    }
    return join(dir, `${threadId}.jsonl`);
  }

  /**
   * Append one event: the SQLite transaction is the commit point, and the JSONL line is an export
   * written afterwards (Round 85).
   *
   * `originHost`/`originSeq` belong to the **emitter** (Round 86). When the envelope already carries
   * a pair, the append keeps it: that is a relayed event, and renaming it to the receiver's own
   * counter would let two Hosts number one Thread independently — the unique position index then
   * rejects the second writer. When it does not, this Store assigns the next position under
   * `originHost` (the emitting Host's id) and **stamps it onto `env`**, so every later relay and every
   * exported line carries the same pair. The caller's object is mutated on purpose: the fan-out
   * publishes this exact envelope.
   *
   * A failure to export never fails the append and never loses the event: `exportEvents` resumes
   * from `export_seq`. Round 93 (§3.2): the export is an after-commit action, so an append inside a
   * caller's larger transaction reaches the file only after that transaction commits.
   */
  appendEvent(file: string, env: ThreadEnvelope, originHost?: string): number | undefined {
    const threadId = this.requireThreadId(file);
    const assignments = assignmentsOf(env);
    const origin = env.originHost ?? originHost ?? env.eventHostId ?? env.host;
    // A relayed event keeps the pair it was given; only an event we originate gets a new one.
    const reuseSeq = env.originSeq;
    let duplicate = false;
    let appendedSeq: number | undefined;
    let storedJson: string | undefined;
    this.transaction(() => {
      for (const assignment of assignments) {
        const row = this.db.prepare("SELECT order_id, thread_id, body_hash, ambiguous FROM order_assignments WHERE assignment_id = ?")
          .get(assignment.assignmentId) as { order_id: string; thread_id: string; body_hash: string; ambiguous: number } | undefined;
        const bodyHash = (assignment as { bodyHash?: string }).bodyHash ?? "";
        if (row && (row.ambiguous === 1 || row.order_id !== env.orderId || row.thread_id !== env.threadId || row.body_hash !== bodyHash)) {
          throw new StorageConflict("assignment_conflict", `assignment ID conflict: ${assignment.assignmentId}`);
        }
      }
      const prior = this.db.prepare("SELECT json FROM events WHERE event_id = ?").get(env.eventId) as { json: string } | undefined;
      if (prior) {
        // A same-id replay with the same payload is the retry path; a different payload is a conflict.
        // Encoded only here (the rare path): a new event is encoded once, after its origin stamp.
        if (prior.json !== JSON.stringify(env)) throw new StorageConflict("event_conflict", `event ID conflict: ${env.eventId}`);
        duplicate = true;
      } else {
        const seq = this.cachedNextSeq(threadId);
        appendedSeq = seq;
        // Round 86: a relayed event arrives with its pair and keeps it; one we originate gets the
        // next position under the emitting Host. Either way the envelope is stamped, so the fan-out
        // and the exported JSONL carry the position a replica will apply it at.
        // #319 v16 §3.4 (rev.3 I4): only this Host numbers its own origin; another Host's event that
        // came without a position keeps none (NULL), it is never given one numbered here.
        let originSeq: number | null = reuseSeq ?? (this.numbersOrigin(origin) ? this.nextOriginSeq(threadId, origin) : null);
        env.originHost = origin;
        if (originSeq === null) delete env.originSeq;
        else env.originSeq = originSeq;
        storedJson = JSON.stringify(env);
        try {
          this.insertEventRow(env, threadId, seq, storedJson, origin, originSeq, assignments);
        } catch (error) {
          if (originSeq === null || !ORIGIN_SEQ_CONFLICT.test((error as Error).message)) throw error;
          // §3.4 (rev.2 I5, rev.3 I4, rev.4 M3): another event already holds this position — its
          // origin reused a position after losing a WAL tail. Keep the event with no position: the
          // column, the stored JSON, the envelope and its cached encoding all drop it together.
          originSeq = null;
          delete env.originSeq;
          storedJson = JSON.stringify(env);
          this.insertEventRow(env, threadId, seq, storedJson, origin, null, assignments);
          this.originSeqReusedCount++;
        }
        for (const assignment of assignments) {
          // Two lines may legitimately claim one id with different payloads; the journal has always
          // allowed it and `getOrderAssignment` is the place that calls it ambiguous. Only a claim
          // on another Order or Thread is refused, by the check above.
          const bodyHash = (assignment as { bodyHash?: string }).bodyHash ?? "";
          this.db.prepare("INSERT OR IGNORE INTO order_assignments(assignment_id, order_id, thread_id, body_hash, event_id, ambiguous) VALUES (?, ?, ?, ?, ?, 0)")
            .run(assignment.assignmentId, env.orderId, env.threadId, bodyHash, env.eventId);
          // The child table is what `getOrderAssignment` reads; it must be written on every append,
          // not only on import, or an assignment created today would be invisible.
          this.db.prepare("INSERT OR IGNORE INTO event_assignments(event_id, thread_id, assignment_id, order_id, body_hash) VALUES (?, ?, ?, ?, ?)")
            .run(env.eventId, env.threadId, assignment.assignmentId, env.orderId, bodyHash);
        }
        // A first append can roll back without establishing a Thread or its file. Remember the
        // file only on commit, before waking the exporter.
        if (!this.mirrorFiles.has(threadId)) this.afterCommit(() => {
          if (!this.mirrorFiles.has(threadId)) this.mirrorFiles.set(threadId, file);
        });
      }
    });
    if (!duplicate) this.queueMirrorKick();
    if (storedJson !== undefined && !duplicate) rememberEncoding(env, storedJson);
    return appendedSeq;
  }

  /**
   * Whether this Store numbers `origin`'s events: its own Host only. A Store opened without a Host
   * (a fixture, a script) numbers every origin, as before #319 v16.
   */
  private numbersOrigin(origin: string): boolean {
    return this.selfHost === undefined || this.threadHosts.isSelf(origin);
  }

  /** #319 v16 §3.4: events stored without the position their origin reused (`replication.origin_seq_reused`). */
  get originSeqReused(): number {
    return this.originSeqReusedCount;
  }
  private originSeqReusedCount = 0;

  /** Once per commit: wake the mirror and the search catch-up for the rows this commit added. */
  private queueMirrorKick(): void {
    if (this.mirrorKickQueued) return;
    this.mirrorKickQueued = true;
    this.afterCommit(() => {
      this.mirrorKickQueued = false;
      this.mirror.kick();
      this.scheduleSearchCatchUp();
    });
  }

  /** The thread id a journal path names; every read resolves through it. */
  private requireThreadId(file: string): string {
    const threadId = this.fileThreadId(file);
    if (!threadId) throw new Error(`not a journal path: ${file}`);
    return threadId;
  }

  /** How many events this Thread has in the authority. */
  lastSeq(threadId: string): number {
    const row = this.db.prepare("SELECT COALESCE(MAX(seq), 0) AS n FROM events WHERE thread_id = ?").get(threadId) as { n: number };
    return row.n;
  }

  /**
   * #319 v18 §3.B.3: the next seq `appendEvent` will take, cached across appends. Only append
   * advances it; every path that changes a Thread's rows outside append (import, delete, renumber)
   * clears the cache, and so does any rollback (`dropQueued`). The daemon is the sole appender (it
   * holds the writer lease), so no other process can take the seq this returns.
   */
  private cachedNextSeq(threadId: string): number {
    const cached = this.seqCache.get(threadId);
    if (cached !== undefined) {
      this.seqCache.set(threadId, cached + 1);
      return cached + 1;
    }
    const next = this.lastSeq(threadId) + 1;
    this.seqCache.set(threadId, next);
    return next;
  }

  /** The seq of one event in a Thread, or undefined when it is not there. */
  seqOf(threadId: string, eventId: string): number | undefined {
    const row = this.db.prepare("SELECT seq FROM events WHERE thread_id = ? AND event_id = ?").get(threadId, eventId) as { seq: number } | undefined;
    return row?.seq;
  }

  /** The replication position of one event, if it has one. */
  originSeqIn(threadId: string, eventId: string): number | null {
    const row = this.db.prepare("SELECT origin_seq FROM events WHERE thread_id = ? AND event_id = ?").get(threadId, eventId) as { origin_seq: number | null } | undefined;
    return row?.origin_seq ?? null;
  }

  /**
   * The next position this Host assigns for `(threadId, originHost)`.
   *
   * Must be called inside the writer's transaction (`BEGIN IMMEDIATE`), so two appends cannot read
   * the same maximum. A relayed event does not call this: it carries the sender's position.
   */
  private nextOriginSeq(threadId: string, originHost: string): number {
    // Round 88 (#319 v6 P0): the index is PARTIAL (`WHERE origin_host IS NOT NULL AND origin_seq IS
    // NOT NULL`). SQLite only uses a partial index when the query repeats its predicate; without the
    // two extra conditions the planner fell back to scanning every index entry of the Thread, so this
    // read grew linearly with history and dominated append (measured 0.8 ms at 10k events, 4.9 ms at
    // 50k, against 0.013 ms with the predicate). The predicate belongs in the SQL, not only in the DDL.
    //
    // #319 v18 §3.B.3: cached per (Thread, origin) and advanced here; only append reads it. A relayed
    // event carries its sender's position and never advances this Host's counter.
    const key = `${threadId}\u0000${originHost}`;
    const cached = this.originSeqCache.get(key);
    if (cached !== undefined) {
      this.originSeqCache.set(key, cached + 1);
      return cached + 1;
    }
    const next = this.originSeqStart(threadId, originHost) + 1;
    this.originSeqCache.set(key, next);
    return next;
  }

  /**
   * The last position `originHost` holds in a Thread: its highest row; for an origin with no row in a
   * Thread this Host deleted, the tombstone's snapshot (#319 v16 §3.5). A Thread rebuilt after its
   * deletion then numbers this Host's events above every position peers that still hold its
   * tombstone saw. Only this Host's own origin reads it (rev.5 C-1).
   */
  private originSeqStart(threadId: string, originHost: string): number {
    const row = this.db.prepare(
      "SELECT COALESCE(MAX(origin_seq), 0) AS n FROM events WHERE thread_id = ? AND origin_host = ? AND origin_host IS NOT NULL AND origin_seq IS NOT NULL",
    ).get(threadId, originHost) as { n: number };
    if (row.n > 0 || !this.tombstones.has(threadId)) return row.n;
    const keys = this.threadHosts.isSelf(originHost) ? this.threadHosts.selfKeys() : [originHost];
    const marks = `${keys.map(() => "?").join(", ")}`;
    const floor = (this.db.prepare(`SELECT MAX(max_seq) AS n FROM deleted_threads WHERE thread_id = ? AND origin_host IN (${marks})`).get(threadId, ...keys) as { n: number | null }).n;
    return floor ?? 0;
  }

  /** This Home explicitly deleted this exact Order, even if a later turn rebuilt the Thread. */
  manuallyDeletedOrder(threadId: string, orderId: string): boolean {
    const tomb = this.tombstones.get(threadId);
    return tomb?.reason === "manual" && tomb.orders.has(orderId);
  }

  /**
   * #319 v16 §3.5 (rev.3 I1, time-gated): whether a Thread's tombstone refuses this event — only an
   * event written by the deletion (`at ≤ deleted_at`) that its snapshot covers (no position, an origin
   * the snapshot does not name, or a position at or below it). Anything later is stored and rebuilds
   * the Thread. No statement unless the Thread has a tombstone and the event predates it.
   */
  tombstoned(env: ThreadEnvelope): boolean {
    const tomb = this.tombstones.get(env.threadId);
    if (!tomb) return false;
    // #319 v17 §3.A: a person's delete is about the Orders that existed then — a row of one is
    // refused whenever it arrives (clock skew or a late repair cannot bring the content back); a new
    // Order after the deletion rebuilds the Thread.
    if (tomb.reason === "manual") return tomb.orders.has(env.orderId);
    if (env.at > tomb.deletedAt) return false;
    if (typeof env.originSeq !== "number") return true;
    const origin = env.originHost ?? env.eventHostId ?? env.host;
    const snap = this.db.prepare("SELECT max_seq AS n FROM deleted_threads WHERE thread_id = ? AND origin_host = ?").get(env.threadId, origin) as { n: number } | undefined;
    return !snap || env.originSeq <= snap.n;
  }

  private rememberRepair(threadId: string, peer: string, mode: string): void {
    let marks = this.repairs.get(threadId);
    if (!marks) this.repairs.set(threadId, (marks = new Set()));
    marks.add(`${peer}\u0000${mode}`);
  }

  /** #319 v16 §4.5 (rev.9 CRIT-B): whether any link's repair of the Thread is under way (memory only). */
  repairMarked(threadId: string): boolean {
    return this.repairs.has(threadId);
  }

  /** The repair marks: `[threadId, peer, mode]` (memory only; health, the reconnect's resume). */
  repairMarks(): Array<{ threadId: string; peer: string; mode: LinkMode }> {
    const out: Array<{ threadId: string; peer: string; mode: LinkMode }> = [];
    for (const [threadId, marks] of this.repairs) {
      for (const key of marks) {
        const [peer, mode] = key.split("\u0000") as [string, LinkMode];
        out.push({ threadId, peer, mode });
      }
    }
    return out;
  }

  /** How many repair marks there are (the 1024 cap, §4.5). */
  get repairCount(): number {
    let n = 0;
    for (const marks of this.repairs.values()) n += marks.size;
    return n;
  }

  /**
   * §4.5: mark a repair of the Thread over `(peer, mode)` started — inside the unit that applies its
   * first history block; memory follows the COMMIT. An existing mark keeps its start.
   */
  markRepair(threadId: string, peer: string, mode: LinkMode, startedAt = Date.now()): void {
    this.threadRepairs.add(threadId, peer, mode, startedAt);
    this.afterCommit(() => this.rememberRepair(threadId, peer, mode));
  }

  /**
   * §4.5 (rev.9, final MINOR): a repair of the Thread finished on some link — every mark of the Thread
   * goes, inside the unit of the last block (or a small one of its own); memory follows the COMMIT.
   */
  finishRepair(threadId: string): void {
    this.threadRepairs.removeThread(threadId);
    this.afterCommit(() => this.repairs.delete(threadId));
  }

  /**
   * §4.5 (step-3 review M1): a link that wrote no history of the Thread finished (its sender has none):
   * only that link's own `(thread, peer, mode)` mark goes, if there is one — another link's repair under
   * way keeps its mark.
   */
  finishOwnRepair(threadId: string, peer: string, mode: LinkMode): void {
    if (!this.threadRepairs.remove(threadId, peer, mode)) return;
    this.afterCommit(() => {
      const marks = this.repairs.get(threadId);
      marks?.delete(`${peer}\u0000${mode}`);
      if (marks && !marks.size) this.repairs.delete(threadId);
    });
  }

  /**
   * §4.5 (rev.9 CRIT-B): a record's mode changed (a role swap): the peer's marks under the old mode
   * move to the new one, in one write.
   */
  rekeyRepairs(peer: string, from: LinkMode, to: LinkMode): number {
    if (!this.repairMarks().some((m) => m.peer === peer && m.mode === from)) return 0;
    const moving = this.threadRepairs.all().filter((m) => m.peer === peer && m.mode === from);
    this.transaction(() => {
      for (const m of moving) {
        // The repair keeps its start: moving a mark does not extend its expiry.
        this.threadRepairs.add(m.threadId, peer, to, m.startedAt);
        this.threadRepairs.remove(m.threadId, peer, from);
      }
    });
    for (const m of moving) {
      const marks = this.repairs.get(m.threadId);
      marks?.delete(`${peer}\u0000${from}`);
      marks?.add(`${peer}\u0000${to}`);
    }
    return moving.length;
  }

  /** §4.5 (rev.9 m-b): drop marks started before `before`; how many went (`replication.repair_expired`). */
  expireRepairs(before: number): number {
    const gone = this.transaction(() => this.threadRepairs.expire(before));
    for (const m of gone) {
      const marks = this.repairs.get(m.threadId);
      marks?.delete(`${m.peer}\u0000${m.mode}`);
      if (marks && !marks.size) this.repairs.delete(m.threadId);
    }
    return gone.length;
  }

  /** #319 v16 §3.5: when this Host deleted the Thread (its tombstone's time), if it has a tombstone. */
  tombstoneAt(threadId: string): number | undefined {
    return this.tombstones.get(threadId)?.deletedAt;
  }

  /** #319 v17 §3.A: the reason a Thread was deleted here, if it has a tombstone. */
  tombstoneReason(threadId: string): TombstoneReason | undefined {
    return this.tombstones.get(threadId)?.reason;
  }

  /** #319 v16 §3.5: drop retention tombstones deleted before `horizon` (the retention sweep). A
   * person's delete (v17) is never pruned: there is no horizon at which that intent lapses. */
  pruneTombstones(horizon: number): number {
    const gone = (this.db.prepare("SELECT thread_id AS threadId FROM deleted_threads WHERE origin_host = '' AND reason = 'retention' AND deleted_at < ?").all(horizon) as Array<{ threadId: string }>).map((r) => r.threadId);
    if (!gone.length) return 0;
    this.transaction(() => {
      const del = this.db.prepare("DELETE FROM deleted_threads WHERE thread_id = ?");
      for (const id of gone) del.run(id);
      this.afterCommit(() => { for (const id of gone) this.tombstones.delete(id); });
    });
    return gone.length;
  }

  /**
   * Events after `seq`, oldest first. `limit` bounds one sweep's work per Thread (a catch-up that
   * processes a page per pass rather than the whole history); the caller advances `seq` itself.
   */
  readEventsFromSeq(threadId: string, seq: number, limit?: number): ThreadEnvelope[] {
    const sql = `SELECT json FROM events WHERE thread_id = ? AND seq > ? ORDER BY seq${limit ? " LIMIT ?" : ""}`;
    const rows = (limit ? this.db.prepare(sql).all(threadId, seq, limit) : this.db.prepare(sql).all(threadId, seq)) as { json: string }[];
    return this.hydrateAll(envelopesOf(rows));
  }

  /** The Thread that holds this Order here. */
  threadIdOfOrder(orderId: string): string | undefined {
    const row = this.db.prepare("SELECT thread_id AS id FROM events WHERE order_id = ? AND type IN ('order.created', 'order.replaced') LIMIT 1").get(orderId) as { id: string } | undefined;
    return row?.id;
  }

  /** The thread id a journal path names, or undefined when it names none. */
  threadIdOf(file: string): string | undefined {
    return this.fileThreadId(file);
  }

  /**
   * The Thread a journal path names: its basename without a trailing `.jsonl` (or any extension for a
   * legacy path). Every read resolves through this, so `meta.file` and the event rows always agree.
   */
  private fileThreadId(file: string): string | undefined {
    const base = file.slice(file.lastIndexOf("/") + 1);
    if (base.endsWith(".jsonl")) return base.slice(0, -".jsonl".length);
    const dot = base.lastIndexOf(".");
    return dot > 0 ? base.slice(0, dot) : base || undefined;
  }

  /** Threads whose rows cannot be served authoritatively (no creation event).
   * #319 v17 §3.C (schema v8): grouped from `events` on demand (a full scan, loopback health only). */
  quarantinedCount(): number {
    const row = this.db.prepare("SELECT COUNT(*) AS n FROM (SELECT thread_id, SUM(CASE WHEN type IN ('order.created','order.replaced') THEN 1 ELSE 0 END) AS c FROM events GROUP BY thread_id HAVING c = 0)").get() as { n: number };
    return row.n;
  }

  /** Test surface: one row's extracted columns, to assert the json and the columns agree. */
  debugEventsColumns(eventId: string): Record<string, unknown> | undefined {
    return this.db.prepare("SELECT type, agent_id, assignment_id, previous_order_id, target_agent_id, child_thread_id, from_host, clarification_recipient, source, text_hash, needs_human, final, final_answer, audit_only, awaiting_owner, protected, status FROM events WHERE event_id = ?").get(eventId) as Record<string, unknown> | undefined;
  }

  /** Test surface: one PRAGMA's value on this Store's own connection (e.g. `synchronous`). */
  debugPragma(name: string): unknown {
    const row = this.db.prepare(`PRAGMA ${name}`).get() as Record<string, unknown> | undefined;
    return row ? Object.values(row)[0] : undefined;
  }

  /** The schema this open found and left, for `/api/health`. */
  schemaStatus(): { version: number; from: number; migrated: boolean; target: number } {
    const version = (this.db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
    return { version, from: this.schemaRun.from, migrated: this.schemaRun.migrated, target: SCHEMA_VERSION };
  }

  /** Round 85 (#319 Phase 1): the authority's own health, for `/api/metrics`.
   * #319 v17 §3.C (schema v8): computed from `events` on demand: a full scan, on a loopback route nothing polls. */
  eventsMetrics(): {
    threads: number; events: number; bytes: number;
    /** Round 95: rows committed but not yet in their JSONL file (the mirror's backlog). */
    exportLagSeq: number; exportFailures: number; mirrorRetrying: number;
    quarantined: number;
  } {
    const agg = this.db.prepare("SELECT COUNT(*) AS threads, COALESCE(SUM(n), 0) AS events, COALESCE(SUM(chars), 0) AS bytes FROM (SELECT thread_id, COUNT(*) AS n, SUM(LENGTH(json)) AS chars FROM events GROUP BY thread_id)").get() as { events: number; bytes: number; threads: number };
    return {
      threads: agg.threads, events: agg.events, bytes: agg.bytes,
      exportLagSeq: this.mirror.lag, exportFailures: this.mirror.stats.failures, mirrorRetrying: this.mirror.retrying,
      quarantined: this.quarantinedCount(),
    };
  }

  /** Bytes the mirror wrote since this Store opened (health only). */
  get exportedBytes(): number {
    return this.mirror.stats.bytes;
  }

  /** Every event of a Thread, oldest first. */
  readEvents(file: string): ThreadEnvelope[] {
    const threadId = this.requireThreadId(file);
    return this.readEventsFromSeq(threadId, 0);
  }

  /** Which of these event ids this Thread already holds (bounded by the caller's list, not history). */
  existingEventIds(file: string, ids: readonly string[]): Set<string> {
    if (!ids.length) return new Set();
    const threadId = this.requireThreadId(file);
    const rows = this.db.prepare(
      `SELECT event_id FROM events WHERE thread_id = ? AND event_id IN (${ids.map(() => "?").join(", ")})`,
    ).all(threadId, ...ids) as { event_id: string }[];
    return new Set(rows.map((r) => r.event_id));
  }

  /**
   * #291: the first Order's whole body, read from the head of the Thread.
   *
   * `thread()` used to answer this by decoding the entire Thread (`readEventsFromSeq(id, 0)`) for
   * every detail view past its first page — an O(history) read for one string. The creation is the
   * Thread's own first event by definition, so one indexed row is enough.
   */
  openingOrderBody(file: string): string | undefined {
    const threadId = this.requireThreadId(file);
    const row = this.db.prepare(
      "SELECT json FROM events WHERE thread_id = ? AND type = 'order.created' ORDER BY seq ASC LIMIT 1",
    ).get(threadId) as { json: string } | undefined;
    const env = row ? parseEnvelope(row.json) : undefined;
    return env?.event.type === "order.created" ? env.event.order.body : undefined;
  }

  /** Whether this Thread has any event at all (a cheap existence check, no row decode). */
  hasEvents(threadId: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM events WHERE thread_id = ? LIMIT 1").get(threadId);
  }


  /** The last `limit` events, newest page first-complete, oldest first. */
  readEventsTail(file: string, limit: number): ThreadEnvelope[] {
    return this.readEventsPage(file, limit).events;
  }

  // ---------------------------------------------------------------------------
  // Search index (#34) — owned by store/search.ts (Round 90 #319 v7 D1). These delegate so the
  // Store's public surface and every caller stay unchanged.
  // ---------------------------------------------------------------------------

  /** Round 92 (#319 v9 C): the full-text search index domain (`store.search.*`), opened on first use. */
  get search(): SearchIndex {
    return (this.searchIndexInstance ??= new SearchIndex(this.db, () => this.indexSearch()));
  }
  private searchIndexInstance?: SearchIndex;
  /** Resolves an agent id to its display address when the search index catches up (set by the daemon). */
  searchAddressOf?: (agentId: string) => string;
  private searchTimer: NodeJS.Timeout | undefined;
  private searchCatchingUp = false;
  private closed = false;

  /**
   * Round 93 (write-amplification spec §2): bring the search index up to `events` by rowid. Index
   * rows and the `searchRowid` watermark commit together, so a crash loses nothing: the next
   * catch-up resumes from the watermark. One FTS transaction per page instead of one per event
   * (measured 7.9 → 0.6 WAL pages per indexed event at 20 per transaction).
   */
  indexSearch(maxPages = Number.POSITIVE_INFINITY): boolean {
    // Review C1: only the daemon's Store (which knows agent addresses) indexes. A Connector CLI Store
    // would otherwise index backlog with raw agent ids, and `search_indexed` would make that permanent.
    if (!this.searchAddressOf || this.searchCatchingUp || this.closed) return false;
    // Review I2: a read with nothing pending must not take the write lock.
    if (this.eventsEnd() <= this.searchWatermark()) return false;
    this.searchCatchingUp = true;
    try {
      const who = (agentId: string) => this.searchAddressOf!(agentId);
      for (let page = 0; page < maxPages; page++) {
        // Review C2: watermark read, page read, index writes and watermark write in one transaction.
        const more = this.transaction(() => {
          const from = this.searchWatermark();
          const rows = this.db.prepare("SELECT rowid AS r, json FROM events WHERE rowid > ? ORDER BY rowid LIMIT ?").all(from, SEARCH_PAGE) as { r: number; json: string }[];
          for (const row of rows) {
            const parsed = parseEnvelope(row.json);
            if (parsed) this.search.indexEvent(this.hydrate(parsed), who);
          }
          if (rows.length) this.setKv("searchRowid", rows[rows.length - 1]!.r);
          return rows.length === SEARCH_PAGE;
        });
        if (!more) return false;
      }
      return true;
    } finally {
      this.searchCatchingUp = false;
    }
  }

  private eventsEnd(): number {
    return (this.db.prepare("SELECT COALESCE(MAX(rowid), 0) AS n FROM events").get() as { n: number }).n;
  }

  /**
   * The last indexed `events.rowid`. Clamped to the newest row: SQLite reuses `max(rowid) + 1` after the newest rows are deleted (§2.6).
   */
  private searchWatermark(): number {
    return this.getKv<number>("searchRowid") ?? 0;
  }

  /** Daemon start: clamp a watermark a crash left above the newest row, then catch up in the background. */
  startSearchCatchUp(): void {
    const end = this.eventsEnd();
    if (this.searchWatermark() > end) this.setKv("searchRowid", end);
    this.scheduleSearchCatchUp();
  }

  private scheduleSearchCatchUp(): void {
    if (this.searchTimer || this.closed || !this.searchAddressOf) return;
    this.searchTimer = setTimeout(() => {
      this.searchTimer = undefined;
      try {
        // Review I3: bounded per tick (a catch-up from another Host can add thousands of rows at once).
        if (this.indexSearch(2)) this.scheduleSearchCatchUp();
      } catch (error) {
        this.logMessage?.(`search index catch-up: ${(error as Error).message}`);
      }
    }, SEARCH_CATCH_UP_MS);
    this.searchTimer.unref();
  }


  /**
   * A page of events read from the end: the newest `limit` events, or those strictly before `before`
   * (an eventId). `hasMore` says whether a further page exists, and `hiddenHeartbeats` counts the
   * heartbeat rows skipped **between the page and the stop point** — not the Thread's whole history.
   */
  readEventsPage(file: string, limit: number, before?: string, opts: { heartbeats?: boolean } = {}): { events: ThreadEnvelope[]; hasMore: boolean; hiddenHeartbeats: number; missingCursor?: true } {
    if (limit <= 0) return { events: [], hasMore: false, hiddenHeartbeats: 0 };
    const threadId = this.requireThreadId(file);
    // The default page keeps heartbeats (legacy Threads need them for lease evidence); a caller that
    // wants them out of the way asks for `heartbeats: false` and gets the count of what was skipped.
    const hide = opts.heartbeats === false;
    let upper = this.lastSeq(threadId) + 1;
    if (before) {
      const row = this.db.prepare("SELECT seq FROM events WHERE event_id = ? AND thread_id = ?").get(before, threadId) as { seq: number } | undefined;
      if (!row) return { events: [], hasMore: false, hiddenHeartbeats: 0, missingCursor: true };
      upper = row.seq;
    }
    // Fetch one more than the page so `hasMore` is exact, and (when heartbeats are hidden) enough
    // rows to survive them: a Thread can be almost all heartbeats.
    const rows = this.db.prepare(
      `SELECT seq, json FROM events WHERE thread_id = ? AND seq < ? ${hide ? "AND type <> 'order.heartbeat'" : ""} ORDER BY seq DESC LIMIT ?`,
    ).all(threadId, upper, limit + 1) as { seq: number; json: string }[];
    const hasMore = rows.length > limit;
    const page = rows.slice(0, limit);
    const events = this.hydrateAll(envelopesOf(page.map((r) => ({ json: r.json })))).reverse();
    let hiddenHeartbeats = 0;
    if (hide) {
      // The rows the page did not show but the stop point did include: between the oldest kept row
      // (or the tail) and the newest dropped row, only heartbeats.
      const stopSeq = page.length ? page[page.length - 1]!.seq : upper;
      const row = this.db.prepare("SELECT COUNT(*) AS n FROM events WHERE thread_id = ? AND type = 'order.heartbeat' AND seq >= ? AND seq < ?")
        .get(threadId, stopSeq, upper) as { n: number };
      hiddenHeartbeats = row.n;
      if (before) hiddenHeartbeats -= 0; // the cursor row is above `upper`, never counted
    }
    return { events, hasMore, hiddenHeartbeats };
  }

  /**
   * The two history markers an exact Order result needs: whether it has a report, and the `at` of its
   * last appended final reply. Asked as two indexed "last row" queries, so the cost does not grow
   * with the Thread.
   */
  readOrderResultMarkers(file: string, orderId: string): OrderResultMarkers {
    const threadId = this.requireThreadId(file);
    const report = this.db.prepare("SELECT at, seq, host, origin_host AS source, origin_seq AS originSeq FROM events WHERE thread_id = ? AND order_id = ? AND type = 'order.reported' ORDER BY +seq DESC LIMIT 1").get(threadId, orderId) as { at: number; seq: number; host: string; source: string | null; originSeq: number | null } | undefined;
    const reported = report !== undefined;
    // `+seq` (Round 96): ordering by the bare column let the planner walk the whole Thread on the
    // (thread_id, seq) index for its order; the partial final-answer index seeks the Order's finals
    // (one or two rows) and sorts them.
    const final = this.db.prepare("SELECT at, seq FROM events WHERE thread_id = ? AND order_id = ? AND final_answer = 1 ORDER BY +seq DESC LIMIT 1").get(threadId, orderId) as { at: number; seq: number } | undefined;
    // A defer is accepted only as the first final response. An ordinary late reply cannot clear it.
    const resultPending = !reported && final && this.orderWasDeferred(file, orderId);
    // Round 97: the children's closes this Order recorded, by event order (`taskReported`).
    const closes = this.db.prepare("SELECT COALESCE(json_extract(json, '$.event.childOrderId'), child_thread_id) AS child, seq, host, origin_host AS source, origin_seq AS originSeq FROM events WHERE thread_id = ? AND order_id = ? AND type = 'subthread.closed' ORDER BY +seq").all(threadId, orderId) as { child: string | null; seq: number; host: string; source: string | null; originSeq: number | null }[];
    const ids = (rows: typeof closes) => [...new Set(rows.flatMap((r) => (r.child ? [r.child] : [])))];
    const sameSource = report ? closes.filter((r) => r.source !== null && report.source !== null ? r.source === report.source : r.host === report.host) : [];
    const covered = report && sameSource.length ? ids(sameSource.filter((r) => r.originSeq !== null && report.originSeq !== null ? r.originSeq < report.originSeq : r.seq < report.seq)) : undefined;
    return {
      reported,
      ...(report ? { reportedAt: report.at } : {}),
      ...(covered ? { reportedChildren: covered } : {}),
      finalReplyAt: final?.at,
      ...(resultPending ? { resultPending: true as const } : {}),
      closedChildren: closes.length ? ids(closes) : undefined,
      finalReplyChildren: final && closes.length ? ids(closes.filter((r) => r.seq < final.seq)) : undefined,
    };
  }

  /** The accepted deferral remains discoverable even after a report or a later turn. */
  orderWasDeferred(file: string, orderId: string): boolean {
    const first = this.readNewestEvent(file,
      "SELECT json FROM events WHERE thread_id = ? AND order_id = ? AND final_answer = 1 ORDER BY +seq LIMIT 1", orderId);
    return !!first && orderReplyView(first.event)?.resultPending === true;
  }

  /**
   * The last durable close of exactly this Order. A replacement of the Order closes it in views, not
   * in the journal, so it is synthesized the same way `orderCloseView` does.
   */
  readOrderClose(file: string, orderId: string): ThreadEnvelope | undefined {
    const threadId = this.requireThreadId(file);
    // Round 88 (#319 v6 P0): the OR across two different columns made the planner scan
    // the (thread_id, seq) index for the whole Thread (3.1 ms at 10k events — the "exact read" cost the
    // roadmap promises is constant). Asking each half separately lets each use its own index
    // (`events_order_type_seq`, `events_previous`); the outer sort sees at most two rows.
    const rows = this.db.prepare(
      `SELECT json FROM (
         SELECT seq, json FROM events WHERE thread_id = ? AND order_id = ? AND type = 'order.closed'
         UNION ALL
         SELECT seq, json FROM events WHERE thread_id = ? AND previous_order_id = ? AND type = 'order.replaced'
       ) ORDER BY seq DESC LIMIT 1`,
    ).all(threadId, orderId, threadId, orderId) as { json: string }[];
    const env = rows.length ? parseEnvelope(rows[0]!.json) : undefined;
    return env ? orderCloseView(env, orderId) : undefined;
  }

  /** Older, durable answers only. Return encoded records; the HTTP caller owns their framing. */
  readWaitAnswerPrefix(file: string, orderId: string, before: string, terminal?: string): { answers: string[]; partial: boolean } {
    const threadId = this.requireThreadId(file);
    const position = this.db.prepare("SELECT seq FROM events WHERE thread_id = ? AND event_id = ?");
    const upper = (position.get(threadId, before) as { seq: number } | undefined)?.seq;
    if (upper === undefined) return { answers: [], partial: true };
    const end = terminal === undefined ? undefined
      : position.get(threadId, terminal.replace(/:previous$/, "")) as { seq: number } | undefined;
    const start = this.db.prepare(`SELECT MAX(seq) AS seq FROM events
      WHERE thread_id = ? AND order_id = ? AND type IN ('order.created', 'order.replaced')`).get(threadId, orderId) as { seq: number | null };
    if (start.seq === null) return { answers: [], partial: false };
    // The existing index seeks this exact pair and visits only finals. +seq sorts the positions
    // (the index orders by timestamp before seq), not the progress rows or encoded answers.
    const limit = 32;
    const positions = this.db.prepare(`SELECT seq FROM events INDEXED BY events_final_answer
      WHERE thread_id = ? AND order_id = ? AND final_answer = 1 AND seq > ? AND seq < ?
      ORDER BY +seq LIMIT ?`).all(threadId, orderId, start.seq, Math.min(upper, end?.seq ?? upper), limit + 1) as { seq: number }[];
    const row = this.db.prepare("SELECT json FROM events WHERE seq = ? AND length(CAST(json AS BLOB)) <= ?");
    const source = this.db.prepare("SELECT 1 AS fits FROM events WHERE event_id = ? AND thread_id = ? AND order_id = ? AND length(CAST(json AS BLOB)) <= ?");
    // Reserve framing bytes for all answers ("data: " plus two linefeeds).
    let budget = 128 * 1024 - 8 * limit;
    let partial = positions.length > limit;
    const answers: string[] = [];
    for (const { seq } of positions.slice(0, limit)) {
      const data = row.get(seq, budget) as { json: string } | undefined;
      const env = data && parseEnvelope(data.json);
      if (!env) { partial = true; continue; }
      if (env.event.type === "order.final-accepted" && env.event.text === undefined && !source.get(env.event.replyEventId, threadId, orderId, budget)) {
        partial = true; continue;
      }
      const hydrated = this.hydrate(env);
      if (unresolvedAcceptedReply(hydrated.event) || !orderReplyView(hydrated.event)?.final) {
        partial = true; continue;
      }
      const json = JSON.stringify(hydrated);
      const size = Buffer.byteLength(json);
      if (size > budget) { partial = true; continue; }
      answers.push(json);
      budget -= size;
    }
    return { answers, partial };
  }

  /**
   * The events of one Order, oldest first, from its latest creation onward (#31: recovery re-arms the
   * latest Order of a Thread without parsing the whole Thread). A replacement naming this Order as
   * its predecessor belongs to the window too.
   */
  readOrderEvents(file: string, orderId: string): ThreadEnvelope[] {
    const threadId = this.requireThreadId(file);    // Round 88 (#319 v6 P0): split the OR so each half is an index seek instead of one Thread scan.
    const rows = this.db.prepare(
      `SELECT json FROM (
         SELECT seq, json FROM events WHERE thread_id = ? AND order_id = ?
         UNION ALL
         SELECT seq, json FROM events WHERE thread_id = ? AND previous_order_id = ?
       ) ORDER BY seq`,
    ).all(threadId, orderId, threadId, orderId) as { json: string }[];
    const events = this.hydrateAll(envelopesOf(rows));
    // The window starts at the last creation of this Order; a malformed journal with more than one
    // keeps the same rule the backward scan used.
    let creation = -1;
    for (let i = 0; i < events.length; i++) {
      const event = events[i]!.event;
      if ((event.type === "order.created" || event.type === "order.replaced") && event.order.orderId === orderId) creation = i;
    }
    return creation >= 0 ? events.slice(creation) : [];
  }

  /**
   * Events whose `at` is at or after `since`, oldest first — by the append-order boundary the file
   * path used: everything after the last event earlier than `since`. Order matters because arrival
   * order and clocks can disagree between Hosts.
   */
  readEventsSince(file: string, since: number): ThreadEnvelope[] {
    const threadId = this.requireThreadId(file);
    const row = this.db.prepare("SELECT COALESCE(MAX(seq), 0) AS n FROM events WHERE thread_id = ? AND at < ?").get(threadId, since) as { n: number };
    return this.readEventsFromSeq(threadId, row.n);
  }

  /**
   * Events strictly after `after` (an eventId), oldest first. `found: false` when the cursor is not in
   * the Thread, or more than `max` events follow it — the caller reports a gap rather than silently
   * sending a partial replay.
   */
  readEventsAfter(file: string, after: string, max: number): { events: ThreadEnvelope[]; found: boolean } {
    const threadId = this.requireThreadId(file);
    const anchor = this.db.prepare("SELECT seq FROM events WHERE event_id = ? AND thread_id = ?").get(after, threadId) as { seq: number } | undefined;
    if (!anchor) return { events: [], found: false };
    const rows = this.db.prepare("SELECT json FROM events WHERE thread_id = ? AND seq > ? ORDER BY seq LIMIT ?").all(threadId, anchor.seq, max + 1) as { json: string }[];
    if (rows.length > max) return { events: [], found: false };
    return { events: this.hydrateAll(envelopesOf(rows)), found: true };
  }

  /**
   * #319 v18 §3.B.2: the last `limit` "turn" rows of a Thread — its creations/replacements, the
   * accepted answers and final operator overrides — oldest first, hydrated. Exactly the rows
   * `history()` returns as prompt context, answered from one partial index (schema v10) instead of
   * decoding every reply of a long Thread. `readMatchingEvents` below remains the general form for
   * predicates that cannot be indexed.
   */
  readHistoryEvents(file: string, limit: number, replacing?: string): ThreadEnvelope[] {
    if (limit <= 0) return [];
    const threadId = this.requireThreadId(file);
    const rows = (this.db.prepare(HISTORY_ROWS_SQL).all(threadId, replacing ?? null, limit)) as { seq: number; json: string }[];
    const events: ThreadEnvelope[] = [];
    for (const row of rows.reverse()) {
      const parsed = parseEnvelope(row.json);
      if (parsed) events.push(this.hydrate(parsed));
    }
    return events;
  }

  /** The reports, declines and failures of these Orders, oldest first: how each of them ended besides its answer. */
  readOrderEndings(file: string, orderIds: readonly string[]): ThreadEnvelope[] {
    if (!orderIds.length) return [];
    const rows = this.db.prepare(`SELECT json FROM events INDEXED BY events_order_type_seq WHERE order_id IN (${orderIds.map(() => "?").join(", ")}) AND type IN ('order.reported', 'order.declined', 'order.failed') AND thread_id = ? ORDER BY seq`)
      .all(...orderIds, this.requireThreadId(file)) as { json: string }[];
    return rows.flatMap((row) => parseEnvelope(row.json) ?? []);
  }

  /**
   * The latest matching events, in chronological order. The predicate is an arbitrary function, so
   * SQL narrows the candidates by Thread (and by type when the caller can supply one) and the filter
   * runs in memory. This is the one read whose cost is not constant.
   */
  readMatchingEvents(file: string, limit: number, matches: (env: ThreadEnvelope) => boolean, types?: readonly string[]): ThreadEnvelope[] {
    if (limit <= 0) return [];
    const threadId = this.requireThreadId(file);
    // Round 88 (#319 v6 P0): one bounded page at a time instead of pulling every candidate row into
    // memory. A Thread can hold thousands of non-final replies between two finals; the old SQL
    // returned all of them and stopped decoding only after `limit` matches. Walking newest-first in
    // pages, decoding each row once, produces exactly the same answer with bounded memory.
    const PAGE = 200;
    const base = types?.length
      ? `SELECT seq, json FROM events WHERE thread_id = ? AND type IN (${types.map(() => "?").join(", ")})`
      : "SELECT seq, json FROM events WHERE thread_id = ?";
    const events: ThreadEnvelope[] = [];
    let cursor: number | undefined;
    for (;;) {
      const rows = (cursor === undefined
        ? this.db.prepare(`${base} ORDER BY seq DESC LIMIT ?`).all(threadId, ...(types ?? []), PAGE)
        : this.db.prepare(`${base} AND seq < ? ORDER BY seq DESC LIMIT ?`).all(threadId, ...(types ?? []), cursor, PAGE)) as { seq: number; json: string }[];
      if (!rows.length) break;
      for (const row of rows) {
        const parsed = parseEnvelope(row.json);
        const env = parsed ? this.hydrate(parsed) : undefined;
        if (env && matches(env)) events.push(env);
        if (events.length >= limit) return events.reverse();
      }
      cursor = rows[rows.length - 1]!.seq;
    }
    return events.reverse();
  }

  /** Owner hint for a legacy exact copy: undefined means absent, null means unverified. */
  legacyOrderOwner(threadId: string, orderId: string): string | null | undefined {
    const order = this.readDependencyCreation(threadId, orderId);
    return order === null ? null : order?.from.host;
  }

  /** Exact creation for dependency decisions. A crowded or conflicting range is unknown. */
  dependencyCreation(threadId: string, orderId: string): Order | undefined {
    return this.readDependencyCreation(threadId, orderId) ?? undefined;
  }

  private readDependencyCreation(threadId: string, orderId: string): Order | null | undefined {
    const select = this.db.prepare("SELECT json FROM events WHERE order_id = ? AND type = ? ORDER BY seq DESC LIMIT 5");
    let found: Order | undefined;
    for (const type of ["order.created", "order.replaced"]) {
      const rows = select.all(orderId, type) as { json: string }[];
      if (rows.length === 5) return null;
      for (const row of rows) {
        const env = parseEnvelope(row.json);
        if (!env) return null;
        if (env.threadId !== threadId) continue;
        const event = env.event;
        if (found || env.orderId !== orderId || (event.type !== "order.created" && event.type !== "order.replaced") ||
            event.order?.threadId !== threadId || event.order.orderId !== orderId || event.order.from?.host !== env.host) return null;
        found = event.order;
      }
    }
    return found;
  }

  /** The first clarification answer is normally adjacent to publication. Cap physical visits. */
  dependencyAnswer(threadId: string): { order?: Order; incomplete?: true } {
    const rows = this.db.prepare(`SELECT CASE WHEN type = 'order.created' AND clarification_recipient = 1 THEN json END AS answer
      FROM events WHERE thread_id = ? ORDER BY seq LIMIT 65`).all(threadId) as { answer: string | null }[];
    for (const { answer } of rows) {
      if (!answer) continue;
      const env = parseEnvelope(answer);
      if (env?.event.type !== "order.created" || env.threadId !== threadId || env.event.order?.threadId !== threadId ||
          env.event.order.orderId !== env.orderId || env.event.order.from?.host !== env.host) return { incomplete: true };
      return { order: env.event.order };
    }
    return rows.length === 65 ? { incomplete: true } : {};
  }

  /** One row of a caller's query, as an envelope (for `SqlOrderFacts`). */
  readNewestEvent(file: string, sql: string, ...args: Array<string | number>): ThreadEnvelope | undefined {
    const threadId = this.requireThreadId(file);
    const row = this.db.prepare(sql).get(threadId, ...args) as { json: string } | undefined;
    const env = row ? parseEnvelope(row.json) : undefined;
    return env ? this.hydrate(env) : undefined;
  }

  /** Bounded parent-side witnesses of which child rounds this exact Order recorded. */
  readChildCloseRefs(file: string, orderId: string, limit: number): Array<{ threadId: string; orderId: string | null; eventId: string }> {
    return this.db.prepare(`SELECT child_thread_id AS threadId, json_extract(json, '$.event.childOrderId') AS orderId, event_id AS eventId
      FROM events INDEXED BY events_order_type_seq WHERE thread_id = ? AND order_id = ? AND type = 'subthread.closed'
      ORDER BY seq LIMIT ?`).all(this.requireThreadId(file), orderId, limit) as Array<{ threadId: string; orderId: string | null; eventId: string }>;
  }

  /** Exact publication candidates. A third row is enough to rule out an unambiguous pair. */
  readClarificationPublicationEvents(file: string, orderId: string): ThreadEnvelope[] | undefined {
    const rows = this.db.prepare(`SELECT json FROM events INDEXED BY events_order_type_seq
      WHERE thread_id = ? AND order_id = ? AND type IN ('order.created','order.replaced','order.closed')
      ORDER BY type, seq LIMIT 3`).all(this.requireThreadId(file), orderId) as { json: string }[];
    if (rows.length > 2) return;
    const parsed = rows.map(({ json }) => parseEnvelope(json));
    return parsed.every((env) => env !== undefined) ? parsed : undefined;
  }

  /** Exact event ID; a primary-key lookup inside this Thread. */
  findEventById(file: string, eventId: string): ThreadEnvelope | undefined {
    const threadId = this.requireThreadId(file);
    const row = this.db.prepare("SELECT json FROM events WHERE event_id = ? AND thread_id = ?").get(eventId, threadId) as { json: string } | undefined;
    return row ? parseEnvelope(row.json) : undefined;
  }

  /**
   * #319 v17 §3.B (protocol 6): fill a stored `order.final-accepted` that names its answer instead of
   * copying it. One primary-key read per such row (rare), and only when the text is missing, so rows
   * written before the change cost nothing. An answer that cannot be read (a pruned or refused row)
   * stays as it is: the event is still a final answer, it just has no text to show.
   */
  hydrate(env: ThreadEnvelope): ThreadEnvelope {
    const event = env.event;
    if (event?.type !== "order.final-accepted" || typeof event.text === "string") return env;
    // The reply must be this Order's: a reference to another Order's reply in the same Thread is not
    // this answer (review MINOR). A row without `orderId` (a legacy fixture) is accepted as is.
    const row = this.db.prepare("SELECT json FROM events WHERE event_id = ? AND thread_id = ? AND (order_id = ? OR ? IS NULL)").get(event.replyEventId, env.threadId, env.orderId, env.orderId ?? null) as { json: string } | undefined;
    const reply = row ? parseEnvelope(row.json)?.event : undefined;
    if (reply?.type !== "order.replied") return env;
    return { ...env, event: { ...event, text: reply.text, ...(reply.attachments?.length ? { attachments: reply.attachments } : {}), ...(reply.resultPending ? { resultPending: true } : {}) } };
  }

  /** Hydrate a batch: one `IN` query for every reference that needs it, not one per row. */
  hydrateAll(envs: ThreadEnvelope[]): ThreadEnvelope[] {
    const ids = new Set<string>();
    for (const env of envs) {
      const event = env.event;
      if (event?.type === "order.final-accepted" && typeof event.text !== "string") ids.add(event.replyEventId);
    }
    if (!ids.size) return envs;
    const replies = new Map<string, ThreadEnvelope>();
    const list = [...ids];
    for (let i = 0; i < list.length; i += 200) {
      const chunk = list.slice(i, i + 200);
      const rows = this.db.prepare(`SELECT json FROM events WHERE event_id IN (${chunk.map(() => "?").join(", ")})`).all(...chunk) as Array<{ json: string }>;
      for (const row of rows) {
        const env = parseEnvelope(row.json);
        if (env?.event.type === "order.replied") replies.set(env.eventId, env);
      }
    }
    return envs.map((env) => {
      const event = env.event;
      if (event?.type !== "order.final-accepted" || typeof event.text === "string") return env;
      const reply = replies.get(event.replyEventId);
      // The reply must be this Order's (see `hydrate`).
      if (reply?.event.type !== "order.replied" || reply.orderId !== env.orderId) return env;
      return { ...env, event: { ...event, text: reply.event.text, ...(reply.event.attachments?.length ? { attachments: reply.event.attachments } : {}), ...(reply.event.resultPending ? { resultPending: true } : {}) } };
    });
  }

  /** One metadata write, one commit (see `ThreadRows.write`). */
  private pendingQuestions?: Set<string>;

  /** Reuse the startup clarification repair scan to seed the retained dependency candidates. */
  loadPendingQuestions(): ThreadMeta[] {
    const pending = this.threads.unansweredClarifications();
    this.pendingQuestions = new Set(pending.map((meta) => meta.threadId));
    return pending;
  }

  /** #410: record a task stop. Returns the stored record (the first one wins). */
  recordTaskStop(key: string, record: TaskStopRecord): TaskStopRecord {
    let stored = record;
    this.durably(() => {
      this.ensureStateTable("task_stops");
      const prior = this.state.get<TaskStopRecord>("task_stops", key);
      if (prior) { stored = prior; return; }
      this.state.put("task_stops", key, record);
    });
    return stored;
  }

  /**
   * #410/#401: the daemon creates these maps on every open; a Store opened without `migrate` (a CLI
   * or a Connector on a Home the daemon never opened) may not have them, so a write creates its own.
   */
  private ensureStateTable(table: "task_stops" | "withdrawn_orders" | "withdrawal_outbox"): void {
    this.db.exec(`CREATE TABLE IF NOT EXISTS state_${table} (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
  }

  private hasTable(table: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(`state_${table}`);
  }

  /** #410: change a recorded stop's progress (`applied`, `confirmed`). */
  updateTaskStop(key: string, change: Pick<TaskStopRecord, "applied" | "confirmed" | "settled">): void {
    if (!this.hasTable("task_stops")) return;
    const record = this.state.get<TaskStopRecord>("task_stops", key);
    if (record && Object.entries(change).some(([k, v]) => JSON.stringify(record[k as keyof TaskStopRecord]) !== JSON.stringify(v))) {
      this.durably(() => this.state.put("task_stops", key, { ...record, ...change }));
    }
  }

  /** #410: the stop's effects ran once; recovery need not walk this task again. */
  markTaskStopApplied(key: string): void {
    this.updateTaskStop(key, { applied: true });
  }

  taskStops(): Record<string, TaskStopRecord> {
    return this.hasTable("task_stops") ? this.state.map<TaskStopRecord>("task_stops") : {};
  }

  /** #401: record the Orders their creator Home deleted (first record per Order wins). */
  recordWithdrawn(entries: ReadonlyArray<{ key: string; record: WithdrawnOrder }>): void {
    if (!entries.length) return;
    this.durably(() => {
      this.ensureStateTable("withdrawn_orders");
      for (const { key, record } of entries) if (!this.state.get("withdrawn_orders", key)) this.state.put("withdrawn_orders", key, record);
    });
  }

  withdrawnOrders(): Record<string, WithdrawnOrder> {
    return this.hasTable("withdrawn_orders") ? this.state.map<WithdrawnOrder>("withdrawn_orders") : {};
  }

  /** #401: queue a deletion for other Homes; call inside the deleting transaction. */
  queueWithdrawal(entry: WithdrawalOutbox): void {
    this.ensureStateTable("withdrawal_outbox");
    this.state.put("withdrawal_outbox", entry.threadId, entry);
  }

  /** #401: `host` acknowledged; the row goes when no Host is left. */
  withdrawalDelivered(threadId: string, host: string): void {
    if (!this.hasTable("withdrawal_outbox")) return;
    const entry = this.state.get<WithdrawalOutbox>("withdrawal_outbox", threadId);
    if (!entry?.hosts.includes(host)) return;
    const hosts = entry.hosts.filter((h) => h !== host);
    this.durably(() => hosts.length ? this.state.put("withdrawal_outbox", threadId, { ...entry, hosts }) : this.state.delete("withdrawal_outbox", threadId));
  }

  withdrawalEntry(threadId: string): WithdrawalOutbox | undefined {
    return this.hasTable("withdrawal_outbox") ? this.state.get<WithdrawalOutbox>("withdrawal_outbox", threadId) : undefined;
  }

  withdrawalOutbox(): WithdrawalOutbox[] {
    return this.hasTable("withdrawal_outbox") ? Object.values(this.state.map<WithdrawalOutbox>("withdrawal_outbox")) : [];
  }

  pendingQuestionIds(): ReadonlySet<string> {
    if (!this.pendingQuestions) this.loadPendingQuestions();
    return this.pendingQuestions!;
  }

  putThread(meta: ThreadMeta): number {
    return this.transaction(() => {
      const bytes = this.threads.write(meta);
      if (this.pendingQuestions && meta.clarification) {
        const pending = meta.turns === 1;
        const id = meta.threadId;
        this.afterCommit(() => {
          if (pending) this.pendingQuestions!.add(id);
          else this.pendingQuestions!.delete(id);
        });
      }
      return bytes;
    });
  }

  /**
   * Round 96 (#319 v12 A1): the events that can change a follow-up outcome, in append order:
   * creations, routing, closes and final answers (`final_answer` mirrors `orderReplyView`).
   */
  followupEvents(threadId: string): ThreadEnvelope[] {
    // #319 v17 §3.B: a final answer may be a reference to its reply; hydrate before the fold reads text.
    return this.hydrateAll(envelopesOf(this.db.prepare(
      "SELECT json FROM events WHERE thread_id = ? AND (type IN ('order.created', 'order.replaced', 'order.routed', 'order.closed') OR final_answer = 1) ORDER BY seq",
    ).all(threadId) as { json: string }[]));
  }

  /**
   * #351: the per-channel counters are derived, but nothing ever built them for a home that predates
   * the table: the first Thread written to any channel switched reads off the full-table fallback and
   * every other channel's history vanished from `team status` and `/api/channels`. One idempotent
   * rebuild, recorded by a kv mark, then the live bumps keep it exact.
   */
  prepareChannelStats(): void {
    if (this.getKv<boolean>("channelStatsBuilt") === true) return;
    this.transaction(() => {
      if (this.getKv<boolean>("channelStatsBuilt") === true) return;
      this.threads.rebuildChannelStats();
      this.setKv("channelStatsBuilt", true);
    });
  }

  /** Rebuild the derived counters from the table. */
  rebuildChannelStats(): void {
    this.transaction(() => this.threads.rebuildChannelStats());
  }

  /**
   * Round 198 (#569): the index of who took part held Agent IDs, which a new session changes. Give every
   * Thread that still has one its Agents' names. Runs at each start and needs no mark: after a fallback, an
   * older release writes whole sets of IDs again, always with the asker's.
   */
  convertParticipants(onUnreadable: (threadId: string, error: Error) => void, page = 500): number {
    const ids = this.threads.withAgentIds();
    let converted = 0;
    for (let at = 0; at < ids.length; at += page) {
      this.transaction(() => {
        for (const id of ids.slice(at, at + page)) {
          try {
            this.threads.reindexAgents(id);
            converted++;
          } catch (error) {
            if ((error as { code?: unknown }).code === "ERR_SQLITE_ERROR") throw error;
            onUnreadable(id, error as Error);
          }
        }
      });
    }
    return converted;
  }

  /** Delete thread rows and their JSONL files; empty day directories go too. Returns bytes freed.
   * #319 v17 §3.A: `reason` separates the retention sweep (repairable elsewhere) from a person's
   * delete (schema v7); a manual deletion records the Orders that existed, so late rows of one are
   * refused instead of repairing the content back. */
  deleteThreads(selection: ThreadMeta[] | (() => ThreadMeta[]), reason: TombstoneReason = "retention", beforeDelete?: () => void): number {
    let bytes = 0;
    const del = this.db.prepare("DELETE FROM threads WHERE thread_id = ?");
    const delOwnerDeliveryData = this.db.prepare("DELETE FROM owner_delivery_data WHERE thread_id = ?");
    // Search index and external session mappings are derived per Thread; drop them here so every
    // caller (prune, by-id delete) leaves no ghost search rows (#166).
    const delIndex = this.db.prepare("DELETE FROM search_index WHERE rowid IN (SELECT rowid FROM search_meta WHERE thread_id = ?)");
    const delIndexMeta = this.db.prepare("DELETE FROM search_meta WHERE thread_id = ?");
    const delIndexed = this.db.prepare("DELETE FROM search_indexed WHERE thread_id = ?");
    const delSessions = this.db.prepare("DELETE FROM agent_sessions WHERE thread_id = ?");
    const delArtifacts = this.db.prepare("DELETE FROM artifacts WHERE thread_id = ?");
    const delAssignments = this.db.prepare("DELETE FROM order_assignments WHERE thread_id = ?");
    // Round 84/85: the event authority and its mirror-file row die with their Thread, in the same
    // transaction (Round 95: the mirror removes the file once this commits).
    const delEvents = this.db.prepare("DELETE FROM events WHERE thread_id = ?");
    const delEventAssignments = this.db.prepare("DELETE FROM event_assignments WHERE thread_id = ?");
    // #319 v16 §3.5 (rev.2 C1): the tombstone records each origin's position at the deletion, taken
    // before the events go; another deletion keeps the higher position and the new time. rev.7 I4:
    // read from `events` (the partial index).
    const deletedAt = Date.now();
    const ordersOf = this.db.prepare("SELECT DISTINCT order_id AS id FROM events WHERE thread_id = ? AND order_id IS NOT NULL");
    const snapshot = this.db.prepare(`INSERT INTO deleted_threads(thread_id, origin_host, max_seq, deleted_at, reason, orders)
      SELECT thread_id, origin_host, MAX(origin_seq), ?, 'retention', NULL FROM events
        WHERE thread_id = ? AND origin_host IS NOT NULL AND origin_seq IS NOT NULL GROUP BY origin_host
      ON CONFLICT(thread_id, origin_host) DO UPDATE SET max_seq = MAX(deleted_threads.max_seq, excluded.max_seq), deleted_at = excluded.deleted_at`);
    const marker = this.db.prepare(`INSERT INTO deleted_threads(thread_id, origin_host, max_seq, deleted_at, reason, orders) VALUES (?, '', 0, ?, ?, ?)
      ON CONFLICT(thread_id, origin_host) DO UPDATE SET deleted_at = excluded.deleted_at, reason = excluded.reason, orders = excluded.orders`);
    // Round 97 (#319 v13 review #16): participants were never deleted, so a pruned Thread kept its
    // agent rows (and the agent index) forever.
    const delParticipants = this.db.prepare("DELETE FROM thread_participants WHERE thread_id = ?");
    // #319 v16 §3.3: the Thread's relevance rows go with it; the cache forgets it at COMMIT.
    const delThreadHosts = this.db.prepare("DELETE FROM thread_hosts WHERE thread_id = ?");
    // One transaction for the row deletes (#34). Round 90 (#319 v7 B4): the files are removed only
    // AFTER the COMMIT. Deleting them inside the transaction meant a failed COMMIT (a constraint or
    // a crash) left rows pointing at a file that was already gone; a retried Thread then looked
    // "imported but empty". The file paths are computed here, the removals happen below.
    const doomed: Array<[string, string]> = [];
    // #319 v17 §3.A: the Orders a manual delete names in memory (set inside the transaction, used after COMMIT).
    const manualOrders = new Map<string, Set<string>>();
    // The tombstone row this delete is about to replace (a manual one stays manual; its Orders union).
    const priorMarkerFor = this.db.prepare("SELECT reason, orders FROM deleted_threads WHERE thread_id = ? AND origin_host = ''");
    const touchedChannels = new Set<string>();
    this.transaction(() => {
      beforeDelete?.();
      const metas = typeof selection === "function" ? selection() : selection;
      if (metas.length === 0) return;
      for (const m of metas) {
        const channel = m.channel ?? "default";
        touchedChannels.add(channel);
        // Round 91 (review): counts are decremented per Thread, but the channel's activity columns
        // are recomputed once per channel after the loop. Recomputing per Thread made a 1,000-row
        // prune run 1,000 full-channel scans.
        this.threads.bumpChannelStats(m, { channel, status: m.status }, -1, true);
        del.run(m.threadId);
        delParticipants.run(m.threadId);
        delThreadHosts.run(m.threadId);
        this.threadHosts.drop(m.threadId);
        delOwnerDeliveryData.run(m.threadId);
        delIndex.run(m.threadId);
        delIndexMeta.run(m.threadId);
        delIndexed.run(m.threadId);
        delSessions.run(m.threadId);
        delArtifacts.run(m.threadId);
        delAssignments.run(m.threadId);
        snapshot.run(deletedAt, m.threadId);
        // #319 v17 §3.A: a person's delete names the Orders that existed, so a row of one is refused
        // however late it arrives (a retention prune keeps NULL — its repair is legitimate).
        // Review CRITICAL: a later delete of a rebuilt Thread must not downgrade a manual tombstone
        // to retention nor forget the Orders deleted before (their ids no longer sit in `events`).
        // `manual` is sticky and the Order sets are unioned.
        const prior = priorMarkerFor.get(m.threadId) as { reason: string; orders: string | null } | undefined;
        const priorOrders = prior?.orders ? (JSON.parse(prior.orders) as string[]) : [];
        const manual = reason === "manual" || prior?.reason === "manual";
        const orders = manual ? [...new Set([...priorOrders, m.orderId, ...(ordersOf.all(m.threadId) as Array<{ id: string }>).map((r) => r.id)])] : null;
        if (orders) manualOrders.set(m.threadId, new Set(orders));
        marker.run(m.threadId, deletedAt, manual ? "manual" : "retention", orders ? JSON.stringify(orders) : null);
        delEvents.run(m.threadId);
        delEventAssignments.run(m.threadId);
        // #319 v18 §3.B.3: the Thread's rows are gone; a recreated Thread starts its seq over.
        this.forgetAppendCache(m.threadId);
        // §4.5 (rev.9): an unfinished repair of the Thread goes with it.
        this.threadRepairs.removeThread(m.threadId);
        // Never touch files outside this home's sessions/ directory, whatever the metadata says.
        const sessions = resolve(this.home, "sessions") + sep;
        if (resolve(m.file).startsWith(sessions)) doomed.push([m.threadId, m.file]);
      }
      // Round 91 (review): one recompute per affected channel, inside the same transaction.
      for (const channel of touchedChannels) this.threads.refreshChannelTimes(channel);
      // §4.4 (rev.8 I-6, N45): deleting the newest rows must not lower what a later start records as
      // this epoch's `hi`, or a peer that saw them would look like proof of a lost tail.
      this.recordOpenEpochHi();
      // #319 v16 §3.1 (M6): rowids are never reused, so the mirror and search watermarks need no clamp.
      // Local admission reads the exact tombstone in memory. Publish it at COMMIT, independently
      // of mirror file accounting or cleanup, neither of which can undo the journal deletion.
      this.afterCommit(() => {
        for (const m of metas) {
          this.pendingQuestions?.delete(m.threadId);
          this.mirrorFiles.delete(m.threadId);
          const kept = this.tombstones.get(m.threadId);
          const orders = manualOrders.get(m.threadId);
          const wantManual = reason === "manual" || kept?.reason === "manual";
          const merged = new Set([...(kept?.orders ?? []), ...(orders ?? [])]);
          this.tombstones.set(m.threadId, { deletedAt, reason: wantManual ? "manual" : "retention", orders: merged });
          this.repairs.delete(m.threadId);
        }
      });
    });
    let unreadable = 0;
    for (const [, file] of doomed) {
      if (!existsSync(file)) continue;
      try { bytes += statSync(file).size; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") unreadable++; }
    }
    if (unreadable) this.logMessage?.(`store: ${unreadable} deleted mirror file sizes were unavailable`);
    // Round 95 (#319 v11 §3.1): the mirror removes the files once the rows' deletion has committed,
    // after any write to them already under way, and rewrites a Thread recreated with the same id.
    this.afterCommit(() => {
      for (const [threadId, file] of doomed) this.mirror.remove(threadId, file);
    });
    return bytes;
  }


  /** Round 96 (#319 v12 A5): forget the registry cache (a Root's start; no-op when it is empty). */
  dropRegistryCache(): void {
    if (!this.db.prepare("SELECT 1 FROM registry LIMIT 1").get() && this.getKv("registryVersion") === undefined) return;
    this.transaction(() => {
      this.db.exec("DELETE FROM registry");
      this.db.prepare("DELETE FROM kv WHERE key = 'registryVersion'").run();
    });
  }

  /** Round 96 (#319 v12 A5): a child Host's registry snapshot, one transaction (`store/agents.ts`). */
  saveRegistry(version: number, records: AgentRecord[]): void {
    this.transaction(() => this.agents.saveRegistry(version, records));
  }

  getKv<T>(key: string): T | undefined {
    const row = this.db.prepare("SELECT value FROM kv WHERE key=?").get(key) as { value: string } | undefined;
    if (!row) return undefined;
    try {
      return JSON.parse(row.value) as T;
    } catch {
      return undefined;
    }
  }

  /** #397: an Order's owner credential digest (see `orderOwnerSql`): who may cancel or stop it. */
  orderOwnerDigest(orderId: string): string | undefined {
    const row = this.db.prepare(`SELECT ${orderOwnerSql("?1")} AS value`).get(orderId) as { value: string | null } | undefined;
    if (!row?.value) return undefined;
    try {
      const digest = JSON.parse(row.value) as unknown;
      return typeof digest === "string" ? digest : undefined;
    } catch {
      return undefined;
    }
  }

  setKv(key: string, value: unknown): void {
    this.db.prepare("INSERT INTO kv(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(key, JSON.stringify(value));
  }

  deleteKv(key: string): void {
    this.db.prepare("DELETE FROM kv WHERE key = ?").run(key);
  }

  /**
   * #319 route B: the named fact queries the daemon asks of a Thread, answered by indexed reads of
   * `events` (the behaviour table is `tests/order-facts.test.ts`).
   */
  get orderFacts(): OrderFacts {
    return (this.facts ??= new SqlOrderFacts(this));
  }
  private facts: OrderFacts | undefined;

  // ---------------------------------------------------------------------------
  close(): void {
    if (this.closed) return;
    this.state.closed = true;
    // A group still open at close (a write in the same callback as the stop) commits first.
    this.commitGroup();
    // Review I4: no final catch-up (the next open or read does it); no timer may fire on a closed DB.
    if (this.searchTimer) clearTimeout(this.searchTimer);
    // Round 95: rows not yet mirrored are written by the next open's mirror (tail check, no duplicate).
    this.mirror.stop();
    try {
      if (this.mirrorCursorDirty) this.transaction(() => {});
    } catch (error) {
      this.logMessage?.(`journal mirror cursor: ${(error as Error).message}`);
    }
    // §4.4 (rev.8 I-6, N45): a clean stop records what the open epoch handed out.
    try {
      if (this.logOpen && this.nextRowid > this.epochBase) this.transaction(() => this.recordOpenEpochHi());
    } catch (error) {
      this.logMessage?.(`log epoch hi: ${(error as Error).message}`);
    }
    this.closed = true;
    this.db.close();
  }
}
