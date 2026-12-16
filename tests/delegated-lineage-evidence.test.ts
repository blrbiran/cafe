import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { Order, ThreadEnvelope } from "@cafe/protocol";
import { expect, it, vi } from "vitest";
import { applyThreadState, newThreadMeta } from "../packages/daemon/src/domain/thread-state.ts";
import { SqlOrderFacts } from "../packages/daemon/src/order-facts.ts";
import { observeDeleteDependencies, retainDependencyThreads } from "../packages/daemon/src/order-dependencies.ts";
import type { Store } from "../packages/daemon/src/store.ts";
import { tempDir, useCleanup } from "./helpers.ts";
import { openStore } from "./harness/store.ts";

// #399/#401: isolated read-side experiments against the production Store schema.
const cleanup = useCleanup();

function scratch() {
  const store = openStore(tempDir(cleanup, "cafe-lineage-"));
  cleanup.push(() => store.close());
  return { store, db: (store as unknown as { db: DatabaseSync }).db, facts: new SqlOrderFacts(store) };
}

function explain(db: DatabaseSync, sql: string, ...args: SQLInputValue[]): string {
  return db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args).map(({ detail }) => detail).join(" | ");
}

function turn(store: Store, threadId: string, orderId: string, at: number, opts: {
  parent?: [string, string]; done?: boolean; cancelled?: boolean; replaces?: string; host?: string; needsHuman?: boolean;
} = {}): string {
  const prior = store.threads.get(threadId);
  const file = prior?.file ?? store.threadFile(threadId, at);
  const host = opts.host ?? "root";
  const order: Order = {
    threadId, orderId, createdAt: at, turn: (prior?.turns ?? 0) + 1,
    from: { id: `cli:${host}`, address: `cli@${host}`, host },
    body: orderId, kind: "order", chain: [], depth: opts.parent ? 1 : 0, history: [],
    ...(opts.needsHuman ? { needsHuman: true as const } : {}),
    ...(opts.parent ? { parentThreadId: opts.parent[0], parentOrderId: opts.parent[1] } : {}),
  };
  const created: ThreadEnvelope = {
    eventId: `created-${threadId}-${orderId}`, threadId, orderId, at, host,
    event: opts.replaces ? {
      type: "order.replaced", previousOrderId: opts.replaces, order, assignments: [],
      decision: { targets: ["agent"], mode: "unicast", reason: "fixture", router: "explicit", candidates: [] },
    } : { type: "order.created", order },
  };
  const meta = prior ?? newThreadMeta(created, file, (body) => body);
  store.appendEvent(file, created);
  applyThreadState(meta, created, () => undefined, (body) => body);
  if (opts.done || opts.cancelled) {
    const closed: ThreadEnvelope = {
      eventId: `closed-${orderId}`, threadId, orderId, at, host, event: { type: "order.closed", status: opts.cancelled ? "cancelled" : "done" },
    };
    store.appendEvent(file, closed);
    applyThreadState(meta, closed, () => undefined, (body) => body);
  }
  store.putThread({ ...meta, lastActivityAt: at });
  return file;
}

const distinctTurns = `SELECT DISTINCT parent_order_id FROM threads
  WHERE parent_thread_id = ? AND parent_order_id IS NOT NULL ORDER BY parent_order_id LIMIT ?`;
const nextTurn = `SELECT parent_order_id FROM threads
  WHERE parent_thread_id = ? AND parent_order_id > ? ORDER BY parent_order_id LIMIT 1`;

