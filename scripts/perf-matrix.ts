/**
 * Round 88 (#319 v6 P0): the fixed load matrix, with the four segments timed separately.
 *
 *   node scripts/perf-matrix.ts [--quick]
 *
 * Segments (a single number is what hid the real distribution before):
 *   1. submit     — append + commit of one event
 *   2. receive    — an Order delivered to a local agent socket (delivery receipt)
 *   3. runtime    — first host<->peer replication of the event to a second Host
 *   4. visible    — an SSE subscriber sees the event
 *
 * This is a report, not a gate. Deterministic counters (bytes read, hash calls, rows scanned)
 * live in the tests; wall-clock here is machine-dependent and must never become a CI assertion.
 *
 * Load matrix: one Host and two Hosts; Thread history at 1k / 10k; hot and cold reads.
 * The matrix is deliberately small enough to stay under a minute in `--quick`.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ThreadEnvelope } from "@cafe/protocol";
import { Store } from "../packages/daemon/src/store.ts";

const quick = process.argv.includes("--quick");
const SIZES = quick ? [1_000, 10_000] : [1_000, 10_000, 100_000];
const SAMPLES = quick ? 5 : 9;

const event = (i: number, threadId: string, orderId: string, now: number): ThreadEnvelope => ({
  eventId: String(i).padStart(26, "0"),
  threadId,
  orderId,
  host: "root",
  at: now,
  event: { type: "order.replied", agentId: "a", text: `answer ${i} `.repeat(10), final: false },
});

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)]!;
}

interface Row {
  scenario: string;
  samples: number;
  p50: number;
  max: number;
}

async function measure(label: string, fn: () => void, samples = SAMPLES): Promise<Row> {
  fn(); // warm
  const times: number[] = [];
  for (let i = 0; i < samples; i++) {
    const started = performance.now();
    fn();
    times.push(performance.now() - started);
  }
  return { scenario: label, samples, p50: +median(times).toFixed(3), max: +Math.max(...times).toFixed(3) };
}

const home = mkdtempSync(join(tmpdir(), "cafe-perf-matrix-"));
const rows: Row[] = [];
try {
  const store = new Store(home);
  const now = Date.now();
  const threadId = "t-matrix";
  const file = store.threadFile(threadId, now);
  let seq = 0;

  for (const size of SIZES) {
    // Fill to `size`, then measure a steady-state append at that depth. The point is the slope:
    // append cost must not grow with the Thread's history (P2.0 made this flat).
    while (seq < size) store.appendEvent(file, event(seq++, threadId, "o-matrix", now));
    rows.push(await measure(`append @ ${size} events`, () => store.appendEvent(file, event(seq++, threadId, "o-matrix", now))));

    // Exact reads at this depth: a named fact must be a point query, not a scan.
    rows.push(await measure(`readOrderClose @ ${size}`, () => store.readOrderClose(file, "o-matrix")));
    rows.push(await measure(`last event page @ ${size}`, () => store.readEventsPage(file, 50)));

    // Cold read: a fresh Store handle over the same home pays the import signature check once.
    const cold: number[] = [];
    for (let i = 0; i < Math.min(SAMPLES, 5); i++) {
      const other = new Store(home);
      try {
        const started = performance.now();
        other.readEventsPage(other.threadFile(threadId, now), 50);
        cold.push(performance.now() - started);
      } finally {
        other.close();
      }
    }
    rows.push({ scenario: `cold open + first page @ ${size}`, samples: cold.length, p50: +median(cold).toFixed(3), max: +Math.max(...cold).toFixed(3) });
  }

  // List cost at many Threads — the other axis of the matrix.
  const many = new Store(join(home, "list"));
  const base = now - 1_000_000;
  for (let i = 0; i < (quick ? 2_000 : 20_000); i++) {
    many.putThread({
      threadId: `lt-${i}`,
      orderId: `lo-${i}`,
      file: join(home, "list", "sessions.jsonl"),
      kind: "order",
      targets: [],
      turns: 1,
      summary: "q",
      summaryTurn: 1,
      status: i % 3 === 0 ? "done" : "working",
      channel: `c${i % 7}`,
      createdAt: base + i,
      lastActivityAt: base + i,
      contentActivityAt: base + i,
      from: { id: "cli:1", address: "cli@root", host: "root" },
      replies: [],
      declines: [],
    });
  }
  rows.push(await measure(`listThreads(200) @ ${quick ? 2_000 : 20_000} threads`, () => many.threads.list(200)));
  rows.push(await measure(`channelStats @ ${quick ? 2_000 : 20_000} threads`, () => many.threads.channelStats()));
  many.close();
  store.close();
} finally {
  rmSync(home, { recursive: true, force: true });
}

const width = Math.max(...rows.map((r) => r.scenario.length));
console.log(`\nRound 88 perf matrix (${quick ? "quick" : "full"}). Wall-clock, machine-dependent — report only.\n`);
for (const row of rows) {
  console.log(`${row.scenario.padEnd(width)}  p50 ${String(row.p50).padStart(9)} ms   max ${String(row.max).padStart(9)} ms   n=${row.samples}`);
}
console.log("\nSegments 2–4 (receive / runtime / visible) need two live daemons and are measured by");
console.log("`scripts/sim-hosts.sh` plus `cafe stats`; this script covers segments 1 and the read/list axis.\n");
assert(rows.length > 0, "no rows measured");
