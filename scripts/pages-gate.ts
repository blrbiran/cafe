/**
 * Round 101 (#319): a deterministic count of the pages the daemons write, for gates.
 *
 * `perf-p99.ts --pages` measures pages per COMMIT on a live, concurrent run, where group commit
 * merges as many events into one COMMIT as happen to arrive in one callback: the same code varies
 * by about ±2.6% between runs, with load. This script runs the same three-Host shape (one Root, two
 * child Hosts, 8 Baristas on the children, a Customer on every Host, a stored history on the Root),
 * with everything that decides grouping taken out of the clock's hands:
 *
 *   - a fixed Order script, one Order at a time (Order i: the Customer on Host i % 3 asks Barista
 *     (7i) % 8), in one process, with no worker threads;
 *   - every recorded event (one `Store.group` unit) commits on its own, right after its unit, in
 *     every daemon: one event per COMMIT, whatever the load;
 *   - the daemons' deferred writes run at a checkpoint after each Order has settled on every Host,
 *     not on their timers: the Thread-metadata flush (150 ms live), the search catch-up, the JSONL
 *     mirror and its cursor, and a child's registry cache (2 s live; here every 10th Order).
 *
 * These are instance patches applied by this harness (`determinize`); the product has no switch for
 * them. The pages are the daemons' own: each WAL is emptied when the window opens and does not
 * checkpoint during it, so its frames are the pages the window's COMMITs wrote, by whatever code the
 * measured checkout runs. A change to the write path (statements, rows, indexes) shows up, not only
 * a schema change. `--batch` and `--breakdown` additionally record the SQL and replay it
 * (`sql-pages.ts`); the replay is checked against the live count.
 *
 * Reproducible: the same code gives the same frames (120 Orders: 24424 frames in every run, load
 * 22 to 47). A rare replication pull (a relay arriving out of order on a busy machine) can add one
 * COMMIT: pages per COMMIT then moves by 0.05%; frames and pages per Order did not move.
 * Not fixed: ULIDs and timestamps come from the clock (ULIDs are time-ordered, so inserts stay at
 * the right edge of the id indexes). A change to a deferred write's timer is not measured here.
 * Pages per event grow slowly with `--orders` (the child Hosts start empty, so their b-trees deepen:
 * 30 → 16.3, 120 → 17.4, 480 → 18.3): compare runs of the same size only. A change's relative cost is
 * close at either size (an extra `events` index: +6.1% at 120, +6.6% at 480), so 120 is the default.
 *
 * Usage (one process, sequential; 120 Orders take about 5 s and 2 s of CPU):
 *
 *   node scripts/pages-gate.ts run [--orders=120] [--history=10000] [--out=<file.json>] [--root=<checkout>]
 *                                  [--batch=4,8] [--breakdown] [--save=<dir>] [--quiet]
 *       One deterministic run: frames, COMMITs, pages per event, per COMMIT and per Order.
 *       `--root` measures another checkout (it needs node_modules: `npm ci`, or `node_modules/@cafe/*`
 *       symlinks to its packages and the rest linked from a checkout that has them); this checkout's
 *       harness drives it, through its `tests/helpers.ts`.
 *       `--batch=N` also replays the recording with every N transactions merged into one COMMIT (an
 *       approximation of live group commit, without its timing). `--breakdown` replays it to show
 *       the frames each write template and each index adds (slow on a busy disk: one replay per
 *       template and per index). `--save` keeps the recording for `pages-scenarios.ts`.
 *
 *   node scripts/pages-gate.ts compare <A> <B> [--max-increase=1%] [--metric=pagesPerOrder] [run flags]
 *       A and B are result files from `run --out`, or checkouts, each measured with one run (one after
 *       the other, each in its own process). Prints the delta of every metric, with `--breakdown` the
 *       templates and indexes whose frames changed, and exits 1 when B's `--metric` (pagesPerOrder |
 *       pagesPerEvent | pagesPerCommit, batch 1) grew by more than `--max-increase`.
 *
 *   e.g. node scripts/pages-gate.ts compare ../cafe-main . --max-increase=1%
 *
 * Latency still comes from the live `perf-p99.ts`; this script measures pages only.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { DatabaseSync } from "node:sqlite";
import { breakdown, installSqlTrace, saveTraces, startTrace, stopTraces } from "./sql-pages.ts";

type Helpers = typeof import("../tests/helpers.ts");
type Daemonish = { home: string; addr: string; daemon: any; stop: () => Promise<void> };

const args = process.argv.slice(2);
const flag = (name: string) => args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const positional = args.filter((a) => !a.startsWith("--"));
const ORDERS = Number(flag("orders") ?? 120);
const HISTORY = Number(flag("history") ?? 10_000);
const BATCHES = [...new Set([1, ...(flag("batch") ?? "1").split(",").map(Number).filter((n) => n >= 1)])].sort((a, b) => a - b);
const quiet = args.includes("--quiet");
const withBreakdown = args.includes("--breakdown");
const REPLY = "结论：".concat("这是一段模拟真实答案的回复正文。".repeat(60));
const TERMINAL = new Set(["done", "failed", "cancelled"]);
/** A child flushes its registry cache every 2 s live; here once every this many Orders. */
const REGISTRY_EVERY = 10;

