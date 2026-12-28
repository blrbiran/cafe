import type { ChildFact } from "./index.ts";
import type { TaskStatus, ThreadEnvelope } from "./index.ts";
import { CafeSseDecoder } from "./sse.ts";

/**
 * Round 97 (#319 v13 §3.6): following one Order over the Thread SSE stream, shared by the CLI
 * (`cafe ask`/`cafe wait`) and the Connector (the MCP server was retired in Round 160). Each entry point keeps its
 * wording, exit codes, wait budget and clarification prompts; what is the same everywhere lives here:
 *
 *   - the read loop, with the #258 stop race (undici may ignore an abort while `next()` is pending);
 *   - resume: the stream carries `id: <eventId>` on every journaled event (protocol 3), so a stream
 *     that ends before the Order closed — a daemon restart, a dropped connection — reconnects with
 *     `after=<last id>` instead of giving up as "unknown" (D5);
 *   - de-duplication across the replay/live boundary of a reconnect;
 *   - one rule for "the Order closed but its result report is still coming" (`awaitingReport`).
 *
 * Browser-safe: no Node imports, only `fetch` `Response`s, `TextDecoder` and the SSE decoder.
 */

export interface FollowOrderOptions {
  /**
   * The Order to follow; following ends after its `order.closed`. Without it the server picks the
   * Thread's latest Order and ends the stream after its close (earlier turns' closes are replayed for
   * context), so a stream that ends after any close counts as finished.
   */
  orderId?: string;
  /** Aborting stops following at once (the read loop does not wait for the next chunk). */
  signal: AbortSignal;
  /** Opens the stream; `after` is the last journaled event id seen, for a resume. */
  open(after: string | undefined, signal: AbortSignal): Promise<Response>;
  /**
   * How long reconnecting may go on without progress (a refused connection, or a stream that ends
   * again without a new event) before giving up. Default 60 s; 0 never resumes — a caller with its
   * own durable retry (the Connector's outbox) keeps its "incomplete stream" contract.
   */
  reconnectForMs?: number;
  /** Called when a stream ended before the Order closed and a resume is about to be tried. */
  onReconnect?(attempt: number, error?: Error): void;
  /** Opted-in SSE omitted some archived answers; the exact result is still readable. */
  onEvidencePartial?(): void;
}

/**
 * Yields the Thread's events (earlier turns are replayed for context; filter by `orderId` if needed)
 * until the followed Order closes, the signal aborts, or reconnecting keeps failing. A first `open`
 * that fails (404, refused) throws, so a typo is an error, not a silent wait.
 */
