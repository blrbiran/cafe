#!/usr/bin/env node
/** Isolated query/compatibility evidence for the proposed #397 index; never accepts a real Home. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { Order, RoutingDecision, ThreadMeta } from "@cafe/protocol";
import { OPEN_SCHEMA_VERSION, SCHEMA_VERSION, Store } from "../packages/daemon/src/store.ts";

const prefix = `pending-clarification:v0:${"a".repeat(64)}:`;
const upper = `${prefix.slice(0, -1)};`; // BINARY collation: next ASCII byte after the colon.
const at = "0000000000000100";
const key = (id: string) => `${prefix}${at}:${id}`;
const PAGE = 32;
const child: ThreadMeta = {
  threadId: "question", orderId: "publication", kind: "order", channel: "default", status: "done",
  from: { id: "agent", address: "tester@local", host: "local" }, parentThreadId: "parent", parentOrderId: "request",
  createdAt: 100, file: "", turns: 1, targets: [], summary: "question", summaryTurn: 1, replies: [], declines: [],
  clarification: { orderId: "publication", question: "which syntax?" },
};

function withStore<T>(home: string, fn: (store: Store, db: DatabaseSync) => T): T {
  const store = new Store(home, { migrate: true });
  try {
    return fn(store, (store as unknown as { db: DatabaseSync }).db);
  } finally {
    store.close();
  }
}

function boundedRead(db: DatabaseSync) {
  let visits = 0;
  db.function("visit", () => { visits++; return 1; });
  const page = "SELECT key FROM kv WHERE key > ? AND key < ? AND visit() ORDER BY key LIMIT ?";
  const detail = db.prepare(`EXPLAIN QUERY PLAN ${page}`).all(prefix, upper, PAGE).map((r) => String(r.detail)).join(" | ");
  assert.match(detail, /SEARCH kv USING .*\(key>\? AND key<\?\)/);
  assert.doesNotMatch(detail, /SCAN|TEMP B-TREE/);
  const run = (after: string) => {
    visits = 0;
    const rows = db.prepare(page).all(after, upper, PAGE).map((r) => String(r.key));
    assert.equal(visits, rows.length);
    return rows;
  };
  const first = run(prefix);
  const second = run(first.at(-1)!);
  assert.equal(first.length, PAGE);
  assert.equal(first[0], key("0000"));
  assert.equal(second[0], key("0032"));
  assert.equal(second.at(-1), key("0063"));
  assert.deepEqual(run(second.at(-1)!), []);
  return { plan: detail, firstPageVisits: first.length, secondPageVisits: second.length };
}

function commitCollectionFence(store: Store) {
  store.armLog();
  store.ensureLogOpen();
  const order: Order = {
    orderId: "collection", threadId: "collection", kind: "order", channel: "default", from: child.from,
    body: "fixture", chain: [], depth: 0, createdAt: 200, turn: 1, history: [],
  };
  const decision: RoutingDecision = { targets: ["a", "b"], mode: "multicast", reason: "fixture", router: "rules", candidates: [], fanout: 2 };
  store.appendEvent(store.threadFile(order.threadId, 200), {
    threadId: order.threadId, orderId: order.orderId, host: child.from.host, eventId: "collection-created", at: 200,
    event: { type: "order.created", order, decision, collectionPolicy: { version: "local-collection-v1", graceMs: 40 } },
  });
}

const home = mkdtempSync(join(tmpdir(), "cafe-inbox-index-proof-"));
try {
  const probe = withStore(home, (store, db) => {
    assert.equal(store.schemaStatus().version, OPEN_SCHEMA_VERSION);
    store.transaction(() => {
      for (let n = 0; n < 64; n++) store.setKv(key(String(n).padStart(4, "0")), { threadId: child.threadId, publicationOrderId: child.orderId });
      // Both unrelated regular Orders and another owner's pending questions greatly outnumber this owner.
      db.exec(`WITH RECURSIVE n(i) AS (VALUES (1) UNION ALL SELECT i+1 FROM n WHERE i < 16384)
        INSERT INTO kv(key, value)
        SELECT printf('human-owner:%08d', i), 'null' FROM n
        UNION ALL SELECT printf('pending-clarification:v0:%064d:%016d:other', 1, i), 'null' FROM n`);
    });
    assert.throws(() => store.transaction(() => {
      db.prepare("DELETE FROM kv WHERE key=?").run(key("0000"));
      throw new Error("abort before candidate removal commits");
    }), /abort before/);
    const result = boundedRead(db);
    const file = store.threadFile(child.threadId, child.createdAt);
    const publication: Order = { threadId: child.threadId, orderId: child.orderId, kind: "order",
      from: child.from, parentThreadId: child.parentThreadId, parentOrderId: child.parentOrderId,
      body: "which syntax?", createdAt: child.createdAt, turn: 1, depth: 1, chain: [], history: [], needsHuman: true };
    store.armLog();
    store.ensureLogOpen();
    store.appendEvent(file, { eventId: "fixture-clarification-publication", threadId: child.threadId,
      orderId: child.orderId, host: child.from.host, at: child.createdAt, event: { type: "order.created", order: publication } });
    store.putThread({ ...child, file });
    const missed = { ...publication, threadId: "missing-projection", orderId: "missing-publication" };
    store.appendEvent(store.threadFile(missed.threadId, missed.createdAt), { eventId: "fixture-missing-publication",
      threadId: missed.threadId, orderId: missed.orderId, host: child.from.host, at: missed.createdAt,
      event: { type: "order.created", order: missed } });
    assert.deepEqual(store.loadPendingQuestions().map((meta) => meta.threadId), [child.threadId]);
    assert.equal(store.dependencyCreation(missed.threadId, missed.orderId)?.needsHuman, true);
    assert.equal(store.schemaStatus().version, OPEN_SCHEMA_VERSION);
    return result;
  });

  // This process models an index-unaware writer with the actual production Store. It is not a
  // predecessor-package check. Retention removes the source but has no rule for prospective keys.
  withStore(home, (store, db) => {
    assert.equal(store.schemaStatus().version, OPEN_SCHEMA_VERSION);
    // An index-unaware writer can delete a middle Thread without changing the log identity or
    // maximum rowid. A matching append watermark cannot certify candidate rebuild coverage.
    commitCollectionFence(store);
    const watermark = () => ({ logId: store.getKv<string>("logId"),
      rowid: db.prepare("SELECT MAX(rowid) AS id FROM events").get()?.id });
    const before = watermark();
    assert.ok(before.logId);
    assert.equal(typeof before.rowid, "number");
    const original = store.threads.get(child.threadId)!;
    assert.equal(store.readOrderEvents(original.file, child.orderId).length, 1);
    store.deleteThreads([original], "retention");
    assert.equal(store.threads.get(child.threadId), undefined);
    assert.deepEqual(store.readOrderEvents(original.file, child.orderId), []);
    assert.ok(store.getKv(key("0000")));
    assert.deepEqual(watermark(), before);
    assert.equal(store.schemaStatus().version, SCHEMA_VERSION);
  });
  withStore(home, (store, db) => {
    assert.equal(store.schemaStatus().version, SCHEMA_VERSION);
    assert.ok(store.getKv(key("0000"))); // Opening 13 does not magically establish coverage either.
    assert.deepEqual(boundedRead(db), probe);
  });
  console.log(JSON.stringify({ ...probe, unrelatedKeys: 32768, schemaOpen: OPEN_SCHEMA_VERSION, schemaFenced: SCHEMA_VERSION,
    rollbackRestoresCandidate: true, projectionUnawareDeleteLeavesStaleCandidate: true,
    appendWatermarkUnchangedByDelete: true, metadataSeedMissesRetainedPublication: true }, null, 2));
} finally {
  rmSync(home, { recursive: true, force: true });
}
