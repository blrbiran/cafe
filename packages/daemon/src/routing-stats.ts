import { workStartedAt, type ThreadMeta } from "@cafe/protocol";

/** Recent routing mix and timings, computed from Thread metadata (no JSONL scan). */
export interface RoutingStats {
  threads: number;
  unicast: number;
  multicast: number;
  broadcast: number;
  /** No recorded mode for this turn, including Orders still routing and older metadata. */
  unknownMode: number;
  /** Recorded routing decisions with no selected recipient (not necessarily failed Orders). */
  noTargets?: number;
  /** Average distinct targets observed in a latest turn with recipients, including fallbacks. */
  avgFanout: number;
  /** Averages of the latest turns. Waiting: from the request until work began. */
  avgWaitMs?: number;
  /** From the request to the first answer or progress note. */
  avgFirstReplyMs?: number;
  /** From the start of the work to its end. */
  avgWorkMs?: number;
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
  let routed = 0;
  let noTargets = 0;
  let downgraded = 0;
  let firstTotal = 0;
  let firstN = 0;
  let waitTotal = 0;
  let waitN = 0;
  let workTotal = 0;
  let workN = 0;
  for (const m of threads) {
    // targets is cumulative across turns. An explicitly empty latest turn is not a legacy row.
    const pending = m.status === "routing";
    const selected = pending ? 0 : m.targetStates?.length ?? m.targets.length;
    if (pending || !m.mode || (selected === 0 && m.targetStates !== undefined && !m.router)) unknownMode++;
    else if (!selected) noTargets++;
    else if (m.mode === "unicast") unicast++;
    else if (m.mode === "multicast") multicast++;
    else broadcast++;
    if (selected) {
      routed++;
      fanout += selected;
    }
    if (m.routingDowngraded) downgraded++;
    if (!CLOSED.has(m.status)) open++;
    else if (m.status === "failed") failedThreads++;
    else doneThreads++;
    // A row written before Round 194 may hold the first reply of an earlier turn: it lies before this one.
    const askedAt = m.turnStartedAt ?? m.createdAt;
    if (m.firstReplyAt !== undefined && m.firstReplyAt >= askedAt) {
      firstTotal += m.firstReplyAt - askedAt;
      firstN++;
    }
    const startedAt = workStartedAt(m);
    if (startedAt === undefined) continue;
    waitTotal += Math.max(0, startedAt - askedAt);
    waitN++;
    if (m.closedAt === undefined || m.closedAt < startedAt) continue;
    workTotal += m.closedAt - startedAt;
    workN++;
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
    noTargets,
    avgFanout: routed ? oneDecimal(fanout / routed) : 0,
    downgraded,
    ...(waitN ? { avgWaitMs: Math.round(waitTotal / waitN) } : {}),
    ...(firstN ? { avgFirstReplyMs: Math.round(firstTotal / firstN) } : {}),
    ...(workN ? { avgWorkMs: Math.round(workTotal / workN) } : {}),
  };
}

const seconds = (ms: number) => (ms >= 1_000 ? `${(ms / 1_000).toFixed(1)}s` : `${ms}ms`);

/** One human-readable line for `cafe stats`. */
export function formatRoutingStats(s: RoutingStats): string {
  if (!s.threads) return "routing: no threads yet";
  const parts = [`unicast ${s.unicast}`, `multicast ${s.multicast}`, `broadcast ${s.broadcast}`];
  if (s.unknownMode) parts.push(`${s.unknownMode} without a recorded route`);
  if (s.noTargets) parts.push(`${s.noTargets} without recipients`);
  parts.push(`avg fanout ${s.avgFanout}`);
  if (s.downgraded) parts.push(`${s.downgraded} downgraded`);
  if (s.avgWaitMs !== undefined) parts.push(`waiting ${seconds(s.avgWaitMs)}`);
  if (s.avgFirstReplyMs !== undefined) parts.push(`first reply ${seconds(s.avgFirstReplyMs)}`);
  if (s.avgWorkMs !== undefined) parts.push(`work ${seconds(s.avgWorkMs)}`);
  if (s.open) parts.push(`${s.open} open`);
  if (s.failedThreads || s.doneThreads) parts.push(`${s.failedThreads} failed, ${s.doneThreads} done`);
  return `routing (recent ${s.threads} threads): ${parts.join(" · ")}`;
}