export async function* followOrder(opts: FollowOrderOptions): AsyncGenerator<ThreadEnvelope> {
  const seen = new Set<string>();
  let after: string | undefined;
  let attempt = 0;
  let failingSince: number | undefined;
  const stopped = new Promise<"stop">((resolve) => {
    if (opts.signal.aborted) resolve("stop");
    else opts.signal.addEventListener("abort", () => resolve("stop"), { once: true });
  });
  for (;;) {
    let res: Response;
    try {
      res = await opts.open(after, opts.signal);
      if (!res.ok || !res.body) throw Object.assign(new Error(`cannot stream: ${res.status}`), { status: res.status });
    } catch (error) {
      if (opts.signal.aborted) return;
      // The first connection decides whether the Thread exists; later ones may meet a restart.
      // A wrong exact ID is permanent just like an unknown Thread.
      const problem = error as { status?: number; code?: string };
      if (attempt === 0 || problem.status === 404 || problem.code === "order_not_in_thread") throw error;
      failingSince ??= Date.now();
      if (Date.now() - failingSince > (opts.reconnectForMs ?? 60_000)) return;
      opts.onReconnect?.(attempt, error as Error);
      attempt++;
      if (await sleepOrStop(Math.min(2000, 100 * 2 ** Math.min(attempt, 5)), stopped)) return;
      continue;
    }
    const decoder = new CafeSseDecoder();
    const reader = (res.body as unknown as AsyncIterable<Uint8Array>)[Symbol.asyncIterator]();
    let closed = false;
    let sawClose = false;
    let progressed = false;
    try {
      for (;;) {
        const step = await Promise.race([reader.next().then((r) => ({ r })), stopped]);
        if (step === "stop") return;
        if (step.r.done) break;
        for (const frame of decoder.push(step.r.value)) {
          if (opts.signal.aborted) return;
          if (frame.event === "wait-evidence-partial") {
            // An opted-in server can replace an unreadable journal record with a partial notice.
            if (frame.id) after = frame.id;
            opts.onEvidencePartial?.();
          }
          if (frame.event !== undefined || frame.data === undefined) continue; // `gap` and other notices
          const env = JSON.parse(frame.data) as ThreadEnvelope;
          if (frame.id) after = frame.id;
          if (typeof env.eventId === "string") {
            if (seen.has(env.eventId)) continue;
            seen.add(env.eventId);
            if (seen.size > 4096) seen.delete(seen.values().next().value!);
          }
          progressed = true;
          failingSince = undefined;
          yield env;
          if (env.event.type === "order.closed") {
            if (opts.orderId === undefined) sawClose = true;
            else if (env.orderId === opts.orderId) closed = true;
          }
        }
        if (closed) return;
      }
      if (sawClose) return;
    } catch (error) {
      // A malformed frame is a broken daemon or proxy, not a lost connection: fail loudly.
      if (error instanceof SyntaxError) throw error;
      if (opts.signal.aborted) return;
      opts.onReconnect?.(attempt, error as Error);
    } finally {
      try { await reader.return?.(); } catch { /* the body may already be gone */ }
    }
    if (closed || opts.signal.aborted) return;
    // The stream ended before the Order closed: resume from the last event we hold — unless resuming
    // is off, or it has gone on too long without a new event.
    const budget = opts.reconnectForMs ?? 60_000;
    if (budget === 0) return;
    if (progressed) failingSince = undefined;
    else if (Date.now() - (failingSince ??= Date.now()) > budget) return;
    attempt++;
    opts.onReconnect?.(attempt);
    if (await sleepOrStop(Math.min(2000, 100 * 2 ** Math.min(attempt, 5)), stopped)) return;
  }
}

async function sleepOrStop(ms: number, stopped: Promise<"stop">): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const r = await Promise.race([new Promise<"tick">((resolve) => { timer = setTimeout(() => resolve("tick"), ms); }), stopped]);
  clearTimeout(timer);
  return r === "stop";
}

/**
 * #120 / v4-22: the Order closed `done`, but the front door delegated the work and its result report
 * is still to come. One rule for every waiter (the CLI's was the complete one: an unset task status
 * with linked work still running counts, and a linked clarification waiting for the person never
 * does — that needs the person, not a longer wait).
 */
export function awaitingReport(s: {
  status?: string;
  reports: number;
  taskStatus?: TaskStatus;
  pendingChildren: number;
  openClarification?: boolean;
}): boolean {
  if (s.status !== "done" || s.openClarification) return false;
  // An earlier report is history. The projection knows whether it still covers the work.
  return s.pendingChildren > 0 || s.taskStatus === "working" || s.taskStatus === "awaiting_report" || s.taskStatus === "unknown";
}

/**
 * While awaiting a report, whether the delegated work itself is finished (so only the report is
 * missing, and the bounded grace runs).
 */
export function workFinished(s: { taskStatus?: TaskStatus; pendingChildren: number }): boolean {
  return s.pendingChildren === 0 && s.taskStatus !== "working" && s.taskStatus !== "unknown";
}

/** The report grace counts consecutive observations of finished work, not time since close. */
export function stepReportGrace(
  since: number | undefined, finished: boolean, now: number, graceMs: number,
): { since: number | undefined; expired: boolean } {
  if (!finished) return { since: undefined, expired: false };
  const started = since ?? now;
  return { since: started, expired: now - started >= graceMs };
}

export interface LinkedTaskEvidence {
  children?: ChildFact[];
  childrenPartial?: true;
}

/** Exact-result notes for terminal and extension readers. */
export function linkedTaskEvidenceLines(result?: LinkedTaskEvidence): string[] {
  const lines = (result?.children ?? []).flatMap((child) => child.outcome === "failed" || child.outcome === "silent"
    ? [`Linked task ${child.threadId} / Order ${child.orderId} did not answer (${child.outcome}).`] : []);
  if (result?.childrenPartial) lines.push("Only some linked tasks are visible here.");
  return lines;
}
