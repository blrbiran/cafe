// #319 v20 A0 read evidence. All inputs are synthetic and the database is temporary.
// node scripts/a0-read-matrix.ts [--sqlite-stats] [--clarification-index]
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import { closed, created, envelope, FIXTURE_AT, order, replied, threadMeta } from "../tests/fixtures/envelopes.ts";
import { openStore } from "../tests/harness/store.ts";

const stats = process.argv.includes("--sqlite-stats");
const compareClarifications = process.argv.includes("--clarification-index");
const clarificationIndex = `CREATE INDEX bench_unanswered_clarifications ON threads(thread_id)
  WHERE json_extract(meta, '$.clarification.orderId') IS NOT NULL AND json_extract(meta, '$.turns') = 1`;

type Row = Record<string, unknown>;
type Read = { sql: string; expanded: string; rows: number; jsonBytes: number };

/** Observe actual SELECTs and binds from Store calls, including prepared-statement cache hits. */
function measure<T>(db: DatabaseSync, name: string, action: () => T): T {
  const reads: Read[] = [];
  const prepare = db.prepare;
  db.prepare = (sql) => {
    const statement = prepare.call(db, sql);
    if (!/^\s*SELECT\b/i.test(sql)) return statement;
    return new Proxy(statement, {
      get(target, property) {
        if (property !== "get" && property !== "all") return Reflect.get(target, property, target);
        return (...args: Parameters<StatementSync["get"]>) => {
          const value = Reflect.apply(target[property], target, args) as Row | Row[] | undefined;
          const expanded = target.expandedSQL;
          const rows = value === undefined ? [] : Array.isArray(value) ? value : [value];
          const jsonBytes = rows.reduce((bytes, row) => bytes + [row.json, row.meta]
            .reduce<number>((sum, cell) => sum + (typeof cell === "string" ? Buffer.byteLength(cell) : 0), 0), 0);
          reads.push({ sql, expanded, rows: rows.length, jsonBytes });
          return value;
        };
      },
    });
  };
  let result: T;
  const start = performance.now();
  try {
    result = action();
  } finally {
    db.prepare = prepare;
  }
  const elapsedMs = performance.now() - start;
  const groups = new Map<string, { read: Read; calls: number; rows: number; jsonBytes: number; fullscan?: number; vm?: number }>();
  const probeCache = new Map<string, { fullscan: number; vm: number }>();
  for (const read of reads) {
    let group = groups.get(read.sql);
    if (!group) {
      group = { read, calls: 0, rows: 0, jsonBytes: 0 };
      groups.set(read.sql, group);
    }
    group.calls++;
    group.rows += read.rows;
    group.jsonBytes += read.jsonBytes;
    // Replay cannot reconstruct the intermediate database states during search catch-up.
    if (stats && name !== "search.catch-up") {
      let probe = probeCache.get(read.expanded);
      if (!probe) {
        const tape = execFileSync("sqlite3", [
          "-batch", "-readonly", "-init", "/dev/null", db.location()!, ".stats stmt", read.expanded,
        ], { encoding: "utf8" });
        probe = {
          fullscan: Number(/Fullscan Steps:\s+(\d+)/.exec(tape)?.[1]),
          vm: Number(/Virtual Machine Steps:\s+(\d+)/.exec(tape)?.[1]),
        };
        assert.ok(Number.isFinite(probe.fullscan) && Number.isFinite(probe.vm), "sqlite3 must expose statement counters");
        probeCache.set(read.expanded, probe);
      }
      group.fullscan = (group.fullscan ?? 0) + probe.fullscan;
      group.vm = (group.vm ?? 0) + probe.vm;
    }
  }
  console.log(`${name} (${elapsedMs.toFixed(2)} ms incl. tracing)`);
  for (const { read, calls, rows, jsonBytes, fullscan, vm } of groups.values()) {
    const plan = db.prepare(`EXPLAIN QUERY PLAN ${read.expanded}`).all().map((row) => row.detail).join(" | ");
    const steps = stats && name !== "search.catch-up" ? `, ${fullscan} fullscan steps, ${vm} VM steps` : "";
    console.log(`  ${calls} calls, ${rows} rows, ${jsonBytes} JSON bytes${steps}: ${plan}`);
  }
  return result;
}

