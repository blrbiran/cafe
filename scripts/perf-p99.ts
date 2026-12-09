/**
 * Round 92 (user decision 2026-12-08: "measure p99 before more refactoring"): a production-shaped,
 * repeatable end-to-end benchmark. One Root and two child Hosts in process (plaintext, scratch homes,
 * never ~/.cafe), a long stored history on the Root, live Web tabs on the Root, Baristas on both
 * children, and Customers on every Host asking concurrently across Hosts.
 *
 *   node scripts/perf-p99.ts [--quick] [--json] [--profile=<file.cpuprofile>] [--pages]
 *
 * `--profile` records a CPU profile of the measured window only (setup, seeding and teardown are
 * excluded; a whole-process profile is dominated by seeding the history).
 *
 * `--pages` (Round 96) records every write of the three daemons in the measured window and replays
 * it afterwards to count the pages each statement and index writes at COMMIT (`sql-pages.ts`). The
 * recording slows the run, so its latency numbers are not comparable with a plain run.
 * `--pages-save=<dir>` keeps the recording instead, for `scripts/pages-scenarios.ts`.
 * Its pages per COMMIT depend on how live group commit merged events (±2.6% run to run); gates use
 * the deterministic `scripts/pages-gate.ts` instead.
 *
 * Reports p50 / p95 / p99 / max for:
 *   - order round trip   ask() → order.closed seen by the asking Customer (cross-Host and local)
 *   - snapshot / list    GET /api/snapshot and /api/threads?limit=200 on the Root while orders run
 *   - event lag          event `at` → arrival at a Web tab on the Root
 *
 * Report only, not a test gate: wall-clock gates flake on a busy machine (project rule). The
 * deterministic counters live in tests. Compare runs on the same machine; the JSON form is for that.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { Session } from "node:inspector/promises";
import { join } from "node:path";
import WebSocket from "ws";
import { PROTOCOL_VERSION, type ThreadEnvelope, type ThreadMeta } from "@cafe/protocol";
import { barista, customer, identity, startDaemon, untilClosed, waitFor } from "../tests/helpers.ts";
import { analyze, installSqlTrace, saveTraces, startTrace, stopTraces } from "./sql-pages.ts";

const quick = process.argv.includes("--quick");
const asJson = process.argv.includes("--json");
const profileOut = process.argv.find((a) => a.startsWith("--profile="))?.slice("--profile=".length);
const pagesSave = process.argv.find((a) => a.startsWith("--pages-save="))?.slice("--pages-save=".length);
const pages = process.argv.includes("--pages") || !!pagesSave;
if (pages) installSqlTrace();
const pagesDir = pages ? mkdtempSync(join(tmpdir(), "cafe-pages-snap-")) : "";
const HISTORY = quick ? 2_000 : 10_000;
const TABS = quick ? 10 : 50;
const BARISTAS_PER_CHILD = 4;
const CUSTOMERS_PER_HOST = quick ? 2 : 4;
const ORDERS_PER_CUSTOMER = quick ? 10 : 40;
const REPLY = "结论：".concat("这是一段模拟真实答案的回复正文。".repeat(60));

const pct = (v: number[], p: number) => {
  const s = [...v].sort((a, b) => a - b);
  return s.length ? s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]! : NaN;
};
const summary = (v: number[]) => ({ n: v.length, p50: +pct(v, 50).toFixed(2), p95: +pct(v, 95).toFixed(2), p99: +pct(v, 99).toFixed(2), max: +Math.max(...v).toFixed(2) });

function seed(store: any, n: number, home: string): void {
  const base = Date.now() - n * 1000;
  for (let i = 0; i < n; i++) {
    const at = base + i * 1000;
    store.putThread({
      threadId: `H${String(i).padStart(8, "0")}`,
      orderId: `HO${String(i).padStart(8, "0")}`,
      file: join(home, "sessions", "history.jsonl"),
      status: i % 10 === 0 ? "failed" : "done",
      channel: `c${i % 5}`,
      createdAt: at,
      lastActivityAt: at,
      contentActivityAt: at,
      closedAt: at + 500,
      from: { address: "cli@root", host: "root" },
      targets: ["agent-h"],
      turns: 1,
      summary: `history ${i}`,
      replies: [{ agentId: "agent-h", address: "h@root", text: REPLY.slice(0, 600), at: at + 400, final: true }],
      declines: [],
    } as unknown as ThreadMeta);
  }
}

const root = await startDaemon("root", { mode: "root" });
const kids = [await startDaemon("east", { config: { root: root.addr } }), await startDaemon("west", { config: { root: root.addr } })];
const cleanup: Array<() => unknown> = [() => root.stop(), ...kids.map((k) => () => k.stop())];
try {
  seed(root.daemon.store, HISTORY, root.home);
  await waitFor(() => kids.every((k) => k.daemon.rootOnline), 10_000);

  const names: string[] = [];
  for (const [ki, kid] of kids.entries()) {
    for (let i = 0; i < BARISTAS_PER_CHILD; i++) {
      const name = `${ki ? "w" : "e"}${i}`;
      names.push(`${name}@${ki ? "west" : "east"}`);
      const b = await barista(kid.addr, identity(name, { concurrency: 4 }), async (h) => {
        await h.ack();
        await h.reply(REPLY);
      });
      cleanup.push(() => b.client.close());
    }
  }
  const known = (all: Array<{ name: string; host: string }>, n: string) => all.some((r) => `${r.name}@${r.host}` === n);
  await waitFor(() => names.every((n) => known(root.daemon.registry.all(), n)), 10_000);
  await waitFor(() => kids.every((k) => names.every((n) => known(k.daemon.registry.all(), n))), 10_000);

  // Live Web tabs on the Root: event `at` → arrival.
  const lag: number[] = [];
  for (let i = 0; i < TABS; i++) {
    const ws = new WebSocket(`ws://${root.addr}/ws`);
    await new Promise<void>((resolve, reject) => { ws.once("open", () => resolve()); ws.once("error", reject); });
    ws.send(JSON.stringify({ id: 1, method: "initialize", params: { protocolVersion: PROTOCOL_VERSION, kind: "ui", token: "t0k" } }));
    ws.on("message", (raw) => {
      const f = JSON.parse(raw.toString()) as { method?: string; params?: { env?: ThreadEnvelope } };
      const env = f.method === "thread/event" ? f.params?.env : undefined;
      if (env?.event.type === "order.replied") lag.push(Date.now() - env.at);
    });
    cleanup.push(() => ws.close());
  }

  const hosts = [root, ...kids];
  const roundTrip: number[] = [];
  const failures: string[] = [];
  const customers = await Promise.all(hosts.flatMap((h) => Array.from({ length: CUSTOMERS_PER_HOST }, () => customer(h.addr))));
  for (const c of customers) cleanup.push(() => c.close());

  // Reads on the Root while the orders run.
  const snapshot: number[] = [];
  const list: number[] = [];
  let running = true;
  const reader = (async () => {
    const base = `http://${root.addr}`;
    while (running) {
      let t = performance.now();
      await (await fetch(`${base}/api/snapshot`)).text();
      snapshot.push(performance.now() - t);
      t = performance.now();
      await (await fetch(`${base}/api/threads?limit=200`)).text();
      list.push(performance.now() - t);
    }
  })();

  const session = profileOut ? new Session() : undefined;
  if (session) {
    session.connect();
    await session.post("Profiler.enable");
    await session.post("Profiler.start");
  }
  if (pages) for (const h of hosts) startTrace((h.daemon.store as any).db, join(h.home, "cafe.db"), pagesDir);
  const started = performance.now();
  await Promise.all(customers.map(async (c, ci) => {
    for (let i = 0; i < ORDERS_PER_CUSTOMER; i++) {
      const to = names[(ci * 7 + i) % names.length]!;
      const t = performance.now();
      try {
        const o = await c.ask({ body: `question ${ci}/${i}`, to });
        await untilClosed(c, o.threadId, o.orderId, 30_000);
        roundTrip.push(performance.now() - t);
      } catch (err) {
        failures.push((err as Error).message);
      }
    }
  }));
  const wallMs = performance.now() - started;
  running = false;
  await reader;
  const traces = pages ? stopTraces() : [];
  if (session && profileOut) {
    const { profile } = await session.post("Profiler.stop");
    writeFileSync(profileOut, JSON.stringify(profile));
    session.disconnect();
  }

  const report = {
    shape: { history: HISTORY, tabs: TABS, hosts: hosts.length, baristas: names.length, customers: customers.length, orders: customers.length * ORDERS_PER_CUSTOMER },
    throughput: { ordersPerSec: +((roundTrip.length / wallMs) * 1000).toFixed(1), wallMs: Math.round(wallMs), failures: failures.length },
    orderRoundTripMs: summary(roundTrip),
    snapshotMs: summary(snapshot),
    threadListMs: summary(list),
    webTabEventLagMs: summary(lag),
    rssMiB: Math.round(process.memoryUsage().rss / 2 ** 20),
  };
  if (asJson) console.log(JSON.stringify(report));
  else {
    console.log(`shape: ${JSON.stringify(report.shape)}`);
    console.log(`throughput: ${JSON.stringify(report.throughput)}${failures.length ? ` first failure: ${failures[0]}` : ""}`);
    for (const k of ["orderRoundTripMs", "snapshotMs", "threadListMs", "webTabEventLagMs"] as const) console.log(`${k.padEnd(18)} ${JSON.stringify(report[k])}`);
    console.log(`rss: ${report.rssMiB} MiB (all three daemons in one process)`);
  }
  if (pages) {
    for (const f of cleanup.splice(0).reverse()) { try { await f(); } catch { /* best effort */ } }
    if (pagesSave) saveTraces(traces, pagesSave);
    else console.log(analyze(traces));
    rmSync(pagesDir, { recursive: true, force: true });
  }
} finally {
  for (const f of cleanup.reverse()) { try { await f(); } catch { /* best effort */ } }
}
