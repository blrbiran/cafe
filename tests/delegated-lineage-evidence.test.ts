import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import type { Order, ThreadEnvelope } from "@cafe/protocol";
import { expect, it } from "vitest";
import { applyThreadState, newThreadMeta } from "../packages/daemon/src/domain/thread-state.ts";
import { SqlOrderFacts } from "../packages/daemon/src/order-facts.ts";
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
  parent?: [string, string]; done?: boolean; replaces?: string; host?: string;
} = {}): string {
  const prior = store.threads.get(threadId);
  const file = prior?.file ?? store.threadFile(threadId, at);
  const host = opts.host ?? "root";
  const order: Order = {
    threadId, orderId, createdAt: at, turn: (prior?.turns ?? 0) + 1,
    from: { id: `cli:${host}`, address: `cli@${host}`, host },
    body: orderId, kind: "order", chain: [], depth: opts.parent ? 1 : 0, history: [],
    ...(opts.parent ? { parentThreadId: opts.parent[0], parentOrderId: opts.parent[1] } : {}),
  };
  const created: ThreadEnvelope = {
    eventId: `created-${orderId}`, threadId, orderId, at, host,
    event: opts.replaces ? {
      type: "order.replaced", previousOrderId: opts.replaces, order, assignments: [],
      decision: { targets: ["agent"], mode: "unicast", reason: "fixture", router: "explicit", candidates: [] },
    } : { type: "order.created", order },
  };
  const meta = prior ?? newThreadMeta(created, file, (body) => body);
  store.appendEvent(file, created);
  applyThreadState(meta, created, () => undefined, (body) => body);
  if (opts.done) {
    const closed: ThreadEnvelope = {
      eventId: `closed-${orderId}`, threadId, orderId, at, host, event: { type: "order.closed", status: "done" },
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

it("preserves an exact sibling cursor across ties and bounds work with a candidate index", () => {
  const { db } = scratch();
  db.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i + 1 FROM n WHERE i < 4096)
    INSERT INTO threads(thread_id, created_at, status, parent_thread_id, parent_order_id, meta)
    SELECT printf('tied-%04d', i), 100, 'working', 'parent', 'run-1', '{}' FROM n WHERE i <= 2048
    UNION ALL SELECT 'older', 99, 'working', 'parent', 'run-1', '{}'
    UNION ALL SELECT printf('other-turn-%04d', i), 100, 'working', 'parent', 'run-2', '{}' FROM n
    UNION ALL SELECT printf('other-thread-%04d', i), 100, 'working', 'other-parent', 'run-1', '{}' FROM n`);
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