it("finds historical outgoing turns through retained edges and loses the upstream link after retention", () => {
  const { store, db, facts } = scratch();
  turn(store, "root", "r1", 10, { done: true });
  // The scratch Store represents retained rows from two owners. There is no parent-owned
  // subthread.closed event for this branch, as can happen when its child closes off-host.
  const linked = { parent: ["root", "r1"] as [string, string], host: "delegate" };
  const file = turn(store, "middle", "m1", 20, { ...linked, done: true });
  turn(store, "middle", "m2", 25, linked);
  turn(store, "middle", "m3", 30, { ...linked, replaces: "m2", done: true });
  turn(store, "middle", "m4", 40, { ...linked, done: true });
  turn(store, "root", "r2", 50, { done: true });
  const leaf = turn(store, "leaf-a", "a1", 60, { parent: ["middle", "m1"] });
  turn(store, "leaf-b", "b1", 61, { parent: ["middle", "m3"] });
  turn(store, "later", "l1", 62, { parent: ["root", "r2"] });

  const children = (id: string, order: string) => store.threads.listByParentOrder(id, order).map((row) => row.orderId);
  expect(children("root", "r1")).toEqual(["m4"]);
  expect(children("middle", "m4")).toEqual([]);
  expect(db.prepare(distinctTurns).all("middle", 8).map((row) => row.parent_order_id)).toEqual(["m1", "m3"]);
  expect(explain(db, distinctTurns, "middle", 8)).toContain("COVERING INDEX threads_children_order");
  const firstTurn = nextTurn.replace("parent_order_id > ?", "parent_order_id IS NOT NULL");
  expect(db.prepare(firstTurn).get("middle")?.parent_order_id).toBe("m1");
  expect(db.prepare(nextTurn).get("middle", "m1")?.parent_order_id).toBe("m3");
  expect(db.prepare(nextTurn).get("middle", "m3")).toBeUndefined();
  expect(explain(db, nextTurn, "middle", "m1")).toContain("parent_order_id>?");
  for (const [id, type, child] of [["m1", "order.created", "a1"], ["m3", "order.replaced", "b1"]] as const) {
    expect(facts.creation(file, id)?.event).toMatchObject({ type, order: {
      threadId: "middle", orderId: id, parentThreadId: "root", parentOrderId: "r1", from: { host: "delegate" },
    } });
    expect(children("middle", id)).toEqual([child]);
  }
  expect(facts.creation(file, "m2")?.event.type).toBe("order.created");
  expect(facts.creation(leaf, "m1")).toBeUndefined();

  const stale = store.threads.stale(45);
  expect(stale.map((row) => row.threadId)).toEqual(["middle"]);
  store.deleteThreads(stale, "retention");
  expect(children("root", "r1")).toEqual([]);
  expect(children("root", "r2")).toEqual(["l1"]);
  expect(facts.creation(file, "m1")).toBeUndefined();
  expect(children("middle", "m1")).toEqual(["a1"]);
  expect(facts.creation(leaf, "a1")?.event).toMatchObject({ order: { parentThreadId: "middle", parentOrderId: "m1" } });
  expect(db.prepare("SELECT reason, orders FROM deleted_threads WHERE thread_id = ? AND origin_host = ''").get("middle"))
    .toEqual({ reason: "retention", orders: null });
});

it("protects a retained legacy linked turn hidden by the Thread's original parent index", () => {
  const { store } = scratch();
  turn(store, "root", "run", 10, { done: true });
  turn(store, "child", "unlinked", 20, { done: true });
  turn(store, "child", "linked", 30, { parent: ["root", "run"] });
  expect(store.threads.listByParentOrder("root", "run")).toEqual([]);
  expect(observeDeleteDependencies(store, store.threads.get("root")!)).toEqual({
    kind: "dependent", witness: { kind: "work", threadId: "child", orderId: "linked" },
  });
});

it("protects a published question on a legacy turn whose parent is missing from the index", () => {
  const { store } = scratch();
  turn(store, "root", "run", 10, { done: true });
  turn(store, "child", "unlinked", 20, { done: true });
  turn(store, "child", "linked", 30, { parent: ["root", "run"], done: true });
  expect(store.loadPendingQuestions()).toEqual([]);
  turn(store, "question-thread", "question", 40, { parent: ["child", "linked"], done: true, needsHuman: true });
  expect(store.threads.listByParentOrder("root", "run")).toEqual([]);
  expect(observeDeleteDependencies(store, store.threads.get("root")!)).toEqual({
    kind: "dependent", witness: { kind: "clarification", threadId: "question-thread", orderId: "question" },
  });
});

