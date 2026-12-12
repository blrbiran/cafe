import type { ThreadMeta } from "@cafe/protocol";

/** Recent routing mix and timings, computed from Thread metadata (no JSONL scan). */
export interface RoutingStats {
  threads: number;
  unicast: number;
  multicast: number;
  broadcast: number;
  /** Threads from before `mode` was recorded on the meta. */
  unknownMode: number;
  /** Average number of targets per Order (fan-out). */
  avgFanout: number;
  avgFirstReplyMs?: number;
  avgCloseMs?: number;
  /** Threads not finished yet. */
  open: number;
  /** Threads whose terminal status is failed (distinct from an undelivered Order, #234). */
  failedThreads: number;
  /** Threads that finished as done or cancelled. */
  doneThreads: number;
  /** Round 120 (#331): recent turns whose delivered route was cut down from what the model asked for. */
  downgraded: number;
}

const CLOSED = new Set(["done", "failed", "cancelled"]);
const oneDecimal = (n: number) => Math.round(n * 10) / 10;

export function routingStats(threads: ThreadMeta[]): RoutingStats {
  let unicast = 0;
  let multicast = 0;
  let broadcast = 0;
  let unknownMode = 0;
  let open = 0;
  let failedThreads = 0;
  let doneThreads = 0;
  let fanout = 0;
  let downgraded = 0;
  let firstTotal = 0;
  let firstN = 0;
  let closeTotal = 0;
  let closeN = 0;
  for (const m of threads) {
    if (m.mode === "unicast") unicast++;
    else if (m.mode === "multicast") multicast++;
    else if (m.mode === "broadcast") broadcast++;
    else unknownMode++;
    fanout += m.targets.length;
    if (m.routingDowngraded) downgraded++;
    if (!CLOSED.has(m.status)) open++;
    else if (m.status === "failed") failedThreads++;
    else doneThreads++;
    if (m.firstReplyAt !== undefined && m.firstReplyAt >= m.createdAt) {
      firstTotal += m.firstReplyAt - m.createdAt;
      firstN++;
    }
    if (m.closedAt !== undefined && m.closedAt >= m.createdAt) {
      closeTotal += m.closedAt - m.createdAt;
      closeN++;
    }
  }
  return {
    threads: threads.length,
    unicast,
    multicast,
    broadcast,
    unknownMode,
    open,
    failedThreads,
    doneThreads,
    avgFanout: threads.length ? oneDecimal(fanout / threads.length) : 0,
    downgraded,
    ...(firstN ? { avgFirstReplyMs: Math.round(firstTotal / firstN) } : {}),
    ...(closeN ? { avgCloseMs: Math.round(closeTotal / closeN) } : {}),
  };
}

const seconds = (ms: number) => (ms >= 1_000 ? `${(ms / 1_000).toFixed(1)}s` : `${ms}ms`);

/** One human-readable line for `cafe stats`. */
export function formatRoutingStats(s: RoutingStats): string {
  if (!s.threads) return "routing: no threads yet";
  const parts = [`unicast ${s.unicast}`, `multicast ${s.multicast}`, `broadcast ${s.broadcast}`];
  if (s.unknownMode) parts.push(`older ${s.unknownMode}`);
  parts.push(`avg fanout ${s.avgFanout}`);
  if (s.downgraded) parts.push(`${s.downgraded} downgraded`);
  if (s.avgFirstReplyMs !== undefined) parts.push(`first reply ${seconds(s.avgFirstReplyMs)}`);
  if (s.avgCloseMs !== undefined) parts.push(`close ${seconds(s.avgCloseMs)}`);
  if (s.open) parts.push(`${s.open} open`);
  if (s.failedThreads || s.doneThreads) parts.push(`${s.failedThreads} failed, ${s.doneThreads} done`);
  return `routing (recent ${s.threads} threads): ${parts.join(" · ")}`;
}