type Totals = { commits: number; frames: number; pagesPerEvent: number; pagesPerCommit: number; pagesPerOrder: number };
type Result = {
  shape: { orders: number; history: number; hosts: number; baristas: number };
  events: number;
  ops: number;
  replayErrors: number;
  batches: Record<string, Totals>;
  templates: Record<string, number>;
  indexes: Record<string, number>;
  runMs: number;
  replayMs: number;
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** WAL frames appended since the WAL was last emptied: the pages its COMMITs wrote. */
function walFrames(db: DatabaseSync, file: string): number {
  const pageSize = (db.prepare("PRAGMA page_size").get() as { page_size: number }).page_size;
  let size = 0;
  try { size = statSync(`${file}-wal`).size; } catch { /* no WAL yet */ }
  return size > 32 ? (size - 32) / (pageSize + 24) : 0;
}

/**
 * Instance patches: one event per COMMIT, a COMMIT counter, and the deferred writes held for the
 * checkpoint the harness runs after each Order.
 */
function determinize(h: Daemonish, counter: { events: number }): { commits: () => number; checkpoint: (orderIndex: number) => Promise<void> } {
  const store = h.daemon.store;
  const need = (ok: unknown, what: string) => { if (!ok) throw new Error(`pages-gate: this build has no ${what}; the deterministic mode needs it`); };
  need(typeof store.group === "function" && typeof store.commitGroup === "function" && typeof store.control === "function", "Store.group/commitGroup/control");
  need(typeof h.daemon.scheduleMeta === "function" && typeof h.daemon.flushMetas === "function", "Daemon.scheduleMeta/flushMetas");
  need(typeof h.daemon.scheduleRegistryCache === "function" && typeof h.daemon.flushRegistryCache === "function", "Daemon.scheduleRegistryCache/flushRegistryCache");
  need(typeof store.scheduleSearchCatchUp === "function" && typeof store.indexSearch === "function", "Store search catch-up");
  need(store.mirror && typeof store.mirror.kick === "function" && typeof store.mirror.run === "function", "JournalMirror.kick/run");

  // Every COMMIT goes through `control` (transactions and groups alike).
  let commits = 0;
  const control = store.control.bind(store);
  store.control = (sql: string) => {
    control(sql);
    if (sql === "COMMIT") commits++;
  };
  const group = store.group.bind(store);
  let depth = 0;
  store.group = (fn: () => unknown) => {
    depth++;
    try {
      return group(fn);
    } finally {
      if (--depth === 0) {
        counter.events++;
        if (store.inGroup) store.commitGroup();
      }
    }
  };
  // Thread-metadata flush: the same coalescing, but flushed at the checkpoint, not after 150 ms.
  const held = setTimeout(() => {}, 2 ** 31 - 1);
  clearTimeout(held);
  h.daemon.scheduleMeta = (meta: { threadId: string }) => {
    if (!h.daemon.metaFlush.has(meta.threadId)) h.daemon.metaFlush.set(meta.threadId, held);
  };
  // A child's registry cache: folded every 2 s live; here every REGISTRY_EVERY Orders.
  let registryDirty = false;
  h.daemon.scheduleRegistryCache = () => { if (!h.daemon.isRoot) registryDirty = true; };
  store.scheduleSearchCatchUp = () => {};
  store.mirror.kick = () => {};
  // Anything a timer already queued before the patches is cancelled; the checkpoint does it.
  if (store.searchTimer) { clearTimeout(store.searchTimer); store.searchTimer = undefined; }
  if (store.mirror.timer) { clearTimeout(store.mirror.timer); store.mirror.timer = undefined; }
  if (h.daemon.registryCacheTimer) { clearTimeout(h.daemon.registryCacheTimer); h.daemon.registryCacheTimer = undefined; registryDirty = true; }

  return {
    commits: () => commits,
    checkpoint: async (orderIndex: number) => {
      h.daemon.flushMetas();
      if (registryDirty && (orderIndex + 1) % REGISTRY_EVERY === 0) {
        registryDirty = false;
        h.daemon.flushRegistryCache();
      }
      store.indexSearch();
      for (let i = 0; i < 100 && (store.mirror.lag > 0 || store.mirror.running); i++) await store.mirror.run();
      if (store.mirrorCursorDirty) store.transaction(() => {});
    },
  };
}

async function measure(root: string): Promise<Result> {
  // The recording (and its snapshot copies) only when a replay needs it: the batch-1 numbers come
  // from the daemons' own WAL files.
  const replays = BATCHES.length > 1 || withBreakdown || !!flag("save");
  if (replays) installSqlTrace();
  const helpers = (await import(pathToFileURL(join(root, "tests/helpers.ts")).href)) as Helpers;
  const { barista, customer, identity, startDaemon, untilClosed, waitFor } = helpers;
  const t0 = performance.now();
  const rootHost = (await startDaemon("root", { mode: "root" })) as Daemonish;
  const kids = [(await startDaemon("east", { config: { root: rootHost.addr } })) as Daemonish, (await startDaemon("west", { config: { root: rootHost.addr } })) as Daemonish];
  const hosts = [rootHost, ...kids];
  const cleanup: Array<() => unknown> = [...hosts.map((h) => () => h.stop())];
  const pagesDir = mkdtempSync(join(tmpdir(), "cafe-pages-gate-"));
  try {
    // The stored history, in one transaction (the rows are what matters, not how they got there).
    const store = rootHost.daemon.store;
    const base = Date.now() - HISTORY * 1000;
    store.transaction(() => {
      for (let i = 0; i < HISTORY; i++) {
        const at = base + i * 1000;
        store.putThread({
          threadId: `H${String(i).padStart(8, "0")}`, orderId: `HO${String(i).padStart(8, "0")}`,
          file: join(rootHost.home, "sessions", "history.jsonl"), status: i % 10 === 0 ? "failed" : "done", channel: `c${i % 5}`,
          createdAt: at, lastActivityAt: at, contentActivityAt: at, closedAt: at + 500,
          from: { address: "cli@root", host: "root" }, targets: ["agent-h"], turns: 1, summary: `history ${i}`,
          replies: [{ agentId: "agent-h", address: "h@root", text: REPLY.slice(0, 600), at: at + 400, final: true }], declines: [],
        });
      }
    });
    await waitFor(() => kids.every((k) => k.daemon.rootOnline), 10_000);
    const names: string[] = [];
    for (const [ki, kid] of kids.entries()) {
      for (let i = 0; i < 4; i++) {
        const name = `${ki ? "w" : "e"}${i}`;
        names.push(`${name}@${ki ? "west" : "east"}`);
        const b = await barista(kid.addr, identity(name), async (o) => {
          await o.ack();
          await o.reply(REPLY);
        });
        cleanup.push(() => b.client.close());
      }
    }
    const known = (all: Array<{ name: string; host: string }>, n: string) => all.some((r) => `${r.name}@${r.host}` === n);
    await waitFor(() => hosts.every((h) => names.every((n) => known(h.daemon.registry.all(), n))), 10_000);
    const customers = await Promise.all(hosts.map((h) => customer(h.addr)));
    for (const c of customers) cleanup.push(() => c.close());

    const counter = { events: 0 };
    const patched = hosts.map((h) => determinize(h, counter));
    const rowids = () => hosts.map((h) => (h.daemon.store.db.prepare("SELECT COALESCE(MAX(rowid), 0) AS n FROM events").get() as { n: number }).n).join(",");
    const settle = async (orderIndex: number, threadId?: string) => {
      // Settled: the Order is closed on every Host that has it, no group is open, and no event
      // landed anywhere for a few ticks (relays and replication between the Hosts).
      let last = "";
      let still = 0;
      for (let i = 0; i < 2000 && still < 3; i++) {
        await sleep(5);
        const open = threadId && hosts.some((h) => { const m = h.daemon.metaOf(threadId); return m && !TERMINAL.has(m.status); });
        const now = rowids();
        still = !open && now === last && hosts.every((h) => !h.daemon.store.inGroup) ? still + 1 : 0;
        last = now;
      }
      if (still < 3) throw new Error(`pages-gate: Order ${orderIndex} did not settle in 10 s`);
      for (const p of patched) await p.checkpoint(orderIndex);
    };
    // Setup writes settle before the window opens: the setup's deferred writes run now, then every
    // WAL is emptied and stops checkpointing, so its growth is exactly the window's pages.
    await settle(-1);
    for (const h of hosts) {
      const db = h.daemon.store.db as DatabaseSync;
      db.exec("PRAGMA wal_autocheckpoint = 0");
      if (replays) startTrace(db, join(h.home, "cafe.db"), pagesDir);
      else db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      if (walFrames(db, join(h.home, "cafe.db")) !== 0) throw new Error(`pages-gate: the WAL of ${h.home} could not be emptied`);
    }
    counter.events = 0;
    const commits0 = patched.map((p) => p.commits());
    for (let i = 0; i < ORDERS; i++) {
      const c = customers[i % hosts.length]!;
      const o = await c.ask({ body: `question ${i}`, to: names[(i * 7) % names.length]! });
      await untilClosed(c, o.threadId, o.orderId, 30_000);
      await settle(i, o.threadId);
    }
    const events = counter.events;
    const commits = patched.reduce((n, p, i) => n + p.commits() - commits0[i]!, 0);
    const frames = hosts.reduce((n, h) => n + walFrames(h.daemon.store.db, join(h.home, "cafe.db")), 0);
    const traces = replays ? stopTraces() : [];
    const save = flag("save");
    if (save) saveTraces(traces, save);
    for (const f of cleanup.splice(0).reverse()) { try { await f(); } catch { /* best effort */ } }
    const runMs = performance.now() - t0;

    const totals = (f: number, c: number): Totals => ({
      commits: c,
      frames: f,
      pagesPerEvent: +(f / Math.max(1, events)).toFixed(4),
      pagesPerCommit: +(f / Math.max(1, c)).toFixed(4),
      pagesPerOrder: +(f / ORDERS).toFixed(4),
    });
    const t1 = performance.now();
    const batches: Record<string, Totals> = { 1: totals(frames, commits) };
    let detail: ReturnType<typeof breakdown> | undefined;
    if (withBreakdown) {
      detail = breakdown(traces, { batch: 1 });
      // The replay must agree with what the daemons wrote; otherwise the recording missed a write.
      if (detail.frames !== frames || detail.commits !== commits) console.error(`pages-gate: replay ${detail.frames} frames / ${detail.commits} commits, live ${frames} / ${commits}`);
    }
    for (const batch of BATCHES.filter((b) => b > 1)) {
      const b = breakdown(traces, { batch, templates: 0, indexes: false });
      batches[batch] = totals(b.frames, b.commits);
    }
    return {
      shape: { orders: ORDERS, history: HISTORY, hosts: hosts.length, baristas: names.length },
      events,
      ops: traces.reduce((n, t) => n + t.ops.length, 0),
      replayErrors: detail?.errors ?? 0,
      batches,
      templates: Object.fromEntries((detail?.templates ?? []).map((t) => [t.sql, t.frames])),
      indexes: Object.fromEntries((detail?.indexes ?? []).map((i) => [i.name, i.frames])),
      runMs: Math.round(runMs),
      replayMs: Math.round(performance.now() - t1),
    };
  } finally {
    for (const f of cleanup.reverse()) { try { await f(); } catch { /* best effort */ } }
    rmSync(pagesDir, { recursive: true, force: true });
  }
}

function print(r: Result, withBreakdown: boolean): void {
  console.log(`shape: ${JSON.stringify(r.shape)}  events: ${r.events}  ops: ${r.ops}  replay errors: ${r.replayErrors}  run: ${r.runMs} ms  replay: ${r.replayMs} ms`);
  for (const [batch, t] of Object.entries(r.batches)) {
    console.log(`batch ${batch.padStart(2)}: ${t.frames} frames, ${t.commits} commits  ${t.pagesPerEvent.toFixed(3)} pages/event  ${t.pagesPerCommit.toFixed(3)} pages/commit  ${t.pagesPerOrder.toFixed(2)} pages/Order`);
  }
  if (!withBreakdown) return;
  const total = r.batches["1"]!.frames;
  console.log("\nFrames each write template adds (leave it out, batch 1):");
  for (const [k, v] of Object.entries(r.templates).sort((a, b) => b[1] - a[1])) console.log(`  ${String(v).padStart(7)}  ${((v / total) * 100).toFixed(1).padStart(5)}%  ${k}`);
  console.log("\nFrames each index adds (drop it, batch 1):");
  for (const [k, v] of Object.entries(r.indexes).sort((a, b) => b[1] - a[1])) console.log(`  ${String(v).padStart(7)}  ${((v / total) * 100).toFixed(1).padStart(5)}%  ${k}`);
}

/** A result file as is, or a checkout measured now in its own process. */
function obtain(target: string): Result {
  if (statSync(target).isFile()) return JSON.parse(readFileSync(target, "utf8")) as Result;
  const out = join(mkdtempSync(join(tmpdir(), "cafe-pages-gate-out-")), "r.json");
  const passOn = args.filter((a) => /^--(orders=|history=|batch=|breakdown$)/.test(a));
  const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), "run", `--root=${resolve(target)}`, `--out=${out}`, "--quiet", ...passOn], { stdio: "inherit" });
  if (child.status !== 0) throw new Error(`pages-gate: the run for ${target} failed (exit ${child.status})`);
  const r = JSON.parse(readFileSync(out, "utf8")) as Result;
  rmSync(out, { force: true });
  return r;
}

