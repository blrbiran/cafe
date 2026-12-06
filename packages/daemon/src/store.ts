import { appendFileSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, rmSync, rmdirSync, statSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { DEFAULT_CHANNEL, orderReplyView, threadParticipants, threadParticipantsFromEvents, type AgentRecord, type HostIdentity, type OrderAssignment, type OrderAssignmentReference, type ThreadEnvelope, type ThreadMeta } from "@cafe/protocol";
import { orderCloseView } from "./event-preparation.ts";
import { JournalIndex, fileSignature, type JournalIndexOptions, type JournalIndexStats } from "./journal-index.ts";
import { ProjectionOrderFacts, type OrderFacts } from "./order-facts.ts";
import { EVENT_COLUMN_NAMES, eventColumns, eventColumnValues } from "./event-columns.ts";
import { foldOrderFacts, type OrderDeliveryRow, type OrderFactRow } from "./order-projection.ts";

/** The assignments an envelope claims, by the append conflict check's own rule. */
function assignmentsOf(env: ThreadEnvelope): Array<OrderAssignment | OrderAssignmentReference> {
  if (env.event.type === "order.assigned") return [env.event.assignment];
  if (env.event.type === "order.replaced" && env.event.order.orderId === env.orderId && env.event.order.threadId === env.threadId) {
    return env.event.assignments ?? [];
  }
  return [];
}

/** Decode a Thread's metadata; a Thread written before channels existed is a default-channel Thread. */
function threadMeta(raw: string): ThreadMeta {
  const meta = JSON.parse(raw) as ThreadMeta;
  return meta.channel === undefined ? { ...meta, channel: DEFAULT_CHANNEL } : meta;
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
  private readonly journalIndex: JournalIndex | undefined;
  /** Round 84: `sqlite` additionally commits every event into the `events` table and answers reads
   * from it for switched threads. `jsonl` (the default) is today's behavior, byte for byte. */
  private readonly commitAuthority: "jsonl" | "sqlite";
  private authorityScans = 0;
  readonly home: string;

  constructor(home: string, opts: { journalIndex?: JournalIndexOptions | false; authority?: "jsonl" | "sqlite" } = {}) {
    this.home = home;
    this.commitAuthority = opts.authority ?? "jsonl";
    this.journalIndex = opts.journalIndex === false ? undefined : new JournalIndex(opts.journalIndex);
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
        audit_only INTEGER,
        awaiting_owner INTEGER,
        protected INTEGER,
        status TEXT,
        UNIQUE(thread_id, seq)
      );
      CREATE INDEX IF NOT EXISTS events_thread_seq ON events(thread_id, seq);
      CREATE INDEX IF NOT EXISTS events_order_seq ON events(order_id, seq);
      CREATE INDEX IF NOT EXISTS events_at ON events(at);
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
    const assignmentCols = new Set((this.db.prepare("PRAGMA table_info(recipient_assignments)").all() as { name: string }[]).map((c) => c.name));
    if (!assignmentCols.has("expires_at")) this.db.exec("ALTER TABLE recipient_assignments ADD COLUMN expires_at INTEGER");
    this.db.exec("CREATE INDEX IF NOT EXISTS recipient_assignments_expiry ON recipient_assignments(expires_at, assignment_id)");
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
    // Round 84: which authority answers a thread's reads. Existing threads (no row in thread_journal
    // yet, or rows written before this column) default to 'jsonl' — today's behavior.
    const journalCols = new Set((this.db.prepare("PRAGMA table_info(thread_journal)").all() as { name: string }[]).map((c) => c.name));
    if (!journalCols.has("authority")) this.db.exec("ALTER TABLE thread_journal ADD COLUMN authority TEXT NOT NULL DEFAULT 'jsonl'");
    this.ensureEventColumns();
    this.upsertIndexRows = this.prepareIndexRows();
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
    `);
    if (!missing.length) { indexes(); return; }
    for (const name of missing) {
      const columnType = ["clarification_recipient", "needs_human", "final", "audit_only", "awaiting_owner", "protected"].includes(name)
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

  /** Look up one journaled assignment by both its owning Order ID and immutable assignment ID. */
  getOrderAssignment(file: string, orderId: string, assignmentId: string): StoredOrderAssignment | undefined {
    const indexed = this.journalIndex?.get(file);
    if (!indexed) return this.getOrderAssignmentScan(file, orderId, assignmentId);
    const offsets = indexed.byAssignment.get(assignmentId) ?? [];
    if (!offsets.length) return undefined;
    const envelopes = this.readEnvelopesAt(file, offsets);
    if (!envelopes) return this.getOrderAssignmentScan(file, orderId, assignmentId);
    // The line must still carry this assignment. A same-size in-place rewrite (or a stale offset)
    // is a doubt, and every doubt falls back to the authoritative scan.
    if (!envelopes.every((env) => this.assignmentsIn(env).some((assignment) => assignment.assignmentId === assignmentId))) {
      return this.getOrderAssignmentScan(file, orderId, assignmentId);
    }
    return this.findAssignment(envelopes, orderId, assignmentId);
  }

  private getOrderAssignmentScan(file: string, orderId: string, assignmentId: string): StoredOrderAssignment | undefined {
    return this.findAssignment(this.readEvents(file), orderId, assignmentId);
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

  /** Append one event line; returns the bytes written (for /api/health counters). */
  appendEvent(file: string, env: ThreadEnvelope): number {
    const assignments = env.event.type === "order.assigned"
      ? [env.event.assignment]
      : env.event.type === "order.replaced" && env.event.order.orderId === env.orderId && env.event.order.threadId === env.threadId
        ? env.event.assignments ?? []
        : [];
    for (const assignment of assignments) {
      // The index answers first; the journal scan only runs when the index has nothing to say. A
      // reply-heavy Thread has no assignment rows at all, so the common append pays one key lookup
      // instead of a whole-file read.
      if (this.indexedAssignmentConflict(file, env, assignment)) {
        throw new Error(`assignment ID conflict: ${assignment.assignmentId}`);
      }
    }
    // Round 84: under the sqlite authority an event id is committed once. A same-id replay with the
    // same json is a no-op (nothing is written again); different json is a conflict. The jsonl
    // authority keeps today's append-only behavior — the daemon's `seen` set dedupes there.
    if (this.commitAuthority === "sqlite") {
      let prior: { json: string } | undefined;
      try { prior = this.db.prepare("SELECT json FROM events WHERE event_id = ?").get(env.eventId) as { json: string } | undefined; } catch { prior = undefined; }
      if (prior) {
        if (prior.json !== JSON.stringify(env)) throw new Error(`event ID conflict: ${env.eventId}`);
        return 0;
      }
    }
    const fd = openSync(file, "a+");
    try {
      const pre = fstatSync(fd);
      const size = pre.size;
      // The signature of the bytes the index must already describe, taken from the open fd so a
      // non-assignment append adds no extra stat and a concurrent writer still invalidates.
      const preSignature = fileSignature(pre);
      const tail = Buffer.alloc(1);
      // Preserve a torn record as-is and separate it from the next complete record.
      const separator = size > 0 && readSync(fd, tail, 0, 1, size - 1) === 1 && tail[0] !== 0x0a ? "\n" : "";
      const line = `${separator}${JSON.stringify(env)}\n`;
      const lineBytes = Buffer.byteLength(line);
      appendFileSync(fd, line);
      this.journalIndex?.noteAppend(file, size + Buffer.byteLength(separator), env, preSignature, size, size + lineBytes);
      // Round 83: fold the just-written event into the derived projection. `size + lineBytes` is the
      // new file size **including** any separator LF this writer had to insert, which is exactly what
      // the signature on disk will report — the cursor and the file must be comparable.
      this.projectEvent(file, env, size + lineBytes, size + Buffer.byteLength(separator));
      // Round 84: commit the event into the SQLite authority in its own small transaction. A failure
      // here must not fail the append — the journal is the authority — so the thread is demoted to
      // the file read path and reconciled on the next open.
      if (this.commitAuthority === "sqlite") this.commitEventToSqlite(file, env);
      return lineBytes;
    } finally {
      closeSync(fd);
    }
  }

  /** The authority that answers this thread's reads. Unknown threads behave as `jsonl`. */
  authorityOf(threadId: string): "jsonl" | "sqlite" {
    try {
      const row = this.db.prepare("SELECT authority FROM thread_journal WHERE thread_id = ?").get(threadId) as { authority: string } | undefined;
      return row?.authority === "sqlite" ? "sqlite" : "jsonl";
    } catch {
      return "jsonl";
    }
  }

  /** The greatest seq committed for this thread, or 0 when none. */
  lastSeq(threadId: string): number {
    try {
      const row = this.db.prepare("SELECT COALESCE(MAX(seq), 0) AS n FROM events WHERE thread_id = ?").get(threadId) as { n: number } | undefined;
      return row?.n ?? 0;
    } catch {
      return 0;
    }
  }

  /** Events for a thread after `seq`, in append order (sqlite authority only). */
  readEventsFromSeq(threadId: string, seq: number): ThreadEnvelope[] {
    const rows = this.db.prepare("SELECT json FROM events WHERE thread_id = ? AND seq > ? ORDER BY seq").all(threadId, seq) as { json: string }[];
    return rows.map((r) => JSON.parse(r.json) as ThreadEnvelope);
  }

  /** The thread id a journal file belongs to (`<id>.jsonl`). */
  private fileThreadId(file: string): string | undefined {
    const base = file.slice(file.lastIndexOf("/") + 1);
    return base.endsWith(".jsonl") ? base.slice(0, -".jsonl".length) : undefined;
  }

  /** Whether this file's thread is answered from the SQLite authority. */
  private isSqliteThread(file: string): boolean {
    const threadId = this.fileThreadId(file);
    return threadId !== undefined && this.authorityOf(threadId) === "sqlite";
  }

  private threadIdOfFile(file: string): string | undefined {
    return this.fileThreadId(file);
  }

  /**
   * Commit one event into the `events` authority. Best-effort in the same sense as the projection: a
   * failure demotes the thread to `jsonl` and the append still stands. The caller has already checked
   * for an id conflict, so a conflict here is unexpected and is rethrown rather than demoted.
   */
  private commitEventToSqlite(file: string, env: ThreadEnvelope): void {
    const threadId = env.threadId;
    const json = JSON.stringify(env);
    try {
      let size = 0;
      try { size = statSync(file).size; } catch { /* a vanished file: keep the row, appended_bytes 0 */ }
      this.db.exec("BEGIN IMMEDIATE");
      try {
        const prior = this.db.prepare("SELECT json FROM events WHERE event_id = ?").get(env.eventId) as { json: string } | undefined;
        if (prior && prior.json !== json) throw new Error(`event ID conflict: ${env.eventId}`);
        if (!prior) {
          const next = this.lastSeq(threadId) + 1;
          this.db.prepare("INSERT INTO events(event_id, thread_id, order_id, seq, at, host, event_host_id, json, type, agent_id, assignment_id, previous_order_id, target_agent_id, child_thread_id, from_host, clarification_recipient, source, text_hash, needs_human, final, audit_only, awaiting_owner, protected, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
            .run(env.eventId, threadId, env.orderId, next, env.at, env.host, env.eventHostId ?? null, json, ...eventColumnValues(eventColumns(env)));
        }
        this.db.prepare("INSERT INTO thread_journal(thread_id, file, signature, appended_bytes, updated_at, authority) VALUES (?, ?, ?, ?, ?, 'sqlite') ON CONFLICT(thread_id) DO UPDATE SET file=excluded.file, appended_bytes=excluded.appended_bytes, updated_at=excluded.updated_at, authority='sqlite'")
          .run(threadId, file, "", size, Date.now());
        this.db.exec("COMMIT");
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
    } catch (error) {
      // A genuine id conflict is the caller's error to see; anything else demotes the thread.
      if (error instanceof Error && /event ID conflict/.test(error.message)) throw error;
      try { this.db.prepare("UPDATE thread_journal SET authority = 'jsonl' WHERE thread_id = ?").run(threadId); } catch { /* nothing to demote */ }
    }
  }

  /**
   * After a crash between the file append and the SQL commit, the file may hold lines `events` never
   * saw. Replay the file's tail into `events` by event id. Returns how many rows were added. Only
   * threads already under the sqlite authority are reconciled; a `jsonl` thread is left alone.
   */
  reconcileEventsTail(threadId: string): number {
    const row = this.threadJournalRow(threadId);
    if (!row) return 0;
    if (this.authorityOf(threadId) !== "sqlite") return 0;
    if (!existsSync(row.file)) return 0;
    const known = new Set((this.db.prepare("SELECT event_id FROM events WHERE thread_id = ?").all(threadId) as { event_id: string }[]).map((r) => r.event_id));
    let added = 0;
    let seq = this.lastSeq(threadId);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const insert = this.db.prepare("INSERT OR IGNORE INTO events(event_id, thread_id, order_id, seq, at, host, event_host_id, json, type, agent_id, assignment_id, previous_order_id, target_agent_id, child_thread_id, from_host, clarification_recipient, source, text_hash, needs_human, final, audit_only, awaiting_owner, protected, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
      // Read the file directly, not via readEvents (which would answer from `events` for this thread).
      for (const env of this.readFileEvents(row.file)) {
        if (known.has(env.eventId)) continue;
        insert.run(env.eventId, threadId, env.orderId, ++seq, env.at, env.host, env.eventHostId ?? null, JSON.stringify(env), ...eventColumnValues(eventColumns(env)));
        added++;
      }
      if (added) this.db.prepare("UPDATE thread_journal SET appended_bytes = ? WHERE thread_id = ?").run(statSync(row.file).size, threadId);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return added;
  }

  /** Test surface: one row's extracted columns, to assert the json and the columns agree. */
  debugEventsColumns(eventId: string): Record<string, unknown> | undefined {
    return this.db.prepare("SELECT type, agent_id, assignment_id, previous_order_id, target_agent_id, child_thread_id, from_host, clarification_recipient, source, text_hash, needs_human, final, audit_only, awaiting_owner, protected, status FROM events WHERE event_id = ?").get(eventId) as Record<string, unknown> | undefined;
  }

  /** Test hook: drop the `events` table so the next sqlite commit fails and demotes the thread. */
  debugDropEventsTableForTest(): void {
    this.db.exec("DROP TABLE IF EXISTS events");
  }

  /** Round 84: per-authority thread counts, and the last migration's tally. */
  eventsAuthorityMetrics(): { jsonl: number; sqlite: number; authorityScans: number; migration: { done: boolean; migrated: number; failed: number } | null } {
    let sqlite = 0;
    try {
      const row = this.db.prepare("SELECT COUNT(*) AS n FROM thread_journal WHERE authority = 'sqlite'").get() as { n: number };
      sqlite = row.n;
    } catch { sqlite = 0; }
    const total = this.countThreads();
    const m = this.getKv<{ done: boolean; migrated: number; failed: number }>("eventsMigration");
    return { jsonl: Math.max(0, total - sqlite), sqlite, authorityScans: this.authorityScans, migration: m ? { done: m.done, migrated: m.migrated, failed: m.failed } : null };
  }

  /**
   * Round 84 T5: import a strictly-parsed journal into the `events` authority in one transaction and
   * switch the thread's reads to it. The caller has already validated every line; a torn or duplicate
   * id never reaches here. `appended_bytes` is the file size so a later tail is reconcilable.
   */
  importThreadEvents(threadId: string, file: string, events: ThreadEnvelope[]): void {
    let size = 0;
    try { size = statSync(file).size; } catch { size = 0; }
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const insert = this.db.prepare("INSERT OR IGNORE INTO events(event_id, thread_id, order_id, seq, at, host, event_host_id, json, type, agent_id, assignment_id, previous_order_id, target_agent_id, child_thread_id, from_host, clarification_recipient, source, text_hash, needs_human, final, audit_only, awaiting_owner, protected, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
      let seq = this.lastSeq(threadId);
      for (const env of events) insert.run(env.eventId, threadId, env.orderId, ++seq, env.at, env.host, env.eventHostId ?? null, JSON.stringify(env), ...eventColumnValues(eventColumns(env)));
      let signature = "";
      try { signature = fileSignature(statSync(file)); } catch { signature = ""; }
      this.db.prepare("INSERT INTO thread_journal(thread_id, file, signature, appended_bytes, updated_at, authority, complete) VALUES (?, ?, ?, ?, ?, 'sqlite', 1) ON CONFLICT(thread_id) DO UPDATE SET file=excluded.file, signature=excluded.signature, appended_bytes=excluded.appended_bytes, updated_at=excluded.updated_at, authority='sqlite', complete=1")
        .run(threadId, file, signature, size, Date.now());
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Fault-only witness at the append boundary already measured by the legacy writer. */
  confirmAssignmentAppend(file: string, at: number, env: ThreadEnvelope): "unwritten" | "appended" | "unknown" {
    try {
      const fd = openSync(file, "r");
      try {
        const written = fstatSync(fd).size - at;
        if (written === 0) return "unwritten";
        const line = Buffer.from(`${JSON.stringify(env)}\n`);
        if (written !== line.length && written !== line.length + 1) return "unknown";
        const observed = Buffer.alloc(written);
        if (readSync(fd, observed, 0, written, at) !== written) return "unknown";
        const matches = written === line.length
          ? observed.equals(line)
          : observed[0] === 0x0a && observed.subarray(1).equals(line);
        return matches ? "appended" : "unknown";
      } finally {
        closeSync(fd);
      }
    } catch {
      return "unknown";
    }
  }

  readEvents(file: string): ThreadEnvelope[] {
    if (this.isSqliteThread(file)) return this.readEventsFromSeq(this.threadIdOfFile(file)!, 0);
    return this.readFileEvents(file);
  }

  /** Parse a journal file line by line, skipping malformed lines. Never consults `events`. */
  private readFileEvents(file: string): ThreadEnvelope[] {
    if (!existsSync(file)) return [];
    return readFileSync(file, "utf8")
      .split("\n")
      .filter(Boolean)
      .flatMap((line) => {
        try {
          const env = parseEnvelope(line);
          return env ? [env] : [];
        } catch {
          return [];
        }
      });
  }

  /**
   * Parse only the journal lines that start at the given offsets, in ascending order. Returns
   * `undefined` on any doubt (not a line start, unreadable, unparseable) so the caller can fall
   * back to the authoritative scan instead of treating a stale offset as evidence.
   */
  private readEnvelopesAt(file: string, offsets: number[], signature?: string): ThreadEnvelope[] | undefined {
    if (!offsets.length) return [];
    let fd: number;
    try {
      fd = openSync(file, "r");
    } catch {
      return undefined;
    }
    const out: ThreadEnvelope[] = [];
    try {
      const stat = fstatSync(fd);
      if (signature !== undefined && fileSignature(stat) !== signature) return undefined;
      const size = stat.size;
      const chunk = Buffer.alloc(64 * 1024);
      for (const offset of offsets) {
        if (offset < 0 || offset >= size) return undefined;
        if (offset > 0) {
          const previous = Buffer.alloc(1);
          const before = readSync(fd, previous, 0, 1, offset - 1);
          this.journalIndex?.noteReadIo(before);
          if (before !== 1 || previous[0] !== 0x0a) return undefined;
        }
        let pos = offset;
        const parts: Buffer[] = [];
        let length = 0;
        let complete = false;
        while (pos < size) {
          const count = readSync(fd, chunk, 0, Math.min(chunk.length, size - pos), pos);
          this.journalIndex?.noteReadIo(count);
          if (!count) return undefined;
          const part = chunk.subarray(0, count);
          const newline = part.indexOf(0x0a);
          if (newline >= 0) {
            parts.push(part.subarray(0, newline));
            length += newline;
            complete = true;
            break;
          }
          parts.push(Buffer.from(part));
          length += count;
          pos += count;
        }
        if (!parts.length) return undefined;
        let env: ThreadEnvelope;
        try {
          const parsed = parseEnvelope(Buffer.concat(parts, length));
          if (!parsed) return undefined;
          env = parsed;
        } catch {
          return undefined;
        }
        out.push(env);
        this.journalIndex?.noteRead(1, length + (complete ? 1 : 0));
      }
      if (signature !== undefined && (fileSignature(fstatSync(fd)) !== signature || fileSignature(statSync(file)) !== signature)) return undefined;
    } catch {
      // Any IO doubt makes the index unusable for this read; the caller falls back to the scan.
      return undefined;
    } finally {
      closeSync(fd);
    }
    return out;
  }

  /** Current journal length; a not-yet-created Thread journal is empty. */
  journalSize(file: string): number {
    return existsSync(file) ? statSync(file).size : 0;
  }

  /** Read complete JSONL records from a byte cursor, yielding after a bounded batch. */
  readEventsFromOffset(file: string, offset: number, maxBytes = 64 * 1024, maxEvents = 500): { events: ThreadEnvelope[]; offset: number; fileSize: number } {
    if (!existsSync(file)) throw new Error(`journal is unavailable: ${file}`);
    const fileSize = statSync(file).size;
    let cursor = offset > fileSize ? 0 : Math.max(0, offset);
    if (cursor === fileSize) return { events: [], offset: cursor, fileSize };
    const fd = openSync(file, "r");
    const events: ThreadEnvelope[] = [];
    let line = Buffer.alloc(0);
    let readOffset = cursor;
    let completeOffset = cursor;
    const chunk = Buffer.alloc(8192);
    try {
      while (readOffset < fileSize) {
        const count = readSync(fd, chunk, 0, Math.min(chunk.length, fileSize - readOffset), readOffset);
        if (!count) break;
        const part = chunk.subarray(0, count);
        let start = 0;
        for (let i = 0; i < part.length; i++) {
          if (part[i] !== 0x0a) continue;
          const record = Buffer.concat([line, part.subarray(start, i)]).toString("utf8");
          if (record) {
            const parsed = parseEnvelope(record);
            if (parsed) events.push(parsed);
          }
          completeOffset = readOffset + i + 1;
          line = Buffer.alloc(0);
          start = i + 1;
          if (completeOffset - cursor >= maxBytes || events.length >= maxEvents) break;
        }
        if (start < part.length) line = Buffer.concat([line, part.subarray(start)]);
        readOffset += count;
        if (completeOffset - cursor >= maxBytes || events.length >= maxEvents) break;
      }
    } finally {
      closeSync(fd);
    }
    return { events, offset: completeOffset, fileSize };
  }

  /** Persist an authenticated event that is waiting for its Order/assignment evidence. */
  stagePendingEvent(env: ThreadEnvelope, missing: MissingEventAuthority): void {
    if (!env.eventHostId) throw new Error("pending event must have an authenticated eventHostId");
    if (!missing.id) throw new Error("pending event requires a missing authority id");
    const eventJson = JSON.stringify(env);
    const existing = this.db.prepare("SELECT event_json FROM pending_events WHERE event_id = ?").get(env.eventId) as { event_json: string } | undefined;
    if (existing) {
      if (existing.event_json !== eventJson && !isDeepStrictEqual(JSON.parse(existing.event_json), JSON.parse(eventJson))) {
        throw new Error(`pending event id conflict: ${env.eventId}`);
      }
      this.db.prepare("UPDATE pending_events SET missing_authority = ? WHERE event_id = ?").run(JSON.stringify(missing), env.eventId);
      return;
    }
    const count = (this.db.prepare("SELECT COUNT(*) AS n FROM pending_events").get() as { n: number }).n;
    if (count >= PENDING_EVENTS_MAX) throw new Error(`pending event journal is full (${PENDING_EVENTS_MAX})`);
    this.db.prepare(
      "INSERT INTO pending_events(event_id, thread_id, order_id, missing_authority, event_json, at) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(env.eventId, env.threadId, env.orderId, JSON.stringify(missing), eventJson, env.at);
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

  /**
   * Round 84 (S7): `commitPendingEvents` was a test-only writer. The real inbound path stages a
   * missing-evidence event (`stagePendingEvent`) and re-appends it through `recordEvent` once the
   * evidence arrives (`replayAssignmentEvents`), which is covered by intake recovery. The store now
   * only owns staging, listing and removal.
   */

  /** The last `limit` events, read from the end so a long Thread is not parsed whole. */
  readEventsTail(file: string, limit: number): ThreadEnvelope[] {
    return this.readEventsPage(file, limit).events;
  }

  // ---------------------------------------------------------------------------
  // Search index (#34)
  // ---------------------------------------------------------------------------

  /** The searchable text of an event: the question, a Barista reply, or a result report; undefined otherwise. */
  private static searchable(env: ThreadEnvelope, who: (agentId: string) => string): { who: string; text: string } | undefined {
    const ev = env.event;
    if (ev.type === "order.created" || ev.type === "order.replaced") return { who: ev.order.from.address, text: ev.order.body };
    if (ev.type === "order.reported") return { who: who(ev.agentId), text: ev.text };
    const reply = orderReplyView(ev);
    return reply ? { who: who(reply.agentId), text: reply.text } : undefined;
  }

  /**
   * Index one event for `cafe search`. `who` resolves an agent id to its display address. Text shorter
   * than the trigram minimum still goes in (trigram ignores it) — `search()` scans the JSONL for short
   * queries.
   */
  indexEvent(env: ThreadEnvelope, who: (agentId: string) => string): void {
    // Only events with searchable text belong in the index (#67). Heartbeats, acks and closes made
    // up most of the write volume and produced nothing `cafe search` could ever match.
    const hit = Store.searchable(env, who);
    if (!hit?.text) return;
    if (this.upsertIndexRows) {
      this.upsertIndexRows(env, hit);
      return;
    }
    if (this.db.prepare("SELECT 1 FROM search_indexed WHERE event_id = ?").get(env.eventId)) return;
    this.db.prepare("INSERT OR IGNORE INTO search_indexed(event_id, thread_id) VALUES (?, ?)").run(env.eventId, env.threadId);
    this.db.prepare("INSERT INTO search_index(event_id, thread_id, order_id, who, at, text) VALUES (?, ?, ?, ?, ?, ?)").run(env.eventId, env.threadId, env.orderId, hit.who, env.at, hit.text);
  }

  /** Pre-compiled index statements; `indexEvent` runs on the event hot path. */
  private upsertIndexRows?: ReturnType<Store["prepareIndexRows"]>;

  private prepareIndexRows() {
    const seen = this.db.prepare("SELECT 1 FROM search_indexed WHERE event_id = ?");
    const mark = this.db.prepare("INSERT OR IGNORE INTO search_indexed(event_id, thread_id) VALUES (?, ?)");
    const insert = this.db.prepare("INSERT INTO search_index(event_id, thread_id, order_id, who, at, text) VALUES (?, ?, ?, ?, ?, ?)");
    return (env: ThreadEnvelope, hit: { who: string; text: string }) => {
      if (seen.get(env.eventId)) return;
      mark.run(env.eventId, env.threadId);
      insert.run(env.eventId, env.threadId, env.orderId, hit.who, env.at, hit.text);
    };
  }

  /** Whether the FTS index has an entry for this event (a Thread migrated before indexing). */
  isIndexed(eventId: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM search_indexed WHERE event_id = ?").get(eventId);
  }

  /** Number of indexed events, for diagnostics. */
  countIndexed(): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM search_indexed").get() as { n: number }).n;
  }

  /** Drop all index rows for a Thread (prune). */
  unindexThread(threadId: string): void {
    this.db.prepare("DELETE FROM search_index WHERE thread_id = ?").run(threadId);
    this.db.prepare("DELETE FROM search_indexed WHERE thread_id = ?").run(threadId);
  }

  /** Threads requiring search-index work, including the one-time report upgrade scan, oldest first. */
  threadsNeedingIndex(limit: number): ThreadMeta[] {
    // Round 84 (S6): the one-time scan is keyed only by the backfill marker. The previous query also
    // asked "does this thread have any search_indexed row", which re-selected every thread whose
    // events were all non-searchable (heartbeat/ack-only) on every start. Live appends still index
    // themselves, so the marker is enough and startup no longer rescans history.
    const rows = this.db
      .prepare(
        "SELECT meta FROM threads WHERE thread_id NOT IN (SELECT thread_id FROM search_backfilled_threads) ORDER BY created_at ASC LIMIT ?",
      )
      .all(limit) as { meta: string }[];
    return rows.map((r) => threadMeta(r.meta));
  }

  /** Mark a Thread scanned for report events during the bounded search-index upgrade. */
  markSearchBackfilled(threadId: string): void {
    this.db.prepare("INSERT OR IGNORE INTO search_backfilled_threads(thread_id) VALUES (?)").run(threadId);
  }

  /**
   * Substring search over the FTS trigram index. Returns raw hits in recency order (newest first),
   * capped at `limit` Threads. A query shorter than 3 characters (the trigram minimum) yields `short: true`.
   */
  searchIndex(q: string, limit: number, channel?: string): { hits: { eventId: string; threadId: string; orderId: string; who: string; at: number; text: string }[]; short: boolean } {
    if (q.length < 3) return { hits: [], short: true };
    // FTS5 string literals: wrap in double quotes, doubling any embedded quote; the trigram tokenizer
    // then treats the whole thing as a case-insensitive substring.
    const phrase = `"${q.replace(/"/g, '""')}"`;
    let rows: { event_id: string; thread_id: string; order_id: string; who: string; at: string; text: string }[];
    try {
      // The channel predicate is applied BEFORE the limit so a channel with matches is never
      // starved by hits from other channels (v4-11 review).
      rows = (
        channel
          ? this.db
              .prepare(
                "SELECT si.event_id, si.thread_id, si.order_id, si.who, si.at, si.text FROM search_index si JOIN threads t ON t.thread_id = si.thread_id WHERE si.search_index MATCH ? AND t.channel = ? ORDER BY si.at DESC LIMIT ?",
              )
              .all(phrase, channel, Math.max(1, limit) * 20)
          : this.db
              .prepare("SELECT event_id, thread_id, order_id, who, at, text FROM search_index WHERE search_index MATCH ? ORDER BY at DESC LIMIT ?")
              .all(phrase, Math.max(1, limit) * 20)
      ) as typeof rows;
    } catch {
      // A query the tokenizer rejects (unbalanced quote, symbol-only): no hits rather than an error.
      return { hits: [], short: false };
    }
    return { hits: rows.map((r) => ({ eventId: r.event_id, threadId: r.thread_id, orderId: r.order_id, who: r.who, at: Number(r.at), text: r.text })), short: false };
  }

  /** Everything indexed so far, grouped by Thread — used to backfill the index once on first start. */
  indexedThreadIds(): Set<string> {
    const rows = this.db.prepare("SELECT DISTINCT thread_id FROM search_index").all() as { thread_id: string }[];
    return new Set(rows.map((r) => r.thread_id));
  }

  /**
   * A page of events read backwards from the end: the newest `limit` events, or
   * those strictly before `before` (an eventId). The cost is proportional to the
   * bytes scanned, not to the Thread length, and `hasMore` tells the client
   * whether older events remain (#31).
   */
  readEventsPage(file: string, limit: number, before?: string, opts: { heartbeats?: boolean } = {}): { events: ThreadEnvelope[]; hasMore: boolean; hiddenHeartbeats: number } {
    if (limit <= 0) return { events: [], hasMore: false, hiddenHeartbeats: 0 };
    // #153: historical order.heartbeat rows (written before the write path stopped persisting them)
    // crowd out the real question. Opt out with heartbeats:false to skip them, and report how many
    // were skipped so the caller can say "N events, M heartbeats hidden".
    const keep = (env: ThreadEnvelope) => opts.heartbeats !== false || env.event.type !== "order.heartbeat";
    let skipping = !!before;
    const newestFirst: ThreadEnvelope[] = [];
    let hasMore = false;
    let hiddenHeartbeats = 0;
    this.scanBackward(file, (env) => {
      if (skipping) {
        if (env.eventId === before) skipping = false;
        return false;
      }
      if (!keep(env)) {
        hiddenHeartbeats++;
        return false;
      }
      if (newestFirst.length === limit) {
        hasMore = true;
        return true;
      }
      newestFirst.push(env);
      return false;
    });
    return { events: newestFirst.reverse(), hasMore, hiddenHeartbeats };
  }

  /**
   * The two history markers an exact Order result needs, from one reverse pass of one journal
   * snapshot: whether it has a report, and the `at` of its last appended final reply. The two old
   * predicates ran as separate scans that each opened the file at its own length; a merged pass
   * observes one file extent, so parity is stated against the same snapshot.
   */
  readOrderResultMarkers(file: string, orderId: string): OrderResultMarkers {
    let reported = false;
    let finalReplyAt: number | undefined;
    this.scanBackward(file, (env) => {
      if (env.orderId !== orderId) return false;
      if (!reported && env.event.type === "order.reported") reported = true;
      if (finalReplyAt === undefined && orderReplyView(env.event)?.final === true) finalReplyAt = env.at;
      return reported && finalReplyAt !== undefined;
    });
    return { reported, finalReplyAt };
  }

  /** The last appended close view for this Order, including a replacement of that exact Order. */
  readOrderClose(file: string, orderId: string): ThreadEnvelope | undefined {
    let close: ThreadEnvelope | undefined;
    this.scanBackward(file, (env) => {
      close = orderCloseView(env, orderId);
      return close !== undefined;
    });
    return close;
  }

  /**
   * The events of one Order, oldest first, read backwards until its `order.created` (#31: recovery
   * re-arms the latest Order of a Thread without parsing the whole Thread).
   */
  readOrderEvents(file: string, orderId: string): ThreadEnvelope[] {
    // Under the sqlite authority answer from `events` with the same backward-scan + window rule the
    // file path uses, by walking the shared scan (which reverses for sqlite threads).
    if (this.isSqliteThread(file)) return this.readOrderEventsScan(file, orderId);
    const indexed = this.journalIndex?.get(file);
    if (!indexed) return this.readOrderEventsScan(file, orderId);
    const offsets = [...new Set([
      ...(indexed.byOrder.get(orderId) ?? []),
      ...(indexed.replacementOf.get(orderId) ?? []),
    ])].sort((a, b) => a - b);
    const events = this.readEnvelopesAt(file, offsets);
    if (!events || events.length !== offsets.length) return this.readOrderEventsScan(file, orderId);
    const matches = (env: ThreadEnvelope): boolean => {
      if (!env || typeof env !== "object" || typeof env.orderId !== "string" || !env.event || typeof env.event !== "object") return false;
      return env.orderId === orderId || (env.event.type === "order.replaced" && env.event.previousOrderId === orderId);
    };
    // A line that no longer matches the offset's promise is a doubt, not evidence.
    if (!events.every(matches)) return this.readOrderEventsScan(file, orderId);
    // The backward scan stops at the last creation it meets; returning from that creation keeps
    // the same window when a malformed journal somehow has more than one.
    let creation = -1;
    for (let i = 0; i < events.length; i++) {
      const event = events[i]!.event;
      if ((event.type === "order.created" && event.order.orderId === orderId) ||
          (event.type === "order.replaced" && event.order.orderId === orderId)) creation = i;
    }
    return creation >= 0 ? events.slice(creation) : [];
  }

  private readOrderEventsScan(file: string, orderId: string): ThreadEnvelope[] {
    const newestFirst: ThreadEnvelope[] = [];
    let foundCreation = false;
    this.scanBackward(file, (env) => {
      const event = env.event;
      const isCreatedHere = event.type === "order.created" && event.order.orderId === orderId;
      const isReplacementOfOrder = event.type === "order.replaced" && event.previousOrderId === orderId;
      const isReplacementCreation = event.type === "order.replaced" && event.order.orderId === orderId;
      if (env.orderId !== orderId && !isReplacementOfOrder) return false;
      newestFirst.push(env);
      return (foundCreation = isCreatedHere || isReplacementCreation);
    });
    return foundCreation ? newestFirst.reverse() : [];
  }

  /**
   * Events whose `at` is at or after `since`, oldest first, read backwards until the first older one
   * (#31: a backfill touches only the window the Root missed). Events are appended in arrival order, so
   * callers pass a margin for clock skew between Hosts.
   */
  readEventsSince(file: string, since: number): ThreadEnvelope[] {
    const newestFirst: ThreadEnvelope[] = [];
    this.scanBackward(file, (env) => {
      if (env.at < since) return true;
      newestFirst.push(env);
      return false;
    });
    return newestFirst.reverse();
  }

  /**
   * Events strictly after `after` (an eventId), oldest first, read backwards until the cursor (#31: an
   * SSE client resuming from a cursor older than the default page must get every later event).
   * `found: false` when the cursor is not in the file, or more than `max` events follow it — the caller
   * reports a gap rather than silently sending a partial replay.
   */
  readEventsAfter(file: string, after: string, max: number): { events: ThreadEnvelope[]; found: boolean } {
    const newestFirst: ThreadEnvelope[] = [];
    let found = false;
    this.scanBackward(file, (env) => {
      if (env.eventId === after) return (found = true);
      if (newestFirst.length === max) return true;
      newestFirst.push(env);
      return false;
    });
    return found ? { events: newestFirst.reverse(), found } : { events: [], found };
  }

  /** The latest matching events, in chronological order. Only matches count toward the limit. */
  readMatchingEvents(file: string, limit: number, matches: (env: ThreadEnvelope) => boolean): ThreadEnvelope[] {
    if (limit <= 0) return [];
    const events: ThreadEnvelope[] = [];
    this.scanBackward(file, (env) => {
      if (matches(env)) events.push(env);
      return events.length >= limit;
    });
    return events.reverse();
  }

  /** Exact event ID in append order. The cache locates the row but only the journal supplies it. */
  findEventById(file: string, eventId: string): ThreadEnvelope | undefined {
    // A sqlite thread answers by primary-key lookup, not a file scan.
    const threadId = this.fileThreadId(file);
    if (threadId && this.authorityOf(threadId) === "sqlite") {
      const row = this.db.prepare("SELECT json FROM events WHERE event_id = ? AND thread_id = ?").get(eventId, threadId) as { json: string } | undefined;
      return row ? (JSON.parse(row.json) as ThreadEnvelope) : undefined;
    }
    const entry = this.journalIndex?.get(file);
    if (entry?.eventIdsReliable) {
      const offset = entry.byEventId.get(eventId);
      if (offset === undefined) {
        // A negative result also needs a current snapshot: appends can land after get()'s stat.
        try {
          if (fileSignature(statSync(file)) === entry.signature) return undefined;
        } catch { /* let the compatibility scan handle the filesystem result */ }
      } else if (offset >= 0) {
        const found = this.readEnvelopesAt(file, [offset], entry.signature)?.[0];
        if (found?.eventId === eventId) return found;
      }
    }
    return this.findLastEvent(file, ({ eventId: id }) => id === eventId);
  }

  /** The newest event matching `match`, read from the end; stops at the first hit (#31). */
  findLastEvent(file: string, match: (env: ThreadEnvelope) => boolean): ThreadEnvelope | undefined {
    let hit: ThreadEnvelope | undefined;
    this.scanBackward(file, (env) => {
      if (!match(env)) return false;
      hit = env;
      return true;
    });
    return hit;
  }

  /**
   * Visit a Thread's events newest first, reading 64 KiB chunks from the end; `visit` returns true to
   * stop. Unparseable lines are skipped.
   */
  private scanBackward(file: string, visit: (env: ThreadEnvelope) => boolean): void {
    // Round 84: every predicate-based read is built on this walk. Under the sqlite authority the same
    // walk runs over the `events` rows in reverse, so each caller's predicate is unchanged while the
    // source becomes an index scan instead of a file scan.
    if (this.isSqliteThread(file)) {
      const rows = this.db.prepare("SELECT json FROM events WHERE thread_id = ? ORDER BY seq DESC").all(this.threadIdOfFile(file)!) as { json: string }[];
      this.authorityScans++;
      for (const row of rows) {
        let env: ThreadEnvelope;
        try { env = JSON.parse(row.json) as ThreadEnvelope; } catch { continue; }
        if (visit(env)) return;
      }
      return;
    }
    if (!existsSync(file)) return;
    const fd = openSync(file, "r");
    try {
      const size = fstatSync(fd).size;
      const chunk = 64 * 1024;
      let pos = size;
      // The first line of a backwards chunk can be cut in half; carry its bytes into the next (earlier)
      // read. Lines are split on the 0x0A byte and decoded whole: a chunk boundary can fall inside a
      // multi-byte UTF-8 character, and decoding a chunk before joining would turn it into U+FFFD (#90).
      // 0x0A never occurs inside a multi-byte sequence, so splitting the raw bytes is safe.
      let carry: Buffer = Buffer.alloc(0);
      const take = (line: Buffer): boolean => {
        if (!line.length) return false;
        const env = parseEnvelope(line);
        if (!env) return false;
        return visit(env);
      };
      while (pos > 0) {
        const len = Math.min(chunk, pos);
        pos -= len;
        const b = Buffer.allocUnsafe(len);
        readSync(fd, b, 0, len, pos);
        const buf = carry.length ? Buffer.concat([b, carry]) : b;
        // Walk the lines newest first; `end` is the exclusive end of the current line.
        let end = buf.length;
        for (let nl = buf.lastIndexOf(0x0a, end - 1); nl >= 0; nl = buf.lastIndexOf(0x0a, end - 1)) {
          if (take(buf.subarray(nl + 1, end))) return;
          end = nl;
          if (end === 0) break;
        }
        // Whatever precedes the first newline is incomplete when there are bytes before this chunk.
        carry = buf.subarray(0, end);
        if (pos === 0 && take(carry)) return;
      }
    } finally {
      closeSync(fd);
    }
  }



  /** Published clarifications whose metadata has not yet recorded an answer. */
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
    this.db
      .prepare("INSERT INTO threads(thread_id, created_at, status, channel, last_activity, content_activity, parent_thread_id, parent_order_id, meta) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(thread_id) DO UPDATE SET status=excluded.status, channel=excluded.channel, last_activity=excluded.last_activity, content_activity=excluded.content_activity, parent_thread_id=excluded.parent_thread_id, parent_order_id=excluded.parent_order_id, meta=excluded.meta")
      .run(meta.threadId, meta.createdAt, meta.status, meta.channel ?? "default", meta.lastActivityAt ?? meta.createdAt, meta.contentActivityAt ?? meta.lastActivityAt ?? meta.createdAt, meta.parentThreadId ?? null, meta.parentOrderId ?? null, json);
    // #255: refresh the participant index alongside the row. A caller may already hold a
    // transaction (saveFollowupProjection), so this is one statement, never a nested BEGIN.
    this.writeParticipants(meta.threadId, threadParticipants(meta));
    return Buffer.byteLength(json);
  }

  /** Replace one Thread's participant set in a single statement (safe inside an open transaction). */
  private writeParticipants(threadId: string, ids: readonly string[]): void {
    this.db.prepare("DELETE FROM thread_participants WHERE thread_id = ?").run(threadId);
    const insert = this.db.prepare("INSERT OR IGNORE INTO thread_participants(thread_id, agent_id) VALUES (?, ?)");
    for (const id of ids) insert.run(threadId, id);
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
    for (let start = 0; start < threadIds.length; start += 32) {
      const ids = threadIds.slice(start, start + 32);
      const rows = this.db.prepare(`SELECT thread_id, meta FROM threads WHERE thread_id IN (${ids.map(() => "?").join(",")})`)
        .all(...ids) as { thread_id: string; meta: string }[];
      for (const row of rows) result.set(row.thread_id, threadMeta(row.meta).orderId);
    }
    return result;
  }

  /** Cheap count for /api/health; never loads the metadata payloads. */
  countThreads(): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM threads").get() as { n: number }).n;
  }

  /** All Threads in stable pages for the bounded journal projection worker. */
  threadsForFollowupProjection(after: { createdAt: number; threadId: string } | undefined, limit: number): ThreadMeta[] {
    const n = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 1000) : 100;
    const rows = (after
      ? this.db.prepare("SELECT meta FROM threads WHERE (created_at > ? OR (created_at = ? AND thread_id > ?)) ORDER BY created_at, thread_id LIMIT ?").all(after.createdAt, after.createdAt, after.threadId, n)
      : this.db.prepare("SELECT meta FROM threads ORDER BY created_at, thread_id LIMIT ?").all(n)) as { meta: string }[];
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
    const rows = this.db.prepare("SELECT COALESCE(channel, 'default') AS channel, COUNT(*) AS n, MAX(COALESCE(last_activity, created_at)) AS at, MAX(COALESCE(content_activity, last_activity, created_at)) AS content FROM threads GROUP BY COALESCE(channel, 'default')").all() as {
      channel: string;
      n: number;
      at: number;
      content: number;
    }[];
    // #119/#261: `contentActivityAt` ignores lease events, so a heartbeat is not "the channel was used".
    return rows.map((r) => ({ channel: r.channel, threads: r.n, lastActivityAt: r.at, contentActivityAt: r.content }));
  }

  /** Terminal outcome counts per channel, so a health view can show a failure rate (#190). */
  channelOutcomes(): Map<string, { done: number; failed: number; cancelled: number; open: number }> {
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
    // Round 84: the SQLite event authority dies with its Thread, in the same transaction.
    const delEvents = this.db.prepare("DELETE FROM events WHERE thread_id = ?");
    // One transaction for the row deletes (#34); the files go afterwards, outside the transaction.
    this.db.exec("BEGIN");
    try {
      for (const m of metas) {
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
        delEvents.run(m.threadId);
        // Never touch files outside this home's sessions/ directory, whatever the metadata says.
        const sessions = resolve(this.home, "sessions") + sep;
        if (resolve(m.file).startsWith(sessions) && existsSync(m.file)) {
          bytes += statSync(m.file).size;
          rmSync(m.file, { force: true });
          dirs.add(dirname(m.file));
        }
      }
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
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
  saveRegistry(version: number, records: AgentRecord[], opts: { full?: boolean } = {}): void {
    const existing = new Map<string, string>();
    for (const row of this.db.prepare("SELECT agent_id, record FROM registry").all() as { agent_id: string; record: string }[]) existing.set(row.agent_id, row.record);
    const keep = new Set(records.map((r) => r.agentId));
    const changed: Array<{ agentId: string; json: string }> = [];
    for (const r of records) {
      const json = JSON.stringify(r);
      if (opts.full || existing.get(r.agentId) !== json) changed.push({ agentId: r.agentId, json });
    }
    const removed = [...existing.keys()].filter((id) => !keep.has(id));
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

  /** Derived journal-index counters, for health/tests; undefined when the index is disabled. */
  journalIndexStats(): JournalIndexStats | undefined {
    return this.journalIndex?.stats();
  }

  /**
   * #319 route B: the named fact queries the daemon asks of a journal. The projection answers when
   * its byte cursor still describes the file, and falls back to the scan otherwise; both run the
   * same behaviour table in `tests/order-facts.test.ts`.
   */
  get orderFacts(): OrderFacts {
    return (this.facts ??= new ProjectionOrderFacts(this));
  }
  private facts: OrderFacts | undefined;

  // ---------------------------------------------------------------------------
  // Round 83 (#319 route B): the derived order-facts projection.
  //
  // Written after a successful journal append, in the same synchronous call, and only for appends
  // that went through this method. It is disposable: `rebuildOrderProjection` regenerates it from
  // journal bytes, and any signature mismatch drops it and falls back to the scan. It is never
  // authorization evidence (spec §2).
  // ---------------------------------------------------------------------------

  /** Fold one just-appended event into the projection. Best-effort: a failure marks the Thread stale. */
  private projectEvent(file: string, env: ThreadEnvelope, size: number, offset: number): void {
    try {
      const threadId = env.threadId;
      this.db.exec("BEGIN IMMEDIATE");
      try {
        // The projection describes every byte only when the file held nothing before this append, or
        // when it was already complete and its signature still matched the bytes we just extended.
        // The projection describes every byte only when it already did and the bytes it described are
        // still the bytes on disk, or when this append started the file. `priorSize === offset` is the
        // proof that no one else wrote in between: our cursor is where this line begins.
        const prior = this.threadJournalRow(env.threadId);
        const completeAfterAppend = prior ? (prior.complete && prior.appendedBytes === offset) : offset === 0;
        this.db.prepare("INSERT INTO event_offsets(event_id, file, offset) VALUES (?, ?, ?) ON CONFLICT(event_id) DO UPDATE SET file=excluded.file, offset=excluded.offset").run(env.eventId, file, offset);
        foldOrderFacts(env, {
          offsetOf: () => offset,
          facts: (orderId) => this.readOrderFact(orderId),
          delivery: (orderId, agentId, host) => this.readOrderDelivery(orderId, agentId, host),
          putFacts: (row) => this.writeOrderFact(row),
          putDelivery: (row) => this.writeOrderDelivery(row),
          putSubthreadClosed: (childThreadId, parentThreadId, eventId, at) => {
            this.db.prepare("INSERT INTO subthread_closed(child_thread_id, parent_thread_id, event_id, at, offset) VALUES (?, ?, ?, ?, ?) ON CONFLICT(child_thread_id) DO UPDATE SET parent_thread_id=excluded.parent_thread_id, event_id=excluded.event_id, at=excluded.at, offset=excluded.offset")
              .run(childThreadId, parentThreadId, eventId, at, this.eventOffset(eventId) ?? null);
          },
        });
        for (const assignment of assignmentsOf(env)) this.recordAssignment(env, assignment);
        let signature = "";
        try { signature = fileSignature(statSync(file)); } catch { signature = ""; }
        this.db.prepare("INSERT INTO thread_journal(thread_id, file, signature, appended_bytes, updated_at, complete) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(thread_id) DO UPDATE SET file=excluded.file, signature=excluded.signature, appended_bytes=excluded.appended_bytes, updated_at=excluded.updated_at, complete=excluded.complete")
          .run(threadId, file, signature, size, Date.now(), completeAfterAppend ? 1 : 0);
        this.db.exec("COMMIT");
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
    } catch {
      // The journal is the authority; a projection failure must not fail the append. Drop the
      // Thread's rows so the next read rebuilds from bytes instead of trusting a half-fold.
      try { this.debugDeleteProjectionRows(env.threadId); } catch { /* leave it to the scan */ }
    }
  }

  /** The assignments this envelope claims, by the same rule the append conflict check uses. */
  private recordAssignment(env: ThreadEnvelope, assignment: OrderAssignment | OrderAssignmentReference): void {
    const row = this.db.prepare("SELECT order_id, thread_id, body_hash FROM order_assignments WHERE assignment_id = ?").get(assignment.assignmentId) as { order_id: string; thread_id: string; body_hash: string } | undefined;
    const bodyHash = (assignment as { bodyHash?: string }).bodyHash ?? "";
    if (!row) {
      this.db.prepare("INSERT INTO order_assignments(assignment_id, order_id, thread_id, body_hash, event_id, ambiguous) VALUES (?, ?, ?, ?, ?, 0)")
        .run(assignment.assignmentId, env.orderId, env.threadId, bodyHash, env.eventId);
      return;
    }
    if (row.order_id !== env.orderId || row.thread_id !== env.threadId || row.body_hash !== bodyHash) {
      this.db.prepare("UPDATE order_assignments SET ambiguous = 1 WHERE assignment_id = ?").run(assignment.assignmentId);
    }
  }

  /**
   * Whether appending this assignment would create a conflict. The index is asked first and its
   * answer is authoritative when it has a row (the row was written under the same append path). With
   * no row it proves nothing — the journal may hold an assignment from before the projection existed,
   * or from another writer — so the scan decides. Ambiguity means the journal itself already holds two
   * claims for this id, and the scan reproduces the original throw.
   */
  private indexedAssignmentConflict(file: string, env: ThreadEnvelope, assignment: OrderAssignment | OrderAssignmentReference): boolean {
    const bodyHash = (assignment as { bodyHash?: string }).bodyHash ?? "";
    let row: { order_id: string; thread_id: string; body_hash: string; ambiguous: number } | undefined;
    try {
      row = this.db.prepare("SELECT order_id, thread_id, body_hash, ambiguous FROM order_assignments WHERE assignment_id = ?").get(assignment.assignmentId) as typeof row;
    } catch {
      row = undefined;
    }
    if (row) {
      if (row.ambiguous === 1) {
        // Confirm against the journal so the error (conflict vs ambiguity) is the one the scan threw.
        this.getOrderAssignmentScan(file, env.orderId, assignment.assignmentId);
      }
      if (row.ambiguous === 1 || row.order_id !== env.orderId || row.thread_id !== env.threadId || row.body_hash !== bodyHash) return true;
      return false;
    }
    // No indexed row. That is only evidence of absence when the projection covers every byte of the
    // file and still matches it; otherwise the journal decides.
    if (this.projectionCoversFile(env.threadId, file)) return false;
    const existing = this.getOrderAssignment(file, env.orderId, assignment.assignmentId);
    return !!existing && !isDeepStrictEqual(existing.assignment, assignment);
  }

  private readOrderFact(orderId: string): OrderFactRow | undefined {
    const r = this.db.prepare("SELECT * FROM order_facts WHERE order_id = ?").get(orderId) as Record<string, unknown> | undefined;
    return r ? {
      orderId: r.order_id as string, threadId: r.thread_id as string,
      ...(r.host != null ? { host: r.host as string } : {}),
      ...(r.creation_event_id != null ? { creationEventId: r.creation_event_id as string, creationAt: r.creation_at as number, ...(r.creation_offset != null ? { creationOffset: r.creation_offset as number } : {}) } : {}),
      ...(r.final_reply_event_id != null ? { finalReplyEventId: r.final_reply_event_id as string, finalReplyAt: r.final_reply_at as number, ...(r.final_reply_offset != null ? { finalReplyOffset: r.final_reply_offset as number } : {}) } : {}),
      hasReport: r.has_report === 1,
      ...(r.close_event_id != null ? { closeEventId: r.close_event_id as string, closeStatus: r.close_status as string, closeAt: r.close_at as number, ...(r.close_offset != null ? { closeOffset: r.close_offset as number } : {}) } : {}),
      ...(r.replaced_by_event_id != null ? { replacedByEventId: r.replaced_by_event_id as string, replacedByOrderId: r.replaced_by_order_id as string, ...(r.replaced_by_offset != null ? { replacedByOffset: r.replaced_by_offset as number } : {}) } : {}),
    } : undefined;
  }

  private writeOrderFact(row: OrderFactRow): void {
    this.db.prepare("INSERT INTO order_facts(order_id, thread_id, host, creation_event_id, creation_at, creation_offset, final_reply_event_id, final_reply_at, final_reply_offset, has_report, close_event_id, close_status, close_at, close_offset, replaced_by_event_id, replaced_by_order_id, replaced_by_offset) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(order_id) DO UPDATE SET thread_id=excluded.thread_id, host=excluded.host, creation_event_id=excluded.creation_event_id, creation_at=excluded.creation_at, creation_offset=excluded.creation_offset, final_reply_event_id=excluded.final_reply_event_id, final_reply_at=excluded.final_reply_at, final_reply_offset=excluded.final_reply_offset, has_report=excluded.has_report, close_event_id=excluded.close_event_id, close_status=excluded.close_status, close_at=excluded.close_at, close_offset=excluded.close_offset, replaced_by_event_id=excluded.replaced_by_event_id, replaced_by_order_id=excluded.replaced_by_order_id, replaced_by_offset=excluded.replaced_by_offset")
      .run(row.orderId, row.threadId, row.host ?? null, row.creationEventId ?? null, row.creationAt ?? null, row.creationOffset ?? null,
        row.finalReplyEventId ?? null, row.finalReplyAt ?? null, row.finalReplyOffset ?? null, row.hasReport ? 1 : 0,
        row.closeEventId ?? null, row.closeStatus ?? null, row.closeAt ?? null, row.closeOffset ?? null,
        row.replacedByEventId ?? null, row.replacedByOrderId ?? null, row.replacedByOffset ?? null);
  }

  private readOrderDelivery(orderId: string, agentId: string, host: string): OrderDeliveryRow | undefined {
    const r = this.db.prepare("SELECT * FROM order_deliveries WHERE order_id = ? AND agent_id = ? AND host = ?").get(orderId, agentId, host) as Record<string, unknown> | undefined;
    return r ? {
      orderId: r.order_id as string, agentId: r.agent_id as string, host: r.host as string,
      ...(r.delivered_event_id != null ? { deliveredEventId: r.delivered_event_id as string, deliveredAt: r.delivered_at as number, ...(r.delivered_offset != null ? { deliveredOffset: r.delivered_offset as number } : {}) } : {}),
      protectedIdentity: r.protected === 1,
      ...(r.last_reply_event_id != null ? { lastReplyEventId: r.last_reply_event_id as string, lastReplyAt: r.last_reply_at as number, ...(r.last_reply_offset != null ? { lastReplyOffset: r.last_reply_offset as number } : {}) } : {}),
    } : undefined;
  }

  private writeOrderDelivery(row: OrderDeliveryRow): void {
    this.db.prepare("INSERT INTO order_deliveries(order_id, agent_id, host, delivered_event_id, delivered_at, delivered_offset, protected, last_reply_event_id, last_reply_at, last_reply_offset) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(order_id, agent_id, host) DO UPDATE SET delivered_event_id=excluded.delivered_event_id, delivered_at=excluded.delivered_at, delivered_offset=excluded.delivered_offset, protected=excluded.protected, last_reply_event_id=excluded.last_reply_event_id, last_reply_at=excluded.last_reply_at, last_reply_offset=excluded.last_reply_offset")
      .run(row.orderId, row.agentId, row.host, row.deliveredEventId ?? null, row.deliveredAt ?? null, row.deliveredOffset ?? null,
        row.protectedIdentity ? 1 : 0, row.lastReplyEventId ?? null, row.lastReplyAt ?? null, row.lastReplyOffset ?? null);
  }

  /** Drop every projection row for one Thread (prune, or a suspected stale fold). */
  debugDeleteProjectionRows(threadId: string): void {
    try {
      this.db.prepare("DELETE FROM order_deliveries WHERE order_id IN (SELECT order_id FROM order_facts WHERE thread_id = ?)").run(threadId);
      this.db.prepare("DELETE FROM order_facts WHERE thread_id = ?").run(threadId);
      this.db.prepare("DELETE FROM thread_journal WHERE thread_id = ?").run(threadId);
      this.db.prepare("DELETE FROM subthread_closed WHERE parent_thread_id = ?").run(threadId);
    } catch {
      // A missing projection table means there is nothing to drop (fault injection, or a Store whose
      // schema could not be created). The scan remains the answer.
    }
  }

  /** Regenerate one Thread's projection from its journal bytes. Idempotent; no-op for a missing file. */
  rebuildOrderProjection(file: string, threadId: string): void {
    this.debugDeleteProjectionRows(threadId);
    if (!existsSync(file)) return;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const remember = this.db.prepare("INSERT INTO event_offsets(event_id, file, offset) VALUES (?, ?, ?) ON CONFLICT(event_id) DO UPDATE SET file=excluded.file, offset=excluded.offset");
      let offset = 0;
      for (const env of this.readEvents(file)) {
        remember.run(env.eventId, file, offset);
        for (const assignment of assignmentsOf(env)) this.recordAssignment(env, assignment);
        foldOrderFacts(env, {
          offsetOf: (eventId) => this.eventOffset(eventId, file),
          facts: (orderId) => this.readOrderFact(orderId),
          delivery: (orderId, agentId, host) => this.readOrderDelivery(orderId, agentId, host),
          putFacts: (row) => this.writeOrderFact(row),
          putDelivery: (row) => this.writeOrderDelivery(row),
          putSubthreadClosed: (childThreadId, parentThreadId, eventId, at) => {
            this.db.prepare("INSERT INTO subthread_closed(child_thread_id, parent_thread_id, event_id, at, offset) VALUES (?, ?, ?, ?, ?) ON CONFLICT(child_thread_id) DO UPDATE SET parent_thread_id=excluded.parent_thread_id, event_id=excluded.event_id, at=excluded.at, offset=excluded.offset")
              .run(childThreadId, parentThreadId, eventId, at, this.eventOffset(eventId) ?? null);
          },
        });
        offset += Buffer.byteLength(JSON.stringify(env) + "\n");
      }
      const signature = fileSignature(statSync(file));
      this.db.prepare("INSERT INTO thread_journal(thread_id, file, signature, appended_bytes, updated_at, complete) VALUES (?, ?, ?, ?, ?, 1) ON CONFLICT(thread_id) DO UPDATE SET file=excluded.file, signature=excluded.signature, appended_bytes=excluded.appended_bytes, updated_at=excluded.updated_at, complete=1")
        .run(threadId, file, signature, statSync(file).size, Date.now());
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** The projection row for one Order, or undefined (also the public read for `ProjectionOrderFacts`). */
  orderFactRow(orderId: string): OrderFactRow | undefined {
    return this.readOrderFact(orderId);
  }

  /** The projection row for one (Order, agent, host), or undefined. */
  orderDeliveryRow(orderId: string, agentId: string, host: string): OrderDeliveryRow | undefined {
    return this.readOrderDelivery(orderId, agentId, host);
  }

  /** Whether a child Thread is recorded as closed into its parent. */
  subthreadClosedRow(childThreadId: string): { parentThreadId: string; eventId: string; at: number; offset?: number } | undefined {
    try {
      const r = this.db.prepare("SELECT parent_thread_id, event_id, at, offset FROM subthread_closed WHERE child_thread_id = ?").get(childThreadId) as { parent_thread_id: string; event_id: string; at: number; offset: number | null } | undefined;
      return r ? { parentThreadId: r.parent_thread_id, eventId: r.event_id, at: r.at, ...(r.offset != null ? { offset: r.offset } : {}) } : undefined;
    } catch {
      return undefined;
    }
  }

  /** Byte offset of an event in a journal, from the derived offsets table. */
  eventOffset(eventId: string, file?: string): number | undefined {
    try {
      const r = this.db.prepare("SELECT offset, file FROM event_offsets WHERE event_id = ?").get(eventId) as { offset: number; file: string } | undefined;
      return r && (file === undefined || r.file === file) ? r.offset : undefined;
    } catch {
      return undefined;
    }
  }

  /** Read the envelopes at known byte offsets, verifying each is a line start. Undefined on doubt. */
  readAtOffsets(file: string, offsets: number[]): ThreadEnvelope[] | undefined {
    return this.readEnvelopesAt(file, offsets);
  }

  /** The journal byte cursor for a Thread, plus whether it still describes the file on disk. */
  threadJournalRow(threadId: string): { file: string; signature: string; appendedBytes: number; complete: boolean } | undefined {
    try {
      const r = this.db.prepare("SELECT file, signature, appended_bytes, complete FROM thread_journal WHERE thread_id = ?").get(threadId) as { file: string; signature: string; appended_bytes: number; complete: number } | undefined;
      return r ? { file: r.file, signature: r.signature, appendedBytes: r.appended_bytes, complete: r.complete === 1 } : undefined;
    } catch {
      return undefined;
    }
  }

  /** The projection is complete for this Thread and its signature still describes the file. */
  private projectionCoversFile(threadId: string, file: string): boolean {
    const row = this.threadJournalRow(threadId);
    if (!row || !row.complete || row.file !== file) return false;
    try {
      return fileSignature(statSync(file)) === row.signature;
    } catch {
      return false;
    }
  }

  /** Whether every byte of this Thread's journal is already folded into the projection. */
  private threadJournalComplete(threadId: string): boolean {
    try {
      const r = this.db.prepare("SELECT complete FROM thread_journal WHERE thread_id = ?").get(threadId) as { complete: number } | undefined;
      return r?.complete === 1;
    } catch {
      return false;
    }
  }

  /** Test and health surface: the raw projection row, or undefined. */
  debugOrderFacts(orderId: string): OrderFactRow | undefined {
    return this.readOrderFact(orderId);
  }

  debugOrderDelivery(orderId: string, agentId: string, host: string): OrderDeliveryRow | undefined {
    return this.readOrderDelivery(orderId, agentId, host);
  }

  /** Test surface: the byte cursor plus whether the projection still matches the file on disk. */
  debugThreadJournal(threadId: string): { file: string; signature: string; appendedBytes: number; stale: boolean } | undefined {
    let r: { file: string; signature: string; appended_bytes: number } | undefined;
    try {
      r = this.db.prepare("SELECT file, signature, appended_bytes FROM thread_journal WHERE thread_id = ?").get(threadId) as typeof r;
    } catch {
      // A projection table that cannot be read is a stale projection, not an error to the caller.
      return undefined;
    }
    if (!r) return undefined;
    let stale = true;
    try { stale = fileSignature(statSync(r.file)) !== r.signature; } catch { stale = true; }
    return { file: r.file, signature: r.signature, appendedBytes: r.appended_bytes, stale };
  }

  /** Test surface: forget the projection for one Thread without touching the journal. */
  debugClearProjection(threadId: string): void {
    this.debugDeleteProjectionRows(threadId);
  }

  /** Test surface: simulate a projection that cannot be written, to prove append stays durable. */
  debugDropProjectionTablesForTest(): void {
    for (const t of ["order_facts", "order_deliveries", "thread_journal", "subthread_closed"]) this.db.exec(`DROP TABLE IF EXISTS ${t}`);
  }

  /** Restore the projection schema after a fault-injection test dropped it. */
  debugRestoreProjectionTablesForTest(): void {
    this.initialize();
  }

  close(): void {
    this.journalIndex?.invalidateAll();
    this.db.close();
  }
}