function run(size: number, home: string): void {
  const store = openStore(home);
  try {
    const db = (store as unknown as { db: DatabaseSync }).db;
    const file = store.threadFile("t1", FIXTURE_AT);
    const put = (threadId: string, options: Parameters<typeof threadMeta>[0] = {}) => store.putThread(threadMeta({
      threadId, channel: "bench", file: `/bench/${threadId}.jsonl`, ...options,
    }));
    store.setKv("searchRowid", 0);
    store.searchAddressOf = (id) => id;
    const answer = "A0 rare phrase：回答✅";
    store.transaction(() => {
      for (let i = 0; i < size; i++) {
        put(`done-${i}`);
        store.appendEvent(file, envelope(replied("background note without final answer", { final: false }), {
          eventId: `history-${i}`, orderId: "other", at: FIXTURE_AT + i,
        }));
      }
      put("t1", { file });
      put("open-1", { status: "working" });
      put("open-2", { status: "routing" });
      put("open-3", { status: "delivering" });
      put("pending", { parentThreadId: "t1", parentOrderId: "o1", clarification: { orderId: "o1", question: "哪个版本？" } });
      put("answered", { turns: 2, parentThreadId: "t1", parentOrderId: "older", clarification: { orderId: "o1", question: "哪个版本？" } });
      for (let i = 0; i < 1000; i++) put(`child-${i}`, { parentThreadId: "t1", parentOrderId: "o1", createdAt: FIXTURE_AT + i });
      store.appendEvent(file, envelope(created(order({ body: "A0 rare phrase" })), { eventId: "created" }));
      store.appendEvent(file, envelope(replied(answer, { awaitingOwner: true, assignmentId: "s1" }), { eventId: "reply" }));
      store.appendEvent(file, envelope({ type: "order.final-accepted", agentId: "a", assignmentId: "s1", replyEventId: "reply" }, { eventId: "accepted" }));
      store.appendEvent(file, envelope(closed(), { eventId: "closed" }));
      put("replace", { status: "done" });
      const replaceFile = store.threadFile("replace", FIXTURE_AT);
      store.appendEvent(replaceFile, envelope(created(order({ orderId: "r1", threadId: "replace" })), { eventId: "start-r1", orderId: "r1", threadId: "replace" }));
      store.appendEvent(replaceFile, envelope({
        type: "order.replaced", previousOrderId: "r1", order: order({ orderId: "r2", threadId: "replace", turn: 2 }),
        decision: { targets: ["a"], mode: "unicast", reason: "bench", router: "rules", candidates: [] }, assignments: [],
      }, { eventId: "replace-r1", orderId: "r2", threadId: "replace" }));
    });
    db.exec("ANALYZE");
    console.log(`\n${size} background Threads and events, 1,000 child Threads, node SQLite ${db.prepare("SELECT sqlite_version() AS version").get()!.version}`);
    assert.equal(measure(db, "exact.close", () => store.readOrderClose(file, "o1"))?.eventId, "closed");
    assert.equal(measure(db, "exact.markers", () => store.readOrderResultMarkers(file, "o1")).finalReplyAt, FIXTURE_AT);
    assert.equal(measure(db, "exact.missing", () => store.readOrderClose(file, "missing")), undefined);
    const exact = measure(db, "exact.events", () => store.readOrderEvents(file, "o1"));
    assert.deepEqual(exact.map((event) => event.eventId), ["created", "reply", "accepted", "closed"]);
    const replaceFile = store.threadFile("replace", FIXTURE_AT);
    const replacedClose = measure(db, "exact.replaced-close", () => store.readOrderClose(replaceFile, "r1"));
    assert.equal(replacedClose?.orderId, "r1");
    assert.deepEqual(replacedClose?.event, { type: "order.closed", status: "cancelled" });
    assert.deepEqual(measure(db, "exact.replaced-events", () => store.readOrderEvents(replaceFile, "r1")).map((event) => event.eventId), ["start-r1", "replace-r1"]);
    assert.equal(measure(db, "history.deep-page", () => store.readEventsPage(file, 50, `history-${size / 2}`)).events.length, 50);
    const history = measure(db, "history.follow-up", () => store.readHistoryEvents(file, 10));
    assert.deepEqual(history.map((event) => event.eventId), ["created", "accepted"]);
    assert.equal(history[1]?.event.type === "order.final-accepted" && history[1].event.text, answer);
    const first = measure(db, "recovery.open", () => store.threads.openPage(2));
    assert.deepEqual(first.map((row) => row.threadId), ["open-1", "open-2"]);
    assert.deepEqual(measure(db, "recovery.open-cursor", () => store.threads.openPage(2, first[1])).map((row) => row.threadId), ["open-3"]);
    const pending = measure(db, "recovery.clarification", () => store.threads.unansweredClarifications());
    assert.deepEqual(pending.map((row) => row.threadId), ["pending"]);
    assert.equal(measure(db, "children.exact-page", () => store.threads.listByParentOrder("t1", "o1", 16)).length, 16);
    // A second parent without children makes the window implementation an explicit control arm.
    const windowParents = [{ threadId: "t1" }, { threadId: "no-children" }];
    const batch = measure(db, "children.display-batch", () => store.threads.childrenForParents(windowParents, { cap: 16 })).get("t1");
    assert.equal(batch?.children.length, 16);
    assert.equal(batch?.partial, true);
    // The shortcut still uses the same grouping contract as the original window.
    const seek = measure(db, "children.display-seek", () => store.threads.childrenForParents([{ threadId: "t1" }], { cap: 16 })).get("t1");
    assert.deepEqual(seek, batch);
    const displayCap = 10_000;
    const fullBatch = measure(db, "children.display-full-batch", () =>
      store.threads.childrenForParents(windowParents, { cap: displayCap })).get("t1");
    const fullSeek = measure(db, "children.display-full-seek", () =>
      store.threads.childrenForParents([{ threadId: "t1" }], { cap: displayCap })).get("t1");
    assert.equal(fullBatch?.partial, false);
    assert.equal(fullSeek?.children.length, 1002);
    assert.deepEqual(fullSeek, fullBatch);
    const expectedHits = [["accepted", answer], ["created", "A0 rare phrase"]];
    const search = () => store.search.searchIndex("rare phrase", 10, "bench").hits
      .map(({ eventId, text }) => [eventId, text]).sort(([a], [b]) => a!.localeCompare(b!));
    assert.deepEqual(measure(db, "search.catch-up", search), expectedHits);
    assert.deepEqual(measure(db, "search.current-hit", search), expectedHits);
    assert.equal(measure(db, "search.current-miss", () => store.search.searchIndex("absent term", 10, "bench")).hits.length, 0);
    if (compareClarifications) {
      db.exec(clarificationIndex);
      db.exec("ANALYZE");
      assert.deepEqual(measure(db, "recovery.clarification-index", () => store.threads.unansweredClarifications()), pending);
    }
    if (size === 10_000) {
      store.transaction(() => {
        for (let i = 0; i < 20; i++) put(`sparse-child-${i}`, { parentThreadId: `done-${i}`, parentOrderId: "o1" });
      });
      const sparse = Array.from({ length: 200 }, (_, i) => ({ threadId: `done-${i}` }));
      const mixed = [{ threadId: "t1" }, ...sparse.slice(1)];
      for (const [name, parents] of [["sparse", sparse], ["mixed", mixed]] as const) {
        const batched = measure(db, `children.${name}-batch`, () => store.threads.childrenForParents(parents, { cap: displayCap }));
        const sought = measure(db, `children.${name}-seeks`, () => new Map(parents.map(({ threadId }) => {
          const children = store.threads.listByParent(threadId, displayCap);
          return [threadId, { children, partial: children.length >= displayCap }];
        })));
        assert.deepEqual(sought, batched);
      }
    }
  } finally {
    store.close();
  }
}

if (stats) console.log(`sqlite3 statement counters: ${execFileSync("sqlite3", ["--version"], { encoding: "utf8" }).trim()}`);
for (const size of [100, 10_000]) {
  const home = mkdtempSync(join(tmpdir(), "cafe-a0-read-"));
  try {
    run(size, home);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}
