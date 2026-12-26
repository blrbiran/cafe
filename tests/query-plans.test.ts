import { mkdtempSync, rmSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SqlOrderFacts } from "../packages/daemon/src/order-facts.ts";
import type { ThreadEnvelope } from "@cafe/protocol";
import { Store } from "../packages/daemon/src/store.ts";
import { openStore } from "./harness/store.ts";

/**
 * Round 88 (#319 v6 P0): the read and write paths that "must not grow with a Thread's history".
 *
 * The roadmap promises constant-cost exact reads and commit latency that does not slope with the
 * Thread's length. A wall-clock assertion would be machine-dependent and flaky, so this test pins
 * the property that actually causes the slope: the SQLite query plan. A plan that scans
 * the (thread_id, seq) index for a whole Thread is the defect; an index seek is the requirement.
 *
 * This matters because two real regressions shipped exactly this way:
 *   - `MAX(origin_seq)` did not repeat the partial index's predicate, so every append scanned the
 *     Thread's index (0.8 ms at 10k events, 4.9 ms at 50k — measured).
 *   - `readOrderClose`/`readOrderEvents` OR'd two different columns, which forced a Thread scan
 *     (3.1 ms at 10k events — measured).
 */

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

const at = 1_700_000_000_000;

function seeded(count: number): Store {
  const home = mkdtempSync(join(tmpdir(), "cafe-qplan-"));
  const store = openStore(home);
  cleanups.push(() => { store.close(); rmSync(home, { recursive: true, force: true }); });
  const file = store.threadFile("t", at);
  const events: ThreadEnvelope[] = [
    { eventId: "e0", threadId: "t", orderId: "o1", host: "root", at, event: { type: "order.created", order: { orderId: "o1", threadId: "t", from: { id: "cli:1", address: "cli@root", host: "root" }, body: "q", kind: "order", turn: 1, createdAt: at, chain: [], depth: 0, history: [] } } },
    { eventId: "e1", threadId: "t", orderId: "o1", host: "root", at, event: { type: "order.replied", agentId: "a", text: "answer", final: true } },
    { eventId: "e2", threadId: "t", orderId: "o1", host: "root", at, event: { type: "order.closed", status: "done" } },
  ];
  for (const env of events) store.appendEvent(file, env);
  for (let i = 3; i < count; i++) {
    store.appendEvent(file, { eventId: `e${i}`, threadId: "t", orderId: "o1", host: "root", at, event: { type: "order.replied", agentId: "a", text: `filler ${i}`, final: false } });
  }
  return store;
}

/** The plan, with whitespace folded, so an assertion reads as one line. */
function plan(store: Store, sql: string, ...params: unknown[]): string {
  // `Store` keeps its DatabaseSync private on purpose; the plan is a diagnostic of the schema the
  // Store built, so reaching for it here is the point of the test, not an encapsulation break.
  const db = (store as unknown as { db: { prepare(sql: string): { all(...a: unknown[]): Array<{ detail: string }> } } }).db;
  return db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params).map((row) => row.detail).join(" | ").replace(/\s+/g, " ");
}

