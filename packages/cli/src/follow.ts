import { orderReplyView, type AgentRecord, type ThreadEnvelope, type ThreadMeta } from "@cafe/protocol";

/**
 * Everything `follow()` touches outside its own logic. The CLI passes the real implementations;
 * tests pass fakes so a stream that never ends can be exercised without a socket.
 */
export interface FollowDeps {
  /** A GET/POST against the daemon, with the caller's auth already applied. */
  api<T>(path: string, init?: RequestInit): Promise<T>;
  /** The raw streaming request (SSE). It must NOT add `redirect: "error"` (#258). */
  stream(path: string, init: RequestInit): Promise<Response>;
  /** Rendering of one Thread event for a person; undefined when the event is not shown. */
  describe(env: ThreadEnvelope, agents: Map<string, AgentRecord>): string | undefined;
  jsonOut: boolean;
  log(line: string): void;
  logError(line: string): void;
  /** Register a one-shot SIGINT handler; returns its removal. */
  sigint(fn: () => void): () => void;
  /** Cancel the Order the Thread is waiting on (the caller's own action, #60). */
  cancel(threadId: string, orderId?: string): Promise<unknown>;
}

export interface FollowOptions {
  quiet?: boolean;
  orderId?: string;
  timeoutMs?: number;
  waitTimeoutMs?: number;
  warnings?: string[];
  /**
   * #120: after the front door closes its Order, keep waiting while its delegated work runs and
   * until the result report arrives (default true). Stopping this wait never cancels anything.
   */
  waitReport?: boolean;
  /** How often the report wait re-reads the task result (tests shorten it). */
  reportPollMs?: number;
  /**
   * #120: once every linked task has finished, how long to keep waiting for the report (default
   * 120 s). Linked work that is still running is waited for without this bound (only --timeout).
   * The projection never downgrades awaiting_report; this only bounds how long this command waits.
   */
  reportGraceMs?: number;
}

/** Shared between follow() and the stream reader: which phase a stop interrupts. */
interface FollowState {
  awaitingReport?: boolean;
  /** The stream already delivered this Order's close: a stop must never cancel it. */
  closedStatus?: string;
}

/**
 * Follow a Thread over SSE until it closes. Returns the final status.
 *
 * #258: the timeout and Ctrl-C are enforced by racing the reader, not by hoping the reader observes
 * the abort. undici does not always propagate `AbortController.abort()` into
 * `for await (const chunk of res.body)` (seen on a reused keep-alive connection, together with
 * `redirect: "error"`). When that happened, the `catch` that cancels the Order never ran, so the
 * command hung forever and left a permanently `working` Order. The race makes the exit
 * unconditional; the abort and `reader.return()` still release the socket.
 */
