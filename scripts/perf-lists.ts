/** Scratch-only read baselines: node scripts/perf-lists.ts [200,2000,20000] [--http] */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ThreadMeta } from "@cafe/protocol";
import { Daemon } from "../packages/daemon/src/daemon.ts";
import { loadConfig, saveConfig } from "../packages/daemon/src/config.ts";
import { runDaemon, type Running } from "../packages/daemon/src/index.ts";

assert(process.argv.length >= 2 && process.argv.length <= 4, "usage: node scripts/perf-lists.ts [200,2000] [--http]");
const http = process.argv.includes("--http");
assert(process.argv.filter((argument) => argument === "--http").length === (http ? 1 : 0), "pass --http at most once");
const sizes = (process.argv[2] && process.argv[2] !== "--http" ? process.argv[2] : "200,2000").split(",").map(Number);
assert(sizes.length <= 4 && sizes.every((n) => Number.isInteger(n) && n > 0 && n <= 20_000),
  "pass up to four comma-separated Thread counts, each within 1..20000");

const samples = 9;
async function measure<T>(run: () => T | Promise<T>, check: (result: T) => void, prepared?: () => number) {
  check(await run()); // Warm the same read, not the daemon's live metadata cache.
  const elapsedMs: number[] = [];
  const prepareCalls: number[] = [];
  const bytes: number[] = [];
  for (let i = 0; i < samples; i++) {
    const before = prepared?.() ?? 0;
    const start = performance.now();
    const result = await run();
    elapsedMs.push(performance.now() - start);
    prepareCalls.push((prepared?.() ?? 0) - before);
    bytes.push(Buffer.byteLength(JSON.stringify(result)));
    check(result);
  }
  elapsedMs.sort((a, b) => a - b);
  return { medianMs: elapsedMs[4], maxMs: elapsedMs.at(-1), bytes, ...(prepared ? { prepareCalls } : {}) };
}
async function get(addr: string, path: string) {
  const response = await fetch(`http://${addr}${path}`, { signal: AbortSignal.timeout(15_000) });
  const body = await response.text();
  assert.equal(response.status, 200, `${path}: ${body}`);
  return JSON.parse(body);
}

const results = [];
for (const size of sizes) {
  const home = mkdtempSync(join(tmpdir(), "cafe-perf-lists-"));
  let daemon: Daemon | undefined;
  let running: Running | undefined;
  const cleanup: Array<() => void> = [];
  try {
    const config = loadConfig(home);
    config.host = "root";
    config.mode = "root";
    config.discovery = false;
    config.security.mode = "plaintext";
    config.token = "perf-fixture";
    saveConfig(config, home);
    let d: Daemon;
    if (http) {
      running = await runDaemon({ home, port: 0, noLock: true, noSupervisor: true, log: () => {}, webDist: join(home, "no-web") });
      d = daemon = running.daemon;
    } else d = daemon = new Daemon({ config, home, log: () => {} });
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
    const rawPrepare = prepare;
    db.prepare = (sql) => { prepares++; return rawPrepare(sql); };
    cleanup.push(() => { db.prepare = rawPrepare; });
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
    const addr = running ? `127.0.0.1:${running.server.port}` : undefined;
    const httpSnapshot = addr ? await measure(async () => {
      const payload = await get(addr, "/api/snapshot");
      const result = { threads: payload.threads, agents: payload.agents };
      return result;
    }, (result) => {
      checkPage(result.threads);
      assert(Array.isArray(result.agents));
    }) : undefined;
    const httpChannels = addr ? await measure(() => get(addr, "/api/channels"), (rows) => {
      assert.equal(rows.find((row: { name: string; threads: number }) => row.name === "ops")?.threads, Math.ceil(size / 3));
      assert.equal(rows.reduce((total: number, row: { threads: number }) => total + row.threads, 0), size);
    }) : undefined;
    results.push({ threads: size, snapshot, projection, channels, ...(httpSnapshot ? { httpSnapshot } : {}), ...(httpChannels ? { httpChannels } : {}) });
  } finally {
    while (cleanup.length) cleanup.pop()!();
    try { await running?.stop(); if (!running) daemon?.stop(); } finally { rmSync(home, { recursive: true, force: true }); }
  }
}
console.log(JSON.stringify({ node: process.version, platform: process.platform, arch: process.arch, samples,
  fixture: "metadata only; 50 bounded replies per Thread; no journal, children, agents, or external network; warm repeated reads; HTTP includes JSON framing and serialization but not cold disk", results }, null, 2));
