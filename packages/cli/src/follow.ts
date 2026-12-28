import { clarificationProgress, isOpenStatus, isQueued, orderReplyView, relayUnverified, type AgentRecord, type OrderFailurePreview, type RoutingDecision, type ThreadEnvelope, type ThreadMeta } from "@cafe/protocol";
import { awaitingReport as sharedAwaitingReport, followOrder, linkedTaskEvidenceLines, stepReportGrace, workFinished, type LinkedTaskEvidence } from "@cafe/protocol/order-wait";
import { orderCloseNote } from "./order-close-note.ts";
import { failureGapNote, unseenFailures } from "./order-failures.ts";
import { orderWaitHttpError, type AskReceipt } from "./errors.ts";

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
  describe(env: Pick<ThreadEnvelope, "event">, agents: Map<string, AgentRecord>): string | undefined;
  jsonOut: boolean;
  log(line: string): void;
  logError(line: string): void;
  /** Register a one-shot SIGINT handler; returns its removal. */
  sigint(fn: () => void): () => void;
  /** Cancel the Order the Thread is waiting on (the caller's own action, #60). */
  cancel(threadId: string, orderId?: string): Promise<unknown>;
  /**
   * #294: ask the person at this terminal for an answer to a clarification, inline. Only given on
   * an interactive terminal (never with --json or a pipe). Resolves undefined when skipped or when
   * `signal` aborts (the wait ended). Ctrl-C while it is open must still reach `sigint`.
   */
  prompt?(question: string, signal: AbortSignal): Promise<string | undefined>;
  /** #294: submit an answer the person typed inline (the same request as `cafe answer`). */
  answer?(parentThreadId: string, child: ThreadMeta, text: string): Promise<void>;
}

export interface FollowOptions {
  /** Submission facts only `ask` can supply; `wait` has no local input to attest. */
  receipt?: AskReceipt;
  stdinConsumed?: boolean;
  quiet?: boolean;
  orderId?: string;
  timeoutMs?: number;
  waitTimeoutMs?: number;
  /** A standalone wait cannot infer Order state from having submitted it itself. */
  resumedWait?: boolean;
  warnings?: string[];
  decision?: Pick<RoutingDecision, "downgraded" | "downgradeReason">;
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
  /**
   * Round 160: an agent host (no terminal to answer at) hands a member's question back at once
   * instead of waiting out its budget: the agent relays it to the person. Nothing is cancelled.
   */
  handBackOnQuestion?: boolean;
  /** Round 160: `ask` follows its own Order; its own relay claim is not news to it. */
  askedHere?: boolean;
}

type WaitReply = { from: string; text: string; final: boolean; source?: string };

/** Shared between follow() and the stream reader: which phase a stop interrupts. */
interface FollowState {
  replies?: WaitReply[];
  evidencePartial?: boolean;
  awaitingReport?: boolean;
  /** The stream already delivered this Order's close: a stop must never cancel it. */
  closedStatus?: string;
  /**
   * #294: clarifications of the followed Order that were still waiting for the person at the last
   * look. A stop while one is open never cancels: cancelling would make the question unanswerable.
   */
  awaitingAnswer?: ThreadMeta[];
  /** Review r55: questions answered at the inline prompt (the closing summary does not repeat them). */
  answeredHere?: Set<string>;
  /** Clarifications already printed while the Order was running (not repeated at the end). */
  shownClarifications?: Set<string>;
  /** The Thread's latest Order when the follow started (scopes questions without --order). */
  currentOrderId?: string;
  /** Round 160: stop the wait now, with the open questions (`handBackOnQuestion`). */
  handBack?: () => void;
  observedOrderStatus?: "open" | ThreadMeta["status"];
}

function consumedEvidence(state: FollowState) {
  return {
    ...(state.replies?.length ? { replies: state.replies } : {}),
    ...(state.evidencePartial ? { evidencePartial: true } : {}),
  };
}

/** #294: one clarification as the person sees it: who asks, what, and the command that answers it. */
function clarificationLines(threadId: string, child: ThreadMeta): string {
  return `? ${child.from.address} needs your answer: ${child.clarification!.question}\n  cafe answer ${threadId} ${child.threadId} '<answer>'`;
}

