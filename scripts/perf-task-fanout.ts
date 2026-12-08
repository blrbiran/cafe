/** Scratch-only comparison for the current Thread's truncated task status. No listener or model. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projectThreadTaskStatus, type ThreadMeta } from "@cafe/protocol";
import { Store } from "../packages/daemon/src/store.ts";

const args = process.argv.slice(2);
assert(args.length === 0 || (args.length === 1 && args[0] === "--check-only"), "usage: node scripts/perf-task-fanout.ts [--check-only]");
const timed = args.length === 0;
const cap = 10_000;
const at = 1_735_689_600_000;
const meta = (threadId: string, props: Partial<ThreadMeta> = {}): ThreadMeta => ({
  threadId, orderId: `order-${threadId}`, file: "/no-fixture-journal", createdAt: at,
  from: { id: "cli:fixture", address: "cli@fixture", host: "fixture" }, status: "done", kind: "order",
  targets: [], turns: 1, summary: threadId, summaryTurn: 1, replies: [], declines: [], ...props,
});
const child = (p: ThreadMeta, id: number, props: Partial<ThreadMeta> = {}) => meta(`${p.threadId}-${String(id).padStart(5, "0")}`, {
  parentThreadId: p.threadId, parentOrderId: p.orderId, replies: [{ agentId: "fixture", text: "答".repeat(200), at }], ...props,
});
const parents = Array.from({ length: 200 }, (_, i) => meta(`p${i}`, { status: i === 1 ? "cancelled" : "done" }));
const high = parents.slice(0, 4);
const unanswered = { orderId: "question", question: "choose" };
const home = mkdtempSync(join(tmpdir(), "cafe-task-fanout-"));
let store: Store | undefined;
try {
  const s = store = new Store(home);
  const db = s["db"];
  function transaction(run: () => void) {
    db.exec("BEGIN IMMEDIATE");
    try { run(); db.exec("COMMIT"); } catch (error) { db.exec("ROLLBACK"); throw error; }
  }
  transaction(() => {
    for (const p of parents) s.putThread(p);
    for (const [index, p] of high.entries()) for (let i = 0; i <= cap; i++) {
      s.putThread(child(p, i, i === 0 ? { status: "working" }
        : i === 10 && index === 1 ? { status: "working", clarification: unanswered, turns: 2, parentOrderId: "prior-turn" }
        : i === 10 && index === 2 ? { status: "working", clarification: unanswered }
        : i === 10 && index === 3 ? { status: "working" } : {}));
    }
    for (const p of parents.slice(high.length)) s.putThread(child(p, 1, { status: "working" }));
  });
  const select = (p: ThreadMeta) => s.threads.listByParent(p.threadId, cap);
  const reduce = (p: ThreadMeta, rows = select(p)) => projectThreadTaskStatus(p, rows, rows.length >= cap);
  const legacy = () => parents.map((p) => reduce(p));
  const expected = ["unknown", "working", "unknown", "working", ...parents.slice(4).map(() => "working")];
  const n = db.prepare("SELECT COUNT(*) AS n FROM threads WHERE parent_thread_id IS NOT NULL").get();
  assert.equal(n?.n, high.length * (cap + 1) + parents.length - high.length);

  function measure(read: () => (string | undefined)[]) {
    assert.deepEqual(read(), expected);
    if (!timed) return undefined;
    const ms: number[] = [];
    let maxAfterMinusBeforeRss = 0;
    for (let i = 0; i < 9; i++) {
      const before = process.memoryUsage.rss();
      const start = performance.now();
      const result = read();
      ms.push(performance.now() - start);
      maxAfterMinusBeforeRss = Math.max(maxAfterMinusBeforeRss, process.memoryUsage.rss() - before);
      assert.deepEqual(result, expected);
    }
    ms.sort((a, b) => a - b);
    return { medianMs: ms[4], maxMs: ms.at(-1), maxAfterMinusBeforeRss };
  }
  const baseline = measure(legacy);
  db.exec("CREATE INDEX probe_sorted_children ON threads(parent_thread_id, created_at DESC, thread_id DESC)");
  const plan = db.prepare("EXPLAIN QUERY PLAN SELECT meta, created_at, thread_id FROM threads WHERE parent_thread_id = ? ORDER BY created_at DESC, thread_id DESC LIMIT ?").all(high[0]!.threadId, cap).map((r) => r.detail);
  assert(plan.some((detail) => String(detail).includes("probe_sorted_children")) && plan.every((detail) => !String(detail).includes("TEMP B-TREE")), JSON.stringify(plan));
  const sorted = measure(legacy);

  // The scratch indexes and summary share the same SQLite transaction as each fixture mutation.
  // For valid ThreadMeta, this predicate is the current Thread reducer's linked-open test.
  const eligible = "status IN ('routing','delivering','working') AND (json_extract(meta, '$.clarification') IS NULL OR json_extract(meta, '$.turns') > 1)";
  db.exec(`CREATE INDEX probe_open_children ON threads(parent_thread_id, created_at DESC, thread_id DESC) WHERE ${eligible};
           CREATE TABLE probe_bounds (parent TEXT PRIMARY KEY, n INTEGER NOT NULL, at INTEGER, id TEXT)`);
  const write = db.prepare("INSERT OR REPLACE INTO probe_bounds VALUES (?, ?, ?, ?)");
  const read = db.prepare("SELECT n, at, id FROM probe_bounds WHERE parent = ?");
  const oldest = db.prepare("SELECT created_at AS at, thread_id AS id FROM threads WHERE parent_thread_id = ? ORDER BY created_at, thread_id LIMIT 1");
  const newer = db.prepare("SELECT created_at AS at, thread_id AS id FROM threads WHERE parent_thread_id = ? AND (created_at, thread_id) > (?, ?) ORDER BY created_at, thread_id LIMIT 1");
  const older = db.prepare("SELECT created_at AS at, thread_id AS id FROM threads WHERE parent_thread_id = ? AND (created_at, thread_id) < (?, ?) ORDER BY created_at DESC, thread_id DESC LIMIT 1");
  const open = db.prepare(`SELECT 1 AS yes FROM threads INDEXED BY probe_open_children WHERE parent_thread_id = ? AND (created_at, thread_id) >= (?, ?) AND ${eligible} LIMIT 1`);
  const deleteChild = db.prepare("DELETE FROM threads WHERE thread_id = ? AND parent_thread_id = ?");
  type Key = { at: number; id: string };
  function boundary(p: ThreadMeta) {
    const row = read.get(p.threadId) as { n: number; at: number | null; id: string | null } | undefined;
    assert(row && (row.n >= cap ? row.at !== null && row.id !== null : row.at === null && row.id === null), "missing or incomplete cutoff stamp");
    return row;
  }
  for (const p of high) {
    const cutoff = select(p).at(-1)!;
    assert.equal(cutoff.threadId, child(p, 1).threadId);
    write.run(p.threadId, cap + 1, cutoff.createdAt, cutoff.threadId);
  }
  const candidate = (p: ThreadMeta) => {
    const { n, at, id } = boundary(p);
    if (n < cap) return reduce(p);
    return open.get(p.threadId, at, id) ? "working" : p.status === "failed" || p.status === "cancelled" ? p.status : "unknown";
  };
  // The 196 sparse parents always use their ordinary read. The measured change is only the hot branch.
  const measured = measure(() => [...high.map(candidate), ...parents.slice(4).map((p) => reduce(p))]);
  const mutations: Array<{ operation: string; ms: number }> = [];
  // Fixtures have ASCII ids, so JS comparison and the SQLite binary collation agree here.
  function mutate(p: ThreadMeta, c: ThreadMeta, operation: "insert" | "delete" | "update") {
    const start = performance.now();
    transaction(() => {
      const b = boundary(p);
      const delta = operation === "insert" ? 1 : operation === "delete" ? -1 : 0;
      if (operation === "delete") assert.equal(deleteChild.run(c.threadId, p.threadId).changes, 1);
      else s.putThread(c);
      if (!delta) return; // The partial index maintains the new open membership.
      const n = b.n + delta;
      let key: Key | undefined;
      if (n >= cap) {
        if (b.n < cap) key = oldest.get(p.threadId) as Key | undefined;
        else {
          assert(b.at !== null && b.id !== null);
          const atOrAhead = c.createdAt > b.at || (c.createdAt === b.at && c.threadId >= b.id);
          key = atOrAhead
            ? (delta > 0 ? newer : older).get(p.threadId, b.at, b.id) as Key | undefined
            : { at: b.at, id: b.id };
        }
        assert(key, "failed to update cutoff stamp");
      }
      write.run(p.threadId, n, key?.at ?? null, key?.id ?? null);
    });
    mutations.push({ operation, ms: performance.now() - start });
  }
  function check(p: ThreadMeta, expectedCount: number) {
    const { n, at, id } = boundary(p);
    const rows = select(p);
    assert.equal(n, expectedCount);
    assert.equal(rows.length, Math.min(n, cap));
    assert.deepEqual({ at, id }, n < cap ? { at: null, id: null } : { at: rows.at(-1)!.createdAt, id: rows.at(-1)!.threadId });
    assert.equal(candidate(p), reduce(p, rows));
  }
  const p = high[0]!;
  check(p, cap + 1);
  write.run(p.threadId, cap + 1, at, child(p, 2).threadId);
  assert.throws(() => check(p, cap + 1), /deepStrictEqual|deep-equal/);
  write.run(p.threadId, cap + 1, at, child(p, 1).threadId);
  mutate(p, child(p, 1), "delete"); // exactly at the old cutoff; the old outside open child enters.
  check(p, cap);
  assert.equal(candidate(p), "working");
  mutate(p, child(p, 0), "delete");
  check(p, cap - 1);
  mutate(p, child(p, 1), "insert");
  check(p, cap);
  mutate(p, child(p, cap + 1), "insert");
  check(p, cap + 1);
  mutate(p, child(p, 0, { status: "working" }), "insert");
  check(p, cap + 2);
  mutate(p, child(p, 0), "delete");
  check(p, cap + 1);
  mutate(p, child(p, 2, { status: "working", clarification: unanswered }), "update");
  check(p, cap + 1);
  mutate(p, child(p, 2, { status: "working", clarification: unanswered, turns: 2 }), "update");
  check(p, cap + 1);
  assert.equal(candidate(p), "working");
  mutate(p, child(p, 2), "update");
  check(p, cap + 1);
  console.log(JSON.stringify({
    node: process.version, platform: process.platform, arch: process.arch, parents: parents.length,
    highParents: high.length, initialChildrenPerHighParent: cap + 1, sortedPlan: plan,
    validation: "fixture and boundary parity; wrong cutoff rejected; threshold, insert, delete and eligibility mutations checked",
    ...(timed ? { baseline, sorted, incrementalCutoff: measured, scratchWriteSamples: mutations } : {}),
    scope: "9 warm current-Thread status samples; RSS after-minus-before is not peak; scratch writes are not comparable durability arms; no HTTP, exact Order, production p99 or recovery",
  }, null, 2));
} finally {
  store?.close();
  rmSync(home, { recursive: true, force: true });
}
