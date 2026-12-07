import { appendFileSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, rmSync, rmdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { DEFAULT_CHANNEL, orderReplyView, threadParticipants, threadParticipantsFromEvents, type AgentRecord, type HostIdentity, type OrderAssignment, type OrderAssignmentReference, type ThreadEnvelope, type ThreadMeta } from "@cafe/protocol";
import { threadMeta, type SqliteDb } from "./store/core.ts";
import { SearchIndex } from "./store/search.ts";
import { orderCloseView } from "./event-preparation.ts";
import { fileStatSignature, prefixHash, readJournalFile, type JournalPage } from "./journal-import.ts";

/** How much of one journal an ordinary read imports in a single pass. */
const IMPORT_PAGE_BYTES = 2 * 1024 * 1024;
import { SqlOrderFacts, type OrderFacts } from "./order-facts.ts";
import { EVENT_COLUMN_NAMES, eventColumns, eventColumnValues } from "./event-columns.ts";

/** The assignments an envelope claims, by the append conflict check's own rule. */
function assignmentsOf(env: ThreadEnvelope): Array<OrderAssignment | OrderAssignmentReference> {
  if (env.event.type === "order.assigned") return [env.event.assignment];
  if (env.event.type === "order.replaced" && env.event.order.orderId === env.orderId && env.event.order.threadId === env.threadId) {
    return env.event.assignments ?? [];
  }
  return [];
}

/**
 * Parse one journal line into an envelope, or `undefined` when the line is not an object with an
 * event. A journal can hold scalar lines (`null`, `42`) written by an old or broken writer; every
 * reader must skip them like a malformed line rather than crash on `env.event.type`.
 */
export function parseEnvelope(line: Buffer | string): ThreadEnvelope | undefined {
  let value: unknown;
  try {
    value = JSON.parse(typeof line === "string" ? line : line.toString("utf8"));
  } catch {
    return undefined;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const env = value as ThreadEnvelope;
  if (typeof env.eventId !== "string" || !env.event || typeof env.event !== "object") return undefined;
  return env;
}

export interface StoredArtifact {
  id: string;
  /** Unset while the blob is staged, before its Order (and Thread) exists. */
  threadId?: string;
  host: string;
  name: string;
  mime: string;
  size: number;
  sha256: string;
  createdAt: number;
}

export interface RecipientAssignmentRecord extends OrderAssignment {
  orderId: string;
  threadId: string;
  receivedAt: number;
  /** Absolute owner-issued deadline; legacy rows without one are retained safely. */
  deadlineAt?: number;
}

export interface RecipientAssignmentReceipt {
  assignmentId: string;
  agentId: string;
  acceptedAt: number;
}

interface FollowupProgress {
  offset: number;
  complete: boolean;
  state: unknown;
}

/** The exact-Order history markers, read together (Round 82). */
export interface OrderResultMarkers {
  reported: boolean;
  finalReplyAt: number | undefined;
}

export interface StoredOrderAssignment {
  orderId: string;
  threadId: string;
  assignment: OrderAssignment | OrderAssignmentReference;
}

export interface MissingEventAuthority {
  kind: "order" | "assignment" | "delivery" | "reply";
  id: string;
}

export interface InviteRedemptionRecord {
  inviteDigest: string;
  requestId: string;
  publicKeyFingerprint: string;
  sansHash: string;
  hostId: string;
  /** Returned only while this issuance remains current; cleared on supersession. */
  certificate?: string;
  state: "current" | "superseded";
  supersededByHostId?: string;
  supersededByRevision?: number;
}

export interface HostInviteRecord {
  inviteDigest: string;
  createdAt: number;
  expiresAt: number;
  hostId: string;
  host: string;
  expectedHostRevision?: number;
  expectedKeyFingerprint?: string;
  /** Existing routing slug being re-enrolled, including legacy Hosts without HostIdentity yet. */
  replaceHostSlug?: string;
  state: "issued" | "consumed" | "superseded";
  requestId?: string;
  publicKeyFingerprint?: string;
  sansHash?: string;
}

interface HostEnrollmentInput {
  inviteDigest: string;
  now: number;
  requestId: string;
  publicKeyFingerprint: string;
  sansHash: string;
  certificate: string;
  /** Computed by the Root immediately before the synchronous commit. */
  replacementHostOnline?: boolean;
}

interface HostEnrollmentResult {
  identity: HostIdentity;
  redemption: InviteRedemptionRecord;
  retry: boolean;
}

export interface CallerPrincipalRecord {
  kind: "human" | "connector" | "operator";
  credentialDigest: string;
  principalId: string;
}

const PENDING_EVENTS_MAX = 5000;
// Fail closed at capacity; evicting a receipt could let a replay inject accepted work twice.
const RECIPIENT_ASSIGNMENTS_MAX = 5000;
/** Wait conservatively past owner time so clock skew cannot erase a live acceptance receipt. */
const RECIPIENT_ASSIGNMENT_CLOCK_SKEW_MS = 5 * 60_000;

/**
 * Thread content lives in append-only JSONL files; SQLite keeps only metadata
 * and the Registry cache (ADR-0003).
 */
export class Store {
  private db: DatabaseSync;
  /** Round 84: `sqlite` additionally commits every event into the `events` table and answers reads
   * from it for switched threads. `jsonl` (the default) is today's behavior, byte for byte. */
  /** Threads this Store has already checked against `events` (one key lookup per Thread per process). */
  private readonly imported = new Set<string>();
  /** Export health, surfaced on `/api/health`. */
  private exportFailures = 0;
  /**
   * Round 91 (#319 v8 A8): the exported-but-not-yet-exported seq total, maintained at the three places
   * that can change it. The read used one indexed `MAX(seq)` subquery per `journal_export` row —
   * measured 1.06 ms at 2,000 Threads and 4.24 ms at 10,000, i.e. growing with history, which is
   * exactly what `/api/metrics` is not allowed to do.
   */
  private exportLagSeq = 0;
  /** `journal_export.export_seq` reads already made, so the seed does not repeat every call. */
  private readonly exportLagRows = new Map<string, number>();
  private exportLagSeeded = false;
  private importSkipped = 0;
  private importConflicts = 0;
  private externalAppends = 0;
  /** Optional diagnostic sink; the daemon passes its logger. */
  logMessage?: (message: string) => void;
  readonly home: string;

  constructor(home: string) {
    this.home = home;
    mkdirSync(join(home, "sessions"), { recursive: true });
    this.db = new DatabaseSync(join(home, "cafe.db"));
    try {
      this.initialize();
    } catch (error) {
      try { this.db.close(); } catch { /* preserve the schema failure */ }
      throw error;
    }
  }

  private initialize(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      -- Round 85 (#319 review): the Connector CLI opens its own Store while the daemon runs. Without a
      -- busy timeout the second writer fails on the first BEGIN IMMEDIATE instead of waiting.
      PRAGMA busy_timeout = 5000;
      -- Round 90 (#319 v7 A4): production defaults. WAL already preserves consistency after a crash
      -- at NORMAL; the difference is that a committed transaction may lose its last sync on OS/power
      -- loss, not that the database can corrupt. Cafe's authority is the JSONL journal (fsynced by
      -- roster-store's atomic writer and re-importable), so losing the tail of the derived SQLite
      -- cache is recoverable; paying two fsyncs per Order event is not.
      PRAGMA synchronous = NORMAL;
      -- 64 MiB page cache and a 256 MiB mmap keep the hot index pages resident without growing the
      -- process heap with SQLite's per-page allocations.
      PRAGMA cache_size = -64000;
      PRAGMA mmap_size = 268435456;
      PRAGMA temp_store = MEMORY;
      CREATE TABLE IF NOT EXISTS threads (
        thread_id TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL,
        status TEXT NOT NULL,
        channel TEXT,
        parent_order_id TEXT,
        meta TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS threads_created ON threads(created_at DESC);
      -- #255: which Agents took part in a Thread, so "this agent's conversations" is an indexed join.
      CREATE TABLE IF NOT EXISTS thread_participants (
        thread_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        PRIMARY KEY (thread_id, agent_id)
      );
      CREATE INDEX IF NOT EXISTS thread_participants_agent ON thread_participants(agent_id, thread_id);
      CREATE INDEX IF NOT EXISTS threads_status_created_id ON threads(status, created_at, thread_id);
      -- Round 88 (#319 v6 P6.2): derived per-channel counters, maintained by putThread/deleteThreads.
      -- Derived and rebuildable: an empty table means "not built yet" and the readers fall back.
      CREATE TABLE IF NOT EXISTS channel_stats (
        channel TEXT PRIMARY KEY,
        threads INTEGER NOT NULL DEFAULT 0,
        last_activity INTEGER NOT NULL DEFAULT 0,
        content_activity INTEGER NOT NULL DEFAULT 0,
        done INTEGER NOT NULL DEFAULT 0,
        failed INTEGER NOT NULL DEFAULT 0,
        cancelled INTEGER NOT NULL DEFAULT 0,
        open INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS registry (
        agent_id TEXT PRIMARY KEY,
        record TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS followup_projection_progress (
        thread_id TEXT PRIMARY KEY,
        offset INTEGER NOT NULL,
        complete INTEGER NOT NULL,
        state_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS agent_events (
        agent_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        at INTEGER NOT NULL,
        thread_id TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS agent_events_at ON agent_events(at);
      CREATE TABLE IF NOT EXISTS agent_sessions (
        kind TEXT NOT NULL,
        cwd TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (kind, cwd, thread_id)
      );
      CREATE TABLE IF NOT EXISTS artifacts (
        id TEXT PRIMARY KEY,
        thread_id TEXT,
        host TEXT NOT NULL,
        name TEXT NOT NULL,
        mime TEXT NOT NULL,
        size INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS artifacts_thread ON artifacts(thread_id);
      -- Full-text index over the searchable text of each Order/reply (#34). Trigram tokenizer =
      -- case-insensitive substring match (cafe search is substring, not word, matching); a query
      -- shorter than 3 characters falls back to the JSONL scan.
      CREATE VIRTUAL TABLE IF NOT EXISTS search_index USING fts5(event_id UNINDEXED, thread_id UNINDEXED, order_id UNINDEXED, who UNINDEXED, at UNINDEXED, text, tokenize='trigram');
      CREATE TABLE IF NOT EXISTS search_indexed (event_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS search_backfilled_threads (thread_id TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS pending_events (
        event_id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        order_id TEXT NOT NULL,
        missing_authority TEXT NOT NULL,
        event_json TEXT NOT NULL,
        at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS pending_events_order_at ON pending_events(order_id, at, event_id);
      CREATE TABLE IF NOT EXISTS host_identities (
        host_id TEXT PRIMARY KEY,
        host TEXT NOT NULL UNIQUE,
        key_fingerprint TEXT NOT NULL UNIQUE,
        state TEXT NOT NULL,
        revision INTEGER,
        record_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS invite_redemptions (
        invite_digest TEXT PRIMARY KEY,
        request_id TEXT NOT NULL,
        public_key_fingerprint TEXT NOT NULL,
        sans_hash TEXT NOT NULL,
        host_id TEXT NOT NULL,
        state TEXT NOT NULL,
        record_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS host_invites (
        invite_digest TEXT PRIMARY KEY,
        host_id TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        state TEXT NOT NULL,
        record_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS caller_principals (
        kind TEXT NOT NULL,
        credential_digest TEXT NOT NULL,
        principal_id TEXT NOT NULL,
        PRIMARY KEY(kind, credential_digest),
        UNIQUE(kind, principal_id)
      );
      CREATE TABLE IF NOT EXISTS owner_delivery_data (
        kind TEXT NOT NULL,
        id TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        value TEXT NOT NULL,
        PRIMARY KEY(kind, id)
      );
      CREATE INDEX IF NOT EXISTS owner_delivery_data_thread ON owner_delivery_data(thread_id);
      CREATE TABLE IF NOT EXISTS recipient_assignments (
        assignment_id TEXT PRIMARY KEY,
        order_id TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        target_agent_id TEXT NOT NULL,
        target_host_id TEXT NOT NULL,
        record_json TEXT NOT NULL,
        received_at INTEGER NOT NULL,
        expires_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS recipient_assignments_received ON recipient_assignments(received_at, assignment_id);
      CREATE TABLE IF NOT EXISTS recipient_assignment_receipts (
        assignment_id TEXT PRIMARY KEY REFERENCES recipient_assignments(assignment_id),
        agent_id TEXT NOT NULL,
        accepted_at INTEGER NOT NULL,
        record_json TEXT NOT NULL
      );
      -- Round 83 (#319 route B): a derived, disposable order-facts projection. Written after a
      -- successful journal append in the same synchronous call; never authorization evidence; dropped
      -- whenever its signature no longer describes the journal bytes.
      CREATE TABLE IF NOT EXISTS order_facts (
        order_id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        host TEXT,
        creation_event_id TEXT, creation_at INTEGER, creation_offset INTEGER,
        final_reply_event_id TEXT, final_reply_at INTEGER, final_reply_offset INTEGER,
        has_report INTEGER NOT NULL DEFAULT 0,
        close_event_id TEXT, close_status TEXT, close_at INTEGER, close_offset INTEGER,
        replaced_by_event_id TEXT, replaced_by_order_id TEXT, replaced_by_offset INTEGER
      );
      CREATE INDEX IF NOT EXISTS order_facts_thread ON order_facts(thread_id);
      CREATE TABLE IF NOT EXISTS order_deliveries (
        order_id TEXT NOT NULL, agent_id TEXT NOT NULL, host TEXT NOT NULL,
        delivered_event_id TEXT, delivered_at INTEGER, delivered_offset INTEGER, protected INTEGER NOT NULL DEFAULT 0,
        last_reply_event_id TEXT, last_reply_at INTEGER, last_reply_offset INTEGER,
        PRIMARY KEY(order_id, agent_id, host)
      );
      CREATE TABLE IF NOT EXISTS thread_journal (
        thread_id TEXT PRIMARY KEY, file TEXT NOT NULL,
        signature TEXT NOT NULL, appended_bytes INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        -- 1 only when the projection above was derived from every byte of the file (a rebuild, or a
        -- file this Store has tracked since its first byte). Absence of a row is authoritative only
        -- then; otherwise a missing row means "not indexed", never "not present".
        complete INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS subthread_closed (
        child_thread_id TEXT PRIMARY KEY, parent_thread_id TEXT NOT NULL,
        event_id TEXT NOT NULL, at INTEGER NOT NULL, offset INTEGER
      );
      CREATE TABLE IF NOT EXISTS projection_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS event_offsets (event_id TEXT PRIMARY KEY, file TEXT NOT NULL, offset INTEGER NOT NULL);
      -- Round 84 (#319 route B, P2): the event authority. A thread whose thread_journal.authority
      -- is 'sqlite' is answered from here instead of the JSONL file; JSONL stays synchronously
      -- double-written so the file is always an exact copy, never a lagging export.
      CREATE TABLE IF NOT EXISTS events (
        event_id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        order_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        at INTEGER NOT NULL,
        host TEXT NOT NULL,
        event_host_id TEXT,
        json TEXT NOT NULL,
        -- Round 85 (#319 Phase 1): the named-fact columns. Every "last event matching this" query is
        -- answered by one of these plus an index, so events is the only read model and no derived
        -- projection has to be folded, validated or rebuilt.
        type TEXT NOT NULL DEFAULT "",
        agent_id TEXT,
        assignment_id TEXT,
        previous_order_id TEXT,
        target_agent_id TEXT,
        child_thread_id TEXT,
        from_host TEXT,
        clarification_recipient INTEGER,
        source TEXT,
        text_hash TEXT,
        needs_human INTEGER,
        final INTEGER,
        -- 1 only when orderReplyView would call this row a final answer (the daemon's predicate:
        -- a reply that is auditOnly/awaitingOwner is not one; a final-accepted always is; an
        -- override only when final). Mirrors the view, so a single indexed row is the answer.
        final_answer INTEGER,
        audit_only INTEGER,
        awaiting_owner INTEGER,
        protected INTEGER,
        status TEXT,
        UNIQUE(thread_id, seq)
      );
      CREATE INDEX IF NOT EXISTS events_thread_seq ON events(thread_id, seq);
      CREATE INDEX IF NOT EXISTS events_order_seq ON events(order_id, seq);
      CREATE INDEX IF NOT EXISTS events_at ON events(at);
      -- Round 85: the export watermark. One row per Thread that has ever been appended or imported;
      -- export_seq is the greatest seq already present in the JSONL file.
      -- Round 85 (#319 review): the assignments an event claims, multi-valued (a replacement carries
      -- an array). Without this, getOrderAssignment has to JSON-scan every replaced row.
      CREATE TABLE IF NOT EXISTS event_assignments (
        event_id TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        assignment_id TEXT NOT NULL,
        order_id TEXT NOT NULL,
        body_hash TEXT NOT NULL,
        PRIMARY KEY(event_id, assignment_id)
      );
      CREATE INDEX IF NOT EXISTS event_assignments_lookup ON event_assignments(thread_id, assignment_id);
      /* Round 86 (#319 Phase 2): replication position. origin_host is the Host that emitted the
         event (never the one relaying it), and origin_seq is that Host's own counter for the
         Thread. A receiving Host advances one cursor per (Thread, origin), so catch-up after a
         disconnect is "pull past my cursor" — not a guess at a time window, and not a scan for ids
         that might already be present. Both columns are NULL on rows that predate this and on rows
         whose origin cannot be established; the importer still records origin_host for them. */
      CREATE TABLE IF NOT EXISTS replication_cursor (
        thread_id TEXT NOT NULL,
        origin_host TEXT NOT NULL,
        seq INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (thread_id, origin_host)
      );
      CREATE TABLE IF NOT EXISTS journal_export (
        thread_id TEXT PRIMARY KEY,
        file TEXT NOT NULL,
        export_seq INTEGER NOT NULL DEFAULT 0,
        imported_signature TEXT NOT NULL DEFAULT '',
        imported_prefix_hash TEXT NOT NULL DEFAULT '',
        exported_signature TEXT NOT NULL DEFAULT '',
        import_offset INTEGER NOT NULL DEFAULT 0,
        imported_size INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );
      -- Round 83: one row per assignment id, so the append conflict check is a key lookup. The
      -- ambiguous flag records that two journal lines claim the same id with different bodies; every
      -- lookup then throws, exactly as the scan did.
      CREATE TABLE IF NOT EXISTS order_assignments (
        assignment_id TEXT PRIMARY KEY,
        order_id TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        body_hash TEXT NOT NULL,
        event_id TEXT NOT NULL,
        ambiguous INTEGER NOT NULL DEFAULT 0
      );
    `);
    // Round 90 (#319 v7 A2/A3): two derived tables, kept exact by triggers rather than by every
    // write path remembering to update them. `SUM(LENGTH(json))` over a large home was 40 ms and the
    // replication-lag GROUP BY another 18 ms per health poll; both are now a one-row read.
    //
    // `chars` follows SQLite's `LENGTH(json)` (code points, not UTF-8 bytes): the value must equal
    // the old `SUM(LENGTH(json))` exactly, including for CJK bodies.
    //
    // `origin_seq_max` mirrors the partial-unique-index predicate: rows without an origin position
    // are ignored, so it never disagrees with `originsOf()`'s WHERE clause.
    //
    // Both tables are marked built by a `kv` key (`eventsTotalsBuilt`), not by non-emptiness: an empty
    // home legitimately has zero rows, and a rebuild marker is what lets `replicationLag()` tell
    // "nothing lags" from "the table was never created".
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS events_totals (
        thread_id TEXT PRIMARY KEY,
        n INTEGER NOT NULL,
        chars INTEGER NOT NULL,
        creations INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS origin_seq_max (
        thread_id TEXT NOT NULL,
        origin_host TEXT NOT NULL,
        max_seq INTEGER NOT NULL,
        PRIMARY KEY (thread_id, origin_host)
      );
      CREATE TRIGGER IF NOT EXISTS events_totals_ai AFTER INSERT ON events BEGIN
        INSERT INTO events_totals(thread_id,n,chars,creations)
          VALUES (new.thread_id,1,LENGTH(new.json),CASE WHEN new.type IN ('order.created','order.replaced') THEN 1 ELSE 0 END)
          ON CONFLICT(thread_id) DO UPDATE SET
            n=n+1, chars=chars+LENGTH(new.json),
            creations=creations+(CASE WHEN new.type IN ('order.created','order.replaced') THEN 1 ELSE 0 END);
        INSERT INTO origin_seq_max(thread_id,origin_host,max_seq)
          SELECT new.thread_id, new.origin_host, new.origin_seq
          WHERE new.origin_host IS NOT NULL AND new.origin_seq IS NOT NULL
          ON CONFLICT(thread_id,origin_host) DO UPDATE SET max_seq=MAX(origin_seq_max.max_seq, new.origin_seq);
      END;
      CREATE TRIGGER IF NOT EXISTS events_totals_ad AFTER DELETE ON events BEGIN
        UPDATE events_totals SET
          n=n-1, chars=chars-LENGTH(old.json),
          creations=creations-(CASE WHEN old.type IN ('order.created','order.replaced') THEN 1 ELSE 0 END)
          WHERE thread_id=old.thread_id;
      END;
      CREATE TRIGGER IF NOT EXISTS events_totals_au AFTER UPDATE ON events BEGIN
        UPDATE events_totals SET
          n=n-1, chars=chars-LENGTH(old.json),
          creations=creations-(CASE WHEN old.type IN ('order.created','order.replaced') THEN 1 ELSE 0 END)
          WHERE thread_id=old.thread_id;
        INSERT INTO events_totals(thread_id,n,chars,creations)
          VALUES (new.thread_id,1,LENGTH(new.json),CASE WHEN new.type IN ('order.created','order.replaced') THEN 1 ELSE 0 END)
          ON CONFLICT(thread_id) DO UPDATE SET
            n=n+1, chars=chars+LENGTH(new.json),
            creations=creations+(CASE WHEN new.type IN ('order.created','order.replaced') THEN 1 ELSE 0 END);
        -- an import rewrite never changes origin_host/origin_seq, so max_seq needs no update here.
      END;
    `);
    const assignmentCols = new Set((this.db.prepare("PRAGMA table_info(recipient_assignments)").all() as { name: string }[]).map((c) => c.name));
    if (!assignmentCols.has("expires_at")) this.db.exec("ALTER TABLE recipient_assignments ADD COLUMN expires_at INTEGER");
    this.db.exec("CREATE INDEX IF NOT EXISTS recipient_assignments_expiry ON recipient_assignments(expires_at, assignment_id)");
    // Round 86 (#319 Phase 2): add the replication columns to an existing `events` table, then make
    // the origin position unique. `origin_seq` is assigned inside the append transaction, so two
    // events from one Host can never share a position; a relayed event keeps the sender's pair.
    const eventCols = new Set((this.db.prepare("PRAGMA table_info(events)").all() as { name: string }[]).map((c) => c.name));
    if (!eventCols.has("origin_host")) this.db.exec("ALTER TABLE events ADD COLUMN origin_host TEXT");
    if (!eventCols.has("origin_seq")) this.db.exec("ALTER TABLE events ADD COLUMN origin_seq INTEGER");
    // Round 86: a position is per (Thread, origin). The Thread must be in the key — without it, the
    // first event of every Thread an origin writes would all claim position 1.
    this.db.exec("DROP INDEX IF EXISTS events_origin_seq");
    this.db.exec("CREATE UNIQUE INDEX IF NOT EXISTS events_thread_origin_seq ON events(thread_id, origin_host, origin_seq) WHERE origin_host IS NOT NULL AND origin_seq IS NOT NULL");
    // v2: identity (`name@host`, survives restarts) and the Order's keywords, for routing hints.
    const cols = new Set((this.db.prepare("PRAGMA table_info(agent_events)").all() as { name: string }[]).map((c) => c.name));
    if (!cols.has("identity")) this.db.exec("ALTER TABLE agent_events ADD COLUMN identity TEXT");
    if (!cols.has("tokens")) this.db.exec("ALTER TABLE agent_events ADD COLUMN tokens TEXT");
    if (!cols.has("result_id")) this.db.exec("ALTER TABLE agent_events ADD COLUMN result_id TEXT");
    this.db.exec("CREATE UNIQUE INDEX IF NOT EXISTS agent_events_result ON agent_events(result_id) WHERE result_id IS NOT NULL");
    // After the migration: an older database gets `identity` just above (#68).
    this.db.exec("CREATE INDEX IF NOT EXISTS agent_events_identity ON agent_events(identity, kind, at DESC)");
    // v4-11: channel is a first-class column so filtering never scans the 200-Thread snapshot
    // or the metadata JSON. Old rows are default-channel Threads.
    const threadCols = new Set((this.db.prepare("PRAGMA table_info(threads)").all() as { name: string }[]).map((c) => c.name));
    if (!threadCols.has("channel")) {
      this.db.exec("ALTER TABLE threads ADD COLUMN channel TEXT");
      this.db.exec("UPDATE threads SET channel = COALESCE(json_extract(meta, '$.channel'), 'default')");
    }
    // v4-12: channel history and observer digests page by ACTIVITY, not creation time. An old
    // Thread that receives a reply must not fall outside the newest-500-by-creation window.
    if (!threadCols.has("last_activity")) {
      this.db.exec("ALTER TABLE threads ADD COLUMN last_activity INTEGER");
      this.db.exec("UPDATE threads SET last_activity = COALESCE(json_extract(meta, '$.lastActivityAt'), created_at)");
    }
    // v4-13: a sub-Thread's parent is queryable without scanning the metadata JSON (#112).
    if (!threadCols.has("parent_thread_id")) {
      this.db.exec("ALTER TABLE threads ADD COLUMN parent_thread_id TEXT");
      this.db.exec("UPDATE threads SET parent_thread_id = json_extract(meta, '$.parentThreadId')");
    }
    if (!threadCols.has("parent_order_id")) {
      this.db.exec("ALTER TABLE threads ADD COLUMN parent_order_id TEXT");
      this.db.exec("UPDATE threads SET parent_order_id = json_extract(meta, '$.parentOrderId')");
    }
    // #261: the observer digest must not treat a heartbeat as a change. `content_activity` moves only
    // on events that change what an observer can see; `last_activity` keeps its "any event" meaning
    // for list ordering and card time. Old rows seed from last_activity (no content column existed).
    if (!threadCols.has("content_activity")) {
      this.db.exec("ALTER TABLE threads ADD COLUMN content_activity INTEGER");
      this.db.exec("UPDATE threads SET content_activity = COALESCE(last_activity, created_at)");
    }
    this.db.exec("CREATE INDEX IF NOT EXISTS threads_channel_content_activity ON threads(channel, content_activity DESC)");
    this.db.exec("CREATE INDEX IF NOT EXISTS threads_created_id ON threads(created_at DESC, thread_id DESC)");
    this.db.exec("CREATE INDEX IF NOT EXISTS threads_channel_created_id ON threads(channel, created_at DESC, thread_id DESC)");
    this.db.exec("CREATE INDEX IF NOT EXISTS threads_channel_created ON threads(channel, created_at DESC)");
    this.db.exec("CREATE INDEX IF NOT EXISTS threads_channel_activity ON threads(channel, last_activity DESC)");
    this.db.exec("CREATE INDEX IF NOT EXISTS threads_parent ON threads(parent_thread_id, created_at DESC)");
    this.db.exec("CREATE INDEX IF NOT EXISTS threads_parent_order ON threads(parent_thread_id, parent_order_id, created_at DESC)");
    // Round 91 (#319 v8 A4): replication asks for "open Threads first, then newest activity" every
    // 2 s. `ORDER BY (status IN (...))` is an expression, so SQLite scanned `threads` and sorted it
    // (0.71 ms at 2,000 Threads, measured). A virtual generated column can be indexed, makes the
    // ordering a plain indexed scan-with-limit (0.15 ms), and cannot drift: it is computed from
    // `status`, which only `putThread` writes.
    //
    // The column set was read before this block; re-read it, because the ALTERs above are no-ops on
    // a later open of the same home and this check must not repeat them. `PRAGMA table_info` hides
    // generated columns — `table_xinfo` is the one that lists them.
    const afterAlter = new Set((this.db.prepare("PRAGMA table_xinfo(threads)").all() as { name: string }[]).map((c) => c.name));
    if (!afterAlter.has("terminal")) {
      this.db.exec("ALTER TABLE threads ADD COLUMN terminal INTEGER GENERATED ALWAYS AS (CASE WHEN status IN ('done','failed','cancelled') THEN 1 ELSE 0 END) VIRTUAL");
    }
    // `thread_id` is in the index too, so the replication query's `SELECT thread_id ... ORDER BY
    // terminal, last_activity DESC LIMIT ?` is a covering scan: without it every row costs a table
    // lookup after the index seek. An index created by an earlier build lacks that column, so it is
    // replaced when its definition does not match.
    const terminalIndex = this.db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'threads_terminal_activity'").get() as { sql: string } | undefined;
    if (terminalIndex && !/thread_id/.test(terminalIndex.sql)) this.db.exec("DROP INDEX threads_terminal_activity");
    this.db.exec("CREATE INDEX IF NOT EXISTS threads_terminal_activity ON threads(terminal, last_activity DESC, thread_id)");
    // Round 84: which authority answers a thread's reads. Existing threads (no row in thread_journal
    // yet, or rows written before this column) default to 'jsonl' — today's behavior.
    const journalCols = new Set((this.db.prepare("PRAGMA table_info(thread_journal)").all() as { name: string }[]).map((c) => c.name));
    if (!journalCols.has("authority")) this.db.exec("ALTER TABLE thread_journal ADD COLUMN authority TEXT NOT NULL DEFAULT 'jsonl'");
    this.ensureEventColumns();
    this.rebuildEventTotalsIfNeeded();
    // Round 91 (#319 v8 A8): a Store opened on an existing home must know its starting export
    // backlog before the first increment lands, or the increments would be applied to zero and the
    // reported lag would be wrong until a restart.
    this.seedExportLag();
  }

  /**
   * Round 90 (#319 v7 A2/A3): build the derived totals once per home, then let the triggers keep
   * them exact. The marker is a `kv` key so an empty home (zero rows) is still "built" and
   * `replicationLag()` can distinguish "nothing lags" from "the table was never created".
   */
  private rebuildEventTotalsIfNeeded(): void {
    if (this.getKv<boolean>("eventsTotalsBuilt") === true) return;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.exec("DELETE FROM events_totals");
      this.db.exec("DELETE FROM origin_seq_max");
      this.db.exec(`
        INSERT INTO events_totals(thread_id,n,chars,creations)
          SELECT thread_id, COUNT(*), COALESCE(SUM(LENGTH(json)), 0),
                 SUM(CASE WHEN type IN ('order.created','order.replaced') THEN 1 ELSE 0 END)
          FROM events GROUP BY thread_id;
        INSERT INTO origin_seq_max(thread_id,origin_host,max_seq)
          SELECT thread_id, origin_host, MAX(origin_seq)
          FROM events WHERE origin_host IS NOT NULL AND origin_seq IS NOT NULL
          GROUP BY thread_id, origin_host;
      `);
      this.db.prepare("INSERT INTO kv(key,value) VALUES('eventsTotalsBuilt','true') ON CONFLICT(key) DO UPDATE SET value='true'").run();
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /**
   * Round 85: add the named-fact columns to an `events` table created before they existed, then fill
   * them from `json` once. The fill is bounded by the row count and is logged; on a fresh home it is
   * a no-op.
   */
  private ensureEventColumns(): void {
    const have = new Set((this.db.prepare("PRAGMA table_info(events)").all() as { name: string }[]).map((c) => c.name));
    const missing = EVENT_COLUMN_NAMES.filter((name) => !have.has(name));
    // These indexes name the extracted columns, so they can only be created after the columns exist.
    // A database created before them gets both in one pass; one already up to date pays three
    // `IF NOT EXISTS` no-ops.
    const indexes = () => this.db.exec(`
      CREATE INDEX IF NOT EXISTS events_type_order_seq ON events(type, order_id, seq);
      CREATE INDEX IF NOT EXISTS events_assignment ON events(assignment_id) WHERE assignment_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS events_previous ON events(previous_order_id) WHERE previous_order_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS events_child ON events(child_thread_id) WHERE child_thread_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS events_text ON events(order_id, text_hash) WHERE text_hash IS NOT NULL;
      -- Round 91 (#319 v8 A7): "the last final answer of this Order" is asked by the digest, the
      -- full=1 channel page and the child-close note. Without this index it walked
      -- events_order_seq for the Order's whole history (0.083 ms at 500 events, measured); the
      -- partial index answers it with one seek. at DESC, seq DESC is the order both readers want
      -- (the later-timed answer wins, ties go to the later append), so it is the indexed order.
      CREATE INDEX IF NOT EXISTS events_final_answer ON events(thread_id, order_id, final_answer, at DESC, seq DESC) WHERE final_answer = 1;
    `);
    if (!missing.length) { indexes(); return; }
    for (const name of missing) {
      const columnType = ["clarification_recipient", "needs_human", "final", "final_answer", "audit_only", "awaiting_owner", "protected"].includes(name)
        ? "INTEGER"
        : name === "type" ? "TEXT NOT NULL DEFAULT ''" : "TEXT";
      this.db.exec(`ALTER TABLE events ADD COLUMN ${name} ${columnType}`);
    }
    indexes();
    const rows = this.db.prepare("SELECT event_id, json FROM events").all() as { event_id: string; json: string }[];
    if (!rows.length) return;
    const update = this.db.prepare(`UPDATE events SET ${EVENT_COLUMN_NAMES.map((n) => `${n} = ?`).join(", ")} WHERE event_id = ?`);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const row of rows) {
        const env = parseEnvelope(row.json);
        if (!env) continue;
        update.run(...eventColumnValues(eventColumns(env)), row.event_id);
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  putHostIdentity(identity: HostIdentity): void {
    const record = JSON.stringify(identity);
    this.db.prepare(`
      INSERT INTO host_identities(host_id, host, key_fingerprint, state, revision, record_json)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(host_id) DO UPDATE SET
        host = excluded.host,
        key_fingerprint = excluded.key_fingerprint,
        state = excluded.state,
        revision = excluded.revision,
        record_json = excluded.record_json
    `).run(identity.hostId, identity.host, identity.keyFingerprint, identity.state, identity.revision ?? null, record);
  }

  listHostIdentities(): HostIdentity[] {
    return (this.db.prepare("SELECT record_json FROM host_identities").all() as { record_json: string }[])
      .map((row) => JSON.parse(row.record_json) as HostIdentity);
  }

  getHostIdentity(hostId: string): HostIdentity | undefined {
    const row = this.db.prepare("SELECT record_json FROM host_identities WHERE host_id = ?").get(hostId) as { record_json: string } | undefined;
    return row ? JSON.parse(row.record_json) as HostIdentity : undefined;
  }

  getHostIdentityByHost(host: string): HostIdentity | undefined {
    const row = this.db.prepare("SELECT record_json FROM host_identities WHERE host = ?").get(host) as { record_json: string } | undefined;
    return row ? JSON.parse(row.record_json) as HostIdentity : undefined;
  }

  getHostIdentityByKeyFingerprint(keyFingerprint: string): HostIdentity | undefined {
    const row = this.db.prepare("SELECT record_json FROM host_identities WHERE key_fingerprint = ?").get(keyFingerprint) as { record_json: string } | undefined;
    return row ? JSON.parse(row.record_json) as HostIdentity : undefined;
  }

  createHostInvite(invite: HostInviteRecord): void {
    if (invite.state !== "issued" || !invite.inviteDigest || invite.expiresAt <= invite.createdAt) {
      throw new Error("invalid Host invite");
    }
    const current = this.getHostInvite(invite.inviteDigest);
    if (current) {
      if (JSON.stringify(current) === JSON.stringify(invite)) return;
      throw new Error("invite digest already exists");
    }
    if (invite.expectedHostRevision !== undefined) {
      const old = this.getHostIdentity(invite.hostId);
      if (!old || old.revision !== invite.expectedHostRevision || old.keyFingerprint !== invite.expectedKeyFingerprint) {
        throw new Error("Host replacement precondition does not match current identity");
      }
    } else if (invite.replaceHostSlug) {
      if (invite.replaceHostSlug !== invite.host || this.getHostIdentityByHost(invite.host)) throw new Error("legacy Host replacement precondition does not match current identity");
    } else if (this.getHostIdentity(invite.hostId) || this.getHostIdentityByHost(invite.host)) {
      throw new Error("Host identity or routing slug already exists");
    }
    this.db.prepare("INSERT INTO host_invites(invite_digest, host_id, expires_at, state, record_json) VALUES (?, ?, ?, ?, ?)")
      .run(invite.inviteDigest, invite.hostId, invite.expiresAt, invite.state, JSON.stringify(invite));
  }

  getHostInvite(inviteDigest: string): HostInviteRecord | undefined {
    const row = this.db.prepare("SELECT record_json FROM host_invites WHERE invite_digest = ?").get(inviteDigest) as { record_json: string } | undefined;
    return row ? JSON.parse(row.record_json) as HostInviteRecord : undefined;
  }

  commitHostEnrollment(input: HostEnrollmentInput): HostEnrollmentResult {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const invite = this.getHostInvite(input.inviteDigest);
      if (!invite) throw new Error("unknown Host invite");
      const existingRedemption = this.getInviteRedemption(input.inviteDigest);
      const sameRequest = invite.requestId === input.requestId &&
        invite.publicKeyFingerprint === input.publicKeyFingerprint && invite.sansHash === input.sansHash;
      const identity = this.getHostIdentity(invite.hostId);
      if (invite.state === "superseded" || existingRedemption?.state === "superseded") {
        if (!identity || !existingRedemption) throw new Error("credential_superseded");
        this.db.exec("COMMIT");
        return { identity, redemption: existingRedemption, retry: false };
      }
      if (invite.state === "consumed") {
        if (!sameRequest || !existingRedemption) throw new Error("invite already redeemed by a different request");
        if (!identity || identity.keyFingerprint !== input.publicKeyFingerprint) throw new Error("credential_superseded");
        this.db.exec("COMMIT");
        return { identity, redemption: existingRedemption, retry: true };
      }
      if (input.now >= invite.expiresAt) throw new Error("Host invite expired");
      if (invite.expectedHostRevision !== undefined || invite.replaceHostSlug) {
        if (input.replacementHostOnline !== false) throw new Error("Host replacement requires the previous Host to be offline");
        if (invite.expectedHostRevision !== undefined) {
          if (!identity || identity.revision !== invite.expectedHostRevision || identity.keyFingerprint !== invite.expectedKeyFingerprint) {
            throw new Error("Host replacement revision/fingerprint conflict");
          }
        } else if (identity || this.getHostIdentityByHost(invite.host)) {
          throw new Error("legacy Host replacement precondition changed");
        }
      } else if (identity || this.getHostIdentityByHost(invite.host)) {
        throw new Error("Host identity or routing slug already exists");
      }
      const nextRevision = invite.expectedHostRevision === undefined ? 1 : invite.expectedHostRevision + 1;
      const nextIdentity: HostIdentity = {
        hostId: invite.hostId,
        host: invite.host,
        keyFingerprint: input.publicKeyFingerprint,
        state: "enrolled",
        revision: nextRevision,
      };
      const redemption: InviteRedemptionRecord = {
        inviteDigest: invite.inviteDigest,
        requestId: input.requestId,
        publicKeyFingerprint: input.publicKeyFingerprint,
        sansHash: input.sansHash,
        hostId: invite.hostId,
        certificate: input.certificate,
        state: "current",
      };
      const consumed: HostInviteRecord = {
        ...invite,
        state: "consumed",
        requestId: input.requestId,
        publicKeyFingerprint: input.publicKeyFingerprint,
        sansHash: input.sansHash,
      };
      this.putHostIdentity(nextIdentity);
      this.db.prepare("UPDATE host_invites SET state = ?, record_json = ? WHERE invite_digest = ?")
        .run(consumed.state, JSON.stringify(consumed), invite.inviteDigest);
      this.db.prepare(`
        INSERT INTO invite_redemptions(invite_digest, request_id, public_key_fingerprint, sans_hash, host_id, state, record_json)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(redemption.inviteDigest, redemption.requestId, redemption.publicKeyFingerprint, redemption.sansHash,
        redemption.hostId, redemption.state, JSON.stringify(redemption));
      if (invite.expectedHostRevision !== undefined) {
        const oldRows = this.db.prepare("SELECT invite_digest, record_json FROM invite_redemptions WHERE host_id = ? AND invite_digest <> ? AND state = 'current'")
          .all(invite.hostId, invite.inviteDigest) as { invite_digest: string; record_json: string }[];
        for (const oldRow of oldRows) {
          const oldRedemption = JSON.parse(oldRow.record_json) as InviteRedemptionRecord;
          const tombstone: InviteRedemptionRecord = {
            ...oldRedemption,
            certificate: undefined,
            state: "superseded",
            supersededByHostId: invite.hostId,
            supersededByRevision: nextRevision,
          };
          this.db.prepare("UPDATE invite_redemptions SET state = ?, record_json = ? WHERE invite_digest = ?")
            .run(tombstone.state, JSON.stringify(tombstone), oldRow.invite_digest);
          const oldInvite = this.getHostInvite(oldRow.invite_digest);
          if (oldInvite) {
            this.db.prepare("UPDATE host_invites SET state = ?, record_json = ? WHERE invite_digest = ?")
              .run("superseded", JSON.stringify({ ...oldInvite, state: "superseded" }), oldRow.invite_digest);
          }
        }
      }
      this.db.exec("COMMIT");
      return { identity: nextIdentity, redemption, retry: false };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  putInviteRedemption(record: InviteRedemptionRecord): InviteRedemptionRecord {
    const existing = this.getInviteRedemption(record.inviteDigest);
    if (existing) {
      const sameRequest = existing.requestId === record.requestId &&
        existing.publicKeyFingerprint === record.publicKeyFingerprint &&
        existing.sansHash === record.sansHash;
      if (!sameRequest) throw new Error("invite already redeemed by a different request");
      if (existing.hostId !== record.hostId) throw new Error("invite redemption host identity conflict");
      if (existing.state === "superseded") return existing;
      return existing;
    }
    this.db.prepare(`
      INSERT INTO invite_redemptions(invite_digest, request_id, public_key_fingerprint, sans_hash, host_id, state, record_json)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(record.inviteDigest, record.requestId, record.publicKeyFingerprint, record.sansHash, record.hostId, record.state, JSON.stringify(record));
    return record;
  }

  getInviteRedemption(inviteDigest: string): InviteRedemptionRecord | undefined {
    const row = this.db.prepare("SELECT record_json, state FROM invite_redemptions WHERE invite_digest = ?").get(inviteDigest) as { record_json: string; state: InviteRedemptionRecord["state"] } | undefined;
    if (!row) return undefined;
    const record = JSON.parse(row.record_json) as InviteRedemptionRecord;
    return { ...record, ...(row.state === "superseded" ? { certificate: undefined } : {}) };
  }

  markInviteSuperseded(inviteDigest: string, supersededByHostId: string, revision: number): void {
    const current = this.getInviteRedemption(inviteDigest);
    if (!current) throw new Error("unknown invite redemption");
    const record: InviteRedemptionRecord = {
      ...current,
      certificate: undefined,
      state: "superseded",
      supersededByHostId,
      supersededByRevision: revision,
    };
    this.db.prepare("UPDATE invite_redemptions SET state = ?, record_json = ? WHERE invite_digest = ?")
      .run(record.state, JSON.stringify(record), inviteDigest);
  }

  putCallerPrincipal(principal: CallerPrincipalRecord): string {
    const existing = this.getCallerPrincipal(principal.kind, principal.credentialDigest);
    if (existing) return existing;
    this.db.prepare("INSERT INTO caller_principals(kind, credential_digest, principal_id) VALUES (?, ?, ?)")
      .run(principal.kind, principal.credentialDigest, principal.principalId);
    return principal.principalId;
  }

  getCallerPrincipal(kind: CallerPrincipalRecord["kind"], credentialDigest: string): string | undefined {
    const row = this.db.prepare("SELECT principal_id FROM caller_principals WHERE kind = ? AND credential_digest = ?")
      .get(kind, credentialDigest) as { principal_id: string } | undefined;
    return row?.principal_id;
  }

  putOwnerDeliveryData(kind: "assignment" | "variants", id: string, threadId: string, value: unknown): void {
    const json = JSON.stringify(value);
    const result = this.db.prepare("INSERT OR IGNORE INTO owner_delivery_data(kind, id, thread_id, value) VALUES (?, ?, ?, ?)")
      .run(kind, id, threadId, json);
    if (result.changes) return;
    const prior = this.db.prepare("SELECT thread_id, value FROM owner_delivery_data WHERE kind = ? AND id = ?")
      .get(kind, id) as { thread_id: string; value: string };
    if (prior.thread_id !== threadId || !isDeepStrictEqual(JSON.parse(prior.value), JSON.parse(json))) {
      throw new Error(`conflicting owner delivery record: ${id}`);
    }
  }

  getOwnerDeliveryData<T>(kind: "assignment" | "variants", id: string, threadId: string): T | undefined {
    const row = this.db.prepare("SELECT value FROM owner_delivery_data WHERE kind = ? AND id = ? AND thread_id = ?")
      .get(kind, id, threadId) as { value: string } | undefined;
    return row ? JSON.parse(row.value) as T : undefined;
  }

  /** Remove only rows whose owner-issued deadline is safely in the past. Legacy rows have no expiry. */
  private deleteExpiredRecipientAssignments(expiredBy: number): number {
    const rows = this.db.prepare("SELECT assignment_id, expires_at FROM recipient_assignments WHERE expires_at IS NOT NULL AND expires_at <= ?")
      .all(expiredBy) as { assignment_id: string; expires_at: number }[];
    if (!rows.length) return 0;
    // Keep the fence in the same transaction as the deletion so a wall-clock
    // rollback cannot make a reclaimed assignment eligible for reinsertion.
    const fencedThrough = this.getKv<number>("recipientInboxReclaimedThrough") ?? 0;
    this.setKv("recipientInboxReclaimedThrough", Math.max(fencedThrough, ...rows.map(({ expires_at }) => expires_at)));
    const delReceipt = this.db.prepare("DELETE FROM recipient_assignment_receipts WHERE assignment_id = ?");
    const delAssignment = this.db.prepare("DELETE FROM recipient_assignments WHERE assignment_id = ?");
    for (const { assignment_id } of rows) {
      delReceipt.run(assignment_id);
      delAssignment.run(assignment_id);
    }
    return rows.length;
  }

  /** Reclaim rows only after the owner deadline plus the cross-Host clock-skew allowance. */
  reclaimExpiredRecipientAssignments(now = Date.now()): number {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const removed = this.deleteExpiredRecipientAssignments(now - RECIPIENT_ASSIGNMENT_CLOCK_SKEW_MS);
      this.db.exec("COMMIT");
      return removed;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  putRecipientAssignment(record: RecipientAssignmentRecord): RecipientAssignmentRecord {
    if (!record.assignmentId || !record.orderId || !record.threadId || !record.targetAgentId || !record.targetHostId || !record.bodyHash) {
      throw new Error("recipient assignment requires exact IDs and body hash");
    }
    const existing = this.getRecipientAssignment(record.assignmentId);
    if (existing) {
      if (!isDeepStrictEqual(existing, record)) throw new Error(`recipient assignment conflict: ${record.assignmentId}`);
      return existing;
    }
    this.db.exec("BEGIN IMMEDIATE");
    try {
      // Recheck under the write lock so parallel retries cannot exceed the bounded inbox.
      const raced = this.getRecipientAssignment(record.assignmentId);
      if (raced) {
        if (!isDeepStrictEqual(raced, record)) throw new Error(`recipient assignment conflict: ${record.assignmentId}`);
        this.db.exec("COMMIT");
        return raced;
      }
      this.deleteExpiredRecipientAssignments(Date.now() - RECIPIENT_ASSIGNMENT_CLOCK_SKEW_MS);
      const fencedThrough = this.getKv<number>("recipientInboxReclaimedThrough") ?? 0;
      if (record.deadlineAt !== undefined && record.deadlineAt <= fencedThrough) {
        throw new Error("recipient assignment is at or before a reclaimed deadline");
      }
      const count = (this.db.prepare("SELECT COUNT(*) AS n FROM recipient_assignments").get() as { n: number }).n;
      if (count >= RECIPIENT_ASSIGNMENTS_MAX) throw new Error(`recipient assignment inbox is full (${RECIPIENT_ASSIGNMENTS_MAX})`);
      this.db.prepare(`
        INSERT INTO recipient_assignments(assignment_id, order_id, thread_id, target_agent_id, target_host_id, record_json, received_at, expires_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(record.assignmentId, record.orderId, record.threadId, record.targetAgentId, record.targetHostId, JSON.stringify(record), record.receivedAt, record.deadlineAt ?? null);
      this.db.exec("COMMIT");
      return record;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  getRecipientAssignment(assignmentId: string): RecipientAssignmentRecord | undefined {
    const row = this.db.prepare("SELECT record_json FROM recipient_assignments WHERE assignment_id = ?")
      .get(assignmentId) as { record_json: string } | undefined;
    return row ? JSON.parse(row.record_json) as RecipientAssignmentRecord : undefined;
  }

  putRecipientAssignmentReceipt(receipt: RecipientAssignmentReceipt): RecipientAssignmentReceipt {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const assignment = this.getRecipientAssignment(receipt.assignmentId);
      if (!assignment) throw new Error(`recipient assignment not found: ${receipt.assignmentId}`);
      const existing = this.getRecipientAssignmentReceipt(receipt.assignmentId);
      if (existing) {
        if (!isDeepStrictEqual(existing, receipt)) throw new Error(`recipient receipt conflict: ${receipt.assignmentId}`);
        this.db.exec("COMMIT");
        return existing;
      }
      if (assignment.targetAgentId !== receipt.agentId) throw new Error("recipient receipt Agent does not match assignment target Agent");
      this.db.prepare(`
        INSERT INTO recipient_assignment_receipts(assignment_id, agent_id, accepted_at, record_json)
        VALUES (?, ?, ?, ?)
      `).run(receipt.assignmentId, receipt.agentId, receipt.acceptedAt, JSON.stringify(receipt));
      this.db.exec("COMMIT");
      return receipt;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  getRecipientAssignmentReceipt(assignmentId: string): RecipientAssignmentReceipt | undefined {
    const row = this.db.prepare("SELECT record_json FROM recipient_assignment_receipts WHERE assignment_id = ?")
      .get(assignmentId) as { record_json: string } | undefined;
    return row ? JSON.parse(row.record_json) as RecipientAssignmentReceipt : undefined;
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
    this.ensureImported(file, threadId);
    const rows = this.db.prepare(
      "SELECT e.json FROM event_assignments a JOIN events e ON e.event_id = a.event_id WHERE a.thread_id = ? AND a.assignment_id = ? ORDER BY e.seq",
    ).all(threadId, assignmentId) as { json: string }[];
    return this.findAssignment(this.rowsToEnvelopes(rows), orderId, assignmentId);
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
      const event = env.event;
      if (!event || typeof event !== "object") return [];
      if (event.type === "order.assigned") return [event.assignment];
      if (event.type === "order.replaced" && event.order.orderId === env.orderId && event.order.threadId === env.threadId) {
        return event.assignments ?? [];
      }
      return [];
    } catch {
      return [];
    }
  }

  removeCallerPrincipal(kind: CallerPrincipalRecord["kind"], credentialDigest: string): boolean {
    const result = this.db.prepare("DELETE FROM caller_principals WHERE kind = ? AND credential_digest = ?")
      .run(kind, credentialDigest);
    return result.changes > 0;
  }

  threadFile(threadId: string, createdAt: number): string {
    const day = new Date(createdAt).toISOString().slice(0, 10);
    const dir = join(this.home, "sessions", day);
    mkdirSync(dir, { recursive: true });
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
   * Returns the bytes exported (0 when the export did not complete), purely as a health counter —
   * nothing may branch on it. A failure to export never fails the append and never loses the event:
   * `exportEvents` resumes from `export_seq`.
   */
  appendEvent(file: string, env: ThreadEnvelope, originHost?: string): number {
    const threadId = this.requireThreadId(file);
    this.ensureImported(file, threadId);
    const assignments = assignmentsOf(env);
    const origin = env.originHost ?? originHost ?? env.eventHostId ?? env.host;
    // A relayed event keeps the pair it was given; only an event we originate gets a new one.
    const reuseSeq = env.originSeq;
    const json = JSON.stringify(env);
    this.db.exec("BEGIN IMMEDIATE");
    let duplicate = false;
    try {
      for (const assignment of assignments) {
        const row = this.db.prepare("SELECT order_id, thread_id, body_hash, ambiguous FROM order_assignments WHERE assignment_id = ?")
          .get(assignment.assignmentId) as { order_id: string; thread_id: string; body_hash: string; ambiguous: number } | undefined;
        const bodyHash = (assignment as { bodyHash?: string }).bodyHash ?? "";
        if (row && (row.ambiguous === 1 || row.order_id !== env.orderId || row.thread_id !== env.threadId || row.body_hash !== bodyHash)) {
          throw new Error(`assignment ID conflict: ${assignment.assignmentId}`);
        }
      }
      const prior = this.db.prepare("SELECT json FROM events WHERE event_id = ?").get(env.eventId) as { json: string } | undefined;
      if (prior) {
        // A same-id replay with the same payload is the retry path; a different payload is a conflict.
        if (prior.json !== json) throw new Error(`event ID conflict: ${env.eventId}`);
        duplicate = true;
      } else {
        const seq = this.lastSeq(threadId) + 1;
        // Round 86: a relayed event arrives with its pair and keeps it; one we originate gets the
        // next position under the emitting Host. Either way the envelope is stamped, so the fan-out
        // and the exported JSONL carry the position a replica will apply it at.
        const originSeq = reuseSeq ?? this.nextOriginSeq(threadId, origin);
        env.originHost = origin;
        env.originSeq = originSeq;
        const storedJson = JSON.stringify(env);
        this.db.prepare(`INSERT INTO events(event_id, thread_id, order_id, seq, at, host, event_host_id, json, origin_host, origin_seq, ${EVENT_COLUMN_NAMES.join(", ")}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ${EVENT_COLUMN_NAMES.map(() => "?").join(", ")})`)
          .run(env.eventId, threadId, env.orderId, seq, env.at, env.host, env.eventHostId ?? null, storedJson, origin, originSeq, ...eventColumnValues(eventColumns(env)));
        for (const assignment of assignments) {
          // Two lines may legitimately claim one id with different payloads; the journal has always
          // allowed it and `getOrderAssignment` is the place that calls it ambiguous. Only a claim
          // on another Order or Thread is refused, by the check above.
          const bodyHash = (assignment as { bodyHash?: string }).bodyHash ?? "";
          this.db.prepare("INSERT OR IGNORE INTO order_assignments(assignment_id, order_id, thread_id, body_hash, event_id, ambiguous) VALUES (?, ?, ?, ?, ?, 0)")
            .run(assignment.assignmentId, env.orderId, env.threadId, bodyHash, env.eventId);
          // The child table is what `getOrderAssignment` reads; it must be written on every append,
          // not only on import, or an assignment created today would be invisible until a re-import.
          this.db.prepare("INSERT OR IGNORE INTO event_assignments(event_id, thread_id, assignment_id, order_id, body_hash) VALUES (?, ?, ?, ?, ?)")
            .run(env.eventId, env.threadId, assignment.assignmentId, env.orderId, bodyHash);
        }
        // Round 86: a new append only has to make sure a `journal_export` row exists for this file.
        // It must NOT stamp the file's signature here: this transaction runs before the export, so
        // the signature describes a file that does not hold this row yet. `exportEvents` writes the
        // truthful watermark after the append lands (or leaves it unclaimed if it fails).
        this.db.prepare("INSERT INTO journal_export(thread_id, file, export_seq, updated_at) VALUES (?, ?, 0, ?) ON CONFLICT(thread_id) DO UPDATE SET file = excluded.file, updated_at = excluded.updated_at")
          .run(threadId, file, Date.now());
        // Round 91 (#319 v8 A8): this append is one more seq the file does not hold yet. The export
        // below (or a later one) takes it back off.
        this.adjustExportLag(threadId, 1);
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    if (duplicate) return 0;
    return this.exportEvents(threadId, file);
  }

  /** Export every committed row the file does not hold yet. Idempotent; failures are counted. */
  private exportEvents(threadId: string, file: string): number {
    try {
      const row = this.db.prepare("SELECT export_seq FROM journal_export WHERE thread_id = ?").get(threadId) as { export_seq: number } | undefined;
      const last = this.lastSeq(threadId);
      // `export_seq` is the last seq known to be in the file. A missing row means this Thread has
      // never been exported or imported, so nothing can be assumed present.
      if (last === 0) return 0;
      const exported = row?.export_seq ?? 0;
      if (exported >= last) return 0;
      const pending = this.db.prepare("SELECT seq, json FROM events WHERE thread_id = ? AND seq > ? ORDER BY seq").all(threadId, exported) as { seq: number; json: string }[];
      if (!pending.length) return 0;
      mkdirSync(dirname(file), { recursive: true });
      const tail = Buffer.alloc(1);
      let separator = "";
      try {
        const fd = openSync(file, "r");
        try {
          const size = fstatSync(fd).size;
          if (size > 0 && readSync(fd, tail, 0, 1, size - 1) === 1 && tail[0] !== 0x0a) separator = "\n";
        } finally { closeSync(fd); }
      } catch { /* a new file starts with no separator */ }
      const text = separator + pending.map((p) => `${p.json}\n`).join("");
      appendFileSync(file, text);
      const maxSeq = pending[pending.length - 1]!.seq;
      // Round 91 (#319 v8 A8): move the lag counter with the watermark. Every row just written is
      // now in the file, so the backlog for this Thread drops by as many seqs as the watermark rose.
      const before = row?.export_seq ?? 0;
      this.adjustExportLag(threadId, -Math.max(0, maxSeq - before));
      // The bytes just written are ours, so the import cursor moves with them; otherwise every read
      // would re-import what the export itself appended.
      //
      // Round 86: the prefix hash is deliberately left empty here. It exists to prove that bytes we
      // did *not* write are still the ones we imported; bytes we just appended need no proof, and
      // hashing the whole file on every append made commit latency grow with history (measured
      // 0.54 ms at 1k events → 3.72 ms at 9k). An empty hash means "no proof stored", so the first
      // change we did not make re-imports from the start — the exact case where a full read is owed.
      const signature = fileStatSignature(file);
      const size = statSync(file).size;
      this.db.prepare("UPDATE journal_export SET export_seq = ?, exported_signature = ?, imported_signature = ?, imported_prefix_hash = '', import_offset = ?, imported_size = ?, updated_at = ? WHERE thread_id = ?")
        .run(maxSeq, signature, signature, size, size, Date.now(), threadId);
      return Buffer.byteLength(text);
    } catch (error) {
      this.exportFailures++;
      this.logMessage?.(`journal export: ${(error as Error).message}`);
      return 0;
    }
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
    const row = this.db.prepare(
      "SELECT COALESCE(MAX(origin_seq), 0) AS n FROM events WHERE thread_id = ? AND origin_host = ? AND origin_host IS NOT NULL AND origin_seq IS NOT NULL",
    ).get(threadId, originHost) as { n: number };
    return row.n + 1;
  }

  /** How far this Host has applied events from `originHost` in a Thread (0 = nothing yet). */
  replicationCursor(threadId: string, originHost: string): number {
    const row = this.db.prepare("SELECT seq FROM replication_cursor WHERE thread_id = ? AND origin_host = ?").get(threadId, originHost) as { seq: number } | undefined;
    return row?.seq ?? 0;
  }

  /** Every origin this Host has a replication position for in a Thread (pulled, not only held). */
  replicationCursors(threadId: string): Array<{ originHost: string; seq: number }> {
    return this.db.prepare("SELECT origin_host AS originHost, seq FROM replication_cursor WHERE thread_id = ?").all(threadId) as Array<{ originHost: string; seq: number }>;
  }

  /** Advance a replication cursor. Never moves backwards: a replay applies older rows idempotently. */
  advanceReplicationCursor(threadId: string, originHost: string, seq: number): void {
    this.db.prepare("INSERT INTO replication_cursor(thread_id, origin_host, seq, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(thread_id, origin_host) DO UPDATE SET seq = MAX(replication_cursor.seq, excluded.seq), updated_at = excluded.updated_at")
      .run(threadId, originHost, seq, Date.now());
  }

  /**
   * Events of one Thread from one origin after `seq`, oldest first, bounded by `limit`.
   *
   * This is what a peer pulls after a disconnect. Ordering is by `origin_seq` (the origin's own
   * sequence), not by arrival time, so a receiver reconstructs the sender's order exactly.
   */
  readOriginEventsSince(threadId: string, originHost: string, seq: number, limit: number): ThreadEnvelope[] {
    const rows = this.db.prepare("SELECT json FROM events WHERE thread_id = ? AND origin_host = ? AND origin_seq > ? ORDER BY origin_seq LIMIT ?")
      .all(threadId, originHost, seq, limit) as { json: string }[];
    return this.rowsToEnvelopes(rows);
  }

  /**
   * Thread ids most likely to need replication: every open Thread plus the most recently active
   * closed ones. Bounded on purpose — "every Thread ever" is unbounded work for a position summary.
   */
  recentThreadsForReplication(limit: number): string[] {
    return (this.db.prepare(
      "SELECT thread_id FROM threads ORDER BY terminal ASC, last_activity DESC LIMIT ?",
    ).all(limit) as Array<{ thread_id: string }>).map((row) => row.thread_id);
  }

  /** Every origin this Thread holds events from, so a replica knows what to pull. Derived table so a
   * 500-Thread `askAhead` does not GROUP BY over each Thread's whole history. */
  originsOf(threadId: string): Array<{ originHost: string; maxSeq: number }> {
    return (this.db.prepare("SELECT origin_host AS originHost, max_seq AS maxSeq FROM origin_seq_max WHERE thread_id = ? ORDER BY origin_host").all(threadId) as Array<{ originHost: string; maxSeq: number }>);
  }

  /**
   * Round 91 (#319 v8 A5): `originsOf` for many Threads in one statement.
   *
   * `askAhead` called the single-Thread form once per candidate — 500 indexed queries (5.9 ms
   * measured) every 2 s. One `IN (...)` answers the same question in 0.53 ms because the per-query
   * overhead dominates at this size. The result is grouped in JS so callers keep the same shape.
   */
  originsOfMany(threadIds: readonly string[]): Map<string, Array<{ originHost: string; maxSeq: number }>> {
    const out = new Map<string, Array<{ originHost: string; maxSeq: number }>>();
    if (!threadIds.length) return out;
    const unique = [...new Set(threadIds)];
    // SQLite's default limit is 32,766 bound parameters; a batch this large is still far below it.
    const rows = this.db.prepare(
      `SELECT thread_id, origin_host AS originHost, max_seq AS maxSeq FROM origin_seq_max
        WHERE thread_id IN (${unique.map(() => "?").join(", ")}) ORDER BY thread_id, origin_host`,
    ).all(...unique) as Array<{ thread_id: string; originHost: string; maxSeq: number }>;
    for (const row of rows) {
      const list = out.get(row.thread_id) ?? [];
      list.push({ originHost: row.originHost, maxSeq: row.maxSeq });
      out.set(row.thread_id, list);
    }
    return out;
  }

  /** The replication lag per origin: how far behind this Host is. Reads `origin_seq_max` (kept by
   * triggers) instead of grouping over `events`, so the 2 s retry loop is cheap at any history size. */
  replicationLag(): Array<{ threadId: string; originHost: string; behind: number }> {
    return (this.db.prepare(`
      SELECT o.thread_id AS threadId, o.origin_host AS originHost,
             o.max_seq - COALESCE(c.seq, 0) AS behind
      FROM origin_seq_max o
      LEFT JOIN replication_cursor c ON c.thread_id = o.thread_id AND c.origin_host = o.origin_host
      WHERE o.max_seq - COALESCE(c.seq, 0) > 0`)
      .all() as Array<{ threadId: string; originHost: string; behind: number }>);
  }

  /** Events for a thread after `seq`, in append order. */
  /**
   * Events after `seq`, oldest first. `limit` bounds one sweep's work per Thread (a catch-up that
   * processes a page per pass rather than the whole history); the caller advances `seq` itself.
   */
  readEventsFromSeq(threadId: string, seq: number, limit?: number): ThreadEnvelope[] {
    // Pick up an external append before answering, so a seq cursor never silently misses a line that
    // an older writer (or a restore) put in the file.
    this.syncFromJournal(threadId);
    const sql = `SELECT json FROM events WHERE thread_id = ? AND seq > ? ORDER BY seq${limit ? " LIMIT ?" : ""}`;
    const rows = (limit ? this.db.prepare(sql).all(threadId, seq, limit) : this.db.prepare(sql).all(threadId, seq)) as { json: string }[];
    return this.rowsToEnvelopes(rows);
  }

  /** Re-import the Thread's file if it changed since the last import. */
  private syncFromJournal(threadId: string): void {
    const row = this.db.prepare("SELECT file FROM journal_export WHERE thread_id = ?").get(threadId) as { file: string } | undefined;
    if (row) this.ensureImported(row.file, threadId);
  }

  /**
   * Round 85: make `events` describe this Thread's file before anything reads or appends.
   *
   * The file is the historical source and `events` is the reader's source, so the first touch of a
   * Thread imports it. Afterwards, a file whose signature changed (someone appended or replaced it
   * outside this Store) is re-imported by `event_id`; nothing is ever read from the file to answer a
   * question.
   */
  private ensureImported(file: string, threadId = this.requireThreadId(file)): void {
    // One `stat` per access: the file is the historical source, so a change to it (an append from an
    // older writer, a restore from backup, a rewrite in a test) must be picked up. Reading only the
    // first time would answer from a stale copy forever.
    const signature = fileStatSignature(file);
    if (!signature) {
      // No file: nothing to import. An in-memory Thread (created by an append) already has rows.
      this.imported.add(threadId);
      return;
    }
    const row = this.db.prepare("SELECT imported_signature FROM journal_export WHERE thread_id = ?").get(threadId) as { imported_signature: string } | undefined;
    if (row && row.imported_signature === signature && this.imported.has(threadId)) return;
    if (row && row.imported_signature === signature) { this.imported.add(threadId); return; }
    try {
      if (row) this.externalAppends++;
      this.importFile(file, threadId);
      this.imported.add(threadId);
    } catch (error) {
      // Do not mark it: the next access retries, and a broken file must not poison the Thread forever.
      this.logMessage?.(`journal import failed for ${threadId}: ${(error as Error).message}`);
    }
  }

  /**
   * Import a Thread's file into the authority. Idempotent by `event_id`; one transaction.
   *
   * The file is the historical source. After this returns, `events` holds exactly what the file
   * held (plus anything already committed), and `export_seq` says how far the file is known to be
   * current — which is the last seq **actually present in the file**, not the Thread's last seq. That
   * distinction is what stops a failed export from being marked done forever.
   */
  private importFile(file: string, threadId: string): void {
    // Round 86: the page bound is a *memory* bound, not a progress bound. A reader that returned the
    // first 2 MiB of a 60 MiB Thread would answer a question about history it has not read, so one
    // import call loops pages to completion. Each page is buffered and committed separately, so peak
    // memory stays page-sized while the answer is still the whole file.
    let from = this.importOffsetOf(file, threadId);
    let lastSeqBefore = this.lastSeq(threadId);
    let existing = this.db.prepare("SELECT export_seq FROM journal_export WHERE thread_id = ?").get(threadId) as { export_seq: number } | undefined;
    for (;;) {
      const page = readJournalFile(file, { from, maxBytes: IMPORT_PAGE_BYTES });
      const advanced = this.importPage(file, threadId, page, lastSeqBefore, existing);
      lastSeqBefore = advanced.lastSeq;
      existing = advanced.existing;
      if (page.complete || page.next <= from) return;
      from = page.next;
    }
  }

  /** Commit one bounded page of a Thread's journal. Returns the watermarks the next page starts from. */
  private importPage(file: string, threadId: string, page: JournalPage, lastSeqBefore: number, existing: { export_seq: number } | undefined): { lastSeq: number; existing: { export_seq: number } } {
    this.importSkipped += page.report.skipped.length;
    this.importConflicts += page.report.conflicts.length;
    if (page.report.skipped.length) this.logMessage?.(`journal ${threadId}: skipped ${page.report.skipped.length} unreadable line(s)`);
    if (page.report.conflicts.length) this.logMessage?.(`journal ${threadId}: ${page.report.conflicts.length} duplicate id(s) with a different payload`);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      // An id already present keeps its seq so pagination order never shifts; a changed payload is
      // updated in place, because the file is the record the reader is asking about.
      const upsert = this.db.prepare(`INSERT INTO events(event_id, thread_id, order_id, seq, at, host, event_host_id, json, origin_host, origin_seq, ${EVENT_COLUMN_NAMES.join(", ")}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ${EVENT_COLUMN_NAMES.map(() => "?").join(", ")}) ON CONFLICT(event_id) DO UPDATE SET json = excluded.json, at = excluded.at, host = excluded.host, event_host_id = excluded.event_host_id, ${EVENT_COLUMN_NAMES.map((n) => `${n} = excluded.${n}`).join(", ")}`);
      const seqOf = this.db.prepare("SELECT seq, thread_id FROM events WHERE event_id = ?");
      const clearAssignments = this.db.prepare("DELETE FROM event_assignments WHERE event_id = ?");
      const addAssignment = this.db.prepare("INSERT OR IGNORE INTO event_assignments(event_id, thread_id, assignment_id, order_id, body_hash) VALUES (?, ?, ?, ?, ?)");
      let next = this.lastSeq(threadId);
      let fileLastSeq = 0;
      // Round 86: allocate positions from an in-page counter instead of one `MAX(origin_seq)` scan
      // per row. The old shape made a first import quadratic in the Thread's length (4k rows took
      // ~2 s, 12k took ~18 s); the counter starts from one query per origin per page.
      const originCounters = new Map<string, number>();
      const nextSeqFor = (origin: string): number => {
        let n = originCounters.get(origin);
        if (n === undefined) n = pageOriginMax(origin);
        n += 1;
        originCounters.set(origin, n);
        return n;
      };
      const pageOriginMax = (origin: string): number => {
        const row = this.db.prepare("SELECT COALESCE(MAX(origin_seq), 0) AS n FROM events WHERE thread_id = ? AND origin_host = ?").get(threadId, origin) as { n: number };
        return row.n;
      };
      for (const env of page.events) {
        const known = seqOf.get(env.eventId) as { seq: number; thread_id: string } | undefined;
        if (known && known.thread_id !== threadId) {
          // One event id belongs to one Thread. Two files claiming it is a data fault; rewriting the
          // other Thread's row would silently move an event between Threads, so it is reported and
          // skipped instead.
          this.importConflicts++;
          this.logMessage?.(`journal ${threadId}: event ${env.eventId} already belongs to Thread ${known.thread_id}; skipped`);
          continue;
        }
        const seq = known?.seq ?? ++next;
        // Round 86: the importing Host is not the origin. A line that already carries a pair (a
        // relayed event, or a JSONL exported after this round) keeps it; a legacy line gets the
        // emitting Host's next position, so history imported here stays one origin's stream.
        const originHost = env.originHost ?? env.eventHostId ?? env.host;
        const originSeq = env.originSeq ?? nextSeqFor(originHost);
        upsert.run(env.eventId, threadId, env.orderId, seq, env.at, env.host, env.eventHostId ?? null, JSON.stringify(env), originHost, originSeq, ...eventColumnValues(eventColumns(env)));
        // The child table is derived from the row that just won, so it is rewritten rather than
        // ignored: a changed payload may claim a different assignment set.
        clearAssignments.run(env.eventId);
        for (const assignment of assignmentsOf(env)) {
          addAssignment.run(env.eventId, threadId, assignment.assignmentId, env.orderId, (assignment as { bodyHash?: string }).bodyHash ?? "");
        }
        if (seq > fileLastSeq) fileLastSeq = seq;
      }
      const signature = fileStatSignature(file);
      // Import never advances `export_seq` past what the file holds (that is `fileLastSeq`), so a
      // failed export is never marked done. `import_offset` records how far this page read.
      //
      // Round 86: `imported_signature` used to be the *whole* file's signature on every page, which
      // claimed the rest of the file had been read. It is now set only when this page reached EOF;
      // a middle page stores its own prefix hash and no end-of-file claim, so the next access resumes
      // from `import_offset` instead of trusting a signature it has not earned.
      const size = (() => { try { return statSync(file).size; } catch { return 0; } })();
      // Round 91 (#319 v8 A8): the watermark may move forward here too, which shrinks the backlog.
      this.adjustExportLag(threadId, -Math.max(0, Math.max(existing?.export_seq ?? 0, fileLastSeq) - (existing?.export_seq ?? 0)));
      this.db.prepare("INSERT INTO journal_export(thread_id, file, export_seq, imported_signature, imported_prefix_hash, exported_signature, import_offset, imported_size, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(thread_id) DO UPDATE SET file = excluded.file, export_seq = MAX(journal_export.export_seq, excluded.export_seq), imported_signature = CASE WHEN excluded.imported_signature <> '' THEN excluded.imported_signature ELSE journal_export.imported_signature END, imported_prefix_hash = excluded.imported_prefix_hash, exported_signature = CASE WHEN excluded.exported_signature <> '' THEN excluded.exported_signature ELSE journal_export.exported_signature END, import_offset = excluded.import_offset, imported_size = excluded.imported_size, updated_at = excluded.updated_at")
        .run(threadId, file, Math.max(existing?.export_seq ?? 0, fileLastSeq), page.complete ? signature : "", prefixHash(file, page.next), page.complete ? signature : "", page.next, size, Date.now());
      this.db.exec("COMMIT");
      if (page.report.tornTail) this.exportSeparator(file);
      const after = this.db.prepare("SELECT export_seq FROM journal_export WHERE thread_id = ?").get(threadId) as { export_seq: number };
      return { lastSeq: Math.max(lastSeqBefore, fileLastSeq, this.lastSeq(threadId)), existing: after };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /**
   * How far this Thread's file has already been imported, or 0.
   *
   * Resuming is only sound when the file merely **grew**: then the bytes before `import_offset` are
   * the ones already imported (appends are not rewrites). A file that shrank, or whose size did not
   * change while its signature did, was rewritten in place — the prefix cannot be trusted, so the
   * import restarts from 0. The restart is correct (import is idempotent by `event_id`) and it is the
   * only case where it costs a full re-read.
   */
  private importOffsetOf(file: string, threadId: string): number {
    const row = this.db.prepare("SELECT import_offset, imported_size, imported_prefix_hash, file FROM journal_export WHERE thread_id = ?").get(threadId) as { import_offset: number; imported_size: number; imported_prefix_hash: string; file: string } | undefined;
    if (!row || row.file !== file) return 0;
    try {
      // Only a file that grew with its already-imported prefix intact can be resumed. Size alone is
      // not enough: a rewrite that happens to keep the length (or grows past it after a shorter
      // rewrite) would leave a different prefix behind the cursor. The prefix hash settles it.
      const size = statSync(file).size;
      if (size < row.imported_size) return 0;
      // Round 86: no stored prefix hash means no proof that the bytes before the cursor are ours
      // (the export path writes an empty hash on purpose — see `exportEvents`). Resuming would then
      // skip whatever changed there, so the only sound answer is to re-read from 0.
      if (!row.imported_prefix_hash) return 0;
      if (prefixHash(file, row.import_offset) !== row.imported_prefix_hash) return 0;
      return row.import_offset;
    } catch {
      return 0;
    }
  }

  /** Terminate a torn final line so the next export starts on a fresh line. */
  private exportSeparator(file: string): void {
    try {
      const stat = statSync(file);
      if (!stat.size) return;
      const fd = openSync(file, "r");
      const tail = Buffer.alloc(1);
      try {
        if (readSync(fd, tail, 0, 1, stat.size - 1) === 1 && tail[0] !== 0x0a) appendFileSync(file, "\n");
      } finally { closeSync(fd); }
    } catch { /* an unreadable file is left alone; the export path re-checks */ }
  }

  private rowsToEnvelopes(rows: { json: string }[]): ThreadEnvelope[] {
    const out: ThreadEnvelope[] = [];
    for (const row of rows) {
      const env = parseEnvelope(row.json);
      if (env) out.push(env);
    }
    return out;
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

  /** Threads whose rows cannot be served authoritatively (a creation line that never imported).
   * `events_totals.creations` is maintained by the triggers, so this is a one-table count. */
  quarantinedCount(): number {
    const row = this.db.prepare("SELECT COUNT(*) AS n FROM events_totals WHERE n > 0 AND creations = 0").get() as { n: number };
    return row.n;
  }

  /** Test surface: one row's extracted columns, to assert the json and the columns agree. */
  debugEventsColumns(eventId: string): Record<string, unknown> | undefined {
    return this.db.prepare("SELECT type, agent_id, assignment_id, previous_order_id, target_agent_id, child_thread_id, from_host, clarification_recipient, source, text_hash, needs_human, final, final_answer, audit_only, awaiting_owner, protected, status FROM events WHERE event_id = ?").get(eventId) as Record<string, unknown> | undefined;
  }

  /** Round 85 (#319 Phase 1): the authority's own health, for `/api/health`. */
  eventsMetrics(): {
    threads: number; events: number; bytes: number;
    exportLagSeq: number; exportFailures: number;
    imported: number; importSkipped: number; importConflicts: number; externalAppends: number;
    quarantined: number;
    /** Round 86: replication backlog per (Thread, origin), so a lagging replica is visible. */
    replicationLag: Array<{ threadId: string; originHost: string; behind: number }>;
  } {
    const agg = this.db.prepare("SELECT COALESCE(SUM(n), 0) AS events, COALESCE(SUM(chars), 0) AS bytes, COUNT(*) AS threads FROM events_totals WHERE n > 0").get() as { events: number; bytes: number; threads: number };
    this.seedExportLag();
    return {
      threads: agg.threads, events: agg.events, bytes: agg.bytes,
      exportLagSeq: this.exportLagSeq, exportFailures: this.exportFailures,
      imported: this.imported.size, importSkipped: this.importSkipped, importConflicts: this.importConflicts,
      externalAppends: this.externalAppends, quarantined: this.quarantinedCount(),
      replicationLag: this.replicationLag(),
    };
  }

  /**
   * Round 91 (#319 v8 A8): one Thread's export backlog — `max(seq) - export_seq`, floored at zero.
   * Only delete needs this, because the counter cannot "un-add" a Thread it is about to forget.
   */
  private exportLagForThread(threadId: string): number {
    const row = this.db.prepare(
      `SELECT (SELECT COALESCE(MAX(seq), 0) FROM events WHERE thread_id = ?) - COALESCE((SELECT export_seq FROM journal_export WHERE thread_id = ?), 0) AS n`,
    ).get(threadId, threadId) as { n: number };
    return Math.max(0, row.n);
  }

  /** Fold one Thread's export backlog change into the counter. Called inside the append/export txn. */
  private adjustExportLag(threadId: string, delta: number): void {
    if (!delta) return;
    this.seedExportLag();
    const before = this.exportLagRows.get(threadId) ?? 0;
    const after = Math.max(0, before + delta);
    this.exportLagRows.set(threadId, after);
    this.exportLagSeq = Math.max(0, this.exportLagSeq + (after - before));
  }

  /**
   * Round 91 (#319 v8 A8): read every watermark once, so a Store opened on an existing home knows
   * its starting backlog. Called lazily from the counter's readers; the first call pays one scan.
   */
  private seedExportLag(): void {
    if (this.exportLagSeeded) return;
    this.exportLagSeeded = true;
    const rows = this.db.prepare(
      `SELECT j.thread_id AS threadId,
              (SELECT COALESCE(MAX(e.seq), 0) FROM events e WHERE e.thread_id = j.thread_id) - j.export_seq AS n
         FROM journal_export j`,
    ).all() as Array<{ threadId: string; n: number }>;
    let total = 0;
    for (const row of rows) {
      const lag = Math.max(0, row.n);
      this.exportLagRows.set(row.threadId, lag);
      total += lag;
    }
    this.exportLagSeq = total;
  }

  /** Persist an authenticated event that is waiting for its Order/assignment evidence. */
  stagePendingEvent(env: ThreadEnvelope, missing: MissingEventAuthority): void {
    if (!env.eventHostId) throw new Error("pending event must have an authenticated eventHostId");
    if (!missing.id) throw new Error("pending event requires a missing authority id");
    const eventJson = JSON.stringify(env);
    // Round 86 (review): the check-then-insert used to run outside any transaction, so two callers
    // (the Connector CLI opens its own Store while the daemon runs) could both pass the count and
    // the id check. One `BEGIN IMMEDIATE` makes the read and the write one step.
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const existing = this.db.prepare("SELECT event_json FROM pending_events WHERE event_id = ?").get(env.eventId) as { event_json: string } | undefined;
      if (existing) {
        if (existing.event_json !== eventJson && !isDeepStrictEqual(JSON.parse(existing.event_json), JSON.parse(eventJson))) {
          throw new Error(`pending event id conflict: ${env.eventId}`);
        }
        this.db.prepare("UPDATE pending_events SET missing_authority = ? WHERE event_id = ?").run(JSON.stringify(missing), env.eventId);
        this.db.exec("COMMIT");
        return;
      }
      const count = (this.db.prepare("SELECT COUNT(*) AS n FROM pending_events").get() as { n: number }).n;
      if (count >= PENDING_EVENTS_MAX) throw new Error(`pending event journal is full (${PENDING_EVENTS_MAX})`);
      this.db.prepare(
        "INSERT INTO pending_events(event_id, thread_id, order_id, missing_authority, event_json, at) VALUES (?, ?, ?, ?, ?, ?)",
      ).run(env.eventId, env.threadId, env.orderId, JSON.stringify(missing), eventJson, env.at);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Pending events are returned oldest-first so dependencies can be applied in journal order. */
  listPendingEvents(threadId?: string): ThreadEnvelope[] {
    const rows = threadId
      ? this.db.prepare("SELECT event_json FROM pending_events WHERE thread_id = ? ORDER BY at, event_id").all(threadId) as { event_json: string }[]
      : this.db.prepare("SELECT event_json FROM pending_events ORDER BY at, event_id").all() as { event_json: string }[];
    return rows.map((row) => JSON.parse(row.event_json) as ThreadEnvelope);
  }

  pendingDependentThreads(eventId: string, orderId: string, assignmentId?: string): string[] {
    const rows = this.db.prepare(`SELECT DISTINCT thread_id FROM pending_events
      WHERE json_extract(missing_authority, '$.id') IN (?, ?, ?)`)
      .all(eventId, orderId, assignmentId ?? null) as { thread_id: string }[];
    return rows.map((row) => row.thread_id);
  }

  removePendingEvent(eventId: string): void {
    this.db.prepare("DELETE FROM pending_events WHERE event_id = ?").run(eventId);
  }

  /** Every event of a Thread, oldest first. */
  readEvents(file: string): ThreadEnvelope[] {
    const threadId = this.requireThreadId(file);
    this.ensureImported(file, threadId);
    return this.readEventsFromSeq(threadId, 0);
  }

  /** Which of these event ids this Thread already holds (bounded by the caller's list, not history). */
  existingEventIds(file: string, ids: readonly string[]): Set<string> {
    if (!ids.length) return new Set();
    const threadId = this.requireThreadId(file);
    this.ensureImported(file, threadId);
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
    this.ensureImported(file, threadId);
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

  /**
   * Whether this Thread's rows can be served as authoritative.
   *
   * A file whose `order.created` line could not be parsed yields rows with no creation; every window
   * read then answers `[]`, recovery skips the Order, and the Thread looks alive but can never close.
   * That is worse than refusing it: the reader learns the Thread is quarantined instead of believing
   * an empty answer. A Thread with no file at all (created by an append) is not affected.
   */
  threadHealth(threadId: string): { quarantined: false } | { quarantined: true; reason: string } {
    const row = this.db.prepare("SELECT file FROM journal_export WHERE thread_id = ?").get(threadId) as { file: string } | undefined;
    if (!row) return { quarantined: false };
    const orders = this.db.prepare("SELECT DISTINCT order_id FROM events WHERE thread_id = ?").all(threadId) as { order_id: string }[];
    if (!orders.length) return { quarantined: false };
    for (const { order_id: orderId } of orders) {
      const creation = this.db.prepare("SELECT 1 FROM events WHERE thread_id = ? AND order_id = ? AND type IN ('order.created','order.replaced') LIMIT 1").get(threadId, orderId);
      if (!creation) return { quarantined: true, reason: `Order ${orderId} has no readable creation in this Thread` };
    }
    return { quarantined: false };
  }

  /** Import one Thread's journal now (the operator warm-up path; ordinary reads do it lazily). */
  importThread(threadId: string, file: string): void {
    this.ensureImported(file, threadId);
  }

  /** The last `limit` events, newest page first-complete, oldest first. */
  readEventsTail(file: string, limit: number): ThreadEnvelope[] {
    return this.readEventsPage(file, limit).events;
  }

  // ---------------------------------------------------------------------------
  // Search index (#34) — owned by store/search.ts (Round 90 #319 v7 D1). These delegate so the
  // Store's public surface and every caller stay unchanged.
  // ---------------------------------------------------------------------------

  private get searchDb(): SearchIndex {
    return (this.searchIndexInstance ??= new SearchIndex(this.db));
  }
  private searchIndexInstance?: SearchIndex;

  indexEvent(env: ThreadEnvelope, who: (agentId: string) => string): void {
    this.searchDb.indexEvent(env, who);
  }

  isIndexed(eventId: string): boolean {
    return this.searchDb.isIndexed(eventId);
  }

  countIndexed(): number {
    return this.searchDb.countIndexed();
  }

  unindexThread(threadId: string): void {
    this.searchDb.unindexThread(threadId);
  }

  threadsNeedingIndex(limit: number): ThreadMeta[] {
    return this.searchDb.threadsNeedingIndex(limit);
  }

  markSearchBackfilled(threadId: string): void {
    this.searchDb.markSearchBackfilled(threadId);
  }

  searchIndex(q: string, limit: number, channel?: string): { hits: { eventId: string; threadId: string; orderId: string; who: string; at: number; text: string }[]; short: boolean } {
    return this.searchDb.searchIndex(q, limit, channel);
  }

  /**
   * A page of events read from the end: the newest `limit` events, or those strictly before `before`
   * (an eventId). `hasMore` says whether a further page exists, and `hiddenHeartbeats` counts the
   * heartbeat rows skipped **between the page and the stop point** — not the Thread's whole history.
   */
  readEventsPage(file: string, limit: number, before?: string, opts: { heartbeats?: boolean } = {}): { events: ThreadEnvelope[]; hasMore: boolean; hiddenHeartbeats: number } {
    if (limit <= 0) return { events: [], hasMore: false, hiddenHeartbeats: 0 };
    const threadId = this.requireThreadId(file);
    this.ensureImported(file, threadId);
    // The default page keeps heartbeats (legacy Threads need them for lease evidence); a caller that
    // wants them out of the way asks for `heartbeats: false` and gets the count of what was skipped.
    const hide = opts.heartbeats === false;
    let upper = this.lastSeq(threadId) + 1;
    if (before) {
      const row = this.db.prepare("SELECT seq FROM events WHERE event_id = ? AND thread_id = ?").get(before, threadId) as { seq: number } | undefined;
      if (!row) return { events: [], hasMore: false, hiddenHeartbeats: 0 };
      upper = row.seq;
    }
    // Fetch one more than the page so `hasMore` is exact, and (when heartbeats are hidden) enough
    // rows to survive them: a Thread can be almost all heartbeats.
    const rows = this.db.prepare(
      `SELECT seq, json FROM events WHERE thread_id = ? AND seq < ? ${hide ? "AND type <> 'order.heartbeat'" : ""} ORDER BY seq DESC LIMIT ?`,
    ).all(threadId, upper, limit + 1) as { seq: number; json: string }[];
    const hasMore = rows.length > limit;
    const page = rows.slice(0, limit);
    const events = this.rowsToEnvelopes(page.map((r) => ({ json: r.json }))).reverse();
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
    this.ensureImported(file, threadId);
    const reported = !!this.db.prepare("SELECT 1 FROM events WHERE thread_id = ? AND order_id = ? AND type = 'order.reported' LIMIT 1").get(threadId, orderId);
    const final = this.db.prepare("SELECT at FROM events WHERE thread_id = ? AND order_id = ? AND final_answer = 1 ORDER BY seq DESC LIMIT 1").get(threadId, orderId) as { at: number } | undefined;
    return { reported, finalReplyAt: final?.at };
  }

  /**
   * The last durable close of exactly this Order. A replacement of the Order closes it in views, not
   * in the journal, so it is synthesized the same way `orderCloseView` does.
   */
  readOrderClose(file: string, orderId: string): ThreadEnvelope | undefined {
    const threadId = this.requireThreadId(file);
    this.ensureImported(file, threadId);
    // Round 88 (#319 v6 P0): the OR across two different columns made the planner scan
    // `events_thread_seq` for the whole Thread (3.1 ms at 10k events — the "exact read" cost the
    // roadmap promises is constant). Asking each half separately lets each use its own index
    // (`events_type_order_seq`, `events_previous`); the outer sort sees at most two rows.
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

  /**
   * The events of one Order, oldest first, from its latest creation onward (#31: recovery re-arms the
   * latest Order of a Thread without parsing the whole Thread). A replacement naming this Order as
   * its predecessor belongs to the window too.
   */
  readOrderEvents(file: string, orderId: string): ThreadEnvelope[] {
    const threadId = this.requireThreadId(file);
    this.ensureImported(file, threadId);
    // Round 88 (#319 v6 P0): split the OR so each half is an index seek instead of one Thread scan.
    const rows = this.db.prepare(
      `SELECT json FROM (
         SELECT seq, json FROM events WHERE thread_id = ? AND order_id = ?
         UNION ALL
         SELECT seq, json FROM events WHERE thread_id = ? AND previous_order_id = ?
       ) ORDER BY seq`,
    ).all(threadId, orderId, threadId, orderId) as { json: string }[];
    const events = this.rowsToEnvelopes(rows);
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
    this.ensureImported(file, threadId);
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
    this.ensureImported(file, threadId);
    const anchor = this.db.prepare("SELECT seq FROM events WHERE event_id = ? AND thread_id = ?").get(after, threadId) as { seq: number } | undefined;
    if (!anchor) return { events: [], found: false };
    const rows = this.db.prepare("SELECT json FROM events WHERE thread_id = ? AND seq > ? ORDER BY seq LIMIT ?").all(threadId, anchor.seq, max + 1) as { json: string }[];
    if (rows.length > max) return { events: [], found: false };
    return { events: this.rowsToEnvelopes(rows), found: true };
  }

  /**
   * The latest matching events, in chronological order. The predicate is an arbitrary function, so
   * SQL narrows the candidates by Thread (and by type when the caller can supply one) and the filter
   * runs in memory. This is the one read whose cost is not constant.
   */
  readMatchingEvents(file: string, limit: number, matches: (env: ThreadEnvelope) => boolean, types?: readonly string[]): ThreadEnvelope[] {
    if (limit <= 0) return [];
    const threadId = this.requireThreadId(file);
    this.ensureImported(file, threadId);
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
        const env = parseEnvelope(row.json);
        if (env && matches(env)) events.push(env);
        if (events.length >= limit) return events.reverse();
      }
      cursor = rows[rows.length - 1]!.seq;
    }
    return events.reverse();
  }

  /** One row of a caller's query, as an envelope (for `SqlOrderFacts`). */
  readNewestEvent(file: string, sql: string, ...args: Array<string | number>): ThreadEnvelope | undefined {
    const threadId = this.requireThreadId(file);
    this.ensureImported(file, threadId);
    const row = this.db.prepare(sql).get(threadId, ...args) as { json: string } | undefined;
    return row ? parseEnvelope(row.json) : undefined;
  }

  /** The newest event matching `match`, newest first; stops at the first hit. */
  findLastEvent(file: string, match: (env: ThreadEnvelope) => boolean): ThreadEnvelope | undefined {
    const threadId = this.requireThreadId(file);
    this.ensureImported(file, threadId);
    const rows = this.db.prepare("SELECT json FROM events WHERE thread_id = ? ORDER BY seq DESC").all(threadId) as { json: string }[];
    for (const row of rows) {
      const env = parseEnvelope(row.json);
      if (env && match(env)) return env;
    }
    return undefined;
  }

  /** Exact event ID; a primary-key lookup inside this Thread. */
  findEventById(file: string, eventId: string): ThreadEnvelope | undefined {
    const threadId = this.requireThreadId(file);
    this.ensureImported(file, threadId);
    const row = this.db.prepare("SELECT json FROM events WHERE event_id = ? AND thread_id = ?").get(eventId, threadId) as { json: string } | undefined;
    return row ? parseEnvelope(row.json) : undefined;
  }

  /** Published clarifications whose metadata has not yet recorded an answer. */  /** Published clarifications whose metadata has not yet recorded an answer. */
  unansweredClarifications(): ThreadMeta[] {
    const rows = this.db.prepare(`SELECT meta FROM threads
      WHERE json_extract(meta, '$.clarification.orderId') IS NOT NULL
      AND json_extract(meta, '$.turns') = 1`).all() as { meta: string }[];
    return rows.map((r) => threadMeta(r.meta));
  }

  /** Unfinished threads (recovery after a restart). Finished ones are never read back. */
  openThreads(limit = 1000): ThreadMeta[] {
    const rows = this.db.prepare("SELECT meta FROM threads WHERE status NOT IN ('done','failed','cancelled') ORDER BY created_at DESC LIMIT ?").all(limit) as { meta: string }[];
    return rows.map((r) => threadMeta(r.meta));
  }

  /** Unfinished threads, in stable creation/id order for keyset recovery pages. */
  openThreadsPage(limit: number, after?: { createdAt: number; threadId: string }): ThreadMeta[] {
    const n = Number.isInteger(limit) && limit >= 0 ? Math.min(limit, 10_000) : 1000;
    if (n === 0) return [];
    const openStatuses = ["routing", "delivering", "working"];
    const statusParams = openStatuses.map(() => "?").join(", ");
    const rows = (after
      ? this.db.prepare(`SELECT meta FROM threads WHERE status IN (${statusParams}) AND (created_at > ? OR (created_at = ? AND thread_id > ?)) ORDER BY created_at ASC, thread_id ASC LIMIT ?`).all(...openStatuses, after.createdAt, after.createdAt, after.threadId, n)
      : this.db.prepare(`SELECT meta FROM threads WHERE status IN (${statusParams}) ORDER BY created_at ASC, thread_id ASC LIMIT ?`).all(...openStatuses, n)) as { meta: string }[];
    return rows.map((r) => threadMeta(r.meta));
  }

  /** Terminal Threads missing finalReplyAt, in stable creation/id order for bounded repair pages. */
  terminalThreadsPage(limit: number, after?: { createdAt: number; threadId: string }): ThreadMeta[] {
    const n = Number.isInteger(limit) && limit >= 0 ? Math.min(limit, 10_000) : 1000;
    if (n === 0) return [];
    const terminalStatuses = ["done", "failed", "cancelled"];
    const statusParams = terminalStatuses.map(() => "?").join(", ");
    const rows = (after
      ? this.db.prepare(`SELECT meta FROM threads WHERE status IN (${statusParams}) AND json_extract(meta, '$.finalReplyAt') IS NULL AND (created_at > ? OR (created_at = ? AND thread_id > ?)) ORDER BY created_at ASC, thread_id ASC LIMIT ?`).all(...terminalStatuses, after.createdAt, after.createdAt, after.threadId, n)
      : this.db.prepare(`SELECT meta FROM threads WHERE status IN (${statusParams}) AND json_extract(meta, '$.finalReplyAt') IS NULL ORDER BY created_at ASC, thread_id ASC LIMIT ?`).all(...terminalStatuses, n)) as { meta: string }[];
    return rows.map((row) => threadMeta(row.meta));
  }

  /**
   * #292 (r78): terminal Threads that name a reported Order but carry no `finalReport` in their row,
   * oldest first. Independent of `finalReplyAt` (a reported Thread usually has one).
   */
  reportedWithoutFinalReportPage(limit: number, after?: { createdAt: number; threadId: string }): ThreadMeta[] {
    const n = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 10_000) : 1000;
    const where = "status IN ('done', 'failed', 'cancelled') AND json_extract(meta, '$.reportedOrderId') IS NOT NULL AND json_extract(meta, '$.finalReport') IS NULL";
    const rows = (after
      ? this.db.prepare(`SELECT meta FROM threads WHERE ${where} AND (created_at > ? OR (created_at = ? AND thread_id > ?)) ORDER BY created_at ASC, thread_id ASC LIMIT ?`).all(after.createdAt, after.createdAt, after.threadId, n)
      : this.db.prepare(`SELECT meta FROM threads WHERE ${where} ORDER BY created_at ASC, thread_id ASC LIMIT ?`).all(n)) as { meta: string }[];
    return rows.map((row) => threadMeta(row.meta));
  }

  /** Upsert one Thread's metadata; returns the serialized bytes (for /api/health counters). */
  putThread(meta: ThreadMeta): number {
    const json = JSON.stringify(meta);
    // Round 88 (#319 v6 P6.2): keep the per-channel counters current in the same write. The previous
    // row decides whether this is a new Thread, a status change or just an activity bump.
    const prior = this.db.prepare("SELECT channel, status, last_activity, content_activity FROM threads WHERE thread_id = ?").get(meta.threadId) as { channel: string | null; status: string; last_activity: number | null; content_activity: number | null } | undefined;
    this.db
      .prepare("INSERT INTO threads(thread_id, created_at, status, channel, last_activity, content_activity, parent_thread_id, parent_order_id, meta) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(thread_id) DO UPDATE SET status=excluded.status, channel=excluded.channel, last_activity=excluded.last_activity, content_activity=excluded.content_activity, parent_thread_id=excluded.parent_thread_id, parent_order_id=excluded.parent_order_id, meta=excluded.meta")
      .run(meta.threadId, meta.createdAt, meta.status, meta.channel ?? "default", meta.lastActivityAt ?? meta.createdAt, meta.contentActivityAt ?? meta.lastActivityAt ?? meta.createdAt, meta.parentThreadId ?? null, meta.parentOrderId ?? null, json);
    this.bumpChannelStats(meta, prior, +1);
    // #255: refresh the participant index alongside the row. A caller may already hold a
    // transaction (saveFollowupProjection), so this is one statement, never a nested BEGIN.
    this.writeParticipants(meta.threadId, threadParticipants(meta));
    return Buffer.byteLength(json);
  }

  /**
   * Round 88 (#319 v6 P6.2): one upsert per Thread write instead of a full-table GROUP BY per list.
   *
   * The counters are derived and rebuildable: `channelStats()`/`channelOutcomes()` fall back to the
   * table when no counter row exists (a home written before this table). Only counts live here —
   * the activity columns are answered by an indexed MAX, so deletes and old-timestamp re-projections
   * stay correct without a scan.
   */
  private bumpChannelStats(meta: ThreadMeta, prior: { channel: string | null; status: string; last_activity?: number | null; content_activity?: number | null } | undefined, sign: 1 | -1, deferTimes = false): void {
    const channel = meta.channel ?? "default";
    const bucket = (status: string) => (status === "done" || status === "failed" || status === "cancelled" ? status : "open");
    if (sign === -1) {
      const priorChannel = prior?.channel ?? channel;
      this.db.prepare(`UPDATE channel_stats SET threads = MAX(0, threads - 1), ${bucket(prior?.status ?? meta.status)} = MAX(0, ${bucket(prior?.status ?? meta.status)} - 1) WHERE channel = ?`).run(priorChannel);
      this.db.prepare("DELETE FROM channel_stats WHERE channel = ? AND threads = 0").run(priorChannel);
      // Round 91 (review): a bulk delete deferred this so the channel is rescanned once, not once
      // per deleted Thread — the caller refreshes the affected channels after its loop.
      if (!deferTimes) this.refreshChannelTimes(priorChannel);
      return;
    }
    this.db.prepare("INSERT INTO channel_stats(channel, threads) VALUES (?, 0) ON CONFLICT(channel) DO NOTHING").run(channel);
    if (!prior) {
      this.db.prepare(`UPDATE channel_stats SET threads = threads + 1, ${bucket(meta.status)} = ${bucket(meta.status)} + 1 WHERE channel = ?`).run(channel);
      this.stampChannelTimes(channel, meta);
      return;
    }
    const priorChannel = prior.channel ?? "default";
    if (priorChannel !== channel) {
      this.db.prepare(`UPDATE channel_stats SET threads = MAX(0, threads - 1), ${bucket(prior.status)} = MAX(0, ${bucket(prior.status)} - 1) WHERE channel = ?`).run(priorChannel);
      this.db.prepare("DELETE FROM channel_stats WHERE channel = ? AND threads = 0").run(priorChannel);
      this.db.prepare(`UPDATE channel_stats SET threads = threads + 1, ${bucket(meta.status)} = ${bucket(meta.status)} + 1 WHERE channel = ?`).run(channel);
      // A move leaves both partitions: recompute so neither keeps the moved Thread's time.
      this.refreshChannelTimes(priorChannel);
      this.refreshChannelTimes(channel);
      return;
    }
    if (bucket(prior.status) !== bucket(meta.status)) {
      this.db.prepare(`UPDATE channel_stats SET ${bucket(prior.status)} = MAX(0, ${bucket(prior.status)} - 1), ${bucket(meta.status)} = ${bucket(meta.status)} + 1 WHERE channel = ?`).run(channel);
    }
    // Round 91 (#319 v8 A2): stamp, do not rescan. `lastActivityAt` moves forward on the live path, so
    // a `MAX(...)` update is exact and costs one indexed row write instead of two full-channel scans
    // per metadata write (the old `MAX(COALESCE(...))` was 1.7 ms of the 4.4 ms putThread at 2,000
    // Threads). It is NOT monotone in general — a delayed backfill or a recovery replay can rewrite
    // an older timestamp — so when this Thread's own value went backwards, the channel may have lost
    // its maximum and is recomputed. Only that one channel, and only on that rarer path.
    if (prior.last_activity !== undefined && prior.last_activity !== null && (meta.lastActivityAt ?? meta.createdAt) < prior.last_activity
      || prior.content_activity !== undefined && prior.content_activity !== null && (meta.contentActivityAt ?? meta.lastActivityAt ?? meta.createdAt) < prior.content_activity) {
      this.refreshChannelTimes(channel);
      return;
    }
    this.stampChannelTimes(channel, meta);
  }

  /**
   * Round 91 (#319 v8 A2): fold one Thread's activity into its channel's counters.
   *
   * `MAX` keeps this exact even when a delayed backfill re-projects an older timestamp: the channel's
   * value only ever moves to the greater of the two. Deletion and a channel move cannot be handled by
   * folding (the removed Thread may have been the maximum), so those two paths still recompute.
   */
  private stampChannelTimes(channel: string, meta: ThreadMeta): void {
    const last = meta.lastActivityAt ?? meta.createdAt;
    const content = meta.contentActivityAt ?? meta.lastActivityAt ?? meta.createdAt;
    this.db.prepare("UPDATE channel_stats SET last_activity = MAX(last_activity, ?), content_activity = MAX(content_activity, ?) WHERE channel = ?")
      .run(last, content, channel);
  }

  /**
   * Recompute one channel's two time columns from the table. An indexed MAX over
   * `(channel, last_activity DESC)` / `(channel, content_activity DESC)`, so this is a seek, not a
   * scan, and it is exact — the reason the columns live here rather than being stamped with `MAX()`.
   */
  private refreshChannelTimes(channel: string): void {
    const row = this.db.prepare(
      "SELECT MAX(COALESCE(last_activity, created_at)) AS at, MAX(COALESCE(content_activity, last_activity, created_at)) AS content FROM threads WHERE channel = ?",
    ).get(channel) as { at: number | null; content: number | null } | undefined;
    if (!row) return;
    this.db.prepare("UPDATE channel_stats SET last_activity = ?, content_activity = ? WHERE channel = ?").run(row.at ?? 0, row.content ?? 0, channel);
  }

  /** Replace one Thread's participant set, writing only the rows that changed (#255, #319 v8 A3). */
  private writeParticipants(threadId: string, ids: readonly string[]): void {
    // Round 91: this ran on every metadata write (≈150 ms coalesced per event), and each call was a
    // DELETE of the whole set plus one INSERT per id — 1.7 ms of the 4.4 ms putThread with 52
    // participants. Most writes (an activity bump, a status change) do not change the set at all, so
    // the common case is now a read of a small index range and no write.
    const next = new Set(ids);
    const current = new Set((this.db.prepare("SELECT agent_id FROM thread_participants WHERE thread_id = ?").all(threadId) as { agent_id: string }[]).map((r) => r.agent_id));
    if (next.size === current.size && [...next].every((id) => current.has(id))) return;
    const json = JSON.stringify([...next]);
    this.db.prepare("DELETE FROM thread_participants WHERE thread_id = ? AND agent_id NOT IN (SELECT value FROM json_each(?))").run(threadId, json);
    this.db.prepare("INSERT OR IGNORE INTO thread_participants(thread_id, agent_id) SELECT ?, value FROM json_each(?)").run(threadId, json);
  }

  /** Whether the participant index has been backfilled from the journal for every Thread (#255). */
  participantsBackfilled(): boolean {
    return this.getKv<string>("participantsBackfill") === "done";
  }

  /**
   * #255: rebuild the participant index from each Thread's journal once, so history older than this
   * release is findable. Chunked and idempotent: an interrupted run resumes where it stopped, and a
   * Thread is only marked done after its rows are written. The journal is the source of truth for
   * every turn, which `ThreadMeta.replies` no longer is after a follow-up.
   */
  backfillParticipants(readEvents: (file: string) => { event: unknown }[], pageSize = 200): { completed: boolean; scanned: number } {
    if (this.participantsBackfilled()) return { completed: true, scanned: 0 };
    let scanned = 0;
    for (;;) {
      const after = this.getKv<{ createdAt: number; threadId: string }>("participantsBackfillCursor");
      const rows = this.db.prepare(
        `SELECT thread_id, meta FROM threads ${after ? "WHERE (created_at, thread_id) > (?, ?)" : ""} ORDER BY created_at, thread_id LIMIT ?`,
      ).all(...(after ? [after.createdAt, after.threadId] : []), pageSize) as { thread_id: string; meta: string }[];
      if (!rows.length) break;
      this.db.exec("BEGIN IMMEDIATE");
      try {
        for (const row of rows) {
          const meta = threadMeta(row.meta);
          this.writeParticipants(row.thread_id, threadParticipantsFromEvents(readEvents(meta.file)));
          scanned++;
        }
        const last = threadMeta(rows[rows.length - 1]!.meta);
        this.setKv("participantsBackfillCursor", { createdAt: last.createdAt, threadId: last.threadId });
        this.db.exec("COMMIT");
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
      if (rows.length < pageSize) break;
    }
    this.setKv("participantsBackfill", "done");
    return { completed: true, scanned };
  }

  /** #255: Threads one Agent took part in (asked, answered or declined), newest first. */
  listThreadsByParticipant(agentId: string, limit = 200, before = Number.MAX_SAFE_INTEGER, beforeId?: string): ThreadMeta[] {
    const n = Number.isInteger(limit) && limit >= 0 ? Math.min(limit, 10_000) : 200;
    const at = Number.isFinite(before) ? before : Number.MAX_SAFE_INTEGER;
    const filters = ["thread_id IN (SELECT thread_id FROM thread_participants WHERE agent_id = ?)"];
    const params: Array<string | number> = [agentId];
    if (beforeId === undefined) { filters.push("created_at < ?"); params.push(at); }
    else { filters.push("(created_at, thread_id) < (?, ?)"); params.push(at, beforeId); }
    const rows = this.db.prepare(`SELECT meta FROM threads WHERE ${filters.join(" AND ")} ORDER BY created_at DESC, thread_id DESC LIMIT ?`)
      .all(...params, n) as { meta: string }[];
    return rows.map(({ meta }) => threadMeta(meta));
  }

  getThread(threadId: string): ThreadMeta | undefined {
    const row = this.db.prepare("SELECT meta FROM threads WHERE thread_id = ?").get(threadId) as { meta: string } | undefined;
    return row ? (threadMeta(row.meta)) : undefined;
  }

  /** Check only the stored turn identity, without materializing Thread history summaries in JS. */
  isCurrentOrder(threadId: string, orderId: string): boolean {
    return this.db.prepare("SELECT 1 FROM threads WHERE thread_id = ? AND json_extract(meta, '$.orderId') = ?")
      .get(threadId, orderId) !== undefined;
  }

  /** Batch current Order lookups without holding the whole decoded page in memory. */
  currentOrderIds(threadIds: readonly string[]): Map<string, string> {
    const result = new Map<string, string>();
    // Round 91: one statement for the whole page. The 32-chunk loop existed to stay under SQLite's
    // old 999-variable default; node:sqlite's limit is far higher (32,766), and a projection page is
    // bounded at 1,000 rows, so chunking only multiplied statements.
    if (!threadIds.length) return result;
    const rows = this.db.prepare(`SELECT thread_id, meta FROM threads WHERE thread_id IN (${threadIds.map(() => "?").join(",")})`)
      .all(...threadIds) as { thread_id: string; meta: string }[];
    for (const row of rows) result.set(row.thread_id, threadMeta(row.meta).orderId);
    return result;
  }

  /** Cheap count for /api/health; never loads the metadata payloads. */
  countThreads(): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM threads").get() as { n: number }).n;
  }

  /** All Threads in stable pages for the bounded journal projection worker. */
  threadsForFollowupProjection(after: { createdAt: number; threadId: string } | undefined, limit: number, opts: { incompleteOnly?: boolean } = {}): ThreadMeta[] {
    const n = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 1000) : 100;
    // Round 88 (#319 v6 P6.2): the repair sweep used to walk every Thread forever, because the
    // caller restarted its keyset cursor at the end of each pass. A Thread whose projection is
    // already complete needs no further pass — the live write path keeps it current — so the sweep
    // asks only for Threads with no progress row or `complete = 0`.
    const incomplete = opts.incompleteOnly
      ? "FROM threads t LEFT JOIN followup_projection_progress p ON p.thread_id = t.thread_id WHERE (p.thread_id IS NULL OR p.complete = 0)"
      : "FROM threads t WHERE 1";
    const tail = opts.incompleteOnly ? "t.meta, t.created_at, t.thread_id" : "t.meta";
    const rows = (after
      ? this.db.prepare(`SELECT ${tail} ${incomplete} AND (t.created_at > ? OR (t.created_at = ? AND t.thread_id > ?)) ORDER BY t.created_at, t.thread_id LIMIT ?`).all(after.createdAt, after.createdAt, after.threadId, n)
      : this.db.prepare(`SELECT ${tail} ${incomplete} ORDER BY t.created_at, t.thread_id LIMIT ?`).all(n)) as { meta: string }[];
    return rows.map((row) => threadMeta(row.meta));
  }

  getFollowupProgress<T = unknown>(threadId: string): (Omit<FollowupProgress, "state"> & { state: T }) | undefined {
    const row = this.db.prepare("SELECT offset, complete, state_json FROM followup_projection_progress WHERE thread_id = ?").get(threadId) as { offset: number; complete: number; state_json: string } | undefined;
    return row ? { offset: row.offset, complete: row.complete === 1, state: JSON.parse(row.state_json) as T } : undefined;
  }

  /** Persist incremental reducer state when the public Thread projection did not change. */
  saveFollowupProgress(threadId: string, progress: FollowupProgress): void {
    this.db.prepare("INSERT INTO followup_projection_progress(thread_id, offset, complete, state_json) VALUES (?, ?, ?, ?) ON CONFLICT(thread_id) DO UPDATE SET offset=excluded.offset, complete=excluded.complete, state_json=excluded.state_json")
      .run(threadId, progress.offset, progress.complete ? 1 : 0, JSON.stringify(progress.state));
  }

  /** Commit the derived Thread fields and matching byte cursor as one SQLite transaction. */
  saveFollowupProjection(meta: ThreadMeta, progress: FollowupProgress): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.putThread(meta);
      this.db.prepare("INSERT INTO followup_projection_progress(thread_id, offset, complete, state_json) VALUES (?, ?, ?, ?) ON CONFLICT(thread_id) DO UPDATE SET offset=excluded.offset, complete=excluded.complete, state_json=excluded.state_json")
        .run(meta.threadId, progress.offset, progress.complete ? 1 : 0, JSON.stringify(progress.state));
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Newest first. A timestamp-only cursor still excludes the entire boundary timestamp. */
  listThreads(limit = 200, status?: string, before = Number.MAX_SAFE_INTEGER, beforeId?: string): ThreadMeta[] {
    return this.listThreadsByCreation(limit, status, before, beforeId);
  }

  private listThreadsByCreation(limit: number, status: string | undefined, before: number, beforeId?: string, channel?: string): ThreadMeta[] {
    const n = Number.isInteger(limit) && limit >= 0 ? Math.min(limit, 10_000) : 200;
    const at = Number.isFinite(before) ? before : Number.MAX_SAFE_INTEGER;
    const filters = [beforeId === undefined ? "created_at < ?" : "(created_at, thread_id) < (?, ?)"];
    const params: Array<string | number> = beforeId === undefined ? [at] : [at, beforeId];
    if (status) { filters.push("status = ?"); params.push(status); }
    if (channel) { filters.push("channel = ?"); params.push(channel); }
    const rows = this.db.prepare(`SELECT meta FROM threads WHERE ${filters.join(" AND ")} ORDER BY created_at DESC, thread_id DESC LIMIT ?`)
      .all(...params, n) as { meta: string }[];
    return rows.map(({ meta }) => threadMeta(meta));
  }

  private threadChildrenQuery?: StatementSync;
  private orderChildrenQuery?: StatementSync;

  /**
   * Clarification/assignment sub-Threads of one Thread, newest first (v4-13, #112).
   * #134: an explicit `(created_at, thread_id)` cursor, so same-millisecond children are not
   * skipped at a page boundary; `limit + 1` lets the caller detect `hasMore`.
   */
  listThreadsByParent(parentThreadId: string, limit = 200, beforeId?: string): ThreadMeta[] {
    const n = Number.isInteger(limit) && limit >= 0 ? Math.min(limit, 10_000) : 200;
    const rows = (beforeId === undefined
      ? (this.threadChildrenQuery ??= this.db.prepare("SELECT meta, created_at, thread_id FROM threads WHERE parent_thread_id = ? ORDER BY created_at DESC, thread_id DESC LIMIT ?"))
        .all(parentThreadId, n)
      : this.db.prepare("SELECT meta, created_at, thread_id FROM threads WHERE parent_thread_id = ? AND (created_at, thread_id) < (?, ?) ORDER BY created_at DESC, thread_id DESC LIMIT ?")
        .all(parentThreadId, this.threadCreatedAt(parentThreadId, beforeId), beforeId, n)) as { meta: string }[];
    return rows.map((r) => threadMeta(r.meta));
  }

  /** The created_at of a Thread, for a `(created_at, thread_id)` cursor. */
  private threadCreatedAt(parentThreadId: string, threadId: string): number {
    const row = this.db.prepare("SELECT created_at FROM threads WHERE parent_thread_id = ? AND thread_id = ?").get(parentThreadId, threadId) as { created_at: number } | undefined;
    return row?.created_at ?? Number.MAX_SAFE_INTEGER;
  }

  /** Children of one exact parent Order, newest first; limit+1 lets callers detect truncation. */
  listThreadsByParentOrder(parentThreadId: string, parentOrderId: string, limit = 10_001): ThreadMeta[] {
    const n = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 10_001) : 10_001;
    const query = this.orderChildrenQuery ??= this.db.prepare("SELECT meta FROM threads WHERE parent_thread_id = ? AND parent_order_id = ? ORDER BY created_at DESC LIMIT ?");
    const rows = query.all(parentThreadId, parentOrderId, n) as { meta: string }[];
    return rows.map((r) => threadMeta(r.meta));
  }

  /** #317: whether any Thread of the channel is still open — an existence check, never a page. */
  hasOpenThreadIn(channel: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM threads WHERE channel = ? AND status IN ('routing', 'delivering', 'working') LIMIT 1").get(channel);
  }

  /**
   * Round 91 (#319 v8 B2): the child rows `projectTaskMetas` needs for a whole page, in two
   * statements instead of two per Thread.
   *
   * A list projection asked `listThreadsByParent(t, 10_000)` (or the exact-Order form) once per row —
   * 200 indexed queries and up to 10,000 decoded children each for a snapshot. This answers the same
   * two questions for every parent at once, with a per-parent cap; a parent whose children are
   * truncated is reported so callers can keep their "partial" semantics.
   */
  childrenForParents(
    parents: ReadonlyArray<{ threadId: string; orderId?: string }>,
    opts: { cap?: number } = {},
  ): Map<string, { children: ThreadMeta[]; partial: boolean }> {
    const cap = opts.cap ?? 10_001;
    const out = new Map<string, { children: ThreadMeta[]; partial: boolean }>();
    if (!parents.length) return out;
    const ids = [...new Set(parents.map((p) => p.threadId))];
    // Exact (thread, order) parents ask only for that turn's children; everything else asks for the
    // Thread's children. The set is small (one page), so one statement per kind is enough.
    const exact = new Map(parents.filter((p) => p.orderId).map((p) => [p.threadId, p.orderId!]));
    const loose = ids.filter((id) => !exact.has(id));
    const byParent = new Map<string, ThreadMeta[]>();
    const note = (parentId: string, rows: { meta: string }[]) => {
      const existing = byParent.get(parentId) ?? [];
      for (const row of rows) existing.push(threadMeta(row.meta));
      byParent.set(parentId, existing);
    };
    if (loose.length) {
      // One row per child; the window is bounded by `cap` per parent, best effort — the caller only
      // needs counts and open/closed, so newest first is the right slice.
      const rows = this.db.prepare(
        `SELECT parent_thread_id AS pid, meta FROM (
           SELECT parent_thread_id, meta, ROW_NUMBER() OVER (PARTITION BY parent_thread_id ORDER BY created_at DESC, thread_id DESC) AS rn
             FROM threads WHERE parent_thread_id IN (${loose.map(() => "?").join(", ")})
         ) WHERE rn <= ?`,
      ).all(...loose, cap) as Array<{ pid: string; meta: string }>;
      const grouped = new Map<string, { meta: string }[]>();
      for (const row of rows) {
        const list = grouped.get(row.pid);
        if (list) list.push(row);
        else grouped.set(row.pid, [row]);
      }
      for (const [pid, list] of grouped) note(pid, list);
    }
    // Several parents in one page can name the same Order (a repeated request, or two views of one
    // turn), so the exact form is grouped into one statement per distinct Order rather than one per
    // parent — otherwise a page would issue 65 queries where 2 suffice.
    const exactByOrder = new Map<string, string[]>();
    for (const [threadId, orderId] of exact) {
      const list = exactByOrder.get(orderId);
      if (list) list.push(threadId);
      else exactByOrder.set(orderId, [threadId]);
    }
    for (const [orderId, threadIds] of exactByOrder) {
      const rows = this.db.prepare(
        `SELECT parent_thread_id AS pid, meta FROM threads
          WHERE parent_thread_id IN (${threadIds.map(() => "?").join(", ")}) AND parent_order_id = ?
          ORDER BY created_at DESC`,
      ).all(...threadIds, orderId) as Array<{ pid: string; meta: string }>;
      for (const row of rows) {
        const existing = byParent.get(row.pid) ?? [];
        existing.push(threadMeta(row.meta));
        byParent.set(row.pid, existing);
      }
    }
    for (const id of ids) {
      const children = byParent.get(id) ?? [];
      out.set(id, { children, partial: children.length >= cap });
    }
    return out;
  }

  /** Newest first, restricted to one channel (v4-11). */
  listThreadsIn(channel: string, limit = 200, status?: string, before = Number.MAX_SAFE_INTEGER, beforeId?: string): ThreadMeta[] {
    return this.listThreadsByCreation(limit, status, before, beforeId, channel);
  }

  /**
   * One channel's Threads by last activity, newest first (v4-12). `after`/`before` are activity
   * cursors (exclusive). This is the observer/digest view: a reply on an old Thread belongs here
   * even when the Thread is far outside the newest-created window.
   */
  listThreadsInByActivity(channel: string, opts: { after?: number; before?: number; cursor?: { at: number; threadId: string }; limit?: number; content?: boolean } = {}): ThreadMeta[] {
    const n = Number.isInteger(opts.limit) && (opts.limit ?? 0) > 0 ? Math.min(opts.limit!, 10_000) : 200;
    const after = Number.isFinite(opts.after) && (opts.after ?? 0) > 0 ? opts.after! : 0;
    const before = Number.isFinite(opts.before) ? opts.before! : Number.MAX_SAFE_INTEGER;
    const args = opts.cursor ? [opts.cursor.at, opts.cursor.threadId] : [];
    // #261: the observer digest asks for `content` so a heartbeat cannot re-open a Thread.
    const col = opts.content ? "content_activity" : "last_activity";
    const cursorFilter = opts.cursor ? ` AND (${col}, thread_id) < (?, ?)` : "";
    const rows = this.db
      .prepare(`SELECT meta FROM threads WHERE channel = ? AND ${col} > ? AND ${col} < ?${cursorFilter} ORDER BY ${col} DESC, thread_id DESC LIMIT ?`)
      .all(channel, after, before, ...args, n) as { meta: string }[];
    return rows.map((r) => threadMeta(r.meta));
  }

  /**
   * #132: the observer digest's forward page — content activity strictly after the composite cursor
   * `(at, threadId)`, OLDEST first. A bare timestamp with `>` skipped Threads tied at the cursor's
   * millisecond, and a newest-first page dropped a backlog older than the page.
   */
  listThreadsInByContentAfter(channel: string, cursor: { at: number; threadId: string }, limit = 200): ThreadMeta[] {
    const n = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 10_000) : 200;
    const rows = this.db
      .prepare("SELECT meta FROM threads WHERE channel = ? AND (content_activity, thread_id) > (?, ?) ORDER BY content_activity ASC, thread_id ASC LIMIT ?")
      .all(channel, cursor.at, cursor.threadId, n) as { meta: string }[];
    return rows.map((r) => threadMeta(r.meta));
  }

  /** v4-23: whether any Thread was ever written to this channel (indexed; one row at most). */
  channelHasThreads(channel: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM threads WHERE channel = ? LIMIT 1").get(channel);
  }

  /** Per-channel counts for /api/channels (v4-11). */
  channelStats(): { channel: string; threads: number; lastActivityAt: number; contentActivityAt: number }[] {
    // Round 88 (#319 v6 P6.2): one row per channel instead of a full-table GROUP BY per list request.
    // A delete or a channel move recomputes that channel's two time columns from the table (an
    // indexed MAX), so `MAX` here is exact even when a Thread is removed or re-projected.
    const rows = this.db.prepare("SELECT channel, threads, last_activity, content_activity FROM channel_stats").all() as {
      channel: string; threads: number; last_activity: number; content_activity: number;
    }[];
    if (!rows.length) return this.channelStatsFromTable();
    // #119/#261: `contentActivityAt` ignores lease events, so a heartbeat is not "the channel was used".
    return rows.map((r) => ({ channel: r.channel, threads: r.threads, lastActivityAt: r.last_activity, contentActivityAt: r.content_activity }));
  }

  /** The full-table answer, kept for the one-time rebuild and as a correctness oracle in tests. */
  channelStatsFromTable(): { channel: string; threads: number; lastActivityAt: number; contentActivityAt: number }[] {
    const rows = this.db.prepare("SELECT COALESCE(channel, 'default') AS channel, COUNT(*) AS n, MAX(COALESCE(last_activity, created_at)) AS at, MAX(COALESCE(content_activity, last_activity, created_at)) AS content FROM threads GROUP BY COALESCE(channel, 'default')").all() as {
      channel: string;
      n: number;
      at: number;
      content: number;
    }[];
    return rows.map((r) => ({ channel: r.channel, threads: r.n, lastActivityAt: r.at, contentActivityAt: r.content }));
  }

  /** Build the derived counters from the table once (old home, or after a corrupt counter row). */
  rebuildChannelStats(): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.exec("DELETE FROM channel_stats");
      const rows = this.db.prepare("SELECT COALESCE(channel, 'default') AS channel, status AS status, COUNT(*) AS n FROM threads GROUP BY COALESCE(channel, 'default'), status").all() as {
        channel: string; status: string; n: number;
      }[];
      const channels = new Set<string>();
      for (const row of rows) {
        const bucket = row.status === "done" || row.status === "failed" || row.status === "cancelled" ? row.status : "open";
        this.db.prepare("INSERT INTO channel_stats(channel, threads) VALUES (?, 0) ON CONFLICT(channel) DO NOTHING").run(row.channel);
        this.db.prepare(`UPDATE channel_stats SET threads = threads + ?, ${bucket} = ${bucket} + ? WHERE channel = ?`).run(row.n, row.n, row.channel);
        channels.add(row.channel);
      }
      for (const channel of channels) this.refreshChannelTimes(channel);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Terminal outcome counts per channel, so a health view can show a failure rate (#190). */
  channelOutcomes(): Map<string, { done: number; failed: number; cancelled: number; open: number }> {
    const rows = this.db.prepare("SELECT channel, done, failed, cancelled, open FROM channel_stats").all() as {
      channel: string; done: number; failed: number; cancelled: number; open: number;
    }[];
    if (!rows.length) return this.channelOutcomesFromTable();
    return new Map(rows.map((row) => [row.channel, { done: row.done, failed: row.failed, cancelled: row.cancelled, open: row.open }]));
  }

  /** The full-table answer, kept for the rebuild and as a correctness oracle in tests. */
  channelOutcomesFromTable(): Map<string, { done: number; failed: number; cancelled: number; open: number }> {
    const rows = this.db.prepare("SELECT COALESCE(channel, 'default') AS channel, status AS status, COUNT(*) AS n FROM threads GROUP BY COALESCE(channel, 'default'), status").all() as {
      channel: string;
      status: string;
      n: number;
    }[];
    const out = new Map<string, { done: number; failed: number; cancelled: number; open: number }>();
    for (const row of rows) {
      const entry = out.get(row.channel) ?? { done: 0, failed: 0, cancelled: 0, open: 0 };
      if (row.status === "done" || row.status === "failed" || row.status === "cancelled") entry[row.status] += row.n;
      else entry.open += row.n;
      out.set(row.channel, entry);
    }
    return out;
  }

  /** Finished threads whose last activity is before `cutoff` (candidates for pruning). */
  /** Rows whose last activity is older than the cutoff and that already finished (#34: push both filters to SQL). */
  staleThreads(cutoff: number, statuses: ThreadMeta["status"][] = ["done", "failed", "cancelled"]): ThreadMeta[] {
    if (!statuses.length) return [];
    const rows = this.db
      .prepare(`SELECT meta FROM threads WHERE created_at < ? AND status IN (${statuses.map(() => "?").join(", ")})`)
      .all(cutoff, ...statuses) as { meta: string }[];
    return rows.map((r) => threadMeta(r.meta)).filter((m) => (m.lastActivityAt ?? m.createdAt) < cutoff);
  }

  /** Delete thread rows and their JSONL files; empty day directories go too. Returns bytes freed. */
  deleteThreads(metas: ThreadMeta[]): number {
    let bytes = 0;
    const dirs = new Set<string>();
    const del = this.db.prepare("DELETE FROM threads WHERE thread_id = ?");
    const delFollowupProgress = this.db.prepare("DELETE FROM followup_projection_progress WHERE thread_id = ?");
    const delOwnerDeliveryData = this.db.prepare("DELETE FROM owner_delivery_data WHERE thread_id = ?");
    // Search index and external session mappings are derived per Thread; drop them here so every
    // caller (prune, by-id delete) leaves no ghost search rows (#166).
    const delIndex = this.db.prepare("DELETE FROM search_index WHERE thread_id = ?");
    const delIndexed = this.db.prepare("DELETE FROM search_indexed WHERE thread_id = ?");
    const delSessions = this.db.prepare("DELETE FROM agent_sessions WHERE thread_id = ?");
    const delArtifacts = this.db.prepare("DELETE FROM artifacts WHERE thread_id = ?");
    // Round 83: the derived order-facts rows die with their Thread. A leftover row would let a
    // rebuild resurrect facts for a journal file that no longer exists.
    const delProjectionFacts = this.db.prepare("DELETE FROM order_facts WHERE thread_id = ?");
    const delProjectionDeliveries = this.db.prepare("DELETE FROM order_deliveries WHERE order_id IN (SELECT order_id FROM order_facts WHERE thread_id = ?)");
    const delProjectionJournal = this.db.prepare("DELETE FROM thread_journal WHERE thread_id = ?");
    const delProjectionChildren = this.db.prepare("DELETE FROM subthread_closed WHERE parent_thread_id = ?");
    const delAssignments = this.db.prepare("DELETE FROM order_assignments WHERE thread_id = ?");
    // Round 84/85: the event authority and its export watermark die with their Thread, in the same
    // transaction. A stale `journal_export` row would make a recreated Thread skip its export.
    const delEvents = this.db.prepare("DELETE FROM events WHERE thread_id = ?");
    const delEventAssignments = this.db.prepare("DELETE FROM event_assignments WHERE thread_id = ?");
    const delJournalExport = this.db.prepare("DELETE FROM journal_export WHERE thread_id = ?");
    // Round 89: a deleted Thread must not leave a replication position behind. A recreated Thread
    // with the same id (a restored backup) would otherwise resume from a cursor past its own events
    // and never pull the rows before it.
    const delReplicationCursor = this.db.prepare("DELETE FROM replication_cursor WHERE thread_id = ?");
    // Round 90 (#319 v7 A2/A3): the derived totals die with their Thread. The events triggers keep
    // events_totals exact, but origin_seq_max has no DELETE trigger (a stale origin row would make
    // a recreated Thread look ahead); wipe both here so a recreated Thread starts clean.
    const delEventTotals = this.db.prepare("DELETE FROM events_totals WHERE thread_id = ?");
    const delOriginSeqMax = this.db.prepare("DELETE FROM origin_seq_max WHERE thread_id = ?");
    // One transaction for the row deletes (#34). Round 90 (#319 v7 B4): the files are removed only
    // AFTER the COMMIT. Deleting them inside the transaction meant a failed COMMIT (a constraint or
    // a crash) left rows pointing at a file that was already gone; a retried Thread then looked
    // "imported but empty". The file paths are computed here, the removals happen below.
    const doomed: string[] = [];
    const touchedChannels = new Set<string>();
    this.db.exec("BEGIN");
    try {
      for (const m of metas) {
        const channel = m.channel ?? "default";
        touchedChannels.add(channel);
        // Round 91 (review): counts are decremented per Thread, but the channel's activity columns
        // are recomputed once per channel after the loop. Recomputing per Thread made a 1,000-row
        // prune run 1,000 full-channel scans.
        this.bumpChannelStats(m, { channel, status: m.status }, -1, true);
        del.run(m.threadId);
        delFollowupProgress.run(m.threadId);
        delOwnerDeliveryData.run(m.threadId);
        delIndex.run(m.threadId);
        delIndexed.run(m.threadId);
        delSessions.run(m.threadId);
        delArtifacts.run(m.threadId);
        delProjectionDeliveries.run(m.threadId);
        delProjectionFacts.run(m.threadId);
        delProjectionJournal.run(m.threadId);
        delProjectionChildren.run(m.threadId);
        delAssignments.run(m.threadId);
        // Round 91 (#319 v8 A8): the Thread leaves with its watermark, so its slice of the lag leaves
        // too. Read the slice before the rows go.
        this.adjustExportLag(m.threadId, -this.exportLagForThread(m.threadId));
        delEvents.run(m.threadId);
        delEventAssignments.run(m.threadId);
        delJournalExport.run(m.threadId);
        delReplicationCursor.run(m.threadId);
        delEventTotals.run(m.threadId);
        delOriginSeqMax.run(m.threadId);
        this.imported.delete(m.threadId);
        // Never touch files outside this home's sessions/ directory, whatever the metadata says.
        const sessions = resolve(this.home, "sessions") + sep;
        if (resolve(m.file).startsWith(sessions)) doomed.push(m.file);
      }
      // Round 91 (review): one recompute per affected channel, inside the same transaction.
      for (const channel of touchedChannels) this.refreshChannelTimes(channel);
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
    for (const file of doomed) {
      if (!existsSync(file)) continue;
      bytes += statSync(file).size;
      rmSync(file, { force: true });
      dirs.add(dirname(file));
    }
    for (const d of dirs) {
      try {
        if (readdirSync(d).length === 0) rmdirSync(d);
      } catch {
        // already gone or not empty
      }
    }
    return bytes;
  }

  /** External session (Codex thread / Claude session) used by a bridged Barista in `cwd` for a cafe Thread. */
  getAgentSession(kind: string, cwd: string, threadId: string): string | undefined {
    const row = this.db.prepare("SELECT session_id FROM agent_sessions WHERE kind = ? AND cwd = ? AND thread_id = ?").get(kind, cwd, threadId) as { session_id: string } | undefined;
    return row?.session_id;
  }

  setAgentSession(kind: string, cwd: string, threadId: string, sessionId: string): void {
    this.db
      .prepare("INSERT INTO agent_sessions(kind, cwd, thread_id, session_id, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(kind, cwd, thread_id) DO UPDATE SET session_id=excluded.session_id, updated_at=excluded.updated_at")
      .run(kind, cwd, threadId, sessionId, Date.now());
  }

  /** Forget the session mappings of these Threads (pruning). Only cafe's mapping goes; the Codex / Claude history stays. */
  deleteAgentSessions(threadIds: string[]): void {
    const del = this.db.prepare("DELETE FROM agent_sessions WHERE thread_id = ?");
    for (const id of threadIds) del.run(id);
  }

  putArtifact(a: StoredArtifact): void {
    this.db
      .prepare("INSERT INTO artifacts(id, thread_id, host, name, mime, size, sha256, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET thread_id=excluded.thread_id, host=excluded.host, name=excluded.name, mime=excluded.mime, size=excluded.size, sha256=excluded.sha256, created_at=excluded.created_at")
      .run(a.id, a.threadId ?? null, a.host, a.name, a.mime, a.size, a.sha256, a.createdAt);
  }

  getArtifact(id: string): StoredArtifact | undefined {
    const row = this.db.prepare("SELECT * FROM artifacts WHERE id = ?").get(id) as
      | { id: string; thread_id: string | null; host: string; name: string; mime: string; size: number; sha256: string; created_at: number }
      | undefined;
    return row ? { id: row.id, ...(row.thread_id ? { threadId: row.thread_id } : {}), host: row.host, name: row.name, mime: row.mime, size: row.size, sha256: row.sha256, createdAt: row.created_at } : undefined;
  }

  artifactsForThread(threadId: string): StoredArtifact[] {
    const rows = this.db.prepare("SELECT * FROM artifacts WHERE thread_id = ? ORDER BY created_at").all(threadId) as {
      id: string;
      thread_id: string | null;
      host: string;
      name: string;
      mime: string;
      size: number;
      sha256: string;
      created_at: number;
    }[];
    return rows.map((row) => ({ id: row.id, ...(row.thread_id ? { threadId: row.thread_id } : {}), host: row.host, name: row.name, mime: row.mime, size: row.size, sha256: row.sha256, createdAt: row.created_at }));
  }

  /** Uploads that never became part of an Order, older than `cutoff` (orphan staging cleanup). */
  stagedArtifacts(cutoff: number): StoredArtifact[] {
    const rows = this.db.prepare("SELECT * FROM artifacts WHERE thread_id IS NULL AND created_at < ?").all(cutoff) as {
      id: string;
      thread_id: string | null;
      host: string;
      name: string;
      mime: string;
      size: number;
      sha256: string;
      created_at: number;
    }[];
    return rows.map((row) => ({ id: row.id, host: row.host, name: row.name, mime: row.mime, size: row.size, sha256: row.sha256, createdAt: row.created_at }));
  }

  deleteStagedArtifacts(cutoff: number): number {
    return Number(this.db.prepare("DELETE FROM artifacts WHERE thread_id IS NULL AND created_at < ?").run(cutoff).changes);
  }

  deleteArtifactsForThread(threadId: string): StoredArtifact[] {
    const rows = this.artifactsForThread(threadId);
    this.db.prepare("DELETE FROM artifacts WHERE thread_id = ?").run(threadId);
    return rows;
  }

  /**
   * Every artifact row, for reconciliation (#186): a blob with no row (a deleted Thread or a
   * restored backup) and a row with no blob are both reported. Never deletes.
   */
  allArtifacts(): StoredArtifact[] {
    const rows = this.db.prepare("SELECT * FROM artifacts ORDER BY created_at").all() as {
      id: string; thread_id: string | null; host: string; name: string; mime: string; size: number; sha256: string; created_at: number;
    }[];
    return rows.map((row) => ({ id: row.id, ...(row.thread_id ? { threadId: row.thread_id } : {}), host: row.host, name: row.name, mime: row.mime, size: row.size, sha256: row.sha256, createdAt: row.created_at }));
  }

  /** Report rows whose blob is missing. `present` lets a test substitute a fake filesystem. */
  reconcileArtifacts(pathOf: (a: StoredArtifact) => string, present: (path: string) => boolean = existsSync): { missingBlob: StoredArtifact[] } {
    const missingBlob = this.allArtifacts().filter((a) => !present(pathOf(a)));
    return { missingBlob };
  }

  /** Delete one artifact row by id (#186: a staged blob that is already gone leaves a dead row). */
  deleteArtifact(id: string): void {
    this.db.prepare("DELETE FROM artifacts WHERE id = ?").run(id);
  }

  countAgentEventsBefore(cutoff: number): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM agent_events WHERE at < ?").get(cutoff) as { n: number }).n;
  }

  deleteAgentEventsBefore(cutoff: number): number {
    return Number(this.db.prepare("DELETE FROM agent_events WHERE at < ?").run(cutoff).changes);
  }

  /** Every thread, newest first (for full-text search over the JSONL files). */
  allThreads(): ThreadMeta[] {
    return (this.db.prepare("SELECT meta FROM threads ORDER BY created_at DESC").all() as { meta: string }[]).map((r) => threadMeta(r.meta));
  }

  /**
   * `full`: replace (startup, registry snapshot). Otherwise the delta path: only rows whose
   * record changed are rewritten, and a version bump alone costs no row write (#34).
   */
  saveRegistry(version: number, records: AgentRecord[] | undefined, opts: { full?: boolean; changed?: AgentRecord[]; removed?: string[] } = {}): void {
    // Round 88 (#319 v6 P0): a delta carries exactly the rows that changed, so the common case
    // (one agent's status) writes one row instead of re-reading and re-serializing the whole
    // registry. `records` is only needed for a full snapshot; when it is omitted the caller has
    // already told us what changed.
    const existing = new Map<string, string>();
    if (!opts.changed && !opts.removed) {
      for (const row of this.db.prepare("SELECT agent_id, record FROM registry").all() as { agent_id: string; record: string }[]) existing.set(row.agent_id, row.record);
    }
    const keep = new Set((records ?? []).map((r) => r.agentId));
    const changed: Array<{ agentId: string; json: string }> = [];
    if (opts.changed) {
      for (const r of opts.changed) changed.push({ agentId: r.agentId, json: JSON.stringify(r) });
    } else {
      for (const r of records ?? []) {
        const json = JSON.stringify(r);
        if (opts.full || existing.get(r.agentId) !== json) changed.push({ agentId: r.agentId, json });
      }
    }
    const removed = opts.removed ?? [...existing.keys()].filter((id) => !keep.has(id));
    // A version bump with no row changes (the common status-toggle case) skips the row writes (#34).
    this.db.exec("BEGIN");
    try {
      if (removed.length) {
        const del = this.db.prepare("DELETE FROM registry WHERE agent_id = ?");
        for (const id of removed) del.run(id);
      }
      if (changed.length) {
        const ins = this.db.prepare("INSERT INTO registry(agent_id, record) VALUES (?, ?) ON CONFLICT(agent_id) DO UPDATE SET record=excluded.record");
        for (const c of changed) ins.run(c.agentId, c.json);
      }
      this.db.prepare("INSERT INTO kv(key, value) VALUES ('registryVersion', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(String(version));
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  loadRegistry(): { version: number; records: AgentRecord[] } {
    const v = this.db.prepare("SELECT value FROM kv WHERE key='registryVersion'").get() as { value: string } | undefined;
    const rows = this.db.prepare("SELECT record FROM registry").all() as { record: string }[];
    return { version: v ? Number(v.value) : 0, records: rows.map((r) => JSON.parse(r.record) as AgentRecord) };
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

  setKv(key: string, value: unknown): void {
    this.db.prepare("INSERT INTO kv(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(key, JSON.stringify(value));
  }

  /** One outcome per Agent per Order (answered / declined / failed), for per-agent stats. */
  recordAgentEvent(
    agentId: string,
    kind: "answered" | "declined" | "failed",
    at: number,
    threadId: string,
    extra: { identity?: string; tokens?: string[]; resultId?: string } = {},
  ): void {
    this.db
      .prepare("INSERT OR IGNORE INTO agent_events(agent_id, kind, at, thread_id, identity, tokens, result_id) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(agentId, kind, at, threadId, extra.identity ?? null, extra.tokens?.length ? extra.tokens.join(" ") : null, extra.resultId ?? null);
  }

  /** Outcomes since `since`, for routing hints. `identity` is null on rows written before v2. */
  outcomes(since: number): { agentId: string; identity: string | null; kind: "answered" | "declined" | "failed"; at: number; tokens: string[] }[] {
    const rows = this.db
      .prepare("SELECT agent_id, identity, kind, at, tokens FROM agent_events WHERE at >= ?")
      .all(since) as { agent_id: string; identity: string | null; kind: string; at: number; tokens: string | null }[];
    return rows
      .filter((r) => r.kind === "answered" || r.kind === "declined" || r.kind === "failed")
      .map((r) => ({ agentId: r.agent_id, identity: r.identity, kind: r.kind as "answered", at: r.at, tokens: r.tokens ? r.tokens.split(" ") : [] }));
  }

  /**
   * Grouped outcome counts for routing hints (#68). The old `outcomes()` pulled every row of the last
   * seven days into JS (200k rows ≈ 258 ms of blocked event loop every 30 s). Counts are aggregated in
   * SQL; only the most recent decline rows are read back for their topic keywords, bounded per identity.
   */
  outcomeSummary(
    since: number,
    opts: { declineTopicRows?: number } = {},
  ): { identity: string; answered: number; declined: number; failed: number; declinedTopics?: string[]; declinedAt?: number }[] {
    const declineRows = Math.max(1, opts.declineTopicRows ?? 20);
    const rows = this.db
      .prepare(
        `SELECT identity,
                SUM(kind = 'answered') AS answered,
                SUM(kind = 'declined') AS declined,
                SUM(kind = 'failed')   AS failed,
                MAX(CASE WHEN kind = 'declined' THEN at END) AS declined_at
           FROM agent_events
          WHERE at >= ? AND identity IS NOT NULL AND kind IN ('answered','declined','failed')
          GROUP BY identity`,
      )
      .all(since) as { identity: string; answered: number; declined: number; failed: number; declined_at: number | null }[];
    const topics = this.db.prepare(
      `SELECT tokens FROM agent_events
        WHERE identity = ? AND kind = 'declined' AND at >= ? AND tokens IS NOT NULL
        ORDER BY at DESC LIMIT ?`,
    );
    return rows.map((r) => {
      const out: { identity: string; answered: number; declined: number; failed: number; declinedTopics?: string[]; declinedAt?: number } = {
        identity: r.identity,
        answered: r.answered,
        declined: r.declined,
        failed: r.failed,
      };
      if (r.declined_at !== null) out.declinedAt = r.declined_at;
      if (r.declined > 0) {
        const toks = new Set<string>();
        for (const row of topics.all(r.identity, since, declineRows) as { tokens: string }[]) {
          for (const t of row.tokens.split(" ")) if (t) toks.add(t);
        }
        out.declinedTopics = [...toks];
      }
      return out;
    });
  }

  agentStats(since: number): Record<string, { answered: number; declined: number; failed: number; lastAnsweredAt?: number }> {
    const rows = this.db
      .prepare("SELECT agent_id, kind, COUNT(*) AS n, MAX(at) AS last FROM agent_events WHERE at >= ? GROUP BY agent_id, kind")
      .all(since) as { agent_id: string; kind: string; n: number; last: number }[];
    const out: Record<string, { answered: number; declined: number; failed: number; lastAnsweredAt?: number }> = {};
    for (const r of rows) {
      const s = (out[r.agent_id] ??= { answered: 0, declined: 0, failed: 0 });
      if (r.kind === "answered" || r.kind === "declined" || r.kind === "failed") s[r.kind] = r.n;
      if (r.kind === "answered") s.lastAnsweredAt = r.last;
    }
    return out;
  }

  /**
   * #319 route B: the named fact queries the daemon asks of a journal. The projection answers when
   * its byte cursor still describes the file, and falls back to the scan otherwise; both run the
   * same behaviour table in `tests/order-facts.test.ts`.
   */
  get orderFacts(): OrderFacts {
    return (this.facts ??= new SqlOrderFacts(this));
  }
  private facts: OrderFacts | undefined;

  // ---------------------------------------------------------------------------
  /** Test surface: write one line into the Thread's JSONL as an outside writer would. */
  appendExternalLine(file: string, env: ThreadEnvelope): void {
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, `${JSON.stringify(env)}\n`);
  }

  /** Test surface: rewrite a Thread's file with the same byte length but different content. */
  rewriteSameLength(file: string, first: ThreadEnvelope, original: ThreadEnvelope, replacement: ThreadEnvelope): void {
    const before = `${JSON.stringify(first)}\n${JSON.stringify(original)}\n`;
    const after = `${JSON.stringify(first)}\n${JSON.stringify(replacement)}\n`;
    if (Buffer.byteLength(before) !== Buffer.byteLength(after)) throw new Error("fixture must keep the length");
    writeFileSync(file, after);
  }

  close(): void {
    this.db.close();
  }
}