/**
 * #336: the command that resumes this wait. When the caller named an exact Order, keep the advice
 * on that Order: a later turn in the same Thread must not silently replace it.
 */
function waitCommand(threadId: string, opts: FollowOptions): string {
  return `cafe wait ${threadId}${opts.orderId ? ` --order ${opts.orderId}` : ""}`;
}

/** #294: a clarification of the followed Order that the person can still answer. */
function answerable(threadId: string, opts: FollowOptions, child: ThreadMeta, currentOrderId?: string): boolean {
  const orderId = opts.orderId ?? currentOrderId;
  return child.parentThreadId === threadId && clarificationProgress(child) === "awaiting" && (!orderId || child.parentOrderId === orderId);
}

/** #294: the clarifications of the followed Order still waiting for the person, read now. */
async function openQuestions(threadId: string, opts: FollowOptions, deps: FollowDeps, currentOrderId?: string, signal?: AbortSignal): Promise<ThreadMeta[] | undefined> {
  const children = await deps.api<ThreadMeta[]>(`/api/threads?parent=${encodeURIComponent(threadId)}`, { signal }).catch(() => undefined);
  return Array.isArray(children) ? children.filter((c) => answerable(threadId, opts, c, currentOrderId)) : undefined;
}

/**
 * #294: while the followed Order is still running, look for clarifications its members asked the
 * person (they are separate child Threads, so the parent stream never carries them). The same
 * `?parent=` read the report wait already uses: no extra protocol, and it works across Hosts.
 * A question is printed the moment it is seen; on a terminal the person may answer it right there.
 */