export async function follow(threadId: string, opts: FollowOptions, deps: FollowDeps): Promise<string> {
  // The registry turns reply/decline agentIds into readable addresses; a failure must not stop the follow.
  const agents = new Map((await deps.api<AgentRecord[]>("/api/agents").catch(() => [])).map((a) => [a.agentId, a]));
  const abort = new AbortController();
  let reason: "timeout" | "wait_timeout" | "intr" | undefined;
  // Everything that must happen the moment the caller stops waiting, whoever notices first.
  const aborters: Array<() => void> = [];
  let stopped = false;
  let settle!: () => void;
  const stopSignal = new Promise<"stopped">((res) => { settle = () => res("stopped"); });
  const stop = (why: "timeout" | "wait_timeout" | "intr") => {
    if (stopped) return;
    stopped = true;
    reason = why;
    abort.abort();
    for (const fn of aborters) {
      try { fn(); } catch {}
    }
    settle();
  };
  const state: FollowState = {};
  const onInt = () => stop("intr");
  const removeInt = deps.sigint(onInt);
  const timeoutMs = opts.timeoutMs ?? opts.waitTimeoutMs;
  const timeoutReason = opts.timeoutMs !== undefined ? "timeout" : "wait_timeout";
  const timer = timeoutMs !== undefined
    ? setTimeout(() => stop(timeoutReason), timeoutMs)
    : undefined;
  try {
    const streamed = followStream(threadId, opts, agents, abort.signal, deps, aborters, state).then(
      (status) => ({ kind: "stream" as const, status }),
      (err: unknown) => ({ kind: "error" as const, err }),
    );
    const outcome = await Promise.race([streamed, stopSignal.then(() => ({ kind: "stopped" as const }))]);
    if (outcome.kind === "stream") return outcome.status;
    // Stopped: whether the reader noticed or not, the person gets the same report and the Order is
    // cancelled on a real timeout (never on --wait-timeout, which is only about this wait).
    if (outcome.kind === "error" && !reason) throw outcome.err;
    // #120: the question itself was answered and closed; only the wait for the delegated work's
    // report stops. Nothing is cancelled — the work and its report continue.
    // The same holds whenever the stream already saw the Order close (a stop that lands while the
    // final result is being read): a closed Order is never cancelled.
    if (state.awaitingReport || state.closedStatus) {
      const what = state.awaitingReport ? "the result report" : "the final result";
      if (reason === "timeout") {
        throw new Error(`gave up waiting for ${what} of thread ${threadId} after ${Math.round((opts.timeoutMs ?? 0) / 1000)}s; nothing was cancelled${state.awaitingReport ? " — the delegated work continues" : ""}: cafe wait ${threadId}`);
      }
      if (deps.jsonOut) deps.log(JSON.stringify({ threadId, status: "working", orderStatus: state.closedStatus ?? "done", ...(state.awaitingReport ? { taskStatus: "awaiting_report" } : {}) }, null, 2));
      else deps.logError(`\nstopped waiting for ${what}; nothing was cancelled${state.awaitingReport ? " and the delegated work continues" : ""}. Get it later with \`cafe wait ${threadId}\``);
      return state.closedStatus && !state.awaitingReport ? state.closedStatus : "working";
    }
    return await reportStopped(threadId, opts, deps, reason!, timeoutReason);
  } finally {
    if (timer) clearTimeout(timer);
    removeInt();
  }
}

async function reportStopped(threadId: string, opts: FollowOptions, deps: FollowDeps, reason: "timeout" | "wait_timeout" | "intr", timeoutReason: "timeout" | "wait_timeout"): Promise<string> {
  if (reason === "wait_timeout") {
    const waitedSeconds = ((opts.waitTimeoutMs ?? 0) / 1000).toFixed(1).replace(/\.0$/, "");
    if (deps.jsonOut) deps.log(JSON.stringify({ threadId, status: "working", orderStatus: "open" }, null, 2));
    else deps.log(`stopped waiting after ${waitedSeconds}s; thread ${threadId} is still running — check \`cafe thread ${threadId}\``);
    return "working";
  }
  // The daemon already closed the Order on its own deadline, so this is often just the local
  // stream ending late; say what happened and never leave the person without the thread id. A
  // cancel that fails must be reported as such: claiming "cancelled" hides a question still open.
  const cancelled = await deps.cancel(threadId, opts.orderId).then(
    () => true,
    (e: Error) => e,
  );
  const state =
    cancelled === true
      ? "it is cancelled now"
      : `could not cancel it (${(cancelled as Error).message}) — it may still be running`;
  if (reason === "timeout") {
    throw new Error(`gave up waiting on thread ${threadId} after ${Math.round((opts.timeoutMs ?? 0) / 1000)}s; ${state} — check \`cafe thread ${threadId}\``);
  }
  deps.logError(`\nthread ${threadId}: ${state} — it stays readable with \`cafe thread ${threadId}\``);
  return cancelled === true ? "cancelled" : "unknown";
}

