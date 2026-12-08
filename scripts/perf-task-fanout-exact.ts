/** Scratch-only selection/status controls. No network, candidate or performance claim. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projectTaskStatus, projectThreadTaskStatus, type ThreadMeta } from "@cafe/protocol";
import { Store } from "../packages/daemon/src/store.ts";

assert.equal(process.argv.length, 2, "usage: node scripts/perf-task-fanout-exact.ts");
const home = mkdtempSync(join(tmpdir(), "cafe-fanout-exact-"));
const meta = (threadId: string, fields: Partial<ThreadMeta> = {}): ThreadMeta => ({
  threadId, orderId: `order-${threadId}`, file: "/no-fixture-journal", createdAt: 1_735_689_600_000,
  from: { id: "cli:fixture", address: "cli@fixture", host: "fixture" }, status: "done", kind: "order", targets: [],
  turns: 1, summary: threadId, summaryTurn: 1, replies: [], declines: [], ...fields,
});
const parent = meta("parent");
const sparse = meta("sparse");
const child = (p: ThreadMeta, index: number, fields: Partial<ThreadMeta> = {}) => meta(`${p.threadId}-${String(index).padStart(5, "0")}`, {
  parentThreadId: p.threadId, parentOrderId: p.orderId, ...fields,
});
let store: Store | undefined;
try {
  const s = store = new Store(home);
  const db = s["db"];
  db.exec("BEGIN IMMEDIATE");
  try {
    s.putThread(parent);
    s.putThread(sparse);
    for (let i = 0; i < 10_002; i++) s.putThread(child(parent, i, i === 0 ? { origin: "agent" } : {}));
    s.putThread(child(sparse, 0, { status: "working" }));
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  const actual = db.prepare("SELECT count(*) AS n FROM threads WHERE parent_thread_id = ?").get(parent.threadId);
  assert.equal(actual?.n, 10_002);
  const alternate = db.prepare(`SELECT meta FROM threads WHERE parent_thread_id=? AND parent_order_id=?
    ORDER BY created_at DESC, thread_id DESC LIMIT 10001`);
  const ids = (metas: ThreadMeta[]) => metas.map((m) => m.threadId).sort();
  const legacy = () => s.threads.listByParentOrder(parent.threadId, parent.orderId);
  const proposed = () => alternate.all(parent.threadId, parent.orderId).map(({ meta }) => JSON.parse(String(meta)) as ThreadMeta);
  const old = legacy();
  const alt = proposed();
  assert.equal(old.length, 10_001);
  assert.equal(alt.length, 10_001);
  const altIds = new Set(alt.map((m) => m.threadId));
  const oldOnly = ids(old).filter((id) => !altIds.has(id));
  assert.deepEqual(oldOnly, [child(parent, 0).threadId]);
  assert.equal(projectTaskStatus(parent, old), "awaiting_report");
  assert.equal(projectTaskStatus(parent, alt), "done");
  const snapshots = [];
  const remove = db.prepare("DELETE FROM threads WHERE thread_id = ?");
  for (let n = 10_002; n >= 9_999; n--) {
    const current = s.threads.listByParent(parent.threadId, 10_000);
    const exact = legacy();
    const currentStatus = projectThreadTaskStatus(parent, current, current.length === 10_000);
    assert.equal(current.length, Math.min(n, 10_000));
    assert.equal(exact.length, Math.min(n, 10_001));
    assert.equal(currentStatus, n >= 10_000 ? "unknown" : "awaiting_report");
    if (n <= 10_001) assert.deepEqual(ids(exact), ids(proposed()));
    assert.equal(projectThreadTaskStatus(sparse, s.threads.listByParent(sparse.threadId)), "working");
    snapshots.push({ n, currentLength: current.length, currentStatus, exactLength: exact.length });
    if (n > 9_999) assert.equal(remove.run(child(parent, n - 1).threadId).changes, 1);
  }
  const oldWork = child(parent, 0, { parentOrderId: "previous", origin: "agent" });
  const clarification = child(parent, 2, { status: "working", clarification: { orderId: "q", question: "choose" }, turns: 2 });
  assert.equal(projectThreadTaskStatus(parent, [oldWork]), "awaiting_report");
  assert.equal(projectTaskStatus(parent, [oldWork]), undefined);
  assert.equal(projectTaskStatus({ ...parent, orderId: "previous" }, [oldWork]), "awaiting_report");
  assert.equal(projectTaskStatus({ ...parent, status: "failed" }, [clarification]), "failed");
  assert.equal(projectThreadTaskStatus({ ...parent, status: "failed" }, [clarification]), "working");
  assert.equal(projectTaskStatus(parent, [{ ...clarification, turns: 1 }]), undefined);
  assert.equal(projectTaskStatus({ ...parent, finalReplyAt: 3 }, [{ ...oldWork, parentOrderId: parent.orderId, closedAt: 2 }]), "done");
  assert.equal(projectTaskStatus({ ...parent, finalReplyAt: 3 }, [{ ...oldWork, parentOrderId: parent.orderId, closedAt: 3 }]), "awaiting_report");
  console.log(JSON.stringify({ node: process.version, fixture: "10,002 equal-timestamp children and a sparse parent", oldOnly,
    exactNegativeControl: { legacy: "awaiting_report", alternateTieBreak: "done" }, snapshots,
    scope: "legacy oracle only; no candidate, production query change, latency, or durability claim" }, null, 2));
} finally {
  store?.close();
  rmSync(home, { recursive: true, force: true });
}
