#!/usr/bin/env node
// #376, offline evidence stage: compare one exact legacy Order on two closed SQLite snapshots.
//
// Diagnostic only. Both files are opened read-only and immutable; nothing is written, no sidecar is
// created, no Host is contacted, and the output carries identifiers, types and positions — never
// Order text, bodies, credentials or payload hashes. A matching payload, host slug, host ID or
// sequence is evidence, not authentication and not authority to apply a repair.
//
//   node scripts/legacy-history-evidence.ts <source.db> <receiver.db> <threadId> <orderId> <peer>
//
// Inputs are closed copies of a current-format Cafe `cafe.db`: regular SQLite files with no `-wal`,
// `-shm` or `-journal` beside them. Arguments are resolved as filesystem paths and opened through an
// internally built `immutable=1` URI, so a path starting with `file:` is never read as a SQLite URI.
import { lstatSync, realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { canonicalJson } from "@cafe/protocol";

export const REPORT_VERSION = 1;
/** Exact-Order rows read per side; a larger exact Order is reported as truncated. */
export const EXACT_ORDER_ROW_LIMIT = 10_000;
export const MISSING_ID_LIMIT = 200;
export const COLLISION_LIMIT = 100;
export const ISSUE_LIMIT = 100;
const TOMBSTONE_LIMIT = 32, LOG_ROW_LIMIT = 32, LOOKUP_CHUNK = 200, MAX_TEXT = 4_096, MAX_PATH = 32_768;
const CREATIONS = new Set(["order.created", "order.replaced"]);
const SIDECARS = ["-wal", "-shm", "-journal"] as const;
const LIMITATIONS = ["evidence_only", "authentication_not_attempted", "identifiers_types_positions_only", "positions_do_not_prove_completeness", "payload_host_and_sequence_do_not_prove_origin", "closed_snapshot_assumed_checkpointed"];

export type EvidenceErrorCode = "invalid_argument" | "snapshot_missing" | "snapshot_not_file" | "snapshot_not_closed" | "snapshot_unreadable" | "snapshot_schema";

export class LegacyHistoryEvidenceError extends Error {
  readonly code: EvidenceErrorCode;
  constructor(code: EvidenceErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "LegacyHistoryEvidenceError";
    this.code = code;
  }
}

export interface CreationRow {
  eventId: string; type: string; position: number | null; host: string;
  eventHostId: string | null; originHost: string | null; originSeq: number | null;
}
export interface CreationComparison {
  classification: "matching" | "synthetic" | "conflicting" | "duplicate_competing" | "no_source" | "no_receiver" | "unparsable";
  source: CreationRow[]; receiver: CreationRow[];
  matchedPair: { sourceEventId: string; receiverEventId: string; id: "same" | "different" } | null;
  payload: "identical" | "different" | "unparsable" | null; type: "same" | "different" | null;
  hostMismatch: boolean | null; eventHostIdMismatch: boolean | null;
}
interface SideConsistency { scanned: number; unparsable: number; issues: Array<{ eventId: string; issue: string }>; listed: number; truncated: boolean }

export interface LegacyHistoryEvidenceReport {
  version: typeof REPORT_VERSION; evidenceOnly: true; authentication: "not_attempted";
  query: { threadId: string; orderId: string; peer: string; sourceFile: string; receiverFile: string };
  snapshots: { source: { file: string; bytes: number }; receiver: { file: string; bytes: number }; sameFile: boolean };
  exactOrder: { limit: number; source: { rows: number; truncated: boolean }; receiver: { rows: number; truncated: boolean } };
  thread: { receiver: "present" | "absent"; receiverTombstones: Array<{ originHost: string; reason: string; mentionsOrder: boolean | null }> };
  creation: CreationComparison;
  missing: { order: "source_position"; count: number; absentCount: number; listed: number; truncated: boolean; ids: Array<{ eventId: string; position: number | null; type: string; representedBy: "absent" | "synthetic_creation" | "id_collision_elsewhere" }> };
  collisions: { count: number; listed: number; truncated: boolean; items: Array<{ eventId: string; kind: "same_id_elsewhere"; source: { threadId: string; orderId: string } | null; receiver: { threadId: string; orderId: string } | null }> };
  consistency: { source: SideConsistency; receiver: SideConsistency };
  receivePosition: { status: "available" | "ambiguous" | "unavailable" | "invalid"; reason: string; value: number | null; sourceLogId: string | null; sourceLogHi: number | null; positionRow: { eventId: string; threadId: string; orderId: string; type: string } | null; rows: Array<{ logId: string; mode: string; pos: number | null; current: boolean; retired: boolean }> };
  blockers: string[]; uncertainty: string[]; limitations: string[];
}

interface Snapshot { request: string; file: string; bytes: number; dev: number; ino: number; db: DatabaseSync; tables: Set<string>; columns: Set<string> }
interface Row {
  position: number | null; eventId: string; threadId: string; orderId: string; columnType: string; host: string;
  eventHostId: string | null; originHost: string | null; originSeq: number | null; parsed: boolean; eventType: string | null;
  orderThreadId: string | null; orderOrderId: string | null; envEventId: string | null; envThreadId: string | null; envOrderId: string | null; body: unknown;
}

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const sorted = (values: Iterable<string>) => [...new Set(values)].sort(cmp);
const errText = (error: unknown) => (error instanceof Error ? error.message : String(error));

function text(name: string, value: unknown, max: number): string {
  if (typeof value !== "string" || !value.length || value.length > max || value.includes("\0")) {
    throw new LegacyHistoryEvidenceError("invalid_argument", `${name} must be a non-empty string of at most ${max} characters`);
  }
  return value;
}
function int(value: unknown): number | null {
  if (typeof value === "bigint") return value >= 0n && value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : null;
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}
const field = (value: unknown, key: string): unknown => value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>)[key] : undefined;
const str = (value: unknown, key: string): string | null => { const v = field(value, key); return typeof v === "string" ? v : null; };
const exists = (path: string): boolean => {
  try { lstatSync(path); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
};

function snapshot(request: string, name: string): Snapshot {
  const resolved = resolve(request);
  let file: string, stat: ReturnType<typeof statSync>;
  try { file = realpathSync(resolved); stat = statSync(file); } catch {
    throw new LegacyHistoryEvidenceError("snapshot_missing", `${name} snapshot does not exist: ${resolved}`);
  }
  if (!stat.isFile()) throw new LegacyHistoryEvidenceError("snapshot_not_file", `${name} snapshot is not a regular file: ${file}`);
  for (const suffix of SIDECARS) {
    for (const path of new Set([file, resolved])) {
      if (exists(`${path}${suffix}`)) throw new LegacyHistoryEvidenceError("snapshot_not_closed", `${name} snapshot has a ${suffix} sidecar: ${path}${suffix}`);
    }
  }
  let db: DatabaseSync | undefined;
  try {
    // The path is validated above; building the URI here (rather than accepting one) stops SQLite
    // URI parameters, and pathToFileURL escapes `?`/`#`.
    db = new DatabaseSync(`${pathToFileURL(file).href}?immutable=1`, { readOnly: true });
    const names = (sql: string) => new Set(db!.prepare(sql).all().map((row) => str(row, "name")).filter((v): v is string => v !== null));
    const tables = names("SELECT name FROM sqlite_master WHERE type = 'table'");
    if (!tables.has("events")) throw new LegacyHistoryEvidenceError("snapshot_schema", `${name} snapshot has no events table`);
    const columns = names("PRAGMA table_info(events)");
    for (const required of ["event_id", "thread_id", "order_id", "json"]) {
      if (!columns.has(required)) throw new LegacyHistoryEvidenceError("snapshot_schema", `${name} events table has no ${required} column`);
    }
    return { request, file, bytes: stat.size, dev: stat.dev, ino: stat.ino, db, tables, columns };
  } catch (error) {
    if (db) { try { db.close(); } catch { /* keep the original failure */ } }
    if (error instanceof LegacyHistoryEvidenceError) throw error;
    throw new LegacyHistoryEvidenceError("snapshot_unreadable", `cannot read ${name} snapshot: ${errText(error)}`, { cause: error });
  }
}

function selectList(columns: Set<string>): string {
  const pick = (name: string, fallback: string) => (columns.has(name) ? name : fallback);
  return `rowid AS position, event_id AS eventId, thread_id AS threadId, order_id AS orderId, ${pick("type", "''")} AS columnType,
    ${pick("host", "''")} AS host, ${pick("event_host_id", "NULL")} AS eventHostId, ${pick("origin_host", "NULL")} AS originHost,
    ${pick("origin_seq", "NULL")} AS originSeq, json AS json`;
}

function parseRow(raw: unknown): Row {
  const json = str(raw, "json");
  if (str(raw, "eventId") === null || str(raw, "threadId") === null || str(raw, "orderId") === null || json === null) {
    throw new LegacyHistoryEvidenceError("snapshot_schema", "an events row has a non-text identity column");
  }
  let body: unknown, parsed = false;
  try { body = JSON.parse(json) as unknown; parsed = field(body, "event") !== null && typeof field(body, "event") === "object" && !Array.isArray(field(body, "event")); }
  catch { parsed = false; }
  const event = parsed ? field(body, "event") : undefined;
  const order = field(event, "order");
  return {
    position: int(field(raw, "position")), eventId: str(raw, "eventId")!, threadId: str(raw, "threadId")!, orderId: str(raw, "orderId")!,
    columnType: str(raw, "columnType") ?? "", host: str(raw, "host") ?? "", eventHostId: str(raw, "eventHostId"), originHost: str(raw, "originHost"),
    originSeq: int(field(raw, "originSeq")), parsed, eventType: parsed ? str(event, "type") : null,
    orderThreadId: order === undefined ? null : str(order, "threadId"), orderOrderId: order === undefined ? null : str(order, "orderId"),
    envEventId: parsed ? str(body, "eventId") : null, envThreadId: parsed ? str(body, "threadId") : null, envOrderId: parsed ? str(body, "orderId") : null, body: event,
  };
}

function scan(snap: Snapshot, threadId: string, orderId: string): { rows: Row[]; truncated: boolean } {
  const statement = snap.db.prepare(`SELECT ${selectList(snap.columns)} FROM events WHERE thread_id = ? AND order_id = ? ORDER BY rowid LIMIT ?`);
  statement.setReadBigInts(true);
  try {
    const rows: Row[] = [];
    let retainedCreation = false;
    for (const raw of statement.iterate(threadId, orderId, EXACT_ORDER_ROW_LIMIT + 1)) {
      if (rows.length === EXACT_ORDER_ROW_LIMIT) return { rows, truncated: true };
      const row = parseRow(raw);
      // Only a unique eligible creation needs a payload comparison. Do not retain reply bodies or
      // the bodies of competing creations while looking up identities in long histories.
      if (retainedCreation || !isCreation(row) || creationTarget(row) === "different") row.body = undefined;
      else retainedCreation = true;
      rows.push(row);
    }
    return { rows, truncated: false };
  } catch (error) {
    throw new LegacyHistoryEvidenceError("snapshot_unreadable", `cannot read events: ${errText(error)}`, { cause: error });
  }
}

/** Rows by event_id in the snapshot's own Thread/Order columns; a colliding ID is evidence, not a match. */
function byIds(snap: Snapshot, ids: string[]): Map<string, Pick<Row, "threadId" | "orderId">> {
  const found = new Map<string, Pick<Row, "threadId" | "orderId">>();
  for (let start = 0; start < ids.length; start += LOOKUP_CHUNK) {
    const chunk = ids.slice(start, start + LOOKUP_CHUNK);
    const statement = snap.db.prepare(`SELECT event_id AS eventId, thread_id AS threadId, order_id AS orderId FROM events WHERE event_id IN (${chunk.map(() => "?").join(", ")})`);
    for (const raw of statement.iterate(...chunk)) {
      const eventId = str(raw, "eventId"), threadId = str(raw, "threadId"), orderId = str(raw, "orderId");
      if (eventId === null || threadId === null || orderId === null) throw new LegacyHistoryEvidenceError("snapshot_schema", "an events row has a non-text identity column");
      found.set(eventId, { threadId, orderId });
    }
  }
  return found;
}

function kv(snap: Snapshot, key: string): unknown {
  if (!snap.tables.has("kv")) return undefined;
  try {
    const row = snap.db.prepare("SELECT value FROM kv WHERE key = ?").get(key) as { value?: unknown } | undefined;
    return typeof row?.value === "string" ? JSON.parse(row.value) as unknown : undefined;
  } catch { return undefined; }
}

const isCreationType = (type: string | null): boolean => type !== null && CREATIONS.has(type);
const isCreation = (row: Row): boolean => isCreationType(row.parsed ? row.eventType : row.columnType);
function creationTarget(row: Row): "exact" | "different" | "unknown" {
  if (!row.parsed) return isCreation(row) ? "unknown" : "different";
  if (!isCreationType(row.eventType)) return "different";
  if (row.envThreadId !== null && row.envThreadId !== row.threadId) return "different";
  if (row.envOrderId !== null && row.envOrderId !== row.orderId) return "different";
  return row.orderThreadId === row.threadId && row.orderOrderId === row.orderId ? "exact" : "different";
}
const creationCandidates = (rows: Row[]): Row[] => rows.filter((row) => isCreation(row) && creationTarget(row) !== "different");

function issuesOf(row: Row): string[] {
  if (!row.parsed) return ["unparsable_json"];
  const issues: string[] = [];
  if (row.envEventId !== null && row.envEventId !== row.eventId) issues.push("envelope_event_id");
  if (row.envThreadId !== null && row.envThreadId !== row.threadId) issues.push("envelope_thread_id");
  if (row.envOrderId !== null && row.envOrderId !== row.orderId) issues.push("envelope_order_id");
  if (row.columnType !== "" && row.eventType !== null && row.columnType !== row.eventType) issues.push("column_type");
  if (isCreationType(row.eventType) && creationTarget(row) !== "exact") issues.push("creation_target");
  return issues;
}
function consistency(rows: Row[]): SideConsistency {
  const issues: Array<{ eventId: string; issue: string }> = [];
  let unparsable = 0;
  for (const row of rows) {
    if (!row.parsed) unparsable++;
    for (const issue of issuesOf(row)) issues.push({ eventId: row.eventId, issue });
  }
  return { scanned: rows.length, unparsable, issues: issues.slice(0, ISSUE_LIMIT), listed: Math.min(issues.length, ISSUE_LIMIT), truncated: issues.length > ISSUE_LIMIT };
}

function creationRow(row: Row): CreationRow {
  return { eventId: row.eventId, type: row.eventType ?? row.columnType, position: row.position, host: row.host, eventHostId: row.eventHostId, originHost: row.originHost, originSeq: row.originSeq };
}
function compareCreations(sourceRows: Row[], receiverRows: Row[]): CreationComparison {
  const source = sourceRows.map(creationRow), receiver = receiverRows.map(creationRow);
  const empty = { source, receiver, matchedPair: null, payload: null, type: null, hostMismatch: null, eventHostIdMismatch: null } as const;
  if (!source.length) return { ...empty, classification: "no_source" };
  if (source.length > 1 || receiver.length > 1) return { ...empty, classification: "duplicate_competing" };
  if (!receiver.length) return { ...empty, classification: "no_receiver" };
  const from = sourceRows[0]!, to = receiverRows[0]!;
  const payload = !from.parsed || !to.parsed ? "unparsable" as const : canonicalJson(from.body) === canonicalJson(to.body) ? "identical" as const : "different" as const;
  const type = (from.eventType ?? from.columnType) === (to.eventType ?? to.columnType) ? "same" as const : "different" as const;
  const hostMismatch = from.host !== to.host;
  const eventHostIdMismatch = from.eventHostId === null || to.eventHostId === null ? null : from.eventHostId !== to.eventHostId;
  if (payload === "unparsable") return { ...empty, classification: "unparsable", payload, type, hostMismatch, eventHostIdMismatch };
  const differentId = from.eventId !== to.eventId;
  const synthetic = differentId && to.eventType === "order.created" && to.eventId === `${to.orderId}:created`;
  if (payload === "different" || type === "different" || (differentId && !synthetic)) return { ...empty, classification: "conflicting", payload, type, hostMismatch, eventHostIdMismatch };
  return { classification: synthetic ? "synthetic" : "matching", source, receiver,
    matchedPair: { sourceEventId: from.eventId, receiverEventId: to.eventId, id: from.eventId === to.eventId ? "same" : "different" },
    payload, type, hostMismatch, eventHostIdMismatch };
}

function presence(snap: Snapshot, table: string, threadId: string): "present" | "absent" {
  if (!snap.tables.has(table)) return "absent";
  try { return snap.db.prepare(`SELECT 1 FROM ${table} WHERE thread_id = ? LIMIT 1`).get(threadId) === undefined ? "absent" : "present"; }
  catch { return "absent"; }
}
function tombstones(snap: Snapshot, threadId: string, orderId: string): LegacyHistoryEvidenceReport["thread"]["receiverTombstones"] {
  if (!snap.tables.has("deleted_threads")) return [];
  const columns = new Set(snap.db.prepare("PRAGMA table_info(deleted_threads)").all().map((row) => str(row, "name")));
  const reason = columns.has("reason") ? "reason" : "'retention'", orders = columns.has("orders") ? "orders" : "NULL";
  const statement = snap.db.prepare(`SELECT origin_host AS originHost, ${reason} AS reason, ${orders} AS orders FROM deleted_threads WHERE thread_id = ? ORDER BY origin_host LIMIT ?`);
  return statement.all(threadId, TOMBSTONE_LIMIT).map((row) => {
    const raw = str(row, "orders");
    let mentionsOrder: boolean | null = null;
    if (raw !== null) { try { const parsed = JSON.parse(raw) as unknown; mentionsOrder = Array.isArray(parsed) ? parsed.some((id) => id === orderId) : false; } catch { mentionsOrder = null; } }
    const why = str(row, "reason");
    return { originHost: str(row, "originHost") ?? "", reason: why === "manual" || why === "retention" ? why : "unknown", mentionsOrder };
  });
}
function maxRowid(snap: Snapshot): number | null {
  const statement = snap.db.prepare("SELECT MAX(rowid) AS hi FROM events");
  statement.setReadBigInts(true);
  return int(field(statement.get(), "hi"));
}

function receivePosition(source: Snapshot, receiver: Snapshot, peer: string): LegacyHistoryEvidenceReport["receivePosition"] {
  const logIdRaw = kv(source, "logId");
  const sourceLogId = typeof logIdRaw === "string" ? logIdRaw : null;
  const retiredValue = kv(source, "retiredLogIds");
  const retired = new Set(Array.isArray(retiredValue) ? retiredValue.filter((id): id is string => typeof id === "string") : []);
  const base = { sourceLogId, sourceLogHi: maxRowid(source), positionRow: null } as const;
  if (!receiver.tables.has("log_received")) return { ...base, status: "unavailable", reason: "table_absent", value: null, rows: [] };
  let raw: unknown[];
  try {
    const statement = receiver.db.prepare("SELECT log_id AS logId, mode, pos FROM log_received WHERE peer = ? ORDER BY (log_id = ?) DESC, log_id, mode LIMIT ?");
    statement.setReadBigInts(true);
    raw = statement.all(peer, sourceLogId ?? "", LOG_ROW_LIMIT);
  } catch (error) {
    throw new LegacyHistoryEvidenceError("snapshot_unreadable", `cannot read receive positions: ${errText(error)}`, { cause: error });
  }
  const rows = raw.map((row) => {
    const logId = str(row, "logId") ?? "";
    return { logId, mode: str(row, "mode") ?? "", pos: int(field(row, "pos")), current: sourceLogId !== null && logId === sourceLogId, retired: retired.has(logId) };
  });
  if (sourceLogId === null) return { ...base, status: "unavailable", reason: "source_log_id_absent", value: null, rows };
  const current = rows.filter((row) => row.current);
  if (!current.length) return { ...base, status: "unavailable", reason: rows.some((row) => row.retired) ? "stale_log_id" : "no_record_for_current_log", value: null, rows };
  if (current.some((row) => row.pos === null)) return { ...base, status: "invalid", reason: "unsafe_position", value: null, rows };
  if (new Set(current.map((row) => row.pos)).size > 1) return { ...base, status: "ambiguous", reason: "conflicting_modes", value: null, rows };
  const value = current[0]!.pos!;
  let positionRow: LegacyHistoryEvidenceReport["receivePosition"]["positionRow"] = null;
  // The cursor is a source rowid, so the row it names is read from the source snapshot.
  if (value <= (base.sourceLogHi ?? -1)) {
    const statement = source.db.prepare(`SELECT event_id AS eventId, thread_id AS threadId, order_id AS orderId, ${source.columns.has("type") ? "type" : "''"} AS type FROM events WHERE rowid = ?`);
    statement.setReadBigInts(true);
    const row = statement.get(value);
    if (row !== undefined) positionRow = { eventId: str(row, "eventId") ?? "", threadId: str(row, "threadId") ?? "", orderId: str(row, "orderId") ?? "", type: str(row, "type") ?? "" };
  }
  return { ...base, status: "available", reason: "none", value, rows, positionRow };
}

/**
 * Compare one exact Order on two closed snapshots. Exact IDs are case-sensitive; a snapshot with a
 * WAL or journal sidecar is refused. The report is deterministic and body-free.
 */
export function compareLegacyHistory(sourceFile: string, receiverFile: string, threadId: string, orderId: string, peer: string): LegacyHistoryEvidenceReport {
  const query = {
    threadId: text("threadId", threadId, MAX_TEXT), orderId: text("orderId", orderId, MAX_TEXT), peer: text("peer", peer, MAX_TEXT),
    sourceFile: text("sourceFile", sourceFile, MAX_PATH), receiverFile: text("receiverFile", receiverFile, MAX_PATH),
  };
  const source = snapshot(query.sourceFile, "source");
  let receiver: Snapshot | undefined;
  try {
    receiver = snapshot(query.receiverFile, "receiver");
    const sourceScan = scan(source, query.threadId, query.orderId);
    const receiverScan = scan(receiver, query.threadId, query.orderId);
    const received = byIds(receiver, sourceScan.rows.map((row) => row.eventId));
    const sourceCreations = creationCandidates(sourceScan.rows), receiverCreations = creationCandidates(receiverScan.rows);
    const creation = compareCreations(sourceCreations, receiverCreations);
    const sourceCreationIds = new Set(sourceCreations.map((row) => row.eventId));

    const collisions: LegacyHistoryEvidenceReport["collisions"]["items"] = [];
    for (const row of sourceScan.rows) {
      const other = received.get(row.eventId);
      if (other === undefined || (other.threadId === query.threadId && other.orderId === query.orderId)) continue;
      collisions.push({ eventId: row.eventId, kind: "same_id_elsewhere", source: { threadId: row.threadId, orderId: row.orderId }, receiver: { threadId: other.threadId, orderId: other.orderId } });
    }
    const elsewhereById = byIds(source, receiverCreations.map((row) => row.eventId));
    for (const row of receiverCreations) {
      const elsewhere = elsewhereById.get(row.eventId);
      if (elsewhere !== undefined && !sourceCreationIds.has(row.eventId)) {
        collisions.push({ eventId: row.eventId, kind: "same_id_elsewhere", source: { threadId: elsewhere.threadId, orderId: elsewhere.orderId }, receiver: { threadId: row.threadId, orderId: row.orderId } });
      }
    }
    const collisionItems = [...new Map(collisions.sort((a, b) => cmp(a.eventId, b.eventId) || cmp(a.kind, b.kind)).map((item) => [`${item.kind}\0${item.eventId}\0${item.source?.threadId}\0${item.receiver?.threadId}`, item])).values()];

    const missingRows: LegacyHistoryEvidenceReport["missing"]["ids"] = [];
    for (const row of sourceScan.rows) {
      const other = received.get(row.eventId);
      if (other !== undefined && other.threadId === query.threadId && other.orderId === query.orderId) continue;
      const representedBy = other !== undefined ? "id_collision_elsewhere" as const
        : creation.classification === "synthetic" && sourceCreationIds.has(row.eventId) ? "synthetic_creation" as const : "absent" as const;
      missingRows.push({ eventId: row.eventId, position: row.position, type: row.eventType ?? row.columnType, representedBy });
    }
    const sourceConsistency = consistency(sourceScan.rows), receiverConsistency = consistency(receiverScan.rows);
    const receiverTombstones = tombstones(receiver, query.threadId, query.orderId);
    const thread = { receiver: presence(receiver, "threads", query.threadId), receiverTombstones };
    const position = receivePosition(source, receiver, query.peer);

    const blockers: string[] = [];
    if (thread.receiver === "absent") blockers.push("receiver_thread_absent");
    for (const tombstone of receiverTombstones) blockers.push(`receiver_tombstone_${tombstone.reason}`);
    blockers.push(...({ no_source: ["creation_no_source"], no_receiver: ["creation_no_receiver"], conflicting: ["creation_conflicting"], duplicate_competing: ["creation_duplicate_competing"], unparsable: ["creation_unparsable"] } as Record<string, string[]>)[creation.classification] ?? []);
    if (sourceScan.truncated) blockers.push("source_scan_truncated");
    if (receiverScan.truncated) blockers.push("receiver_scan_truncated");
    if (collisionItems.length) blockers.push("receiver_id_collision");
    if (sourceConsistency.unparsable) blockers.push("source_rows_unparsable");
    if (receiverConsistency.unparsable) blockers.push("receiver_rows_unparsable");
    if (sourceConsistency.issues.length) blockers.push("source_rows_inconsistent");
    if (receiverConsistency.issues.length) blockers.push("receiver_rows_inconsistent");

    const uncertainty: string[] = [];
    if (source.dev === receiver.dev && source.ino === receiver.ino) uncertainty.push("same_snapshot_file");
    if (creation.hostMismatch === true) uncertainty.push("host_slug_differs");
    if (creation.eventHostIdMismatch === true) uncertainty.push("event_host_id_differs");
    if (creation.matchedPair !== null) {
      const from = sourceCreations[0]!, to = receiverCreations[0]!;
      if (from.eventHostId === null || to.eventHostId === null) uncertainty.push("event_host_id_incomplete");
      if (from.originHost === null || from.originSeq === null || to.originHost === null || to.originSeq === null) uncertainty.push("origin_incomplete");
      else if (from.originSeq === to.originSeq && from.originHost !== to.originHost) uncertainty.push("sequence_equal_origin_differs");
    }
    if (position.status !== "available") uncertainty.push("receive_position_unavailable");
    if (position.sourceLogHi !== null && position.value !== null && position.value > position.sourceLogHi) uncertainty.push("receive_position_above_source_log");

    return {
      version: REPORT_VERSION, evidenceOnly: true, authentication: "not_attempted", query,
      snapshots: { source: { file: source.file, bytes: source.bytes }, receiver: { file: receiver.file, bytes: receiver.bytes }, sameFile: source.dev === receiver.dev && source.ino === receiver.ino },
      exactOrder: { limit: EXACT_ORDER_ROW_LIMIT, source: { rows: sourceScan.rows.length, truncated: sourceScan.truncated }, receiver: { rows: receiverScan.rows.length, truncated: receiverScan.truncated } },
      thread, creation,
      missing: { order: "source_position", count: missingRows.length, absentCount: missingRows.filter((row) => row.representedBy === "absent").length, listed: Math.min(missingRows.length, MISSING_ID_LIMIT), truncated: missingRows.length > MISSING_ID_LIMIT, ids: missingRows.slice(0, MISSING_ID_LIMIT) },
      collisions: { count: collisionItems.length, listed: Math.min(collisionItems.length, COLLISION_LIMIT), truncated: collisionItems.length > COLLISION_LIMIT, items: collisionItems.slice(0, COLLISION_LIMIT) },
      consistency: { source: sourceConsistency, receiver: receiverConsistency },
      receivePosition: position, blockers: sorted(blockers), uncertainty: sorted(uncertainty), limitations: [...LIMITATIONS],
    };
  } finally {
    if (receiver) { try { receiver.db.close(); } catch { /* keep the original failure */ } }
    try { source.db.close(); } catch { /* keep the original failure */ }
  }
}

const USAGE = `Usage: node scripts/legacy-history-evidence.ts <source.db> <receiver.db> <threadId> <orderId> <peer>

Offline, read-only evidence for one exact legacy Order (#376). Prints versioned, body-free JSON.
Inputs: closed current-format Cafe cafe.db copies (no -wal/-shm/-journal sidecar), exact case-sensitive
Thread and Order IDs, and the receiver log_received peer. Snapshots are opened read-only and
immutable; nothing is written and no Host is contacted.

Output has identifiers, types and positions only — no Order text, bodies, credentials or payload
hashes. At most ${EXACT_ORDER_ROW_LIMIT} exact-Order rows per side, ${MISSING_ID_LIMIT} missing IDs and ${COLLISION_LIMIT} collisions are
printed; truncation is reported. Payload, host and sequence matches are evidence only: never
authentication, completeness, or authority to apply a repair.`;

function main(argv: readonly string[]): number {
  if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "-h")) { process.stdout.write(`${USAGE}\n`); return 0; }
  if (argv.length !== 5) { process.stderr.write(`${USAGE}\n`); return 2; }
  try {
    const [source, receiver, thread, order, peer] = argv as [string, string, string, string, string];
    process.stdout.write(`${JSON.stringify(compareLegacyHistory(source, receiver, thread, order, peer), null, 2)}\n`);
    return 0;
  } catch (error) {
    const code = error instanceof LegacyHistoryEvidenceError ? ` (${error.code})` : "";
    process.stderr.write(`legacy-history-evidence${code}: ${errText(error)}\n`);
    return error instanceof LegacyHistoryEvidenceError && error.code === "invalid_argument" ? 2 : 1;
  }
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2));