const pct = (a: number, b: number) => (a ? ((b - a) / a) * 100 : b ? Infinity : 0);
const signed = (n: number, digits = 2) => `${n >= 0 ? "+" : ""}${n.toFixed(digits)}`;

const command = positional[0];
if (command === "run") {
  const r = await measure(resolve(flag("root") ?? join(fileURLToPath(import.meta.url), "../..")));
  const out = flag("out");
  if (out) writeFileSync(out, JSON.stringify(r, null, 2));
  if (!quiet) print(r, withBreakdown);
  // A client keep-alive socket of the stopped daemons holds the event loop for about a minute.
  await new Promise((done) => process.stdout.write("", done));
  process.exit(0);
} else if (command === "compare" && positional.length === 3) {
  const metric = (flag("metric") ?? "pagesPerOrder") as keyof Totals;
  const limit = Number((flag("max-increase") ?? "1%").replace("%", ""));
  const a = obtain(positional[1]!);
  const b = obtain(positional[2]!);
  if (JSON.stringify(a.shape) !== JSON.stringify(b.shape)) throw new Error(`pages-gate: different workloads: ${JSON.stringify(a.shape)} vs ${JSON.stringify(b.shape)}`);
  console.log(`A: ${positional[1]}  B: ${positional[2]}  ${JSON.stringify(a.shape)}`);
  console.log(`events: ${a.events} → ${b.events}`);
  for (const batch of Object.keys(a.batches).filter((k) => b.batches[k])) {
    const x = a.batches[batch]!;
    const y = b.batches[batch]!;
    const cells = (["pagesPerEvent", "pagesPerCommit", "pagesPerOrder"] as const).map((k) => `${k} ${x[k].toFixed(3)} → ${y[k].toFixed(3)} (${signed(pct(x[k], y[k]))}%)`);
    console.log(`batch ${batch.padStart(2)}: frames ${x.frames} → ${y.frames} (${signed(pct(x.frames, y.frames))}%)  ${cells.join("  ")}`);
  }
  const diff = (p: Record<string, number>, q: Record<string, number>) =>
    [...new Set([...Object.keys(p), ...Object.keys(q)])].map((k) => [k, (q[k] ?? 0) - (p[k] ?? 0)] as const).filter(([, d]) => d !== 0).sort((m, n) => Math.abs(n[1]) - Math.abs(m[1]));
  const templates = diff(a.templates, b.templates);
  const indexes = diff(a.indexes, b.indexes);
  if (templates.length) console.log("\nWrite templates whose frames changed (batch 1):");
  for (const [k, d] of templates.slice(0, 20)) console.log(`  ${signed(d, 0).padStart(7)}  ${k}${a.templates[k] === undefined ? "  (new)" : b.templates[k] === undefined ? "  (gone)" : ""}`);
  if (indexes.length) console.log("\nIndexes whose frames changed (batch 1):");
  for (const [k, d] of indexes) console.log(`  ${signed(d, 0).padStart(7)}  ${k}${a.indexes[k] === undefined ? "  (new)" : b.indexes[k] === undefined ? "  (gone)" : ""}`);
  const change = pct(a.batches["1"]![metric], b.batches["1"]![metric]);
  const pass = change <= limit;
  console.log(`\n${pass ? "PASS" : "FAIL"}: ${metric} (batch 1) ${signed(change)}% (max +${limit}%)`);
  process.exitCode = pass ? 0 : 1;
} else {
  console.error("usage: node scripts/pages-gate.ts run [flags] | compare <A> <B> [--max-increase=1%] (see the header)");
  process.exitCode = 2;
}
