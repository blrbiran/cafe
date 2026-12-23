import { randomBytes } from "node:crypto";
import type { SqliteDb } from "./core.ts";
import { stateSchema } from "./daemon-state.ts";
import { InvariantError } from "./errors.ts";
import { THREAD_HISTORY_PREDICATE } from "./log-scan.ts";

/**
 * The one description of `cafe.db`. A new Home gets it in one step. 0.2.0 was the bridge from every
 * older release and left Homes at 14; the daemon finishes such a Home once (`finishBridge`) and calls it
 * 15. Anything older goes through 0.2.0 first. A later change adds a step 15 → 16, never edits this one.
 */
export const SCHEMA_VERSION = 15;
const BRIDGE_VERSION = 14;
/** The JSON state files 0.2.0 moved into the database; it marked each `migrated`, or `corrupt:<why>`. */
const BRIDGE_FILES = ["baristas.json", "baristas.runtime.json", "team-write-scopes.json", "team-sync.json", "team-sync.dropped.json", "team-relocations.json", "teams.json", "team-path-grants.json"];
const THROUGH_BRIDGE = "next: install cafe 0.2.0 (npm install -g @blrbiran/cafe@0.2.0), run cafe daemon start once, then update again; on a machine that follows a hub, end with cafe update follow";

export interface SchemaRun { from: number; to: number; migrated: boolean }

