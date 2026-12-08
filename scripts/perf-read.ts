/**
 * Round 92 (#319 v9 step 1): the read and fan-out axis the write-path matrix does not cover.
 *
 *   node scripts/perf-read.ts [--quick]
 *
 * Scenarios (one in-process Root on a scratch home; never the user's ~/.cafe):
 *   - snapshot      GET /api/snapshot (200 rows) at N stored Threads, wire bytes with gzip
 *   - list          GET /api/threads?limit=200
 *   - channel full  GET /api/channels/c0/threads?full=1&limit=50
 *   - fan-out       one published event to K live UI tabs + K Thread subscribers:
 *                   wall-clock and how many times the frame was JSON-encoded
 *   - restart       runDaemon() on the populated home (open + recover), and RSS after it
 *
 * Report only. The deterministic counters (encode counts, statement counts) are what tests assert.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify } from "yaml";
import type { ThreadEnvelope, ThreadMeta } from "@cafe/protocol";
import { Peer } from "@cafe/protocol/peer";
import { runDaemon } from "../packages/daemon/src/index.ts";

const quick = process.argv.includes("--quick");
const THREADS = quick ? [2_000] : [2_000, 20_000];
const TABS = [1, 10, 100];
const SAMPLES = quick ? 5 : 9;

const median = (v: number[]) => [...v].sort((a, b) => a - b)[Math.floor(v.length / 2)]!;
const rows: Array<{ scenario: string; p50: number; max: number; extra?: string }> = [];

async function timeIt(label: string, fn: () => Promise<unknown> | unknown, extra?: () => string): Promise<void> {
  await fn();
  const times: number[] = [];
  for (let i = 0; i < SAMPLES; i++) {
    const t = performance.now();
    await fn();
    times.push(performance.now() - t);
  }
  rows.push({ scenario: label, p50: +median(times).toFixed(3), max: +Math.max(...times).toFixed(3), ...(extra ? { extra: extra() } : {}) });
}

function writeConfig(home: string): void {
  writeFileSync(join(home, "config.yml"), stringify({ host: "perf", token: "t0k", port: 0, advertise: "127.0.0.1", mode: "root", discovery: false, security: { mode: "plaintext" } }));
}

const longText = (i: number) => `结论 ${i}：${"这是一段较长的中文回复，用来模拟真实的答案正文。".repeat(30)}`;

function seed(store: any, n: number, home: string): void {
  const base = Date.now() - n * 1000;
  for (let i = 0; i < n; i++) {
    const at = base + i * 1000;
    const meta: ThreadMeta = {
      threadId: `T${String(i).padStart(8, "0")}`,
      orderId: `O${String(i).padStart(8, "0")}`,
      file: join(home, "sessions", "perf.jsonl"),
      status: i % 4 === 0 ? "working" : "done",
      channel: `c${i % 5}`,
      createdAt: at,
      lastActivityAt: at,
      contentActivityAt: at,
      from: { address: "cli@perf", host: "perf" },
      targets: ["agent-a"],
      turns: 1,
      summary: `question ${i}`,
      replies: Array.from({ length: 5 }, (_, r) => ({ agentId: "agent-a", address: "a@perf", text: longText(r), at: at + r, final: r === 4 })),
      declines: [],
      finalReport: { orderId: `O${String(i).padStart(8, "0")}`, agentId: "agent-a", at, text: longText(i).repeat(2) },
    } as unknown as ThreadMeta;
    store.putThread(meta);
  }
}

for (const n of THREADS) {
  const home = mkdtempSync(join(tmpdir(), "cafe-perf-read-"));
  try {
    writeConfig(home);
    let r = await runDaemon({ home, log: () => {}, noSupervisor: true, webDist: join(home, "no-web") } as any);
    seed(r.daemon.store, n, home);
    const base = `http://127.0.0.1:${r.server.port}`;
    const H = { authorization: "Bearer t0k", "accept-encoding": "gzip" };
    let snapBytes = 0;
    let snapRaw = 0;
    await timeIt(`snapshot (200 rows) @ ${n} threads`, async () => {
      const res = await fetch(`${base}/api/snapshot`, { headers: H });
      const text = await res.text();
      snapRaw = Buffer.byteLength(text);
      snapBytes = Number(res.headers.get("content-length") ?? 0) || snapRaw;
    }, () => `raw ${snapRaw} B`);
    await timeIt(`/api/threads?limit=200 @ ${n}`, async () => { await (await fetch(`${base}/api/threads?limit=200`, { headers: H })).text(); });
    await timeIt(`channel full=1 (50) @ ${n}`, async () => { await (await fetch(`${base}/api/channels/c0/threads?full=1&limit=50`, { headers: H })).text(); });
    void snapBytes;

    // Fan-out: K tabs + K subscribers of one Thread, one published event.
    const daemon = r.daemon as any;
    const meta = daemon.store.threads.get("T00000000") as ThreadMeta;
    for (const k of TABS) {
      let encodes = 0;
      let bytes = 0;
      const peers: Peer[] = [];
      for (let i = 0; i < k; i++) {
        const ui = new Peer({ send: (d: string) => { encodes++; bytes += d.length; }, close: () => {} });
        ui.meta.kind = "ui";
        daemon.uis.add(ui);
        const sub = new Peer({ send: (d: string) => { encodes++; bytes += d.length; }, close: () => {} });
        let s = daemon.subscribers.get(meta.threadId);
        if (!s) daemon.subscribers.set(meta.threadId, (s = new Set()));
        s.add(sub);
        peers.push(ui, sub);
      }
      const env: ThreadEnvelope = { eventId: "E".padEnd(26, "0"), threadId: meta.threadId, orderId: meta.orderId, host: "perf", at: Date.now(), event: { type: "order.heartbeat", agentId: "agent-a" } } as ThreadEnvelope;
      encodes = 0; bytes = 0;
      const t = performance.now();
      for (let i = 0; i < SAMPLES; i++) daemon.publishRecordedEvent(env, meta, { skipTrack: true });
      const per = (performance.now() - t) / SAMPLES;
      rows.push({ scenario: `fan-out 1 event → ${k} tabs + ${k} subs`, p50: +per.toFixed(3), max: +per.toFixed(3), extra: `${(encodes / SAMPLES).toFixed(0)} sends/event, ${(bytes / SAMPLES / 1024).toFixed(1)} KiB/event` });
      for (const p of peers) { daemon.uis.delete(p); daemon.subscribers.get(meta.threadId)?.delete(p); }
    }

    await r.stop();
    const t = performance.now();
    r = await runDaemon({ home, log: () => {}, noSupervisor: true, webDist: join(home, "no-web") } as any);
    rows.push({ scenario: `restart (open + recover) @ ${n}`, p50: +(performance.now() - t).toFixed(1), max: 0, extra: `rss ${(process.memoryUsage().rss / 1048576).toFixed(0)} MiB` });
    await r.stop();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

const width = Math.max(...rows.map((r) => r.scenario.length));
console.log(`\nRound 92 read/fan-out matrix (${quick ? "quick" : "full"}). Wall-clock, machine-dependent — report only.\n`);
for (const row of rows) console.log(`${row.scenario.padEnd(width)}  p50 ${String(row.p50).padStart(9)} ms   max ${String(row.max).padStart(9)} ms   ${row.extra ?? ""}`);