it("does not erase a committed answer missing from the current Thread projection", () => {
  const { store } = scratch();
  turn(store, "root", "run", 10, { done: true });
  const file = turn(store, "child", "question", 20, { parent: ["root", "run"], done: true, needsHuman: true });
  const published = store.threads.get("child")!;
  const answer: ThreadEnvelope = {
    eventId: "accepted-answer", threadId: "child", orderId: "answer", host: "root", at: 30,
    event: { type: "order.created", order: { kind: "order", body: "answer", chain: [], depth: 1, history: [], turn: 2, createdAt: 30,
      threadId: "child", orderId: "answer", from: published.from, parentThreadId: "root", parentOrderId: "run", clarificationRecipient: published.from } },
  };
  store.appendEvent(file, answer);
  expect(observeDeleteDependencies(store, published)).toEqual({
    kind: "dependent", witness: { kind: "work", threadId: "child", orderId: "answer" },
  });
});

function seedWideSiblings(db: DatabaseSync): void {
  db.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i + 1 FROM n WHERE i < 4096)
    INSERT INTO threads(thread_id, created_at, status, parent_thread_id, parent_order_id, meta)
    SELECT printf('tied-%04d', i), 100, 'working', 'parent', 'run-1', '{}' FROM n WHERE i <= 2048
    UNION ALL SELECT 'older', 99, 'working', 'parent', 'run-1', '{}'
    UNION ALL SELECT printf('other-turn-%04d', i), 100, 'working', 'parent', 'run-2', '{}' FROM n
    UNION ALL SELECT printf('other-thread-%04d', i), 100, 'working', 'other-parent', 'run-1', '{}' FROM n`);
}

it("preserves an exact sibling cursor across ties and bounds work with a candidate index", () => {
  const { db } = scratch();
  seedWideSiblings(db);
  const select = `SELECT thread_id, created_at FROM threads WHERE parent_thread_id = ? AND parent_order_id = ?`;
  const args = ["parent", "run-1"] as const;
  const order = "ORDER BY created_at DESC, thread_id DESC LIMIT ?";
  const first = `${select} ${order}`;
  const rest = `${select} AND (created_at, thread_id) < (?, ?) ${order}`;
  const read = (sql: string, ...params: SQLInputValue[]) => db.prepare(sql).all(...params) as { thread_id: string; created_at: number }[];
  let rows = read(first, ...args, 33);
  expect(rows[0]?.thread_id).toBe("tied-2048");
  expect(rows[31]?.thread_id).toBe("tied-2017");
  expect(rows[32]?.thread_id).toBe("tied-2016");
  expect(read(`${select} AND created_at < ? ${order}`, ...args, 100, 33).map((row) => row.thread_id)).toEqual(["older"]);
  const paged: string[] = [];
  while (rows.length) {
    const page = rows.slice(0, 32);
    paged.push(...page.map((row) => row.thread_id));
    const cursor = page.at(-1)!;
    rows = rows.length > 32 ? read(rest, ...args, cursor.created_at, cursor.thread_id, 33) : [];
  }
  expect(paged).toEqual([...Array.from({ length: 2048 }, (_, i) => `tied-${String(2048 - i).padStart(4, "0")}`), "older"]);

  let visits = 0;
  db.function("count_visit", () => { visits++; return 1; });
  // The probe counts predicate evaluations in the exact range. Verify that adding it does not
  // change the selected index or sort. It is a row-work diagnostic, not a timing measurement.
  const measured = (sql: string, before: string, params: SQLInputValue[]) => {
    visits = 0;
    const query = sql.replace(before, `AND count_visit() ${before}`);
    const plan = (text: string) => db.prepare(`EXPLAIN QUERY PLAN ${text}`).all(...params).map(({ detail }) => detail);
    expect(plan(query)).toEqual(plan(sql));
    const result = db.prepare(query).all(...params);
    return { rows: result.length, visits };
  };
  const cursor = [...args, 100, "tied-2017", 33] as const;
  expect(measured(nextTurn, "ORDER BY", ["parent", "run-1"])).toEqual({ rows: 1, visits: 1 });

  const continued = read(rest, ...cursor);
  expect(continued[0]?.thread_id).toBe("tied-2016");
  db.prepare("DELETE FROM threads WHERE thread_id = ?").run("tied-2017");
  expect(read(rest, ...cursor)).toEqual(continued);

  // Prototype a replacement for this fixture only: the proposed key widens the existing
  // partial index, rather than maintaining two near-identical indexes in product.
  db.exec(`DROP INDEX threads_children_order;
    CREATE INDEX threads_children_order ON threads(parent_thread_id, parent_order_id, created_at DESC, thread_id DESC)
    WHERE parent_thread_id IS NOT NULL`);
  expect(explain(db, rest, ...cursor)).toContain("COVERING INDEX threads_children_order");
  expect(explain(db, rest, ...cursor)).not.toContain("TEMP B-TREE");
  expect(read(rest, ...cursor)).toEqual(continued);
  expect(measured(first, "ORDER BY", [...args, 33])).toEqual({ rows: 33, visits: 33 });
  const tail = measured(rest, "AND (created_at", [...args, 100, "tied-0002", 33]);
  expect(tail.rows).toBe(2);
  expect(tail.visits).toBeLessThanOrEqual(3); // SQLite may evaluate the exclusive cursor itself.
});

it("seeks deep within exact sibling ties on the existing index", () => {
  const { db } = scratch();
  seedWideSiblings(db);
  const select = `SELECT CAST(rowid AS TEXT) AS rowKey, created_at AS at, thread_id AS id
    FROM threads WHERE parent_thread_id = ? AND parent_order_id = ?`;
  const order = "ORDER BY created_at DESC, rowid LIMIT ?";
  const sameTime = `${select} AND created_at = ? AND rowid > ? ORDER BY rowid LIMIT ?`;
  const older = `${select} AND created_at < ? ${order}`;
  type Row = { rowKey: string; at: number; id: string };
  const args = ["parent", "run-1"] as const;
  const read = (sql: string, ...params: SQLInputValue[]) => db.prepare(sql).all(...args, ...params) as Row[];
  const page = (limit: number, after?: Row): Row[] => {
    if (!after) return read(`${select} ${order}`, limit);
    const tied = read(sameTime, after.at, BigInt(after.rowKey), limit);
    return tied.length === limit ? tied : [...tied, ...read(older, after.at, limit - tied.length)];
  };
  db.prepare("UPDATE threads SET rowid = ? WHERE thread_id = ?").run(9_007_199_254_740_993n, "tied-2047");
  db.prepare("UPDATE threads SET rowid = ? WHERE thread_id = ?").run(9_007_199_254_740_994n, "tied-2048");
  const first = page(32);
  expect(first).toHaveLength(32);
  expect(first[0]?.id).toBe("tied-0001");
  const second = page(32, first[31]);
  expect(second).toHaveLength(32);
  expect(second[0]?.id).toBe("tied-0033");
  expect(second[31]?.id).toBe("tied-0064");
  const anchor = db.prepare(`SELECT CAST(rowid AS TEXT) AS rowKey, created_at AS at, thread_id AS id
    FROM threads WHERE thread_id = ?`).get("tied-2046") as Row;
  const seek = [...args, anchor.at, BigInt(anchor.rowKey), 33];
  const tail = page(33, anchor);
  expect(tail.map(({ rowKey, id }) => [rowKey, id]).slice(0, 2)).toEqual([
    ["9007199254740993", "tied-2047"], ["9007199254740994", "tied-2048"],
  ]);
  expect(tail.map(({ id }) => id)).toEqual(["tied-2047", "tied-2048", "older"]);
  expect(page(33, tail[0]).map(({ id }) => id)).toEqual(["tied-2048", "older"]);
  expect(page(33, tail[2])).toEqual([]);
  const olderArgs = [...args, 100, 31];
  expect(explain(db, sameTime, ...seek)).toContain("created_at=? AND rowid>?");
  expect(explain(db, older, ...olderArgs)).toContain("created_at<?");
  let visits = 0;
  db.function("count_visit", () => { visits++; return 1; });
  for (const [sql, params] of [[sameTime, seek], [older, olderArgs]] as const) {
    const measured = sql.replace("ORDER BY", "AND count_visit() ORDER BY");
    const plan = explain(db, sql, ...params);
    expect(plan).not.toContain("TEMP B-TREE");
    expect(explain(db, measured, ...params)).toBe(plan);
    db.prepare(measured).all(...params);
  }
  expect(visits).toBe(3);
  db.prepare("DELETE FROM threads WHERE thread_id = ?").run("tied-2046");
  expect(page(33, anchor)).toEqual(tail);

  // Negative control: independent writes may reuse the highest rowid. A continuation from
  // an earlier observation would miss a newly present child at exactly that position.
  db.exec(`DELETE FROM threads WHERE thread_id = 'tied-2048';
    INSERT INTO threads(thread_id, created_at, status, parent_thread_id, parent_order_id, meta)
    VALUES ('new-sibling', 100, 'working', 'parent', 'run-1', '{}')`);
  expect(page(1, tail[0])[0]).toMatchObject({ rowKey: tail[1]?.rowKey, id: "new-sibling" });
  expect(page(1, tail[1])[0]?.id).toBe("older");
});

it("bounds creation evidence before filtering colliding Order IDs", () => {
  const { store, db, facts } = scratch();
  const parent: [string, string] = ["origin", "run"];
  turn(store, "child", "first", 5, { parent });
  const file = turn(store, "child", "collides", 6, { parent, replaces: "first" });
  // Fetch both creation kinds. A replacement may be the only creation of this turn.
  const range = `SELECT json FROM events WHERE order_id = ? AND type = ? ORDER BY seq DESC LIMIT ?`;
  const observe = (threadId: string) => {
    let overBudget = false;
    const found: ThreadEnvelope[] = [];
    for (const type of ["order.created", "order.replaced"] as const) {
      const params = ["collides", type, 5] as const;
      const plan = explain(db, range, ...params);
      expect(plan).toContain("events_order_type_seq (order_id=? AND type=?)");
      expect(plan).not.toContain("TEMP B-TREE");
      const rows = db.prepare(range).all(...params);
      overBudget ||= rows.length > 4;
      for (const row of rows.slice(0, 4)) {
        const env = JSON.parse(String(row.json)) as ThreadEnvelope;
        const event = env.event;
        if (env.threadId === threadId && env.orderId === "collides" && env.host === "root" &&
            (event.type === "order.created" || event.type === "order.replaced") &&
            event.order.threadId === threadId && event.order.orderId === env.orderId && event.order.from.host === env.host &&
            event.order.parentThreadId === parent[0] && event.order.parentOrderId === parent[1]) found.push(env);
      }
    }
    return { found: found.map((env) => env.event.type), overBudget };
  };
  turn(store, "other", "previous-other", 7, { parent, done: true });
  turn(store, "other", "collides", 8, { parent, replaces: "previous-other" });
  const firstReplacement = JSON.parse(String(db.prepare(range).get("collides", "order.replaced", 1)?.json)) as ThreadEnvelope;
  expect(firstReplacement.threadId).toBe("other");
  expect(observe("child")).toEqual({ found: ["order.replaced"], overBudget: false });
  for (let i = 0; i < 6; i++) {
    const threadId = `collision-${i}`;
    turn(store, threadId, `first-${i}`, 10 + i * 3, { done: true });
    turn(store, threadId, `previous-${i}`, 11 + i * 3);
    turn(store, threadId, "collides", 12 + i * 3, { replaces: `previous-${i}` });
  }
  expect(observe("child")).toEqual({ found: [], overBudget: true });
  expect(facts.creation(file, "collides")?.event.type).toBe("order.replaced");
});

it("keeps the cancellation evidence until the published question is eligible for the same prune", () => {
  const { store } = scratch();
  turn(store, "cancelled", "run", 1, { cancelled: true });
  turn(store, "question", "publish", 3, { parent: ["cancelled", "run"], needsHuman: true, done: true });
  expect(retainDependencyThreads(store, store.threads.stale(2), [])).toEqual([]);
  expect(observeDeleteDependencies(store, store.threads.get("question")!)).toEqual({ kind: "exhausted" });
  expect(retainDependencyThreads(store, store.threads.stale(4), []).map((row) => row.threadId).sort()).toEqual(["cancelled", "question"]);
});

it("does not pin old history from a clarification with contradictory parent evidence", () => {
  const { store } = scratch();
  turn(store, "root", "run", 1, { done: true });
  turn(store, "question", "publish", 2, { parent: ["root", "run"], needsHuman: true, done: true });
  const question = store.threads.get("question")!;
  store.putThread({ ...question, parentThreadId: "wrong", parentOrderId: "other-run" });
  expect(store.pendingQuestionIds()).toContain("question");
  const candidates = store.threads.stale(3);
  expect(retainDependencyThreads(store, candidates, []).map((row) => row.threadId).sort()).toEqual(["question", "root"]);
});

it("checks each exact ancestor once across a retention batch with many unrelated open Orders", () => {
  const { store } = scratch();
  store.transaction(() => {
    turn(store, "root", "run", 1, { done: true });
    for (let i = 0; i < 1_025; i++) turn(store, `active-${i}`, `unlinked-order-${i}`, 4);
    for (let i = 0; i < 64; i++) {
      turn(store, `stale-${i}`, `stale-order-${i}`, 2, { done: true });
      turn(store, `leaf-${i}`, `leaf-order-${i}`, 5, { parent: ["root", "run"] });
    }
  });
  const readCreation = vi.spyOn(store, "dependencyCreation");
  try {
    const candidates = store.threads.stale(3);
    expect(retainDependencyThreads(store, candidates, []).map((row) => row.threadId).sort())
      .toEqual(Array.from({ length: 64 }, (_, i) => `stale-${i}`).sort());
    expect(readCreation.mock.calls.filter(([threadId, orderId]) => threadId === "root" && orderId === "run")).toHaveLength(1);
    expect(readCreation.mock.calls.length).toBeLessThanOrEqual(1_025 + 64 + 1);
  } finally {
    readCreation.mockRestore();
  }
});

it("keeps dependency observation on a committed Store snapshot", () => {
  const { store } = scratch();
  turn(store, "root", "r1", 10, { done: true });
  const other = new DatabaseSync(join(store.home, "cafe.db"), { readOnly: true });
  cleanup.push(() => other.close());
  const count = () => other.prepare(`SELECT count(*) AS n FROM threads WHERE parent_thread_id = 'root' AND parent_order_id = 'r1'`).get()?.n;
  other.exec("BEGIN");
  expect(count()).toBe(0);
  store.group(() => turn(store, "child", "c1", 20, { parent: ["root", "r1"] }));
  expect(store.inGroup).toBe(true);
  expect(store.threads.listByParentOrder("root", "r1").map(({ threadId }) => threadId)).toEqual(["child"]);
  expect(count()).toBe(0);
  expect(store.commitGroup()).toBe(true);
  expect(count()).toBe(0); // COMMIT on the writer does not move a pinned reader's view.
  other.exec("COMMIT");
  expect(count()).toBe(1);
});