describe("query plans stay index-bounded as a Thread grows (#319 v6 P0)", () => {
  it("assigns the next origin position with a covering-index seek, not a Thread scan", () => {
    const store = seeded(200);
    // The exact statement `Store.nextOriginSeq` runs. SQLite only uses the partial index when the
    // query repeats its predicate, so this assertion is really "the predicate was not dropped".
    const text = plan(store,
      "SELECT COALESCE(MAX(origin_seq), 0) AS n FROM events WHERE thread_id = ? AND origin_host = ? AND origin_host IS NOT NULL AND origin_seq IS NOT NULL",
      "t", "root");
    expect(text).toContain("events_thread_origin_seq");
    expect(text).not.toContain("sqlite_autoindex_events_2");
  });

  it("reads the last close through per-column indexes, never a Thread scan", () => {
    const store = seeded(200);
    const text = plan(store,
      `SELECT json FROM (
         SELECT seq, json FROM events WHERE thread_id = ? AND order_id = ? AND type = 'order.closed'
         UNION ALL
         SELECT seq, json FROM events WHERE thread_id = ? AND previous_order_id = ? AND type = 'order.replaced'
       ) ORDER BY seq DESC LIMIT 1`,
      "t", "o1", "t", "o1");
    expect(text).toContain("events_order_type_seq");
    expect(text).toContain("events_previous");
    expect(text).not.toMatch(/sqlite_autoindex_events_2 \(thread_id=\?\)(?![^|]*(order|type|previous))/);
  });

  it("reads an Order's own events through per-column indexes", () => {
    const store = seeded(200);
    const text = plan(store,
      `SELECT json FROM (
         SELECT seq, json FROM events WHERE thread_id = ? AND order_id = ?
         UNION ALL
         SELECT seq, json FROM events WHERE thread_id = ? AND previous_order_id = ?
       ) ORDER BY seq`,
      "t", "o1", "t", "o1");
    expect(text).toContain("events_previous");
  });

  it("selects wait prefixes from exact final metadata without scanning progress", () => {
    const store = seeded(200);
    const text = plan(store, `SELECT seq FROM events INDEXED BY events_final_answer
      WHERE thread_id = ? AND order_id = ? AND final_answer = 1 AND seq > ? AND seq < ?
      ORDER BY +seq LIMIT ?`, "t", "o1", 0, 200, 33);
    expect(text).toContain("events_final_answer (thread_id=? AND order_id=? AND final_answer=?)");
    expect(text).not.toMatch(/SCAN (?:TABLE )?events/);
  });

  it("answers the result markers with a point query", () => {
    const store = seeded(200);
    // The exact statements of readOrderResultMarkers and SqlOrderFacts.finalReply. Round 96: with one
    // Order index, `ORDER BY seq` made the planner walk the Thread's (thread_id, seq) index instead.
    for (const sql of [
      "SELECT at FROM events WHERE thread_id = ? AND order_id = ? AND final_answer = 1 ORDER BY +seq DESC LIMIT 1",
      "SELECT json FROM events WHERE thread_id = ? AND order_id = ? AND final_answer = 1 ORDER BY +seq DESC LIMIT 1",
      "SELECT at, seq FROM events WHERE thread_id = ? AND order_id = ? AND final_answer = 1 ORDER BY +seq DESC LIMIT 1",
    ]) {
      const text = plan(store, sql, "t", "o1");
      expect(text).toContain("events_final_answer (thread_id=? AND order_id=? AND final_answer=?)");
    }
    // Round 97: the Order's child closes seek the Order and type, not the Thread.
    const closes = plan(store, "SELECT child_thread_id AS child, seq FROM events WHERE thread_id = ? AND order_id = ? AND type = 'subthread.closed' ORDER BY +seq", "t", "o1");
    expect(closes).toContain("events_order_type_seq");
    expect(closes).not.toContain("sqlite_autoindex_events_2 (thread_id=?)");
  });

  it("seeks the exact parent Order's latest child closure without sorting (#388)", () => {
    const store = seeded(200);
    const file = store.threadFile("t", at);
    store.appendEvent(file, { eventId: "child-e", threadId: "t", orderId: "o1", host: "root", at, event: { type: "subthread.closed", childThreadId: "c", status: "done", summary: "child" } });
    const read = vi.spyOn(store, "readNewestEvent");
    try {
      expect(new SqlOrderFacts(store).latestChildClose(file, "o1", at)?.eventId).toBe("child-e");
      expect(new SqlOrderFacts(store).latestChildClose(file, "o1", at - 1)).toBeUndefined();
      const [, sql, ...params] = read.mock.calls[0]!;
      const text = plan(store, sql, "t", ...params);
      expect(text).toContain("events_order_type_seq (order_id=? AND type=?)");
      expect(text).not.toContain("TEMP B-TREE");
    } finally {
      read.mockRestore();
    }
  });

  it("seeks the Order for a creation, a replacement and filtered delivery evidence (review I3)", () => {
    const store = seeded(200);
    // The exact statements of SqlOrderFacts.creation / replacementOf / deliveryEvidence(threadId set).
    const cases: Array<[string, string, unknown[]]> = [
      ["SELECT json FROM events WHERE thread_id = ? AND order_id = ? AND type IN ('order.created','order.replaced') AND (json_extract(json, '$.event.order.orderId') = ?) ORDER BY +seq DESC LIMIT 1", "events_order_type_seq", ["t", "o1", "o1"]],
      ["SELECT json FROM events WHERE thread_id = ? AND type = 'order.replaced' AND previous_order_id = ? ORDER BY +seq DESC LIMIT 1", "events_previous", ["t", "o1"]],
      ["SELECT json FROM events WHERE thread_id = ? AND order_id = ? AND type = 'order.delivered' AND thread_id = ? AND host = ? AND agent_id = ? ORDER BY +seq DESC LIMIT 1", "events_order_type_seq", ["t", "o1", "t", "h", "a"]],
    ];
    for (const [sql, index, args] of cases) {
      const text = plan(store, sql, ...args);
      expect(text, sql).toContain(index);
      expect(text, sql).not.toContain("sqlite_autoindex_events_2 (thread_id=?)");
    }
  });

  it("keeps the append transaction's own reads plan-stable", () => {
    // Both the Thread's last seq and each assignment check are covered by an index; a missing one
    // turns every append into a scan of the Thread or of `order_assignments`.
    const store = seeded(50);
    expect(plan(store, "SELECT seq FROM events WHERE thread_id = ? ORDER BY seq DESC LIMIT 1", "t")).toContain("sqlite_autoindex_events_2");
    expect(plan(store, "SELECT order_id, thread_id, body_hash, ambiguous FROM order_assignments WHERE assignment_id = ?", "as1")).toContain("USING PRIMARY KEY (assignment_id=?)"); // Round 96: WITHOUT ROWID
  });
});

