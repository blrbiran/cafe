/** Read and restart observations for #319, using only script-created fixture homes. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ThreadEnvelope, ThreadMeta } from "@cafe/protocol";
import { CafeClient } from "@cafe/protocol/client";
import { loadConfig, saveConfig } from "../packages/daemon/src/config.ts";
import { runDaemon, type Running } from "../packages/daemon/src/index.ts";
import { Store } from "../packages/daemon/src/store.ts";

const at = 1_735_689_600_000;
const from = { id: "cli:fixture", address: "cli@fixture-root", host: "fixture-root" };
const meta = (threadId: string, props: Partial<ThreadMeta> = {}): ThreadMeta => ({
  threadId, orderId: `order-${threadId}`, file: "/no-fixture-journal", createdAt: at, from,
  kind: "order", status: "done", targets: [], turns: 1, summary: threadId, summaryTurn: 1,
  replies: [], declines: [], ...props,
});

async function scratch<T>(use: (home: string) => Promise<T> | T): Promise<T> {
  const home = mkdtempSync(join(tmpdir(), "cafe-query-recovery-"));
  try { return await use(home); } finally { rmSync(home, { recursive: true, force: true }); }
}

async function measure<T>(operation: () => T | Promise<T>, check: (value: T) => void) {
  check(await operation());
  const durations = [];
  for (let i = 0; i < 9; i++) {
    const start = performance.now();
    const value = await operation();
    durations.push(performance.now() - start);
    check(value);
  }
  durations.sort((a, b) => a - b);
  return { medianMs: durations[4], maxMs: durations.at(-1) };
}

const assignmentScans = [];
for (const n of [100, 10_000]) {
  assignmentScans.push(await scratch(async (home) => {
    const store = new Store(home);
    try {
      const threadId = "long-thread";
      const orderId = "first-order";
      const file = store.threadFile(threadId, at);
      const envelope = (i: number, event: ThreadEnvelope["event"]): ThreadEnvelope => ({
        eventId: String(i).padStart(26, "0"), host: from.host, at: at + i, threadId, orderId, event,
      });
      const assignment = { assignmentId: "assignment-first", targetAgentId: "fixture", targetHostId: "fixture-host", bodyHash: "0".repeat(64) };
      store.appendEvent(file, envelope(0, { type: "order.assigned", assignment }));
      for (let i = 1; i < n; i++) store.appendEvent(file, envelope(i, { type: "order.replied", agentId: "fixture", text: `短い answer ${i} 🧪`, final: false }));
      assert.equal(store.readEvents(file).length, n);
      const hit = await measure(() => store.getOrderAssignment(file, orderId, assignment.assignmentId), (found) =>
        assert.deepEqual(found, { orderId, threadId, assignment }));
      const miss = await measure(() => store.getOrderAssignment(file, orderId, "not-present"), (found) => assert.equal(found, undefined));
      return { events: n, journalBytes: statSync(file).size, hit, miss };
    } finally { store.close(); }
  }));
}

const eventIdReads = [];
for (const events of [100, 10_000, 100_000]) {
  eventIdReads.push(await scratch(async (home) => {
    const indexed = new Store(home);
    const legacy = new Store(join(home, "legacy"), { journalIndex: false });
    try {
      const file = indexed.threadFile("event-fixture", at);
      const row = (i: number): ThreadEnvelope => ({
        eventId: `event-${i}`, threadId: "event-fixture", orderId: "event-order", at: at + i,
        host: from.host, event: { type: "order.replied", agentId: "probe", final: false, text: `答案 🧪 ${i}` },
      });
      for (let i = 0; i < events; i++) indexed.appendEvent(file, row(i));
      const check = (result: ThreadEnvelope | undefined) => assert.deepEqual(result, row(0));
      const journalBytes = statSync(file).size;
      const scan = await measure(() => legacy.findEventById(file, "event-0"), check);
      const start = performance.now();
      const first = indexed.findEventById(file, "event-0");
      const firstLookupMs = performance.now() - start;
      check(first);
      const before = indexed.journalIndexStats()!;
      const repeat = await measure(() => indexed.findEventById(file, "event-0"), check);
      const after = indexed.journalIndexStats()!;
      assert.equal(before.rebuilds, after.rebuilds);
      if (before.rebuilds) assert.equal(after.readLines - before.readLines, 10);
      return { events, journalBytes, scan, firstLookupMs, indexed: before.rebuilds > 0, repeat,
        indexedLinesPerRepeat: (after.readLines - before.readLines) / 10,
        indexedIoBytesPerRepeat: (after.readIoBytes - before.readIoBytes) / 10 };
    } finally { legacy.close(); indexed.close(); }
  }));
}

const setup = (home: string) => {
  const config = loadConfig(home);
  saveConfig({ ...config, host: from.host, mode: "root", discovery: false, security: { ...config.security, mode: "plaintext" } }, home);
  return { home, port: 0, bind: "127.0.0.1", noSupervisor: true, webDist: join(home, "no-web"), log: () => {} };
};
const fanout = await scratch(async (home) => {
  const running = await runDaemon(setup(home));
  try {
    const { daemon } = running;
    const parents = Array.from({ length: 200 }, (_, i) => meta(`parent-${i}`));
    const db = daemon.store["db"];
    db.exec("BEGIN");
    for (const p of parents) daemon.store.putThread(p);
    const [big, sibling] = parents;
    const child = (p: ThreadMeta, i: number, status: ThreadMeta["status"]) => meta(`child-${p.threadId}-${String(i).padStart(5, "0")}`, {
      parentThreadId: p.threadId, parentOrderId: p.orderId, status, replies: [{ agentId: "fixture-worker", text: "答".repeat(200), at }],
    });
    for (let i = 0; i <= 10_000; i++) daemon.store.putThread(child(big, i, i === 0 ? "working" : "done"));
    daemon.store.putThread(child(sibling, 0, "working"));
    db.exec("COMMIT");
    const selected = daemon.store.threads.listByParent(big.threadId, 10_000);
    assert.equal(selected.length, 10_000);
    assert(selected.every((c) => c.status === "done"));
    const timing = await measure(() => daemon.projectTaskMetas(parents), (rows) => {
      assert.equal(rows.length, parents.length);
      assert.equal(rows[0].taskStatus, "unknown");
      assert.equal(rows[0].pendingChildren, undefined);
      assert.equal(rows[1].taskStatus, "working");
      assert.equal(rows[1].pendingChildren, 1);
    });
    return { parents: parents.length, selectedChildrenPerCall: selected.length + 1, ...timing };
  } finally { await running.stop(); }
});

const restarts = [];
for (const closed of [0, 2_000]) {
  restarts.push(await scratch(async (home) => {
    const options = setup(home);
    const initial = await runDaemon(options);
    try {
      const store = initial.daemon.store;
      store["db"].exec("BEGIN");
      for (let i = 0; i < closed; i++) {
        const id = `closed-${i}`;
        store.putThread(meta(id, { file: store.threadFile(id, at), finalReplyAt: at }));
      }
      store["db"].exec("COMMIT");
    } finally { await initial.stop(); }
    const start = performance.now();
    let listenerMs: number | undefined;
    let health: Promise<number> | undefined;
    async function http(port: number, path: string, init?: RequestInit) {
      const response = await fetch(`http://127.0.0.1:${port}${path}`, { ...init, signal: AbortSignal.timeout(5_000) });
      const body = await response.text();
      assert.equal(response.status, 200, `${path}: ${body}`);
      return JSON.parse(body);
    }
    const running: Running = await runDaemon({ ...options, log(message) {
      const observed = /^listening on :(\d+) /.exec(message);
      if (observed) {
        listenerMs = performance.now() - start;
        health = http(Number(observed[1]), "/api/health").then((body) => {
          assert.equal(body.ok, true);
          assert.equal(body.metrics.threads, closed);
          return performance.now() - start;
        });
        void health.catch(() => {}); // Await and report failure after runDaemon returns.
      }
    } });
    const returnedMs = performance.now() - start;
    const port = running.server.port;
    const worker = new CafeClient({ daemon: `127.0.0.1:${port}` });
    try {
      assert(listenerMs !== undefined && health);
      const firstHealthMs = await health;
      let executed = 0;
      let complete!: () => void;
      let fail!: (error: unknown) => void;
      const replied = new Promise<void>((resolve, reject) => { complete = resolve; fail = reject; });
      void replied.catch(() => {});
      worker.onOrder(async (handle) => {
        try {
          assert.equal(handle.order.body, "fixture restart probe");
          await handle.ack();
          executed++;
          await handle.reply("fixture result");
          complete();
        } catch (error) { fail(error); }
      });
      assert(await worker.connect({ name: "probe", description: "", tags: [], scope: [], role: "barista", concurrency: 1, mode: "headless", cwd: home }));
      const { threadId, orderId } = await http(port, "/api/orders", {
        method: "POST", headers: { "content-type": "application/json", "x-cafe-order-owner": "c".repeat(64) },
        body: JSON.stringify({ to: "probe", body: "fixture restart probe" }),
      });
      const signal = AbortSignal.timeout(5_000);
      await Promise.race([replied, new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }))]);
      const result = await http(port, `/api/threads/${threadId}/result?orderId=${orderId}`);
      assert.equal(result.status, "done");
      assert.equal(result.replies?.[0]?.text, "fixture result");
      assert.equal(executed, 1);
      return { closedMetadataRows: closed, listenerLogMs: listenerMs, returnedMs, firstHealthMs, firstCompletedOrderMs: performance.now() - start };
    } finally { worker.close(); await running.stop(); }
  }));
}

console.log(JSON.stringify({ node: process.version, platform: process.platform, arch: process.arch,
  scope: "9 warm samples for read arms; event-ID first lookup starts with no index but OS cache may be warm; one restart per fixture with no open work; not a readiness gate, projection catch-up, cold disk or p99",
  assignmentScans, eventIdReads, fanout, restarts, processPeakRssKiBIncludingFixtures: process.resourceUsage().maxRSS }, null, 2));
