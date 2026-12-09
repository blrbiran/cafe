/**
 * Round 100 (#319): offline page counts for candidate `threads` layouts, on a recording kept by
 * `node scripts/perf-p99.ts --pages-save=<dir>`. Every scenario migrates a copy of the recorded
 * snapshot (its `setup`, untimed and uncounted) and replays the recorded writes, rewriting the
 * `threads` statements into the candidate's statements. Pages per COMMIT come from the WAL frame
 * count (`sql-pages.ts`). Nothing here runs in the product.
 *
 *   node scripts/pages-scenarios.ts <dir>                 page counts for every scenario
 *   node scripts/pages-scenarios.ts <dir> --only=a,b      some scenarios
 *   node scripts/pages-scenarios.ts <dir> --plans         EXPLAIN QUERY PLAN of every Thread read,
 *                                                         schema 3 against the split (snapshot 0)
 *   node scripts/pages-scenarios.ts <dir> --indexes       page counts for the index-pruning candidates
 *                                                         (docs/superpowers/specs/2026-12-09-cafe-index-pruning.md)
 *
 * Scenarios (see docs/superpowers/specs/2026-12-09-cafe-thread-row-split-design.md):
 *   control      schema 3, `threads` rebuilt by the same copy the migrations use (layout control)
 *   split        immutable `thread_heads` + mutable `thread_states`, both WITHOUT ROWID
 *   split-rowid  the same split as rowid tables with a TEXT primary key (two b-trees each)
 *   wor          one `threads` table, WITHOUT ROWID
 *   narrow       schema 3, but status/lastActivityAt/contentActivityAt live only in their columns:
 *                the meta JSON is rewritten only when another field changed
 *   replies      schema 3, `replies` out of the meta JSON into an insert-mostly `thread_replies`
 *   split+replies  both
 */
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { compare, loadTraces, type TraceOp } from "./sql-pages.ts";

/** Meta fields fixed when the Thread is created. The write path still compares and rewrites the head
 * if one of them ever differs, so this list is a layout choice, not a correctness assumption. */
export const HEAD_KEYS = ["threadId", "kind", "from", "orderHost", "origin", "createdAt", "file", "parentThreadId", "parentOrderId"] as const;
const SCALAR_KEYS = ["status", "lastActivityAt", "contentActivityAt"];

const TERMINAL = "terminal INTEGER GENERATED ALWAYS AS (CASE WHEN status IN ('done','failed','cancelled') THEN 1 ELSE 0 END) VIRTUAL";
const headJson = (meta: string) => `(SELECT json_group_object(key, json(${meta} -> fullkey)) FROM json_each(${meta}) WHERE key IN (${HEAD_KEYS.map((k) => `'${k}'`).join(", ")}))`;
const stateJson = (meta: string) => `json_remove(${meta}, ${HEAD_KEYS.map((k) => `'$.${k}'`).join(", ")})`;

/** Schema 4 as proposed: the split. `rowid` keeps rowid tables instead (a measured alternative). */
export function splitSql(opts: { rowid?: boolean; from?: string } = {}): string {
  const wr = opts.rowid ? "" : " WITHOUT ROWID";
  const src = opts.from ?? "threads";
  return `
    CREATE TABLE thread_heads (
      thread_id TEXT PRIMARY KEY,
      created_at INTEGER NOT NULL,
      parent_thread_id TEXT,
      parent_order_id TEXT,
      head TEXT NOT NULL
    )${wr};
    CREATE TABLE thread_states (
      thread_id TEXT PRIMARY KEY,
      created_at INTEGER NOT NULL,
      channel TEXT NOT NULL,
      status TEXT NOT NULL,
      last_activity INTEGER NOT NULL,
      content_activity INTEGER NOT NULL,
      state TEXT NOT NULL,
      ${TERMINAL}
    )${wr};
    INSERT INTO thread_heads(thread_id, created_at, parent_thread_id, parent_order_id, head)
      SELECT thread_id, created_at, parent_thread_id, parent_order_id, ${headJson("meta")} FROM ${src} ORDER BY thread_id;
    INSERT INTO thread_states(thread_id, created_at, channel, status, last_activity, content_activity, state)
      SELECT thread_id, created_at, COALESCE(channel, 'default'), status, COALESCE(last_activity, created_at),
             COALESCE(content_activity, last_activity, created_at), ${stateJson("meta")} FROM ${src} ORDER BY thread_id;
    DROP TABLE ${src};
    CREATE INDEX thread_heads_created_id ON thread_heads(created_at DESC, thread_id DESC);
    CREATE INDEX thread_heads_children ON thread_heads(parent_thread_id, created_at DESC) WHERE parent_thread_id IS NOT NULL;
    CREATE INDEX thread_heads_children_order ON thread_heads(parent_thread_id, parent_order_id, created_at DESC) WHERE parent_thread_id IS NOT NULL;
    CREATE INDEX thread_states_channel_created_id ON thread_states(channel, created_at DESC, thread_id DESC);
    CREATE INDEX thread_states_channel_activity ON thread_states(channel, last_activity DESC);
    CREATE INDEX thread_states_channel_content_activity ON thread_states(channel, content_activity DESC);
    CREATE INDEX thread_states_open_created ON thread_states(created_at, thread_id) WHERE terminal = 0;
    CREATE INDEX thread_states_closed_activity ON thread_states(last_activity DESC, thread_id) WHERE terminal = 1;
    CREATE INDEX thread_states_failed_created ON thread_states(created_at, thread_id) WHERE status = 'failed';
    CREATE INDEX thread_states_cancelled_created ON thread_states(created_at, thread_id) WHERE status = 'cancelled';
  `;
}