async function followStream(
  threadId: string,
  opts: FollowOptions,
  agents: Map<string, AgentRecord>,
  signal: AbortSignal,
  deps: FollowDeps,
  aborters: Array<() => void>,
  state: FollowState = {},
): Promise<string> {
  const detail = await deps.api<{ meta: ThreadMeta }>(`/api/threads/${encodeURIComponent(threadId)}`).catch(() => undefined);
  if (!deps.jsonOut && !opts.quiet && detail?.meta.origin === "agent" && detail.meta.provenanceVerified !== true) {
    deps.log(`claimed relay (unverified): ${detail.meta.via?.address ?? detail.meta.from.address}`);
  }
  // #119: surface caller-side warnings (e.g. a typo channel being created) in plain text, not only in --json.
  if (!deps.jsonOut && !opts.quiet) for (const w of opts.warnings ?? []) deps.log(`warning: ${w}`);
  const res = await deps.stream(`/api/threads/${threadId}/stream${opts.orderId ? `?orderId=${opts.orderId}` : ""}`, { signal });
  if (!res.ok || !res.body) throw new Error(`cannot stream thread ${threadId}: ${res.status}`);
  const decoder = new TextDecoder();
  let buf = "";
  let status = "unknown";
  let closedOrder: string | undefined;
  const repliesByOrder = new Map<string, unknown[]>();
  const reader = (res.body as any as AsyncIterable<Uint8Array>)[Symbol.asyncIterator]();
  // A stuck `next()` must not block the stop: this resolves the loop the moment the caller stops,
  // and closes the body so the socket is released even though undici may ignore the signal.
  const stopReading = new Promise<"stop">((res) => aborters.push(() => res("stop")));
  for (;;) {
    const step = await Promise.race([
      reader.next().then((r) => ({ kind: "chunk" as const, r })),
      stopReading.then(() => ({ kind: "stop" as const })),
    ]);
    if (step.kind === "stop") {
      try { await reader.return?.(); } catch {}
      break;
    }
    if (step.r.done) break;
    buf += decoder.decode(step.r.value, { stream: true });
    let i: number;
    while ((i = buf.indexOf("\n\n")) >= 0) {
      const block = buf.slice(0, i);
      buf = buf.slice(i + 2);
      const data = block.split("\n").find((l) => l.startsWith("data: "));
      if (!data) continue;
      const env = JSON.parse(data.slice(6)) as ThreadEnvelope;
      // Earlier turns are replayed; only report on the Order being followed.
      if (opts.orderId && env.orderId !== opts.orderId) continue;
      const result = orderReplyView(env.event);
      if (result) {
        const replies = repliesByOrder.get(env.orderId) ?? [];
        const { agentId, text, final, source } = result;
        replies.push({ from: agents.get(agentId)?.address ?? agentId, text, final, ...(source ? { source } : {}) });
        repliesByOrder.set(env.orderId, replies);
      }
      if (env.event.type === "order.closed") {
        status = env.event.status;
        closedOrder = env.orderId;
      }
      if (!deps.jsonOut && !opts.quiet && env.event.type !== "order.closed") {
        const line = deps.describe(env, agents);
        if (line) deps.log(line);
      }
    }
  }
  const selectedOrder = opts.orderId ?? closedOrder;
  const closed = status === "done" || status === "failed" || status === "cancelled";
  if (closed) state.closedStatus = status;
  const snapshot = async () => {
    const children = closed && selectedOrder
      ? await deps.api<ThreadMeta[]>(`/api/threads?parent=${encodeURIComponent(threadId)}`).catch(() => [] as ThreadMeta[])
      : [];
    const linked = children.filter((c) => c.parentThreadId === threadId && (!opts.orderId || c.parentOrderId === opts.orderId));
    const pending = linked.filter((c) => (c.clarification && c.turns === 1) || ["routing", "delivering", "working"].includes(c.status));
    const result = closed && selectedOrder
      ? await deps.api<{ taskStatus?: ThreadMeta["taskStatus"]; reports: { agentId: string; text: string }[] }>(
        `/api/threads/${encodeURIComponent(threadId)}/result?orderId=${encodeURIComponent(selectedOrder)}`,
      ).catch(() => undefined)
      : undefined;
    // Without --order, report the Thread-scoped latest projection; with --order, keep the exact result.
    // Older daemons only project the latest turn in the Thread detail.
    const taskDetail = closed && selectedOrder && (!opts.orderId || !result)
      ? await deps.api<{ meta: ThreadMeta }>(`/api/threads/${encodeURIComponent(threadId)}`).catch(() => undefined)
      : undefined;
    const taskStatus = (!opts.orderId && taskDetail?.meta.orderId === selectedOrder ? taskDetail?.meta.taskStatus : undefined) ?? result?.taskStatus;
    return { linked, pending, result, taskStatus };
  };
  let snap = await snapshot();
  // #120: the front door closes its Order once it has delegated; the person's answer is the result
  // report that follows. Keep waiting for it (unless the caller opted out), but never while a
  // linked task needs the person's own answer — that needs them, not a longer wait.
  const awaitingReport = (s: typeof snap) =>
    opts.waitReport !== false && status === "done" && !(s.result?.reports.length) &&
    !s.pending.some((c) => c.clarification && c.turns === 1) &&
    (s.taskStatus === "working" || s.taskStatus === "awaiting_report" || (s.taskStatus === undefined && s.pending.length > 0));
  if (awaitingReport(snap)) {
    state.awaitingReport = true;
    if (!deps.jsonOut && !opts.quiet) {
      deps.log(`… the front door delegated this work; waiting for its result report (Ctrl-C stops waiting, the work continues)`);
      for (const child of snap.pending) deps.log(`  … linked task running: ${child.summary} (${child.threadId})`);
    }
    const reported = new Set(snap.linked.filter((c) => !snap.pending.includes(c)).map((c) => c.threadId));
    const stopWait = new Promise<"stop">((res) => aborters.push(() => res("stop")));
    let quietSince: number | undefined;
    while (awaitingReport(snap)) {
      // All linked work done and still no report: wait a bounded grace, then say so plainly.
      if (snap.pending.length === 0 && snap.taskStatus !== "working") {
        quietSince ??= Date.now();
        if (Date.now() - quietSince >= (opts.reportGraceMs ?? 120_000)) break;
      } else quietSince = undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const tick = await Promise.race([
        new Promise<"tick">((res) => { timer = setTimeout(() => res("tick"), opts.reportPollMs ?? 3000); }),
        stopWait,
      ]);
      clearTimeout(timer);
      if (tick === "stop" || signal.aborted) return "working";
      snap = await snapshot();
      if (!deps.jsonOut && !opts.quiet) {
        for (const child of snap.linked) {
          if (reported.has(child.threadId) || snap.pending.includes(child)) continue;
          reported.add(child.threadId);
          deps.log(`  ✓ linked task ${child.status}: ${child.summary} (${child.threadId})`);
        }
      }
    }
    state.awaitingReport = false;
  }
  const { pending, result, taskStatus } = snap;
  const reports = (result?.reports ?? []).map(({ agentId, text }) => ({ from: agents.get(agentId)?.address ?? agentId, text }));
  const replies = selectedOrder ? repliesByOrder.get(selectedOrder) ?? [] : [...repliesByOrder.values()].flat();
  const displayedStatus = taskStatus === "working" || taskStatus === "awaiting_report" || taskStatus === "unknown"
    ? taskStatus
    : pending.length ? "working" : status;
  if (deps.jsonOut) deps.log(JSON.stringify({ threadId, status: displayedStatus, ...(displayedStatus !== status ? { orderStatus: status } : {}), replies, ...(reports.length ? { reports } : {}), ...(pending.length ? { pending } : {}), ...(taskStatus ? { taskStatus } : {}), ...(opts.warnings?.length ? { warnings: opts.warnings } : {}) }, null, 2));
  else if (!opts.quiet) {
    for (const report of reports) deps.log(`\n## ${report.from} (result report)\n${report.text}\n`);
    if (taskStatus === "awaiting_report") deps.log(`… delegated work finished; no result report yet — the front door may still send one: cafe wait ${threadId}`);
    else if (taskStatus === "unknown") deps.log(`? linked task status is unknown while a Host is unavailable`);
    else if (!pending.length && status !== "unknown") deps.log(`— ${status}`);
    for (const child of pending) {
      if (child.clarification && child.turns === 1) {
        deps.log(`? ${child.from.address} needs your answer: ${child.clarification.question}\n  cafe answer ${threadId} ${child.threadId} '<answer>'`);
      } else deps.log(`… linked task still running: ${child.summary} (${child.threadId})`);
    }
    if (pending.length) deps.log(`See results with cafe thread ${threadId} --children.`);
  }
  return status;
}