const versionOf = (db: SqliteDb) => (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
const isEmpty = (db: SqliteDb) => db.prepare("SELECT 1 FROM sqlite_master LIMIT 1").get() === undefined;

/**
 * Before anything is written: refuse a database this release cannot use, its content untouched. Says
 * whether `openSchema` will finish what 0.2.0 left. `leased`: the daemon, under its writer lease.
 */
export function assertUsable(db: SqliteDb, leased: boolean): { bridge: boolean } {
  const version = versionOf(db);
  if (version > SCHEMA_VERSION) throw new InvariantError("schema_too_new", `cafe.db has schema version ${version}, newer than this cafe (${SCHEMA_VERSION}); install the same or a newer cafe release`);
  if (version === SCHEMA_VERSION || (version === 0 && isEmpty(db))) return { bridge: false };
  if (version < BRIDGE_VERSION) throw new InvariantError("schema_too_old", `cafe.db is from a release before 0.2.0 (schema version ${version}); nothing was changed\n${THROUGH_BRIDGE}`);
  if (!leased) throw new InvariantError("schema_too_old", "cafe.db still has to be updated by the daemon\nnext: cafe daemon restart");
  const mark = (key: string) => {
    const row = db.prepare("SELECT value FROM kv WHERE key = ?").get(key) as { value: string } | undefined;
    return row && JSON.parse(row.value) as unknown;
  };
  for (const file of BRIDGE_FILES) {
    const state = mark(`stateFile:${file}`);
    if (typeof state === "string" && state.startsWith("corrupt:")) {
      throw new InvariantError("bridge_unfinished", `cafe 0.2.0 could not read ${file} (${state.slice("corrupt:".length).replace(/\s+/g, " ").trim()}), so its content is not in the database; nothing was changed\nnext: correct ${file} in the Cafe Home or move it away, then ${THROUGH_BRIDGE.slice("next: ".length)}`);
    }
    if (state !== "migrated") throw new InvariantError("bridge_unfinished", `cafe 0.2.0 has not finished updating this Home (${file}); nothing was changed\n${THROUGH_BRIDGE}`);
  }
  // The two it writes last: the old conversation files taken in, then their follow-up outcomes corrected.
  if (mark("journalMirror") !== 1 || mark("followupAtClose") !== 1) throw new InvariantError("bridge_unfinished", `cafe 0.2.0 has not finished updating this Home (earlier conversations); nothing was changed\n${THROUGH_BRIDGE}`);
  return { bridge: true };
}

/** Bring a usable database to SCHEMA_VERSION; one already there runs nothing. */
export function openSchema(db: SqliteDb, leased: boolean): SchemaRun {
  const from = versionOf(db);
  if (from === SCHEMA_VERSION) return { from, to: from, migrated: false };
  // The daemon, the CLI and a Connector may open a new database at once: judged again under the write lock.
  db.exec("BEGIN IMMEDIATE");
  try {
    assertUsable(db, leased);
    const found = versionOf(db);
    if (found === 0) createSchema(db);
    else if (found === BRIDGE_VERSION) finishBridge(db);
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    db.exec("COMMIT");
    return { from: found, to: SCHEMA_VERSION, migrated: found === BRIDGE_VERSION };
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

/** Schema 14 → 15: what 0.2.0 converted on every read is stored converted; its marks have no reader left. */
function finishBridge(db: SqliteDb): void {
  const update = db.prepare("UPDATE state_team_sync SET value = ? WHERE rowid = ?");
  for (const { id, value } of db.prepare("SELECT rowid AS id, value FROM state_team_sync").all() as Array<{ id: number; value: string }>) {
    const state = JSON.parse(value) as OldTeamSync;
    if (state.version !== 2) update.run(JSON.stringify(convertTeamSync(state)), id);
  }
  db.exec(`
    DROP TABLE IF EXISTS journal_export;
    DELETE FROM kv WHERE key IN ('journalMirror', 'participantsPruned', 'originAppliedBuilt', 'followupAtClose') OR key LIKE 'stateFile:%';
  `);
}

type OldTeamSync = {
  version?: number;
  stopped?: string[];
  held?: string[];
  spec?: { members: Array<{ name: string; mode?: string }> };
  pendingSpec?: { members: Array<{ name: string; mode?: string }> };
  members?: Record<string, { launchHash: string; wanted?: boolean; restartWanted?: boolean }>;
};

/**
 * v4-32 (#311): an old state says only `wanted`, written by eight different paths. Nothing that is
 * stopped today may start after the update: an unstarted or stopped member becomes `stopped`, a member a
 * safety stop held becomes `held` (a committed sync releases it).
 */
function convertTeamSync(state: OldTeamSync): OldTeamSync {
  const stopped = new Set(state.stopped ?? []);
  const held = new Set(state.held ?? []);
  // An interrupted sync did not opt new members into automatic starts.
  for (const member of [...(state.spec?.members ?? []), ...(state.pendingSpec?.members ?? [])]) {
    if (member.mode === "tui") continue;
    const rec = state.members?.[member.name];
    if (rec?.restartWanted) held.add(member.name);
    else if (!rec || rec.wanted !== true) stopped.add(member.name);
  }
  const members: Record<string, { launchHash: string }> = {};
  for (const [name, rec] of Object.entries(state.members ?? {})) members[name] = { launchHash: rec.launchHash };
  return { ...state, members, ...(stopped.size ? { stopped: [...stopped] } : {}), ...(held.size ? { held: [...held] } : {}) };
}

/**
 * Small tables read by a TEXT or composite key are WITHOUT ROWID: one B-tree instead of the table plus
 * the key's index (Round 96). Not `kv`, `registry` or `owner_delivery_data`: their values can be whole
 * JSON documents, and such a leaf keeps only ~1 KiB of a row.
 */
function createSchema(db: SqliteDb): void {
  db.exec(`
    CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);

    -- Threads. \`meta\` is the record; the columns are what lists filter and sort by.
    CREATE TABLE threads (
      thread_id TEXT PRIMARY KEY,
      created_at INTEGER NOT NULL,
      status TEXT NOT NULL,
      channel TEXT,
      parent_thread_id TEXT,
      parent_order_id TEXT,
      meta TEXT NOT NULL,
      -- Any event moves last_activity (list order); only one an observer can see moves content_activity (#261).
      last_activity INTEGER,
      content_activity INTEGER,
      terminal INTEGER GENERATED ALWAYS AS (CASE WHEN status IN ('done','failed','cancelled') THEN 1 ELSE 0 END) VIRTUAL
    );
    CREATE INDEX threads_created_id ON threads(created_at DESC, thread_id DESC);
    CREATE INDEX threads_channel_created_id ON threads(channel, created_at DESC, thread_id DESC);
    CREATE INDEX threads_channel_activity ON threads(channel, last_activity DESC);
    CREATE INDEX threads_channel_content_activity ON threads(channel, content_activity DESC);
    -- Partial: a top-level Thread, and a status change of an ordinary one, must not write these.
    CREATE INDEX threads_children ON threads(parent_thread_id, created_at DESC) WHERE parent_thread_id IS NOT NULL;
    CREATE INDEX threads_children_order ON threads(parent_thread_id, parent_order_id, created_at DESC) WHERE parent_thread_id IS NOT NULL;
    CREATE INDEX threads_open_created ON threads(created_at, thread_id) WHERE terminal = 0;
    -- One per status: SQLite uses a partial index only when the query's WHERE contains the index's own term.
    CREATE INDEX threads_failed_created ON threads(created_at, thread_id) WHERE status = 'failed';
    CREATE INDEX threads_cancelled_created ON threads(created_at, thread_id) WHERE status = 'cancelled';
    -- #255: which Agents took part in a Thread.
    CREATE TABLE thread_participants (
      thread_id TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      PRIMARY KEY (thread_id, agent_id)
    ) WITHOUT ROWID;
    CREATE INDEX thread_participants_agent ON thread_participants(agent_id, thread_id);
    -- Derived per-channel counters, kept by putThread/deleteThreads (\`prepareChannelStats\` rebuilds them).
    CREATE TABLE channel_stats (
      channel TEXT PRIMARY KEY,
      threads INTEGER NOT NULL DEFAULT 0,
      last_activity INTEGER NOT NULL DEFAULT 0,
      content_activity INTEGER NOT NULL DEFAULT 0,
      done INTEGER NOT NULL DEFAULT 0,
      failed INTEGER NOT NULL DEFAULT 0,
      cancelled INTEGER NOT NULL DEFAULT 0,
      open INTEGER NOT NULL DEFAULT 0
    ) WITHOUT ROWID;

    -- The event authority (Round 84). The columns after json are facts extracted from it, so every "last
    -- event matching this" query is an index seek and no projection has to be folded or rebuilt.
    CREATE TABLE events (
      event_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      order_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      at INTEGER NOT NULL,
      host TEXT NOT NULL,
      event_host_id TEXT,
      json TEXT NOT NULL,
      type TEXT NOT NULL DEFAULT '',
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
      -- 1 only when orderReplyView would call this row a final answer: an auditOnly/awaitingOwner reply is
      -- not one, a final-accepted always is, an override only when final.
      final_answer INTEGER,
      audit_only INTEGER,
      awaiting_owner INTEGER,
      protected INTEGER,
      status TEXT,
      -- The Host that emitted the event (never the one relaying it) and that Host's own counter in the Thread.
      origin_host TEXT,
      origin_seq INTEGER,
      UNIQUE(thread_id, seq)
    );
    CREATE UNIQUE INDEX events_thread_origin_seq ON events(thread_id, origin_host, origin_seq) WHERE origin_host IS NOT NULL AND origin_seq IS NOT NULL;
    CREATE INDEX events_order_type_seq ON events(order_id, type, seq);
    CREATE INDEX events_previous ON events(previous_order_id) WHERE previous_order_id IS NOT NULL;
    -- The later-timed answer wins, ties go to the later append: the indexed order.
    CREATE INDEX events_final_answer ON events(thread_id, order_id, final_answer, at DESC, seq DESC) WHERE final_answer = 1;
    -- The rows a follow-up's prompt history can return; the predicate is written as the query writes it.
    CREATE INDEX events_thread_history ON events(thread_id, seq) WHERE ${THREAD_HISTORY_PREDICATE};
    -- The assignments an event claims (a replacement carries several).
    CREATE TABLE event_assignments (
      event_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      assignment_id TEXT NOT NULL,
      order_id TEXT NOT NULL,
      body_hash TEXT NOT NULL,
      PRIMARY KEY(event_id, assignment_id)
    ) WITHOUT ROWID;
    CREATE INDEX event_assignments_lookup ON event_assignments(thread_id, assignment_id);
    -- One row per assignment id: the append conflict check. ambiguous: two events claim it with different bodies.
    CREATE TABLE order_assignments (
      assignment_id TEXT PRIMARY KEY,
      order_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      body_hash TEXT NOT NULL,
      event_id TEXT NOT NULL,
      ambiguous INTEGER NOT NULL DEFAULT 0
    ) WITHOUT ROWID;
    -- #319 v16 §3.5, v17 §3.A: a deleted Thread's positions per origin, and (origin '') when, why and,
    -- for a person's delete, which Orders existed then.
    CREATE TABLE deleted_threads (
      thread_id TEXT NOT NULL,
      origin_host TEXT NOT NULL,
      max_seq INTEGER NOT NULL,
      deleted_at INTEGER NOT NULL,
      reason TEXT NOT NULL DEFAULT 'retention',
      orders TEXT,
      PRIMARY KEY (thread_id, origin_host)
    ) WITHOUT ROWID;

    -- Log shipping (#319 v16): one row per opening of this Host's log (hi: its highest rowid once closed),
    -- which Hosts take part in a Thread, how far each peer's log was read, and repairs under way.
    CREATE TABLE log_epochs (n INTEGER PRIMARY KEY, run TEXT NOT NULL, hi INTEGER) WITHOUT ROWID;
    CREATE TABLE thread_hosts (
      thread_id TEXT NOT NULL,
      host TEXT NOT NULL,
      since INTEGER NOT NULL,
      PRIMARY KEY (thread_id, host)
    ) WITHOUT ROWID;
    CREATE TABLE log_received (
      peer TEXT NOT NULL,
      log_id TEXT NOT NULL,
      mode TEXT NOT NULL,
      epoch_n INTEGER,
      epoch_run TEXT,
      pos INTEGER NOT NULL,
      prior_cursor TEXT,
      own_origin INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (peer, log_id, mode)
    ) WITHOUT ROWID;
    CREATE TABLE thread_repairs (
      thread_id TEXT NOT NULL,
      peer TEXT NOT NULL,
      mode TEXT NOT NULL,
      started_at INTEGER NOT NULL,
      PRIMARY KEY (thread_id, peer, mode)
    ) WITHOUT ROWID;
    -- Authenticated events, and relayed targets, that wait for the rows they name.
    CREATE TABLE pending_events (
      event_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      order_id TEXT NOT NULL,
      missing_authority TEXT NOT NULL,
      event_json TEXT NOT NULL,
      at INTEGER NOT NULL,
      staged_at INTEGER
    );
    CREATE INDEX pending_events_order_at ON pending_events(order_id, at, event_id);
    CREATE INDEX pending_events_missing_id ON pending_events(json_extract(missing_authority, '$.id'));
    CREATE TABLE pending_relays (
      assignment_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      order_id TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      target_host_id TEXT NOT NULL,
      owner_host_id TEXT NOT NULL,
      order_created_event_id TEXT NOT NULL,
      assignment_event_id TEXT NOT NULL,
      deadline_at INTEGER,
      body TEXT,
      history TEXT,
      staged_at INTEGER NOT NULL,
      sender_host_id TEXT
    );
    CREATE INDEX pending_relays_thread ON pending_relays(thread_id, order_id);

    -- Full-text search (#34). Contentless: the text is read from \`events\`; search_meta maps a hit to its
    -- event. Trigram: \`cafe search\` matches substrings; under 3 characters it scans instead.
    CREATE VIRTUAL TABLE search_index USING fts5(text, content='', contentless_delete=1, tokenize='trigram');
    CREATE TABLE search_meta (
      rowid INTEGER PRIMARY KEY,
      event_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      order_id TEXT NOT NULL,
      who TEXT NOT NULL,
      at INTEGER NOT NULL
    );
    CREATE INDEX search_meta_thread ON search_meta(thread_id);
    CREATE INDEX search_meta_at ON search_meta(at DESC);
    CREATE TABLE search_indexed (event_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL) WITHOUT ROWID;
    CREATE TABLE search_backfilled_threads (thread_id TEXT PRIMARY KEY) WITHOUT ROWID;

    -- Agents: a child's registry snapshot, per-Agent outcomes (routing hints), external sessions.
    CREATE TABLE registry (agent_id TEXT PRIMARY KEY, record TEXT NOT NULL);
    CREATE TABLE agent_events (
      agent_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      at INTEGER NOT NULL,
      thread_id TEXT NOT NULL,
      identity TEXT,
      tokens TEXT,
      result_id TEXT
    );
    CREATE INDEX agent_events_at ON agent_events(at);
    CREATE UNIQUE INDEX agent_events_result ON agent_events(result_id) WHERE result_id IS NOT NULL;
    CREATE INDEX agent_events_identity ON agent_events(identity, kind, at DESC);
    CREATE TABLE agent_sessions (
      kind TEXT NOT NULL,
      cwd TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (kind, cwd, thread_id)
    ) WITHOUT ROWID;
    CREATE TABLE artifacts (
      id TEXT PRIMARY KEY,
      thread_id TEXT,
      host TEXT NOT NULL,
      name TEXT NOT NULL,
      mime TEXT NOT NULL,
      size INTEGER NOT NULL,
      sha256 TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX artifacts_thread ON artifacts(thread_id);

    -- Hosts, invitations, credentials.
    CREATE TABLE host_identities (
      host_id TEXT PRIMARY KEY,
      host TEXT NOT NULL UNIQUE,
      key_fingerprint TEXT NOT NULL UNIQUE,
      state TEXT NOT NULL,
      revision INTEGER,
      record_json TEXT NOT NULL
    );
    CREATE TABLE invite_redemptions (
      invite_digest TEXT PRIMARY KEY,
      request_id TEXT NOT NULL,
      public_key_fingerprint TEXT NOT NULL,
      sans_hash TEXT NOT NULL,
      host_id TEXT NOT NULL,
      state TEXT NOT NULL,
      record_json TEXT NOT NULL
    );
    CREATE TABLE host_invites (
      invite_digest TEXT PRIMARY KEY,
      host_id TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      state TEXT NOT NULL,
      record_json TEXT NOT NULL
    );
    CREATE TABLE caller_principals (
      kind TEXT NOT NULL,
      credential_digest TEXT NOT NULL,
      principal_id TEXT NOT NULL,
      PRIMARY KEY(kind, credential_digest),
      UNIQUE(kind, principal_id)
    );

    -- Delivery: the owner's private records and the recipient's inbox.
    CREATE TABLE owner_delivery_data (
      kind TEXT NOT NULL,
      id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      value TEXT NOT NULL,
      PRIMARY KEY(kind, id)
    );
    CREATE INDEX owner_delivery_data_thread ON owner_delivery_data(thread_id);
    CREATE TABLE recipient_assignments (
      assignment_id TEXT PRIMARY KEY,
      order_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      target_agent_id TEXT NOT NULL,
      target_host_id TEXT NOT NULL,
      record_json TEXT NOT NULL,
      received_at INTEGER NOT NULL,
      expires_at INTEGER
    );
    CREATE INDEX recipient_assignments_received ON recipient_assignments(received_at, assignment_id);
    CREATE INDEX recipient_assignments_expiry ON recipient_assignments(expires_at, assignment_id);
    CREATE TABLE recipient_assignment_receipts (
      assignment_id TEXT PRIMARY KEY REFERENCES recipient_assignments(assignment_id),
      agent_id TEXT NOT NULL,
      accepted_at INTEGER NOT NULL,
      record_json TEXT NOT NULL
    );
  `);
  db.exec(stateSchema());
  // Rows the daemon cannot do without: its log's name, and where the JSONL mirror and the search index
  // start (without them an event committed just before a crash would be skipped by both).
  const seed = db.prepare("INSERT INTO kv(key, value) VALUES (?, ?)");
  seed.run("logId", JSON.stringify(randomBytes(16).toString("hex")));
  seed.run("journalMirrorRowid", "0");
  seed.run("searchRowid", "0");
}