/** Schema 3's `threads`, rebuilt from `src` (the control, and the base of the one-table variants). */
function threadsSql(opts: { withoutRowid?: boolean; meta?: string } = {}): string {
  const meta = opts.meta ?? "meta";
  return `
    ALTER TABLE threads RENAME TO threads_old;
    DROP INDEX threads_channel_content_activity; DROP INDEX threads_created_id; DROP INDEX threads_channel_created_id;
    DROP INDEX threads_channel_activity; DROP INDEX threads_children; DROP INDEX threads_children_order;
    DROP INDEX threads_open_created; DROP INDEX threads_closed_activity; DROP INDEX threads_failed_created; DROP INDEX threads_cancelled_created;
    CREATE TABLE threads (
      thread_id TEXT PRIMARY KEY, created_at INTEGER NOT NULL, status TEXT NOT NULL, channel TEXT, parent_order_id TEXT,
      meta TEXT NOT NULL, last_activity INTEGER, parent_thread_id TEXT, content_activity INTEGER, ${TERMINAL}
    )${opts.withoutRowid ? " WITHOUT ROWID" : ""};
    INSERT INTO threads(thread_id, created_at, status, channel, parent_order_id, meta, last_activity, parent_thread_id, content_activity)
      SELECT thread_id, created_at, status, channel, parent_order_id, ${meta}, last_activity, parent_thread_id, content_activity FROM threads_old ORDER BY rowid;
    DROP TABLE threads_old;
    CREATE INDEX threads_channel_content_activity ON threads(channel, content_activity DESC);
    CREATE INDEX threads_created_id ON threads(created_at DESC, thread_id DESC);
    CREATE INDEX threads_channel_created_id ON threads(channel, created_at DESC, thread_id DESC);
    CREATE INDEX threads_channel_activity ON threads(channel, last_activity DESC);
    CREATE INDEX threads_children ON threads(parent_thread_id, created_at DESC) WHERE parent_thread_id IS NOT NULL;
    CREATE INDEX threads_children_order ON threads(parent_thread_id, parent_order_id, created_at DESC) WHERE parent_thread_id IS NOT NULL;
    CREATE INDEX threads_open_created ON threads(created_at, thread_id) WHERE terminal = 0;
    CREATE INDEX threads_closed_activity ON threads(last_activity DESC, thread_id) WHERE terminal = 1;
    CREATE INDEX threads_failed_created ON threads(created_at, thread_id) WHERE status = 'failed';
    CREATE INDEX threads_cancelled_created ON threads(created_at, thread_id) WHERE status = 'cancelled';
  `;
}

const REPLIES_SQL = `
  CREATE TABLE thread_replies (thread_id TEXT NOT NULL, n INTEGER NOT NULL, reply TEXT NOT NULL, PRIMARY KEY (thread_id, n));
  INSERT INTO thread_replies(thread_id, n, reply) SELECT t.thread_id, r.key, r.value FROM threads t, json_each(t.meta, '$.replies') r ORDER BY t.rowid, r.key;
`;

// ---- statement rewriting ---------------------------------------------------------------------

type ThreadWrite =
  | { kind: "insert"; cols: Record<string, unknown> }
  | { kind: "update"; threadId: string; meta: string; set: Record<string, unknown> }
  | { kind: "delete"; threadId: string };

const INSERT_RE = /^\s*INSERT INTO threads\(([^)]*)\) VALUES/i;
const UPDATE_RE = /^\s*UPDATE threads SET (.*) WHERE thread_id = \?\s*$/is;
const DELETE_RE = /^\s*DELETE FROM threads WHERE thread_id = \?\s*$/i;

function parse(op: TraceOp): ThreadWrite | undefined {
  const ins = op.sql.match(INSERT_RE);
  if (ins) {
    const names = ins[1]!.split(",").map((s) => s.trim());
    return { kind: "insert", cols: Object.fromEntries(names.map((n, i) => [n, op.args[i]])) };
  }
  const upd = op.sql.match(UPDATE_RE);
  if (upd) {
    const names = upd[1]!.split(",").map((s) => s.trim().replace(/\s*=\s*\?$/, ""));
    const set = Object.fromEntries(names.map((n, i) => [n, op.args[i]]));
    const meta = set.meta as string;
    delete set.meta;
    return { kind: "update", threadId: op.args[names.length] as string, meta, set };
  }
  if (DELETE_RE.test(op.sql)) return { kind: "delete", threadId: op.args[0] as string };
  if (/\bthreads\b/.test(op.sql) && !/thread_participants|channel_stats|search_|journal_/.test(op.sql)) throw new Error(`unhandled threads write: ${op.sql.slice(0, 120)}`);
  return undefined;
}

