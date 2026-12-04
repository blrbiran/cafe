/** Scratch-only local read baseline. Run: node scripts/perf-lists.ts [200,2000,20000] */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ThreadMeta } from "@cafe/protocol";
import { Daemon } from "../packages/daemon/src/daemon.ts";
import { loadConfig } from "../packages/daemon/src/config.ts";

const sizes = (process.argv[2] ?? "200,2000").split(",").map(Number);
assert(process.argv.length <= 3 && sizes.length <= 4 && sizes.every((n) => Number.isInteger(n) && n > 0 && n <= 20_000),
  "pass up to four comma-separated Thread counts, each within 1..20000");

const samples = 9;
async function measure<T>(run: () => T | Promise<T>, check: (result: T) => void, prepared: () => number) {
  check(await run()); // warm the same read, not the daemon's live metadata cache
  const elapsedMs: number[] = [];
  const prepareCalls: number[] = [];
  for (let i = 0; i < samples; i++) {
    const before = prepared();
    const start = performance.now();
    const result = await run();
    elapsedMs.push(performance.now() - start);
    prepareCalls.push(prepared() - before);
    check(result);
  }
  elapsedMs.sort((a, b) => a - b);
  return { medianMs: elapsedMs[4], maxMs: elapsedMs.at(-1), prepareCalls };
}

const results = [];
for (const size of sizes) {
  const home = mkdtempSync(join(tmpdir(), "cafe-perf-lists-"));
  let daemon: Daemon | undefined;
  try {
    const config = loadConfig(home);
    config.host = "root";
    config.mode = "root";
    config.discovery = false;
    const d = daemon = new Daemon({ config, home, log: () => {} });
    const at = 1_735_689_600_000;
    const replies = Array.from({ length: 50 }, (_, index) => ({ agentId: "a", at: at + index, text: "x".repeat(600) }));
    for (let i = 0; i < size; i++) {
      const threadId = `thread-${i}`;
      d.store.putThread({
        threadId, orderId: `order-${i}`, file: d.store.threadFile(threadId, at + i),
        status: i % 7 === 0 ? "failed" : "done", createdAt: at + i, lastActivityAt: at + i + 1,
        from: { id: "cli:fixture", address: "cli@root", host: "root" },
        channel: i % 3 === 0 ? "ops" : "default", replies, declines: [], turns: 1,
        kind: "order", targets: ["a"], summary: `Fixture question ${i}`, summaryTurn: 1,
      } satisfies ThreadMeta);
    }
    assert.equal(d.store.countThreads(), size);
    // Diagnostic: count prepare() calls, not SQLite VM work or executions of cached statements.
    const db = d.store["db"];
    const prepare = db.prepare.bind(db);
    let prepares = 0;
    db.prepare = (sql) => { prepares++; return prepare(sql); };
    const prepared = () => prepares;
    const expected = Math.min(200, size);
    const checkPage = (rows: ThreadMeta[]) => {
      assert.equal(rows.length, expected);
      assert.equal(rows[0]?.threadId, `thread-${size - 1}`);
      assert.equal(rows.at(-1)?.threadId, `thread-${size - expected}`);
      assert.equal(rows[0]?.replies.length, 3);
    };
    const snapshot = await measure(() => d.snapshot().threads, checkPage, prepared);
    const page = d.snapshot().threads;
    const projection = await measure(() => d.projectTaskMetas(page), checkPage, prepared);
    const channels = await measure(() => d.channels(), (rows) => {
      assert.equal(rows.find((row) => row.name === "ops")?.threads, Math.ceil(size / 3));
      assert.equal(rows.reduce((total, row) => total + row.threads, 0), size);
    }, prepared);
    results.push({ threads: size, snapshot, projection, channels });
  } finally {
    try { daemon?.stop(); } finally { rmSync(home, { recursive: true, force: true }); }
  }
}
console.log(JSON.stringify({ node: process.version, platform: process.platform, arch: process.arch, samples,
  fixture: "metadata only; 50 bounded replies per Thread; no journal, children, agent, or network; warm repeated reads; not HTTP", results }, null, 2));