function watchClarifications(threadId: string, opts: FollowOptions, deps: FollowDeps, state: FollowState, signal: AbortSignal, currentOrderId?: string): () => void {
  const shown = (state.shownClarifications ??= new Set());
  const done = new AbortController();
  const onAbort = () => done.abort();
  signal.addEventListener("abort", onAbort, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  let prompts = Promise.resolve();
  const ask = (child: ThreadMeta) => {
    prompts = prompts.then(async () => {
      if (done.signal.aborted || !deps.prompt || !deps.answer) return;
      // The question is printed right above its own prompt, so an answer never lands on another one.
      deps.log(clarificationLines(threadId, child));
      const text = (await deps.prompt(`  answer ${child.from.address} now (Enter skips): `, done.signal).catch(() => undefined))?.trim();
      if (!text || done.signal.aborted) return;
      try {
        await deps.answer(threadId, child, text);
        deps.log(`  ✓ answer sent to ${child.from.address}`);
        state.awaitingAnswer = (state.awaitingAnswer ?? []).filter((c) => c.threadId !== child.threadId);
        (state.answeredHere ??= new Set()).add(child.threadId);
      } catch (e) {
        deps.logError(`  could not send the answer: ${(e as Error).message}\n  ${`cafe answer ${threadId} ${child.threadId} '<answer>'`}`);
      }
    });
  };
  const poll = async () => {
    const open = await openQuestions(threadId, opts, deps, currentOrderId, done.signal);
    if (done.signal.aborted) return;
    if (open) {
      state.awaitingAnswer = open;
      // The stop prints every open question with its `cafe answer` command, once.
      if (open.length && opts.handBackOnQuestion && state.handBack) return state.handBack();
      for (const child of open) {
        if (shown.has(child.threadId)) continue;
        shown.add(child.threadId);
        // r55: a script reading --json (or --quiet) output still needs to know a person must answer;
        // stderr keeps stdout one JSON document.
        if (deps.jsonOut || opts.quiet) { deps.logError(clarificationLines(threadId, child)); continue; }
        if (deps.prompt && deps.answer) ask(child);
        else deps.log(clarificationLines(threadId, child));
      }
    }
    timer = setTimeout(() => { void poll(); }, opts.reportPollMs ?? 3000);
  };
  void poll();
  return () => {
    done.abort();
    signal.removeEventListener("abort", onAbort);
    if (timer) clearTimeout(timer);
  };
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
function writeResult(deps: FollowDeps, opts: FollowOptions, result: Record<string, unknown>): void {
  deps.log(JSON.stringify({ ...result, ...opts.receipt }, null, 2));
}

export async function follow(threadId: string, opts: FollowOptions, deps: FollowDeps): Promise<string> {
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
  const state: FollowState = { currentOrderId: opts.orderId, handBack: () => stop("wait_timeout") };
  const onInt = () => stop("intr");
  const removeInt = deps.sigint(onInt);
  const timeoutMs = opts.timeoutMs ?? opts.waitTimeoutMs;
  const timeoutReason = opts.timeoutMs !== undefined ? "timeout" : "wait_timeout";
  const timer = timeoutMs !== undefined
    ? setTimeout(() => stop(timeoutReason), timeoutMs)
    : undefined;
  try {
    const streamed = (async () => {
      // Address enrichment is optional and must never run ahead of the stop handlers or budget.
      const agents = new Map((await deps.api<AgentRecord[]>("/api/agents", { signal: abort.signal }).catch(() => [])).map((a) => [a.agentId, a]));
      return abort.signal.aborted ? "working" : followStream(threadId, opts, agents, abort.signal, deps, aborters, state);
    })().then(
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
    const selected = { ...opts, orderId: state.currentOrderId };
    if (state.awaitingReport || state.closedStatus) {
      const what = state.awaitingReport ? "the result report" : "the final result";
      if (reason === "timeout") {
        throw new Error(`gave up waiting for ${what} of thread ${threadId} after ${timeoutSeconds(opts.timeoutMs)}s; nothing was cancelled${state.awaitingReport ? " — the delegated work continues" : ""}: ${waitCommand(threadId, selected)}`);
      }
      if (reason === "wait_timeout" && opts.resumedWait) {
        const status = state.awaitingReport ? "working" : "unknown";
        if (deps.jsonOut) writeResult(deps, opts, { threadId, orderId: selected.orderId, status, orderStatus: state.closedStatus ?? "done", ...consumedEvidence(state) });
        else deps.logError(`\nstopped waiting for ${what}; nothing was cancelled. Get it later with \`${waitCommand(threadId, selected)}\``);
        return status;
      }
      if (deps.jsonOut) writeResult(deps, opts, { threadId, status: state.awaitingReport ? "working" : state.closedStatus, orderStatus: state.closedStatus ?? "done", ...(state.awaitingReport ? { taskStatus: "awaiting_report" } : {}), ...consumedEvidence(state) });
      else deps.logError(`\nstopped waiting for ${what}; nothing was cancelled${state.awaitingReport ? " and the delegated work continues" : ""}. Get it later with \`${waitCommand(threadId, selected)}\``);
      return state.closedStatus && !state.awaitingReport ? state.closedStatus : "working";
    }
    // #294: a member is waiting for the person's answer. Cancelling now would throw that question
    // away (a cancelled task's clarification can never be answered); stop waiting instead.
    if (state.awaitingAnswer?.length) return stoppedWithQuestion(threadId, selected, deps, reason!, state.awaitingAnswer, state);
    // Never look up the current Order for a mutation after the wait was stopped.
    if (reason !== "wait_timeout" && selected.orderId) {
      const open = await openQuestions(threadId, selected, deps);
      if (open?.length) return stoppedWithQuestion(threadId, selected, deps, reason!, open, state);
    }
    // Round 192: a request waiting in a member's queue starts by itself later; Ctrl-C only ends this wait.
    if (reason === "intr" && selected.orderId) {
      const meta = (await deps.api<{ meta?: ThreadMeta }>(`/api/threads/${encodeURIComponent(threadId)}`).catch(() => undefined))?.meta;
      if (meta && meta.orderId === selected.orderId && isQueued(meta)) {
        if (deps.jsonOut) writeResult(deps, opts, { threadId, orderId: selected.orderId, status: "working", orderStatus: "open", ...consumedEvidence(state) });
        else deps.logError(`\nstopped waiting; thread ${threadId} is still queued and starts by itself, nothing was cancelled. Follow it again with \`${waitCommand(threadId, selected)}\`, or cancel it with \`cafe cancel ${threadId} --order ${selected.orderId}\`.`);
        return "working";
      }
    }
    return await reportStopped(threadId, selected, deps, reason!, state);
  } finally {
    if (timer) clearTimeout(timer);
    removeInt();
  }
}

function stoppedWithQuestion(threadId: string, opts: FollowOptions, deps: FollowDeps, reason: "timeout" | "wait_timeout" | "intr", open: ThreadMeta[], state: FollowState): string {
  const lines = open.map((child) => clarificationLines(threadId, child)).join("\n");
  const order = opts.orderId ?? open[0]?.parentOrderId;
  const cancel = `cafe cancel ${threadId}${order ? ` --order ${order}` : ""}`;
  const tail = `Nothing was cancelled. Follow it again with \`${waitCommand(threadId, opts)}\`, or cancel it with \`${cancel}\`.`;
  if (reason === "timeout") {
    throw new Error(`gave up waiting on thread ${threadId} after ${timeoutSeconds(opts.timeoutMs)}s, but it is waiting for your answer:\n${lines}\n${tail}`);
  }
  if (deps.jsonOut) {
    const orderStatus = opts.resumedWait ? state.observedOrderStatus : "open";
    writeResult(deps, opts, { threadId, status: "working", ...(orderStatus ? { orderStatus } : {}), pending: open, ...consumedEvidence(state) });
  }
  else deps.logError(`\nstopped waiting; thread ${threadId} is waiting for your answer:\n${lines}\n${tail}`);
  return "working";
}

// CLI budgets are exact integer milliseconds. Do not round them again for display.
function timeoutSeconds(ms: number | undefined): number {
  return (ms ?? 0) / 1000;
}

async function reportStopped(threadId: string, opts: FollowOptions, deps: FollowDeps, reason: "timeout" | "wait_timeout" | "intr", evidence: FollowState): Promise<string> {
  if (reason === "wait_timeout") {
    const waitedSeconds = timeoutSeconds(opts.waitTimeoutMs);
    if (opts.resumedWait && evidence.observedOrderStatus !== "open") {
      if (deps.jsonOut) writeResult(deps, opts, {
        threadId, ...(opts.orderId ? { orderId: opts.orderId } : {}), status: "unknown",
        ...(evidence.observedOrderStatus ? { orderStatus: evidence.observedOrderStatus } : {}), ...consumedEvidence(evidence),
      });
      else deps.log(`stopped waiting after ${waitedSeconds}s; no current Order status was verified and nothing was cancelled. Follow it again with \`${waitCommand(threadId, opts)}\``);
      return "unknown";
    }
    if (deps.jsonOut) writeResult(deps, opts, { threadId, status: "working", orderStatus: "open", ...consumedEvidence(evidence) });
    // Round 160: the next step is to keep waiting (an agent host hands back at its budget), not a one-shot read.
    else deps.log(`stopped waiting after ${waitedSeconds}s; thread ${threadId} is still running and nothing was cancelled — continue with \`${waitCommand(threadId, opts)}\``);
    return "working";
  }
  if (!opts.orderId) {
    const message = `stopped waiting on thread ${threadId} before an exact Order was identified; nothing was cancelled`;
    if (reason === "timeout") throw new Error(message);
    if (deps.jsonOut) writeResult(deps, opts, { threadId, status: "unknown", ...consumedEvidence(evidence) });
    else deps.logError(message);
    return "unknown";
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
  const exactRead = `cafe thread ${threadId} --order ${opts.orderId}`;
  if (reason === "timeout") {
    throw new Error(`gave up waiting on thread ${threadId} after ${timeoutSeconds(opts.timeoutMs)}s; ${state} — check \`${exactRead}\``);
  }
  const status = cancelled === true ? "cancelled" : "unknown";
  if (deps.jsonOut) writeResult(deps, opts, { threadId, status, ...consumedEvidence(evidence) });
  else deps.logError(`\nthread ${threadId}: ${state} — it stays readable with \`${exactRead}\``);
  return status;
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
  const read = <T>(path: string) => deps.api<T>(path, { signal });
  const detail = await read<{ meta: ThreadMeta }>(`/api/threads/${encodeURIComponent(threadId)}`).catch((error: unknown) => {
    if (!opts.orderId) throw error;
    return undefined;
  });
  if (signal.aborted) return "unknown";
  const targetOrderId = opts.orderId ?? detail?.meta.orderId;
  if (!targetOrderId) throw new Error(`no exact Order could be identified for thread ${threadId}`);
  state.currentOrderId = targetOrderId;
  const observed = detail?.meta.orderId === targetOrderId ? detail.meta.status : undefined;
  state.observedOrderStatus = observed && isOpenStatus(observed) ? "open" : observed;
  if (!deps.jsonOut && !opts.quiet && !opts.askedHere && detail && relayUnverified(detail.meta)) {
    deps.log(`claimed relay (unverified): ${detail.meta.via?.address ?? detail.meta.from.address}`);
  }
  // #119: surface caller-side warnings (e.g. a typo channel being created) in plain text, not only in --json.
  if (!deps.jsonOut && !opts.quiet) for (const w of opts.warnings ?? []) deps.log(`warning: ${w}`);
  // Round 97 (#319 v13 §3.6, D5): the shared follower — the #258 stop race, and a resume with
  // `after=<last event id>` when the stream ends before the Order closed (a daemon restart used to
  // end `cafe ask` as "unknown").
  const query = (after?: string) => {
    const params = new URLSearchParams({ waitEvidence: "1" });
    if (targetOrderId) params.set("orderId", targetOrderId);
    if (after) params.set("after", after);
    return `/api/threads/${encodeURIComponent(threadId)}/stream?${params}`;
  };
  const stop = new AbortController();
  aborters.push(() => stop.abort());
  if (signal.aborted) stop.abort();
  else signal.addEventListener("abort", () => stop.abort(), { once: true });
  let status = "unknown";
  let closedOrder: string | undefined;
  /** #336: the followed close's historical count; an earlier turn's close never sets it. */
  let closeLinkedOpen: number | undefined;
  let replacedBy: string | undefined;
  const repliesByOrder = new Map<string, WaitReply[]>();
  const seenFinals = new Set<string>();
  const seenFailures = new Set<string>();
  const stopWatching = watchClarifications(threadId, opts, deps, state, signal, targetOrderId);
  try {
    const events = followOrder({
      // Without --order the server follows the Thread's latest Order; name it, so a resume knows
      // which close ends the wait (earlier turns' closes are replayed for context).
      orderId: targetOrderId,
      onEvidencePartial: () => {
        if (state.evidencePartial) return;
        state.evidencePartial = true;
        if (!deps.jsonOut && !opts.quiet) deps.log(`Some earlier Order evidence was not shown. Check \`cafe thread ${threadId} --order ${targetOrderId}\`.`);
      },
      signal: stop.signal,
      open: async (after, s) => {
        const res = await deps.stream(query(after), { signal: s });
        if (!res.ok || !res.body) throw await orderWaitHttpError(res, `cannot stream thread ${threadId}`);
        return res;
      },
      onReconnect: (attempt) => { if (attempt === 1 && !deps.jsonOut && !opts.quiet) deps.log(`… lost the stream; reconnecting to thread ${threadId}`); },
    });
    for await (const env of events) {
      if (signal.aborted) return "working";
      if (targetOrderId && env.orderId !== targetOrderId) continue;
      const result = orderReplyView(env.event);
      if (result) {
        if (result.final && env.eventId) {
          if (seenFinals.has(env.eventId)) continue;
          seenFinals.add(env.eventId);
        }
        const replies = repliesByOrder.get(env.orderId) ?? [];
        const { agentId, text, final, source } = result;
        replies.push({ from: agents.get(agentId)?.address ?? agentId, text, final, ...(source ? { source } : {}) });
        repliesByOrder.set(env.orderId, replies);
        if (env.orderId === targetOrderId) state.replies = replies;
      }
      if (env.event.type === "order.closed") {
        status = env.event.status;
        closedOrder = env.orderId;
        if (env.orderId === targetOrderId || !targetOrderId) state.closedStatus = status;
        // #336: the count is evidence only for the Order this wait follows. Earlier turns are
        // replayed for context; their close counts must not annotate this Order's result.
        const followed = !targetOrderId || env.orderId === targetOrderId;
        closeLinkedOpen = followed ? env.event.linkedOpen : undefined;
        replacedBy = followed ? env.event.replacedBy : undefined;
      }
      if (!deps.jsonOut && !opts.quiet && env.event.type !== "order.closed") {
        const line = deps.describe(env, agents);
        if (line) {
          deps.log(line);
          if (env.event.type === "order.failed" || env.event.type === "order.declined") seenFailures.add(env.eventId);
        }
      }
    }
  } finally {
    stopWatching();
  }
  if (signal.aborted) return "working";
  const selectedOrder = targetOrderId ?? closedOrder;
  const closed = status === "done" || status === "failed" || status === "cancelled";
  if (closed) state.closedStatus = status;
  const snapshot = async () => {
    const children = closed && selectedOrder
      ? await read<ThreadMeta[]>(`/api/threads?parent=${encodeURIComponent(threadId)}`).catch(() => [] as ThreadMeta[])
      : [];
    const linked = children.filter((c) => c.parentThreadId === threadId && (!selectedOrder || c.parentOrderId === selectedOrder));
    // #294: a withdrawn or expired clarification is not waiting for anyone; never offer its `cafe answer`.
    const pending = linked.filter((c) => (c.clarification ? clarificationProgress(c) === "awaiting" : isOpenStatus(c.status)));
    const result = closed && selectedOrder
      ? await read<{ taskStatus?: ThreadMeta["taskStatus"]; reports: { agentId: string; text: string }[]; resultPending?: true } & LinkedTaskEvidence & OrderFailurePreview>(
        `/api/threads/${encodeURIComponent(threadId)}/result?orderId=${encodeURIComponent(selectedOrder)}`,
      ).catch(() => undefined)
      : undefined;
    // The wait is pinned to its selected Order. The Thread detail supplies same-round unanswered
    // targets and is a fallback only when the exact read was unavailable.
    const taskDetail = closed && selectedOrder && (!opts.orderId || !result || status === "done")
      ? await read<{ meta: ThreadMeta }>(`/api/threads/${encodeURIComponent(threadId)}`).catch(() => undefined)
      : undefined;
    const projected = result?.taskStatus ?? (taskDetail?.meta.orderId === selectedOrder ? taskDetail?.meta.taskStatus : undefined);
    const taskStatus = pending.some((c) => !c.clarification) ? "working" as const
      : projected ?? (!result && (closeLinkedOpen ?? 0) > 0 ? "unknown" as const : undefined);
    const unanswered = taskDetail?.meta.orderId === selectedOrder
      ? (taskDetail?.meta.targetStates ?? []).filter((s) => s.state === "unanswered").map((s) => s.address ?? agents.get(s.agentId)?.address ?? s.agentId)
      : [];
    return { linked, pending, result, taskStatus, unanswered };
  };
  let snap = await snapshot();
  if (signal.aborted) return "working";
  // #120: the front door closes its Order once it has delegated; the person's answer is the result
  // report that follows. Keep waiting for it (unless the caller opted out), but never while a
  // linked task needs the person's own answer — that needs them, not a longer wait.
  const awaitingReport = (s: typeof snap) => opts.waitReport !== false && sharedAwaitingReport({
    status, reports: s.result?.reports.length ?? 0, taskStatus: s.taskStatus, pendingChildren: s.pending.length,
    openClarification: s.pending.some((c) => clarificationProgress(c) === "awaiting"),
  });
  if (awaitingReport(snap)) {
    state.awaitingReport = true;
    if (!deps.jsonOut && !opts.quiet) {
      deps.log(snap.result?.resultPending
        ? "… no result yet; waiting for a later report (Ctrl-C stops waiting)"
        : `… the front door delegated this work; waiting for its result report (Ctrl-C stops waiting, the work continues)`);
      for (const child of snap.pending) deps.log(`  … linked task running: ${child.summary} (${child.threadId})`);
    }
    const reported = new Set(snap.linked.filter((c) => !snap.pending.includes(c)).map((c) => c.threadId));
    const stopWait = new Promise<"stop">((res) => aborters.push(() => res("stop")));
    let quietSince: number | undefined;
    let unknownSince: number | undefined;
    while (awaitingReport(snap)) {
      const now = Date.now();
      // An incomplete view gets a short reconnect window, never the result grace or a success claim.
      const unknown = stepReportGrace(unknownSince, snap.taskStatus === "unknown", now, 12_000);
      unknownSince = unknown.since;
      if (unknown.expired) break;
      // All linked work done and still no report: wait a bounded grace, then say so plainly.
      const grace = stepReportGrace(quietSince, workFinished({ taskStatus: snap.taskStatus, pendingChildren: snap.pending.length }), now, opts.reportGraceMs ?? 120_000);
      quietSince = grace.since;
      if (grace.expired) break;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const tick = await Promise.race([
        new Promise<"tick">((res) => { timer = setTimeout(() => res("tick"), opts.reportPollMs ?? 3000); }),
        stopWait,
      ]);
      clearTimeout(timer);
      if (tick === "stop" || signal.aborted) return "working";
      snap = await snapshot();
      if (signal.aborted) return "working";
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
  const { unanswered } = snap;
  const displayedStatus = taskStatus === "working" || taskStatus === "awaiting_report" || taskStatus === "unknown"
    ? taskStatus
    : pending.length ? "working" : status;
  if (deps.jsonOut) writeResult(deps, opts, {
    threadId, status: displayedStatus, ...(displayedStatus !== status ? { orderStatus: status } : {}),
    ...(opts.decision ? { decision: opts.decision } : {}), ...(replacedBy ? { replacedBy } : {}), replies, ...(unanswered.length ? { unanswered } : {}), ...(state.evidencePartial ? { evidencePartial: true } : {}), ...(reports.length ? { reports } : {}),
    ...(pending.length ? { pending } : {}), ...(taskStatus ? { taskStatus } : {}),
    ...(result?.children ? { children: result.children } : {}), ...(result?.childrenPartial ? { childrenPartial: true } : {}),
    ...(result?.failures ? { failures: result.failures } : {}), ...(result?.failuresPartial ? { failuresPartial: true } : {}),
    ...(result?.resultPending ? { resultPending: true } : {}), ...(opts.warnings?.length ? { warnings: opts.warnings } : {}),
  });
  else if (!opts.quiet) {
    for (const failure of unseenFailures(result?.failures, seenFailures)) {
      const line = deps.describe({ event: failure }, agents);
      if (line) deps.log(line);
    }
    const partial = failureGapNote(result?.failuresPartial);
    if (partial) deps.log(partial);
    for (const report of reports) deps.log(`\n## ${report.from} (result report)\n${report.text}\n`);
    for (const address of unanswered) deps.log(`… ${address} had not answered when this question closed; if it answers, the answer is added to the Thread: cafe thread ${threadId}`);
    for (const line of linkedTaskEvidenceLines(result)) deps.log(line);
    // #336: the terminal status is unchanged; a positive close-time count is appended as historical
    // evidence. It never becomes "still running" or a promise that a result will arrive.
    const closeNote = orderCloseNote(closeLinkedOpen);
    const statusLine = status !== "unknown" ? `— ${status}${closeNote ? ` (${closeNote})` : ""}` : undefined;
    if (taskStatus === "awaiting_report") {
      // Round 120 (#304): an explicit "no result yet" is different from "the front door delegated";
      // say which one it is instead of a bare `— done`.
      deps.log(result?.resultPending
        ? `… the answer says this run has no result yet; the sender can report it later: ${waitCommand(threadId, { orderId: selectedOrder })}`
        : `… delegated work finished; no result report yet — the front door may still send one: ${waitCommand(threadId, { orderId: selectedOrder })}`);
    }
    else if (taskStatus === "unknown") deps.log(`? this Host cannot confirm the linked task status. Check again with ${waitCommand(threadId, { orderId: selectedOrder })}`);
    else if (statusLine && !pending.length) deps.log(statusLine);
    if (replacedBy) deps.log(`A newer question took the place of this one. Follow it with \`${waitCommand(threadId, { orderId: replacedBy })}\``);
    // The current snapshot may now show the linked tasks running: that is today's state, while the
    // note stays a fact about the close. Show both rather than letting either replace the other.
    if (statusLine && closeNote && (pending.length > 0 || taskStatus === "awaiting_report")) deps.log(statusLine);
    for (const child of pending) {
      // r55: repeat a question printed earlier too; the closing lines are what the person reads last.
      if (clarificationProgress(child) === "awaiting") { if (!state.answeredHere?.has(child.threadId)) deps.log(clarificationLines(threadId, child)); }
      else deps.log(`… linked task still running: ${child.summary} (${child.threadId})`);
    }
    if (pending.length) deps.log(`See results with cafe thread ${threadId} --children.`);
  }
  return status;
}