const pick = (o: Record<string, unknown>, keys: readonly string[], keep: boolean) =>
  Object.fromEntries(Object.entries(o).filter(([k]) => keys.includes(k) === keep));

function splitMeta(meta: string, opts: { replies?: boolean } = {}): { head: string; state: string; replies?: unknown[] } {
  const m = JSON.parse(meta) as Record<string, unknown>;
  const state = pick(m, HEAD_KEYS, false);
  const replies = opts.replies ? (state.replies as unknown[] | undefined) ?? [] : undefined;
  if (opts.replies) delete state.replies;
  return { head: JSON.stringify(pick(m, HEAD_KEYS, true)), state: JSON.stringify(state), replies };
}

/** Insert new replies, rewrite a changed one, drop removed ones; an unchanged reply writes nothing. */
function replyOps(threadId: string, replies: unknown[]): TraceOp[] {
  const ops: TraceOp[] = replies.map((r, n) => ({
    sql: "INSERT INTO thread_replies(thread_id, n, reply) VALUES (?, ?, ?) ON CONFLICT(thread_id, n) DO UPDATE SET reply = excluded.reply WHERE reply IS NOT excluded.reply",
    args: [threadId, n, JSON.stringify(r)],
  }));
  ops.push({ sql: "DELETE FROM thread_replies WHERE thread_id = ? AND n >= ?", args: [threadId, replies.length] });
  return ops;
}

function rewriteSplit(op: TraceOp, opts: { replies?: boolean } = {}): TraceOp | TraceOp[] {
  const w = parse(op);
  if (!w) return op;
  if (w.kind === "delete") {
    const ops = [{ sql: "DELETE FROM thread_heads WHERE thread_id = ?", args: [w.threadId] }, { sql: "DELETE FROM thread_states WHERE thread_id = ?", args: [w.threadId] }];
    if (opts.replies) ops.push({ sql: "DELETE FROM thread_replies WHERE thread_id = ?", args: [w.threadId] });
    return ops;
  }
  if (w.kind === "insert") {
    const c = w.cols;
    const s = splitMeta(c.meta as string, opts);
    const ops: TraceOp[] = [
      { sql: "INSERT INTO thread_heads(thread_id, created_at, parent_thread_id, parent_order_id, head) VALUES (?, ?, ?, ?, ?)", args: [c.thread_id, c.created_at, c.parent_thread_id, c.parent_order_id, s.head] },
      { sql: "INSERT INTO thread_states(thread_id, created_at, channel, status, last_activity, content_activity, state) VALUES (?, ?, ?, ?, ?, ?, ?)", args: [c.thread_id, c.created_at, c.channel, c.status, c.last_activity, c.content_activity, s.state] },
    ];
    if (s.replies) ops.push(...replyOps(c.thread_id as string, s.replies));
    return ops;
  }
  const s = splitMeta(w.meta, opts);
  const headSet = pick(w.set, ["parent_thread_id", "parent_order_id"], true);
  const stateSet = pick(w.set, ["parent_thread_id", "parent_order_id"], false);
  const ops: TraceOp[] = [
    // The product compares with the row it already read; `IS NOT` is the same decision in SQL.
    { sql: `UPDATE thread_heads SET head = ?${Object.keys(headSet).map((k) => `, ${k} = ?`).join("")} WHERE thread_id = ? AND head IS NOT ?`, args: [s.head, ...Object.values(headSet), w.threadId, s.head] },
    { sql: `UPDATE thread_states SET state = ?${Object.keys(stateSet).map((k) => `, ${k} = ?`).join("")} WHERE thread_id = ?`, args: [s.state, ...Object.values(stateSet), w.threadId] },
  ];
  if (s.replies) ops.push(...replyOps(w.threadId, s.replies));
  return ops;
}

/** schema 3 with the scalar fields only in columns, and/or `replies` in their own table. */
function rewriteOneTable(op: TraceOp, opts: { narrow?: boolean; replies?: boolean }): TraceOp | TraceOp[] {
  const w = parse(op);
  if (!w || w.kind === "delete") return op;
  const strip = (meta: string) => {
    const m = JSON.parse(meta) as Record<string, unknown>;
    const replies = (m.replies as unknown[] | undefined) ?? [];
    if (opts.replies) delete m.replies;
    if (opts.narrow) for (const k of SCALAR_KEYS) delete m[k];
    return { meta: JSON.stringify(m), replies };
  };
  if (w.kind === "insert") {
    const s = strip(w.cols.meta as string);
    const ops: TraceOp[] = [{ sql: op.sql, args: op.args.map((a, i) => (i === op.args.indexOf(w.cols.meta) ? s.meta : a)) }];
    if (opts.replies) ops.push(...replyOps(w.cols.thread_id as string, s.replies));
    return ops;
  }
  const s = strip(w.meta);
  const cols = Object.keys(w.set);
  const ops: TraceOp[] = opts.narrow
    ? [
      { sql: "UPDATE threads SET meta = ? WHERE thread_id = ? AND meta IS NOT ?", args: [s.meta, w.threadId, s.meta] },
      ...(cols.length ? [{ sql: `UPDATE threads SET ${cols.map((k) => `${k} = ?`).join(", ")} WHERE thread_id = ?`, args: [...Object.values(w.set), w.threadId] }] : []),
    ]
    : [{ sql: op.sql, args: [s.meta, ...op.args.slice(1)] }];
  if (opts.replies) ops.push(...replyOps(w.threadId, s.replies));
  return ops;
}