describe("the derived write paths stay index-bounded (#319 v8 A4/A7)", () => {
  it("answers the reader's final-answer lookup from the partial index", () => {
    const store = seeded(200);
    // The reader's question (later event time wins) is the index's own order: one covering seek.
    expect(plan(store, "SELECT json FROM events WHERE thread_id = ? AND order_id = ? AND final_answer = 1 ORDER BY at DESC, seq DESC LIMIT 1", "t", "o1"))
      .toContain("events_final_answer");
  });
});

describe("staged-event lookups stay index-bounded (#319 v9)", () => {
  it("finds the staged events an arriving event unblocks through the expression index", () => {
    const store = seeded(10);
    const text = plan(store, "SELECT DISTINCT thread_id FROM pending_events WHERE json_extract(missing_authority, '$.id') IN (?, ?, ?)", "e", "o", null);
    expect(text).toContain("pending_events_missing_id");
    expect(text).not.toMatch(/SCAN pending_events\b(?! USING)/);
  });
});

describe("index audit (Round 93)", () => {
  it("drops the four events indexes no plan used, and their readers still seek", () => {
    const store = seeded(50);
    const db = (store as unknown as { db: { prepare(sql: string): { all(...a: unknown[]): unknown[] } } }).db;
    const names = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'events'").all() as { name: string }[]).map((r) => r.name);
    for (const gone of ["events_at", "events_assignment", "events_child", "events_text"]) expect(names).not.toContain(gone);
    const plan = (sql: string) => (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map((r) => r.detail).join(" | ");
    for (const sql of [
      "SELECT json FROM events WHERE thread_id = ? AND order_id = ? AND type = 'order.reported' AND text_hash = ? ORDER BY seq DESC LIMIT 1",
      "SELECT json FROM events WHERE thread_id = ? AND type = 'subthread.closed' AND child_thread_id = ? ORDER BY seq DESC LIMIT 1",
      "SELECT COALESCE(MAX(seq), 0) AS n FROM events WHERE thread_id = ? AND at < ?",
    ]) expect(plan(sql)).toMatch(/^SEARCH events USING (COVERING )?INDEX/);
  });
});

describe("status filters read without a status index that moves on every transition (Round 99, schema v3)", () => {
  function plans(store: Store, status: string, call: (s: Store) => void): string[] {
    const db = (store as unknown as { db: DatabaseSync }).db;
    const sqls: string[] = [];
    const prepare = db.prepare;
    db.prepare = ((sql: string) => { sqls.push(sql); return prepare.call(db, sql); }) as typeof db.prepare;
    try { call(store); } finally { db.prepare = prepare; }
    const sql = sqls.find((s) => /FROM threads WHERE/.test(s) && /status/.test(s))!;
    // SQLite may plan with the bound values, which could hide a statement that only works for one
    // value; bind values that match nothing so the plan shows what the SQL text itself allows.
    const params = Array.from({ length: (sql.match(/\?/g) ?? []).length }, () => `not-${status}`);
    return [sql, plan(store, sql, ...params)];
  }

  it("has no full status index, and pages failed/cancelled through the partial one and open statuses through the open index", () => {
    const store = seeded(10);
    const db = (store as unknown as { db: DatabaseSync }).db;
    expect(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'threads_status_created_id'").get()).toBeUndefined();
    expect(plans(store, "failed", (s) => s.threads.list(10, { status: "failed" }))[1]).toContain("threads_failed_created");
    expect(plans(store, "cancelled", (s) => s.threads.list(10, { status: "cancelled" }))[1]).toContain("threads_cancelled_created");
    expect(plans(store, "working", (s) => s.threads.list(10, { status: "working" }))[1]).toContain("threads_open_created");
  });

  // #319 v17 §3.C: `IN (subquery)` materialised and sorted every Thread the Agent joined (55.9 ms at
  // 10k Threads); `EXISTS` seeks the Thread's creation order and stops at the page (1.8 ms).
  it("lists an Agent's Threads through the creation index with an EXISTS probe, never a temp sort", () => {
    const store = seeded(10);
    const db = (store as unknown as { db: DatabaseSync }).db;
    const sqls: string[] = [];
    const prepare = db.prepare;
    db.prepare = ((sql: string) => { sqls.push(sql); return prepare.call(db, sql); }) as typeof db.prepare;
    try { store.threads.list(10, { agent: "a@solo", channel: "c" }); } finally { db.prepare = prepare; }
    const sql = sqls.find((s) => /FROM threads WHERE/.test(s) && /thread_participants/.test(s))!;
    const text = plan(store, sql, 1, "c", "a@solo", 10);
    expect(text).toContain("threads_channel_created_id");
    expect(text).not.toContain("TEMP B-TREE");
  });
});