export const SCENARIOS = [
  { name: "control (schema 3, rebuilt)", setup: threadsSql() },
  { name: "split (heads + states, WITHOUT ROWID)", setup: splitSql(), rewrite: (op: TraceOp) => rewriteSplit(op) },
  { name: "split-rowid (heads + states, rowid)", setup: splitSql({ rowid: true }), rewrite: (op: TraceOp) => rewriteSplit(op) },
  { name: "wor (threads WITHOUT ROWID)", setup: threadsSql({ withoutRowid: true }) },
  {
    name: "narrow (scalars only in columns)",
    setup: threadsSql({ meta: `json_remove(meta, ${SCALAR_KEYS.map((k) => `'$.${k}'`).join(", ")})` }),
    rewrite: (op: TraceOp) => rewriteOneTable(op, { narrow: true }),
  },
  { name: "replies (thread_replies table)", setup: REPLIES_SQL + threadsSql({ meta: "json_remove(meta, '$.replies')" }), rewrite: (op: TraceOp) => rewriteOneTable(op, { replies: true }) },
  {
    name: "narrow+replies",
    setup: REPLIES_SQL + threadsSql({ meta: `json_remove(meta, '$.replies', ${SCALAR_KEYS.map((k) => `'$.${k}'`).join(", ")})` }),
    rewrite: (op: TraceOp) => rewriteOneTable(op, { narrow: true, replies: true }),
  },
  { name: "split+replies", setup: REPLIES_SQL + splitSql().replace(stateJson("meta"), `json_remove(${stateJson("meta")}, '$.replies')`), rewrite: (op: TraceOp) => rewriteSplit(op, { replies: true }) },
];

// ---- index pruning (Round 100) ---------------------------------------------------------------

const dropIdx = (...names: string[]) => names.map((n) => `DROP INDEX ${n};`).join(" ");
/** `events_final_answer` folded into the Order index as a trailing column (finals found by a walk of the Order's replies). */
const FOLD_FINAL = `${dropIdx("events_final_answer", "events_order_type_seq")} CREATE INDEX events_order_type_seq ON events(order_id, type, seq, final_answer);`;
/** Every secondary index of `threads`/`events` dropped alone, then the combinations the spec weighs. Same statements replayed. */
export const INDEX_SCENARIOS = [
  ...["threads_channel_activity", "threads_channel_content_activity", "threads_open_created", "threads_created_id", "threads_channel_created_id",
    "threads_closed_activity", "threads_children", "threads_children_order", "threads_failed_created", "threads_cancelled_created",
    "events_order_type_seq", "events_thread_origin_seq", "events_previous", "events_final_answer"].map((n) => ({ name: `drop ${n}`, setup: dropIdx(n) })),
  { name: "fold final_answer into events_order_type_seq", setup: FOLD_FINAL },
  { name: "C1+FA' (channel_activity, fold final)", setup: `${dropIdx("threads_channel_activity")} ${FOLD_FINAL}` },
  { name: "C1+FA (channel_activity, final_answer)", setup: dropIdx("threads_channel_activity", "events_final_answer") },
  { name: "C1+FA+failed", setup: dropIdx("threads_channel_activity", "events_final_answer", "threads_failed_created") },
  { name: "C1+C3 (channel_activity, closed_activity)", setup: dropIdx("threads_channel_activity", "threads_closed_activity") },
  { name: "C1+C2 (channel_activity, channel_created_id)", setup: dropIdx("threads_channel_activity", "threads_channel_created_id") },
  { name: "C1+C3+FA", setup: dropIdx("threads_channel_activity", "threads_closed_activity", "events_final_answer") },
];

// ---- read plans ------------------------------------------------------------------------------

const J = "thread_heads h JOIN thread_states s ON s.thread_id = h.thread_id";
/** Every Thread read of `store/threads.ts`, `store.ts`, `replication.ts` and `search.ts`, as schema 3
 * runs it today and as the split would. The split reads `h.head, s.state` where schema 3 reads `meta`. */
export const READS: Array<{ name: string; v3: string; split: string; args: unknown[] }> = [
  { name: "get", v3: "SELECT meta FROM threads WHERE thread_id = ?", split: `SELECT h.head, s.state FROM ${J} WHERE h.thread_id = ?`, args: ["X"] },
  { name: "isCurrentOrder", v3: "SELECT 1 FROM threads WHERE thread_id = ? AND json_extract(meta, '$.orderId') = ?", split: "SELECT 1 FROM thread_states WHERE thread_id = ? AND json_extract(state, '$.orderId') = ?", args: ["X", "Y"] },
  { name: "currentOrderIds", v3: "SELECT thread_id, json_extract(meta, '$.orderId') FROM threads WHERE thread_id IN (?, ?, ?)", split: "SELECT thread_id, json_extract(state, '$.orderId') FROM thread_states WHERE thread_id IN (?, ?, ?)", args: ["A", "B", "C"] },
  { name: "write: prior row", v3: "SELECT channel, status, last_activity, content_activity, parent_thread_id, parent_order_id FROM threads WHERE thread_id = ?", split: `SELECT s.channel, s.status, s.last_activity, s.content_activity, h.parent_thread_id, h.parent_order_id, h.head FROM ${J} WHERE h.thread_id = ?`, args: ["X"] },
  { name: "list(200)", v3: "SELECT meta FROM threads WHERE created_at < ? ORDER BY created_at DESC, thread_id DESC LIMIT ?", split: `SELECT h.head, s.state FROM ${J} WHERE h.created_at < ? ORDER BY h.created_at DESC, h.thread_id DESC LIMIT ?`, args: [Number.MAX_SAFE_INTEGER, 200] },
  { name: "list cursor", v3: "SELECT meta FROM threads WHERE (created_at, thread_id) < (?, ?) ORDER BY created_at DESC, thread_id DESC LIMIT ?", split: `SELECT h.head, s.state FROM ${J} WHERE (h.created_at, h.thread_id) < (?, ?) ORDER BY h.created_at DESC, h.thread_id DESC LIMIT ?`, args: [Number.MAX_SAFE_INTEGER, "z", 200] },
  { name: "list status=done", v3: "SELECT meta FROM threads WHERE created_at < ? AND status = ? ORDER BY created_at DESC, thread_id DESC LIMIT ?", split: `SELECT h.head, s.state FROM ${J} WHERE h.created_at < ? AND s.status = ? ORDER BY h.created_at DESC, h.thread_id DESC LIMIT ?`, args: [Number.MAX_SAFE_INTEGER, "done", 200] },
  { name: "list status=failed", v3: "SELECT meta FROM threads WHERE created_at < ? AND status = 'failed' ORDER BY created_at DESC, thread_id DESC LIMIT ?", split: `SELECT h.head, s.state FROM ${J} WHERE s.created_at < ? AND s.status = 'failed' ORDER BY s.created_at DESC, s.thread_id DESC LIMIT ?`, args: [Number.MAX_SAFE_INTEGER, 200] },
  { name: "list status=working", v3: "SELECT meta FROM threads WHERE created_at < ? AND status = ? AND terminal = 0 ORDER BY created_at DESC, thread_id DESC LIMIT ?", split: `SELECT h.head, s.state FROM ${J} WHERE s.created_at < ? AND s.status = ? AND s.terminal = 0 ORDER BY s.created_at DESC, s.thread_id DESC LIMIT ?`, args: [Number.MAX_SAFE_INTEGER, "working", 200] },
  { name: "listIn(channel)", v3: "SELECT meta FROM threads WHERE created_at < ? AND channel = ? ORDER BY created_at DESC, thread_id DESC LIMIT ?", split: `SELECT h.head, s.state FROM ${J} WHERE s.created_at < ? AND s.channel = ? ORDER BY s.created_at DESC, s.thread_id DESC LIMIT ?`, args: [Number.MAX_SAFE_INTEGER, "c1", 200] },
  { name: "listIn(channel, failed)", v3: "SELECT meta FROM threads WHERE created_at < ? AND status = 'failed' AND channel = ? ORDER BY created_at DESC, thread_id DESC LIMIT ?", split: `SELECT h.head, s.state FROM ${J} WHERE s.created_at < ? AND s.status = 'failed' AND s.channel = ? ORDER BY s.created_at DESC, s.thread_id DESC LIMIT ?`, args: [Number.MAX_SAFE_INTEGER, "c1", 200] },
  { name: "listByParticipant", v3: "SELECT meta FROM threads WHERE thread_id IN (SELECT thread_id FROM thread_participants WHERE agent_id = ?) AND created_at < ? ORDER BY created_at DESC, thread_id DESC LIMIT ?", split: `SELECT h.head, s.state FROM ${J} WHERE h.thread_id IN (SELECT thread_id FROM thread_participants WHERE agent_id = ?) AND h.created_at < ? ORDER BY h.created_at DESC, h.thread_id DESC LIMIT ?`, args: ["agent-h", Number.MAX_SAFE_INTEGER, 200] },
  { name: "listByParent", v3: "SELECT meta, created_at, thread_id FROM threads WHERE parent_thread_id = ? ORDER BY created_at DESC, thread_id DESC LIMIT ?", split: `SELECT h.head, s.state, h.created_at, h.thread_id FROM ${J} WHERE h.parent_thread_id = ? ORDER BY h.created_at DESC, h.thread_id DESC LIMIT ?`, args: ["X", 200] },
  { name: "listByParent cursor", v3: "SELECT meta FROM threads WHERE parent_thread_id = ? AND (created_at, thread_id) < (?, ?) ORDER BY created_at DESC, thread_id DESC LIMIT ?", split: `SELECT h.head, s.state FROM ${J} WHERE h.parent_thread_id = ? AND (h.created_at, h.thread_id) < (?, ?) ORDER BY h.created_at DESC, h.thread_id DESC LIMIT ?`, args: ["X", 1, "Y", 200] },
  { name: "threadCreatedAt", v3: "SELECT created_at FROM threads WHERE parent_thread_id = ? AND thread_id = ?", split: "SELECT created_at FROM thread_heads WHERE parent_thread_id = ? AND thread_id = ?", args: ["X", "Y"] },
  { name: "listByParentOrder", v3: "SELECT meta FROM threads WHERE parent_thread_id = ? AND parent_order_id = ? ORDER BY created_at DESC LIMIT ?", split: `SELECT h.head, s.state FROM ${J} WHERE h.parent_thread_id = ? AND h.parent_order_id = ? ORDER BY h.created_at DESC LIMIT ?`, args: ["X", "Y", 100] },
  { name: "childrenForParents (loose)", v3: "SELECT pid, meta FROM (SELECT parent_thread_id AS pid, meta, ROW_NUMBER() OVER (PARTITION BY parent_thread_id ORDER BY created_at DESC, thread_id DESC) AS rn FROM threads WHERE parent_thread_id IN (?, ?)) WHERE rn <= ?", split: `SELECT pid, head, state FROM (SELECT h.parent_thread_id AS pid, h.head, s.state, ROW_NUMBER() OVER (PARTITION BY h.parent_thread_id ORDER BY h.created_at DESC, h.thread_id DESC) AS rn FROM ${J} WHERE h.parent_thread_id IN (?, ?)) WHERE rn <= ?`, args: ["X", "Y", 10_000] },
  { name: "childrenForParents (exact)", v3: "SELECT parent_thread_id AS pid, meta FROM threads WHERE parent_thread_id IN (?, ?) AND parent_order_id = ? ORDER BY created_at DESC", split: `SELECT h.parent_thread_id AS pid, h.head, s.state FROM ${J} WHERE h.parent_thread_id IN (?, ?) AND h.parent_order_id = ? ORDER BY h.created_at DESC`, args: ["X", "Y", "Z"] },
  { name: "hasOpenIn", v3: "SELECT 1 FROM threads WHERE channel = ? AND status IN ('routing', 'delivering', 'working') LIMIT 1", split: "SELECT 1 FROM thread_states WHERE channel = ? AND status IN ('routing', 'delivering', 'working') LIMIT 1", args: ["c1"] },
  { name: "listInByActivity", v3: "SELECT meta FROM threads WHERE channel = ? AND last_activity > ? AND last_activity < ? ORDER BY last_activity DESC, thread_id DESC LIMIT ?", split: `SELECT h.head, s.state FROM ${J} WHERE s.channel = ? AND s.last_activity > ? AND s.last_activity < ? ORDER BY s.last_activity DESC, s.thread_id DESC LIMIT ?`, args: ["c1", 0, Number.MAX_SAFE_INTEGER, 200] },
  { name: "listInByActivity content+cursor", v3: "SELECT meta FROM threads WHERE channel = ? AND content_activity > ? AND content_activity < ? AND (content_activity, thread_id) < (?, ?) ORDER BY content_activity DESC, thread_id DESC LIMIT ?", split: `SELECT h.head, s.state FROM ${J} WHERE s.channel = ? AND s.content_activity > ? AND s.content_activity < ? AND (s.content_activity, s.thread_id) < (?, ?) ORDER BY s.content_activity DESC, s.thread_id DESC LIMIT ?`, args: ["c1", 0, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER, "z", 200] },
  { name: "listInByContentAfter", v3: "SELECT meta FROM threads WHERE channel = ? AND (content_activity, thread_id) > (?, ?) ORDER BY content_activity ASC, thread_id ASC LIMIT ?", split: `SELECT h.head, s.state FROM ${J} WHERE s.channel = ? AND (s.content_activity, s.thread_id) > (?, ?) ORDER BY s.content_activity ASC, s.thread_id ASC LIMIT ?`, args: ["c1", 0, "", 200] },
  { name: "channelHasAny", v3: "SELECT 1 FROM threads WHERE channel = ? LIMIT 1", split: "SELECT 1 FROM thread_states WHERE channel = ? LIMIT 1", args: ["c1"] },
  { name: "refreshChannelTimes", v3: "SELECT MAX(COALESCE(last_activity, created_at)), MAX(COALESCE(content_activity, last_activity, created_at)) FROM threads WHERE channel = ?", split: "SELECT MAX(last_activity), MAX(content_activity) FROM thread_states WHERE channel = ?", args: ["c1"] },
  { name: "openPage", v3: "SELECT meta FROM threads WHERE terminal = 0 ORDER BY created_at ASC, thread_id ASC LIMIT ?", split: `SELECT h.head, s.state FROM ${J} WHERE s.terminal = 0 ORDER BY s.created_at ASC, s.thread_id ASC LIMIT ?`, args: [1000] },
  { name: "openPage cursor", v3: "SELECT meta FROM threads WHERE terminal = 0 AND (created_at, thread_id) > (?, ?) ORDER BY created_at ASC, thread_id ASC LIMIT ?", split: `SELECT h.head, s.state FROM ${J} WHERE s.terminal = 0 AND (s.created_at, s.thread_id) > (?, ?) ORDER BY s.created_at ASC, s.thread_id ASC LIMIT ?`, args: [0, "", 1000] },
  { name: "listOpen", v3: "SELECT meta FROM threads WHERE status NOT IN ('done','failed','cancelled') ORDER BY created_at DESC LIMIT ?", split: `SELECT h.head, s.state FROM ${J} WHERE s.terminal = 0 ORDER BY s.created_at DESC LIMIT ?`, args: [1000] },
  { name: "terminalPage cursor", v3: "SELECT meta FROM threads WHERE terminal = 1 AND (created_at, thread_id) > (?, ?) AND json_extract(meta, '$.finalReplyAt') IS NULL ORDER BY created_at ASC, thread_id ASC LIMIT ?", split: `SELECT h.head, s.state FROM ${J} WHERE s.terminal = 1 AND (h.created_at, h.thread_id) > (?, ?) AND json_extract(s.state, '$.finalReplyAt') IS NULL ORDER BY h.created_at ASC, h.thread_id ASC LIMIT ?`, args: [0, "", 1000] },
  { name: "reportedWithoutFinalReportPage", v3: "SELECT meta FROM threads WHERE terminal = 1 AND json_extract(meta, '$.reportedOrderId') IS NOT NULL AND json_extract(meta, '$.finalReport') IS NULL ORDER BY created_at ASC, thread_id ASC LIMIT ?", split: `SELECT h.head, s.state FROM ${J} WHERE s.terminal = 1 AND json_extract(s.state, '$.reportedOrderId') IS NOT NULL AND json_extract(s.state, '$.finalReport') IS NULL ORDER BY h.created_at ASC, h.thread_id ASC LIMIT ?`, args: [1000] },
  { name: "statusPage(failed)", v3: "SELECT meta FROM threads WHERE status = 'failed' AND (created_at, thread_id) > (?, ?) ORDER BY created_at, thread_id LIMIT ?", split: `SELECT h.head, s.state FROM ${J} WHERE s.status = 'failed' AND (s.created_at, s.thread_id) > (?, ?) ORDER BY s.created_at, s.thread_id LIMIT ?`, args: [0, "", 500] },
  { name: "page (backfill)", v3: "SELECT meta FROM threads WHERE (created_at, thread_id) > (?, ?) ORDER BY created_at, thread_id LIMIT ?", split: `SELECT h.head, s.state FROM ${J} WHERE (h.created_at, h.thread_id) > (?, ?) ORDER BY h.created_at, h.thread_id LIMIT ?`, args: [0, "", 500] },
  { name: "stale", v3: "SELECT meta FROM threads WHERE created_at < ? AND status IN (?, ?, ?)", split: `SELECT h.head, s.state FROM ${J} WHERE h.created_at < ? AND s.status IN (?, ?, ?)`, args: [0, "done", "failed", "cancelled"] },
  { name: "all", v3: "SELECT meta FROM threads ORDER BY created_at DESC", split: `SELECT h.head, s.state FROM ${J} ORDER BY h.created_at DESC`, args: [] },
  { name: "count", v3: "SELECT COUNT(*) FROM threads", split: "SELECT COUNT(*) FROM thread_heads", args: [] },
  { name: "unansweredClarifications", v3: "SELECT meta FROM threads WHERE json_extract(meta, '$.clarification.orderId') IS NOT NULL AND json_extract(meta, '$.turns') = 1", split: `SELECT h.head, s.state FROM ${J} WHERE json_extract(s.state, '$.clarification.orderId') IS NOT NULL AND json_extract(s.state, '$.turns') = 1`, args: [] },
  { name: "channelStatsFromTable", v3: "SELECT COALESCE(channel, 'default'), COUNT(*), MAX(COALESCE(last_activity, created_at)), MAX(COALESCE(content_activity, last_activity, created_at)) FROM threads GROUP BY COALESCE(channel, 'default')", split: "SELECT channel, COUNT(*), MAX(last_activity), MAX(content_activity) FROM thread_states GROUP BY channel", args: [] },
  { name: "channelOutcomesFromTable", v3: "SELECT COALESCE(channel, 'default'), status, COUNT(*) FROM threads GROUP BY COALESCE(channel, 'default'), status", split: "SELECT channel, status, COUNT(*) FROM thread_states GROUP BY channel, status", args: [] },
  { name: "store: threadFile", v3: "SELECT json_extract(meta, '$.file') AS file FROM threads WHERE thread_id = ?", split: "SELECT json_extract(head, '$.file') AS file FROM thread_heads WHERE thread_id = ?", args: ["X"] },
  { name: "store: journal files", v3: "SELECT t.thread_id, json_extract(t.meta, '$.file') FROM threads t", split: "SELECT h.thread_id, json_extract(h.head, '$.file') FROM thread_heads h", args: [] },
  { name: "store: orphan participants", v3: "SELECT 1 FROM thread_participants p WHERE NOT EXISTS (SELECT 1 FROM threads t WHERE t.thread_id = p.thread_id)", split: "SELECT 1 FROM thread_participants p WHERE NOT EXISTS (SELECT 1 FROM thread_heads h WHERE h.thread_id = p.thread_id)", args: [] },
  { name: "replication: open by activity", v3: "SELECT thread_id FROM threads WHERE terminal = 0 ORDER BY last_activity DESC, thread_id LIMIT ?", split: "SELECT thread_id FROM thread_states WHERE terminal = 0 ORDER BY last_activity DESC, thread_id LIMIT ?", args: [500] },
  { name: "replication: closed by activity", v3: "SELECT thread_id FROM threads WHERE terminal = 1 ORDER BY last_activity DESC, thread_id LIMIT ?", split: "SELECT thread_id FROM thread_states WHERE terminal = 1 ORDER BY last_activity DESC, thread_id LIMIT ?", args: [500] },
  { name: "search: backfill page", v3: "SELECT meta FROM threads WHERE thread_id NOT IN (SELECT thread_id FROM search_backfilled_threads) ORDER BY created_at ASC LIMIT ?", split: `SELECT h.head, s.state FROM ${J} WHERE h.thread_id NOT IN (SELECT thread_id FROM search_backfilled_threads) ORDER BY h.created_at ASC LIMIT ?`, args: [200] },
  { name: "search: channel join", v3: "SELECT si.event_id FROM search_index si JOIN threads t ON t.thread_id = si.thread_id WHERE si.search_index MATCH ? AND t.channel = ? ORDER BY si.at DESC LIMIT ?", split: "SELECT si.event_id FROM search_index si JOIN thread_states s ON s.thread_id = si.thread_id WHERE si.search_index MATCH ? AND s.channel = ? ORDER BY si.at DESC LIMIT ?", args: ["abc", "c1", 50] },
];

function plan(db: DatabaseSync, sql: string): string {
  return (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as Array<{ detail: string }>).map((r) => r.detail).join("; ");
}

/** Median of `n` runs of one read, in µs (indicative only: the machine is shared). */
function time(db: DatabaseSync, sql: string, args: unknown[], n = 15): number {
  const s = db.prepare(sql);
  const runs: number[] = [];
  for (let i = 0; i < n; i++) {
    const t0 = process.hrtime.bigint();
    s.all(...(args as never[]));
    runs.push(Number(process.hrtime.bigint() - t0) / 1000);
  }
  return runs.sort((a, b) => a - b)[Math.floor(n / 2)]!;
}

function plans(snapshot: string): string {
  const dir = mkdtempSync(join(tmpdir(), "cafe-plans-"));
  try {
    const v3File = join(dir, "v3.db");
    const splitFile = join(dir, "split.db");
    copyFileSync(snapshot, v3File);
    copyFileSync(snapshot, splitFile);
    const v3 = new DatabaseSync(v3File);
    const split = new DatabaseSync(splitFile);
    split.exec(splitSql());
    for (const db of [v3, split]) db.exec("ANALYZE");
    const lines: string[] = [];
    for (const r of READS) {
      const a = plan(v3, r.v3);
      const b = plan(split, r.split);
      const ta = time(v3, r.v3, r.args);
      const tb = time(split, r.split, r.args);
      lines.push(`${r.name}  [${ta.toFixed(0)} µs → ${tb.toFixed(0)} µs]`, `  v3:    ${a}`, `  split: ${b}`);
    }
    v3.close();
    split.close();
    return lines.join("\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const dir = process.argv[2];
  if (!dir) throw new Error("usage: node scripts/pages-scenarios.ts <recording-dir> [--plans] [--only=a,b]");
  const traces = loadTraces(dir);
  if (process.argv.includes("--plans")) console.log(plans(traces[0]!.snapshot));
  else {
    const only = process.argv.find((a) => a.startsWith("--only="))?.slice("--only=".length).split(",");
    const set: Array<{ name: string; setup: string }> = process.argv.includes("--indexes") ? INDEX_SCENARIOS : SCENARIOS;
    console.log(compare(traces, set.filter((s) => !only || only.some((o) => s.name.startsWith(o)))));
  }
}
