import { projectWorkState, reportedTerminalWait } from "@cafe/protocol/work-state";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { AgentRecord, Attachment, Order, RoutingDecision, TaskStopView, ThreadEnvelope, ThreadMeta, ThreadStatus } from "@cafe/protocol";
import { clarificationProgress, isQueued, orderReplyView, shownTurns } from "@cafe/protocol/thread-facts";
import { api, ApiError, token, viewerKey } from "../api.ts";
import { ago, useT, type Dict } from "../i18n.ts";
import { useNow } from "../format.ts";
import { askerOf, bucketOf, cancelledWaitingText, declineKind, declineStep, expiredText, openSince, outcome, partyLabel, viewerReason, whoAddress, whoName, whyText } from "../outcome.ts";
import { hostLabel } from "../display.ts";
import { hashFor } from "../route.ts";
import { isActive, jumpToLatest, loadOlderEvents, mergeProjectedMeta, mineOf, openThread, refreshStore, useStore } from "../store.ts";
import { isOpenStatus, linkedChildOutcome } from "@cafe/protocol/status";
import { Disclosure, ElapsedText, KindTag, Pill, WaitLine, type Tone } from "../ui/bits.tsx";
import { Markdown } from "../ui/Markdown.tsx";

interface Turn {
  orderId: string;
  order?: Order;
  requestEventId?: string;
  startedAt: number;
  decision?: RoutingDecision;
  replies: { eventId: string; agentId: string; text: string; final: boolean; at: number; source?: "agent" | "operator"; attachments?: Attachment[]; report?: boolean; late?: boolean; }[];
  declines: { eventId: string; agentId: string; reason: string; at: number; unavailable?: boolean; started?: boolean }[];
  /** `collect: all` deadline silences: recorded, but not a refusal (v4-11). */
  skips: { agentId: string; reason: string; at: number }[];
  /** #194: how each linked child ended during this turn, by child Thread. The tasks show it, not the answers. */
  linked: Map<string, { status: string; summary: string }>;
  acked: Set<string>;
  /** Round 193: the turn whose request took the place of this one. */
  replacedBy?: Turn;
  /** … before anybody had started on this one: it was only edited. */
  unstarted?: true;
  closed?: { status: ThreadStatus; at: number };
}

/** r55: this target already finished its part of the turn (answered, declined or skipped). */
function turnAnswered(turn: Turn, agentId: string): boolean {
  return turn.replies.some((r) => r.final && r.agentId === agentId) || turn.declines.some((d) => d.agentId === agentId) || turn.skips.some((d) => d.agentId === agentId);
}

/** Group a Thread's events into turns (one per Order), oldest first. */
function buildTurns(events: ThreadEnvelope[]): Turn[] {
  const turns: Turn[] = [];
  const byId = new Map<string, Turn>();
  for (const env of events) {
    let turn = byId.get(env.orderId);
    if (!turn) {
      turn = { orderId: env.orderId, startedAt: env.at, replies: [], declines: [], skips: [], linked: new Map(), acked: new Set() };
      byId.set(env.orderId, turn);
      turns.push(turn);
    }
    const ev = env.event;
    switch (ev.type) {
      case "order.created":
        turn.order = ev.order;
        turn.requestEventId = env.eventId;
        turn.startedAt = ev.order.createdAt;
        if (ev.decision) turn.decision = ev.decision;
        break;
      case "order.replaced": {
        const previous = byId.get(ev.previousOrderId);
        if (previous) {
          previous.closed = { status: "cancelled", at: env.at };
          previous.replacedBy = turn;
          if (ev.unstarted) previous.unstarted = true;
        }
        turn.order = ev.order;
        turn.requestEventId = env.eventId;
        turn.startedAt = ev.order.createdAt;
        turn.decision = ev.decision;
        break;
      }
      case "order.routed":
        turn.decision = ev.decision;
        break;
      case "order.acked":
      case "order.started":
        turn.acked.add(ev.agentId);
        break;
      case "order.reported":
        turn.replies.push({ eventId: env.eventId, agentId: ev.agentId, text: ev.text, final: false, at: env.at, report: true, ...(turn.closed?.status === "cancelled" ? { late: true } : {}) });
        break;
      case "subthread.closed":
        turn.linked.set(ev.childThreadId, { status: ev.status, summary: ev.summary });
        break;
      case "order.replied":
      case "order.final-accepted":
      case "order.overridden": {
        if (ev.type === "order.replied" && ev.awaitingOwner && !ev.auditOnly) break;
        const reply = ev.type === "order.replied" ? ev : orderReplyView(ev);
        const late = Boolean(turn.closed || (ev.type === "order.replied" && ev.auditOnly));
        if (reply) turn.replies.push({ eventId: env.eventId, agentId: reply.agentId, text: reply.text, final: reply.final, at: env.at, source: reply.source, late, ...(reply.attachments?.length ? { attachments: reply.attachments } : {}), });
        break;
      }
      case "order.declined":
        if (ev.skipped) turn.skips.push({ agentId: ev.agentId, reason: ev.reason, at: env.at });
        else turn.declines.push({ eventId: env.eventId, agentId: ev.agentId, reason: ev.reason, at: env.at, ...(ev.unavailable ? { unavailable: true, ...(typeof ev.started === "boolean" ? { started: ev.started } : {}) } : {}) });
        break;
      case "order.closed":
        turn.closed = { status: ev.status, at: env.at };
        break;
    }
  }
  return turns.sort((a, b) => (a.order?.turn ?? 0) - (b.order?.turn ?? 0) || a.startedAt - b.startedAt);
}

function waitsInTurn(agent: AgentRecord | undefined, threadId: string, orderId: string): boolean {
  return !!agent && projectWorkState(agent, { threadId, orderId, open: true }).kind === "waiting-input";
}

function clockOf(at: number): string {
  return new Date(at).toLocaleTimeString([], { hour12: false });
}

const clarificationReplyId = (threadId: string) => `clarification-${threadId}`;

export function ConversationPage({ threadId, onClose }: { threadId: string; onClose?: () => void }) {
  const t = useT();
  const detail = useStore((s) => s.detail);
  const agents = useStore((s) => s.agents);
  const host = useStore((s) => s.host);
  const daemons = useStore((s) => s.daemons);
  // No key on this page at all (remote plain HTTP), known before the inbox loads.
  const keyless = viewerKey() === undefined;
  const linked = useStore((s) => s.ownerLinked);
  const mineThread = useStore((s) => !!detail && mineOf(s.inbox).has(detail.meta.threadId));
  const threadStatus = detail?.meta.status ?? "";
  const threadActive = isActive(threadStatus);
  // Relative times ("3 min ago") only; the time of running work ticks in <ElapsedText>.
  const now = useNow(30_000);
  const [showLog, setShowLog] = useState(false);
  const [cancelOperation, setCancelOperation] = useState<{ threadId: string; orderId: string; busy: boolean; recovered?: string[]; error?: string }>();
  // #410: the Stop task confirmation and its error.
  const [stopTaskConfirm, setStopTaskConfirm] = useState(false);
  const [stopTaskError, setStopTaskError] = useState<string>();
  const [stopReceipt, setStopReceipt] = useState<{ threadId: string; orderId: string; view: TaskStopView }>();
  // The receipt is scoped to the requested Order; the task root in `view` can be another Thread.
  const stopOrderId = detail?.meta.threadId === threadId ? detail.meta.orderId : undefined;
  const acceptedStop = stopReceipt && stopReceipt.threadId === threadId && stopReceipt.orderId === stopOrderId ? stopReceipt.view : undefined;
  const taskStop = acceptedStop ?? detail?.meta.taskStop;
  // Follow our own receipt with an exact, later read, not with a conversation snapshot that could
  // have been in flight before the POST. Other viewers still read the existing conversation view.
  const pendingStop = taskStop?.state === "stopping" ? taskStop : undefined;
  useEffect(() => {
    if (!pendingStop || !stopOrderId) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      if (!acceptedStop) { void openThread(threadId); return; }
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]);
      void api.taskStopStatus(threadId, stopOrderId, signal).then((view) => {
        if (!signal.aborted) setStopReceipt({ threadId, orderId: stopOrderId, view });
      }).catch(() => {});
    }, Math.max(1_000, pendingStop.requestedAt + 31_000 - Date.now()));
    return () => { clearTimeout(timer); controller.abort(); };
  }, [!!acceptedStop, pendingStop?.requestedAt, stopOrderId, threadId]);
  const [copied, setCopied] = useState(false);

  const events = detail?.events ?? [];
  const turns = useMemo(() => buildTurns(events), [events]);
  const body = useRef<HTMLDivElement>(null);
  const positionedThread = useRef<string>(undefined);
  const olderAnchor = useRef<{ threadId: string; node: HTMLElement; top: number }>(undefined);
  const [jump, setJump] = useState<{ threadId: string }>();
  const positionedJump = useRef<typeof jump>(undefined);

  useLayoutEffect(() => {
    const pane = body.current;
    if (!pane || detail?.meta.threadId !== threadId || detail.loading) return;
    const explicit = jump?.threadId === threadId && jump !== positionedJump.current;
    if (positionedThread.current !== threadId || explicit) {
      positionedThread.current = threadId;
      positionedJump.current = jump;
      olderAnchor.current = undefined;
      // A late report can belong to any visible Order. Find the newest rendered content
      // in journal order, while leaving the cards in their normal chronological order.
      const shown = new Map([...pane.querySelectorAll<HTMLElement>("[data-message-event]")].map((node) => [node.dataset.messageEvent, node]));
      const event = detail.events.findLast((event) => shown.has(event.eventId));
      const target = (event && shown.get(event.eventId))
        ?? [...pane.querySelectorAll<HTMLElement>("[data-conversation-turn]")].at(-1)
        ?? pane.querySelector<HTMLElement>(".thread-facts");
      if (!target) return;
      const offset = target.getBoundingClientRect().top - pane.getBoundingClientRect().top;
      if (offset < 0 || offset + Math.min(target.offsetHeight, pane.clientHeight) > pane.clientHeight) pane.scrollTop += offset - 12;
      if (explicit) target.focus({ preventScroll: true });
    } else if (!detail.loadingOlder && olderAnchor.current) {
      const anchor = olderAnchor.current;
      olderAnchor.current = undefined;
      if (anchor.threadId === threadId && pane.contains(anchor.node)) {
        pane.scrollTop += anchor.node.getBoundingClientRect().top - pane.getBoundingClientRect().top - anchor.top;
      }
    }
  }, [detail, jump, threadId]);

  const rememberReadingPosition = () => {
    const pane = body.current;
    if (!pane) return;
    const { top, bottom } = pane.getBoundingClientRect();
    const anchor = [...pane.querySelectorAll<HTMLElement>("[data-message-event]")].find((node) => {
      const bounds = node.getBoundingClientRect();
      return bounds.bottom > top && bounds.top < bottom;
    });
    olderAnchor.current = anchor ? { threadId, node: anchor, top: anchor.getBoundingClientRect().top - top } : undefined;
  };

  // v4-13 (#112): assignments and clarifications are separate Threads linked by parentThreadId.
  // The store carries the live ones; the API page catches children outside the snapshot.
  const connected = useStore((s) => s.connected);
  const rootOnline = useStore((s) => s.rootOnline);
  const childActivity = useStore((s) => s.linkedActivity);
  const [childView, setChildView] = useState<{ threadId: string; children: ThreadMeta[]; partial: boolean; hasMore?: boolean; nextCursor?: string; loadingMore?: boolean; answerable?: string[] }>();
  const [acceptedAnswers, setAcceptedAnswers] = useState(() => new Set<string>());
  useEffect(() => {
    let alive = true;
    const timer = setTimeout(() => {
      api.children(threadId).then((view) => {
        if (!alive) return;
        setChildView((previous) => {
          if (previous?.threadId !== threadId) return { ...view, threadId };
          const known = new Map(previous.children.map((child) => [child.threadId, child]));
          // Keep what later loaded pages said this viewer may answer; this page answers for its own rows.
          const onPage = new Set(view.children.map((child) => child.threadId));
          const answerable = view.answerable || previous.answerable ? [...new Set([...(view.answerable ?? []), ...(previous.answerable ?? []).filter((id) => !onPage.has(id))])] : undefined;
          if (!view.partial) return { ...view, threadId, children: view.children.map((child) => mergeProjectedMeta(known.get(child.threadId), child, "projected")), ...(answerable ? { answerable } : {}) };
          for (const child of view.children) {
            const seen = known.get(child.threadId);
            if (!seen || (child.lastActivityAt ?? 0) >= (seen.lastActivityAt ?? 0)) {
              known.set(child.threadId, mergeProjectedMeta(seen, child, "projected"));
            }
          }
          // A newer page replaces the older cursor; keep paging available while either says `hasMore`.
          return { threadId, partial: true, children: [...known.values()], hasMore: view.hasMore ?? view.partial, ...(view.nextCursor ? { nextCursor: view.nextCursor } : previous?.nextCursor ? { nextCursor: previous.nextCursor } : {}), ...(answerable ? { answerable } : {}) };
        });
      }).catch(() => {
        if (alive) setChildView((previous) => previous?.threadId === threadId
          ? { ...previous, partial: true }
          : { threadId, children: [], partial: true });
      });
    }, 80);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [threadId, connected, rootOnline, childActivity]);
  const children = useMemo(() => childView?.threadId === threadId ? childView.children.filter((t) => t.parentThreadId === threadId) : [], [childView, threadId]);
  // #134: more than one page of linked tasks is now reachable instead of a silent truncation.
  const loadMoreChildren = () => {
    const cursor = childView?.nextCursor;
    if (!cursor || childView.loadingMore) return;
    setChildView((previous) => (previous ? { ...previous, loadingMore: true } : previous));
    void api.children(threadId, cursor).then((view) => {
      setChildView((previous) => {
        if (previous?.threadId !== threadId) return previous;
        const known = new Map(previous.children.map((child) => [child.threadId, child]));
        for (const child of view.children) known.set(child.threadId, mergeProjectedMeta(known.get(child.threadId), child, "projected"));
        const answerable = previous.answerable || view.answerable ? [...new Set([...(previous.answerable ?? []), ...(view.answerable ?? [])])] : undefined;
        return { ...previous, children: [...known.values()], partial: view.partial, hasMore: view.hasMore ?? view.partial, nextCursor: view.nextCursor, loadingMore: false, ...(answerable ? { answerable } : {}) };
      });
    }).catch(() => setChildView((previous) => (previous ? { ...previous, loadingMore: false } : previous)));
  };
  const linkedTasks = children.filter((child) => !child.clarification);
  const clarificationThreads = children.filter((child) => child.clarification);

  const copy = () => {
    if (!detail) return;
    void navigator.clipboard?.writeText(detail.meta.threadId).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1200);
    });
  };

  const back = (
    <div className="flex flex-wrap gap-3">
      <a className="linkbtn" href={hashFor({ page: "feed", filter: "all", channel: detail?.meta.channel ?? "default" })}>
        {t.back}
      </a>
      {detail?.meta.parentThreadId && (
        <a className="linkbtn" href={hashFor({ page: "thread", threadId: detail.meta.parentThreadId, channel: detail.meta.channel ?? "default" })}>
          {t.backToParent}
        </a>
      )}
    </div>
  );

  if (!detail || detail.meta.threadId !== threadId) {
    return (
      <div className="hint">{t.loading}</div>
    );
  }

  const { meta } = detail;
  const taskStatus = meta.taskStatus;
  // Round 193: a request that was edited before it started is shown under the one that took its place.
  // One that had started stays a card of its own: its notes, reports and linked tasks are real. So does one
  // whose start or answer was on its way here when the edit was made.
  const hiddenTurns = turns.filter((turn) => turn.unstarted && !turn.replies.some((r) => r.final || r.report) && !turn.linked.size && !linkedTasks.some((child) => child.parentOrderId === turn.orderId));
  const cards = turns.filter((turn) => !hiddenTurns.includes(turn));
  const standsFor = (turn: Turn): Turn => (turn.replacedBy && hiddenTurns.includes(turn) ? standsFor(turn.replacedBy) : turn);
  // An edited request stays with whoever had it, for the reason it went there first ("a follow-up" would be wrong).
  const chosenBy = (turn: Turn | undefined) => (turn?.decision?.router === "followup" ? hiddenTurns.find((old) => standsFor(old) === turn)?.decision : undefined) ?? turn?.decision;
  const first = cards[0];
  const last = turns.at(-1);
  // The same text as the conversation's card, once on the page (#568). Its time ticks on its own.
  const latest = last && { startedAt: last.startedAt, targets: last.decision?.targets };
  const status = outcome(t, meta, agents, latest, undefined, mineThread);
  const since = bucketOf(meta) === "active" ? openSince(meta, latest) : undefined;
  // #126: one label per party (a roster member reads `duty · team`); the raw address is never shown.
  const participants = [...new Set([askerOf(t, meta, false, agents).who, ...turns.flatMap((turn) => turn.replies.map((r) => whoAddress(r.agentId, agents, meta)))])];
  const shownOrder = { threadId: meta.threadId, orderId: meta.orderId, open: threadActive };
  const waitingHere = Object.values(agents).flatMap((agent) => {
    const state = projectWorkState(agent, shownOrder);
    if (state.kind === "waiting-input") return [{ agent, waiting: state.waiting }];
    // A cancelled task may leave a third-party terminal dialog open after its assignment is gone.
    const waiting = reportedTerminalWait(agent);
    return meta.status === "cancelled" && waiting?.threadId === meta.threadId && waiting.orderId === meta.orderId
      ? [{ agent, waiting }] : [];
  });
  // A target waiting on an unrelated dialog may still have this Order in its queue.
  const queuedBehind = threadActive && last
    ? (last.decision?.targets ?? []).flatMap((id) => {
        const agent = agents[id];
        const waiting = agent && reportedTerminalWait(agent);
        return waiting && waiting.threadId !== meta.threadId && !last.acked.has(id) && !turnAnswered(last, id)
          ? [{ agent, waiting }] : [];
      })
    : [];
  const cancellation = cancelOperation?.threadId === meta.threadId && cancelOperation.orderId === meta.orderId ? cancelOperation : undefined;
  const recovered = meta.status === "cancelled" && (!last || last.orderId === meta.orderId) ? cancellation?.recovered ?? [] : [];
  // #410: a task still running after its first reply (delegated work) gets one Stop task action.
  const taskStopText = taskStop && (taskStop.state === "stopped" ? t.taskStopped : taskStop.state === "stopping" ? t.taskStopping : t.taskStopUnconfirmed);
  // Spec 2026-12-19 one person §4.3: offer an action only when this viewer passes its check.
  const viewer = detail.viewer;
  const stopWanted = !taskStop && !meta.mirror && !isOpenStatus(meta.status) && (taskStatus === "working" || taskStatus === "awaiting_report");
  const canStopTask = stopWanted && !!viewer?.stop;
  const cancelWanted = threadActive && !meta.mirror && !!last && last.orderId === meta.orderId;
  const answerable = new Set(childView?.threadId === threadId ? childView.answerable ?? [] : []);
  const unanswerable = clarificationThreads.some((child) => clarificationProgress(child) === "awaiting" && !answerable.has(child.threadId));
  const reason = (stopWanted && !viewer?.stop) || (cancelWanted && !viewer?.cancel) || unanswerable
    ? viewerReason(meta, host, { keyless, linked, ...(stopWanted && viewer?.stopHost ? { taskHost: viewer.stopHost } : {}) })
    : undefined;
  const reasonHost = reason === "elsewhere" ? (stopWanted && viewer?.stopHost) || meta.from.host : undefined;
  const stopWholeTask = async () => {
    setStopTaskError(undefined);
    try {
      const view = await api.stopTask(meta.threadId, meta.orderId);
      setStopReceipt({ threadId: meta.threadId, orderId: meta.orderId, view });
      setStopTaskConfirm(false);
    } catch (e) {
      setStopTaskError((e as Error).message);
    }
  };
  const stop = async (orderId: string) => {
    const request = { threadId: meta.threadId, orderId, busy: true };
    setCancelOperation(request);
    try {
      const { recovered } = await api.cancel(request.threadId, request.orderId);
      setCancelOperation((current) => current === request ? { ...request, busy: false, recovered } : current);
    } catch (e) {
      setCancelOperation((current) => current === request ? { ...request, busy: false, error: (e as Error).message } : current);
    }
  };

  // One set of facts, in one place: a strip over the thread, or a column beside it on a very wide
  // screen (`.thread-facts` in index.css). How a request was routed is said once, with that request.
  const facts = (
    <aside className="thread-facts well px-3 py-2.5 text-xs" aria-label={t.threadFacts} tabIndex={-1}>
      <div className="thread-facts-status">
        <div className="cap">{t.ctxStatus}</div>
        <div className="flex flex-wrap items-center gap-2">
          <span role="status" aria-live="polite" aria-atomic="true"><Pill tone={status.tone}>{status.text}</Pill></span>
          {since !== undefined && <span className="mono text-muted"><ElapsedText since={since} /></span>}
        </div>
      </div>
      <div>
        <div className="cap">{t.ctxPeople}</div>
        <div className="text-fg-strong">{t.list(participants)}</div>
      </div>
      <div>
        <div className="cap">{t.ctxTurns}</div>
        <div className="text-fg-strong">{t.turns(shownTurns(meta))}</div>
      </div>
      {/* #176: a front-door Order says whether the team actually delegated or finished alone. */}
      {meta.delegationTarget && (meta.delegationTarget === "delegated" || meta.status === "done" || isOpenStatus(meta.status)) && (
        <div>
          <div className="cap">{t.ctxTasks}</div>
          <div className="text-fg-strong">
            {meta.delegationTarget === "delegated" ? t.delegatedTo(meta.delegatedChildren ?? 0) : isOpenStatus(meta.status) ? t.delegatedNoneYet : t.delegatedAlone}
          </div>
        </div>
      )}
    </aside>
  );
  const open = (child: ThreadMeta) => clarificationProgress(child) === "awaiting";
  const pending = clarificationThreads.filter(open);
  const settled = clarificationThreads.filter((child) => !open(child));
  const firstAnswerable = pending.find((child) => answerable.has(child.threadId) && !acceptedAnswers.has(child.clarification!.orderId));
  const answerInput = firstAnswerable && clarificationReplyId(firstAnswerable.threadId);

  const main = (
    <div className="thread-main flex flex-col gap-5">
      {meta.mirror && <MirrorBanner meta={meta} />}
      {recovered.map((address) => {
        const member = Object.values(agents).find((a) => a.address === address);
        return <div key={address} className="well px-3 py-2 text-sm" data-tone="ok" role="status">{t.recoveredAfterCancel(member ? whoName(member.agentId, agents, meta) : address)}</div>;
      })}
      {/* While the host handles cancel, keep the waiting observation. Only a manual prompt needs instructions. */}
      {waitingHere.filter(({ agent }) => !recovered.includes(agent.address)).map(({ agent, waiting }) => {
        const who = whoName(agent.agentId, agents, meta);
        if (threadActive) return <WaitLine key={agent.agentId} waitingFor={waiting} who={who} hint={t.waitingThreadHint(who)} />;
        const message = cancelledWaitingText(t, meta, last?.orderId, who, waiting);
        return message ? <div key={agent.agentId} className="well px-3 py-2 text-sm" data-tone="warn" role="status">{message}</div> : null;
      })}
      {queuedBehind.map(({ agent, waiting }) => (
        <div key={`q-${agent.agentId}`} className="well px-3 py-2 text-sm" data-tone="warn" role="status">{t.waitingQueued(whoName(agent.agentId, agents, meta), waiting.title)}</div>
      ))}
      {!!detail.hiddenHeartbeats && (
        <p className="hint" role="status">{t.heartbeatsHidden(detail.hiddenHeartbeats)}</p>
      )}
      {(detail.truncated || detail.resync) && (
        <p className="hint" role="status">{t.detailTruncated}</p>
      )}
      {detail.hasMore && (
        <div className="flex justify-center">
          <button type="button" className="btn-sm" aria-busy={detail.loadingOlder} disabled={detail.loadingOlder || detail.loadingLatest} onClick={() => {
            rememberReadingPosition();
            void loadOlderEvents();
          }}>
            {detail.loadingOlder ? t.loadingOlder : t.loadOlder}
          </button>
        </div>
      )}

      {childView?.threadId === threadId && childView.partial && (taskStatus === "unknown" || linkedTasks.length > 0) && <p className="hint" role="status">{t.linkedTasksPartial}</p>}
      {taskStop && (
        <div className="well flex flex-col gap-1 px-3 py-2 text-sm" data-tone={taskStop.state === "stopped" ? undefined : "warn"} role="status" aria-live="polite">
          <div>{taskStopText}</div>
          {taskStop.state !== "stopped" && taskStop.reasons.map((r, i) => <div key={i} className="text-muted">· {t.taskStopReason(r)}</div>)}
        </div>
      )}
      {canStopTask && (stopTaskConfirm ? (
        <div className="well flex flex-col gap-2 px-3 py-2 text-sm">
          <div>{t.stopTaskConfirm}</div>
          <div className="flex gap-2">
            <button type="button" className="btn-sm btn-danger" onClick={() => void stopWholeTask()}>{t.stopTaskGo}</button>
            <button type="button" className="btn-sm" onClick={() => setStopTaskConfirm(false)}>{t.cancel}</button>
          </div>
        </div>
      ) : (
        <div><button type="button" className="btn-sm btn-danger" onClick={() => setStopTaskConfirm(true)}>{t.stopTask}</button></div>
      ))}
      {stopTaskError && <div className="well px-3 py-2 text-sm" data-tone="warn" role="alert">{stopTaskError}</div>}
      {reason && <p className="hint text-sm" role="note">{reason === "elsewhere" ? t.viewerReason.elsewhere(hostLabel(reasonHost!, daemons)) : t.viewerReason[reason]}</p>}
      {pending.map((child) => <Clarification key={child.threadId} parent={meta.threadId} child={child} answerable={answerable.has(child.threadId)}
        accepted={acceptedAnswers.has(child.clarification!.orderId)} onAccepted={(orderId) => setAcceptedAnswers((previous) => new Set(previous).add(orderId))} />)}
      {cards.map((turn, i) => {
        const active = threadActive && turn === last;
        const isFirst = i === 0;
        const asker = askerOf(t, turn.order ?? meta, !isFirst, agents);
        const why = whyText(t, chosenBy(turn), agents, meta);
        const targets = turn.decision?.targets ?? [];
        const request = turn.order?.body ?? (turn.orderId === meta.orderId ? meta.summary : undefined);
        return (
          <div key={turn.orderId} data-conversation-turn={turn.orderId} tabIndex={-1} className="flex flex-col gap-3.5">
            <div data-message-event={turn.requestEventId} tabIndex={turn.requestEventId ? -1 : undefined} className="card flex flex-col gap-3 px-5.5 py-5">
              <div className="flex flex-wrap items-center gap-2 text-sm text-muted">
                {cards.length > 1 && (
                  <Pill tone={undefined} dot={false}>
                    {t.turnLabel(turn.order?.turn ?? i + 1)}
                  </Pill>
                )}
                <span className="mono text-fg">{asker.who}</span>
                <span>{asker.verb}</span>
                <span>· {ago(t, turn.startedAt, now)}</span>
              </div>
              {request !== undefined && <Clamped text={request}>
                {isFirst ? (
                  <h1 className="prose-text m-0 text-lg leading-snug text-fg-strong">{request}</h1>
                ) : (
                  <div className="answer">
                    <Markdown text={request} />
                  </div>
                )}
              </Clamped>}
              <AttachmentList items={turn.order?.attachments} />
              <EarlierWording turns={hiddenTurns.filter((old) => standsFor(old) === turn)} />
              {turn.decision && <RoutedTo targets={targets} why={why} router={chosenBy(turn)?.router} agents={agents} meta={meta} />}
              {active && turn.orderId === meta.orderId && !meta.mirror && viewer?.cancel && (
                <button type="button" className="btn-sm btn-danger self-start" aria-busy={cancellation?.busy} disabled={cancellation?.busy} onClick={() => void stop(turn.orderId)}>
                  {t.stopWaiting}
                </button>
              )}
              {cancellation?.error && active && turn.orderId === cancellation.orderId && (
                <div role="alert" className="well text-sm" data-tone="danger">
                  {cancellation.error}
                </div>
              )}
            </div>
            <Replies turn={turn} active={active} meta={meta} />
            <LinkedTasks children={linkedTasks.filter((child) => child.parentOrderId === turn.orderId)} ended={turn.linked} meta={meta} agents={agents} />
          </div>
        );
      })}
      <LinkedTasks children={linkedTasks.filter((child) => !turns.some((turn) => turn.orderId === child.parentOrderId))} meta={meta} agents={agents} />
      {childView?.hasMore && linkedTasks.length > 0 && (
        <button type="button" className="btn-sm self-start" disabled={childView.loadingMore} onClick={loadMoreChildren}>
          {childView.loadingMore ? t.loading : t.loadMoreLinked}
        </button>
      )}
      {settled.length > 0 && (
        <section className="flex flex-col gap-1.5" aria-label={t.settledQuestions}>
          {settled.map((child) => <Clarification key={child.threadId} parent={meta.threadId} child={child} answerable={false} />)}
        </section>
      )}
      {first === undefined && <div className="hint">{t.loading}</div>}
      <Disclosure show={t.processShow} hide={t.processHide} open={showLog} onToggle={() => setShowLog((v) => !v)}>
        <DeliveryLog events={events} meta={meta} />
      </Disclosure>
    </div>
  );

  const queuedOrder = threadActive && isQueued(meta) && !meta.mirror && viewer?.replace && last?.orderId === meta.orderId ? last.order : undefined;
  const composer = !meta.clarification && <FollowUp key={meta.threadId} meta={meta} busy={threadActive} queued={queuedOrder} />;

  return (
      <div className="flex h-full min-h-0 flex-col">
        <header className="flex items-center gap-2 border-b border-line px-4 py-3">
          <button type="button" className="iconbtn" aria-label={t.drawerClose} onClick={onClose}>
            ✕
          </button>
          <div className="min-w-0">
            <div className="truncate text-sm font-semibold text-fg-strong">{first?.order?.body ?? meta.summary}</div>
            <div className="mono truncate text-[11px] text-muted">
              {/* #119: show the Thread's channel, so a search/deep-link shows where it belongs. */}
              <a className="linkbtn" href={hashFor({ page: "feed", filter: "all", channel: meta.channel ?? "default" })}>#{meta.channel ?? "default"}</a>
              {" · "}
              {meta.threadId}
            </div>
          </div>
          <div className="ml-auto flex shrink-0 items-center gap-2">
            <button type="button" className="btn-sm whitespace-nowrap max-md:hidden" onClick={copy}>
              {copied ? t.copied : t.copyId}
            </button>
          </div>
        </header>
        <div ref={body} className="thread-body min-h-0 flex-1 overflow-y-auto px-5 py-4 max-md:px-4" onScroll={detail.loadingOlder ? (event) => {
          const anchor = olderAnchor.current;
          const pane = event.currentTarget;
          if (anchor?.threadId === threadId && pane.contains(anchor.node)) {
            anchor.top = anchor.node.getBoundingClientRect().top - pane.getBoundingClientRect().top;
          }
        } : undefined}>
          {facts}
          {main}
        </div>
        <div className="flex flex-col gap-2 border-t border-line bg-card px-5 py-3 max-md:px-4">
          <div className="flex flex-wrap justify-end gap-2">
            {answerInput && <button type="button" className="btn-sm" aria-controls={answerInput} onClick={() => document.getElementById(answerInput)?.focus()}>
              {t.answerQuestion}
            </button>}
            <button type="button" className="btn-sm" aria-busy={detail.loadingLatest} disabled={detail.loading || detail.loadingLatest} onClick={() => {
              olderAnchor.current = undefined;
              void jumpToLatest().then((ready) => { if (ready) setJump({ threadId }); });
            }}>{t.jumpToLatest}</button>
          </div>
          {composer}
          {meta.clarification && back}
        </div>
      </div>
  );
}

function sizeText(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** Files attached to a question or reply; clicking downloads through the local daemon. */
function AttachmentList({ items }: { items?: Attachment[] }) {
  const t = useT();
  if (!items?.length) return null;
  return (
    <div className="flex flex-wrap gap-2">
      {items.map((a) => (
        <a
          key={a.id}
          href={api.attachmentUrl(a.id)}
          download={a.name}
          className="kind-tag"
          title={t.download}
          onClick={(e) => {
            // On another machine the file needs the token header, which a plain link cannot send (#97).
            if (!token) return;
            e.preventDefault();
            void api.downloadAttachment(a.id, a.name).catch(() => undefined);
          }}
        >
          📎 {a.name} · {sizeText(a.size)} · {t.download}
        </a>
      ))}
    </div>
  );
}

/** Shows the first lines of a long text, with a button for the rest. A short text has no button. */
function Clamped({ text, children }: { text: string; children: ReactNode }) {
  const t = useT();
  const box = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [long, setLong] = useState(false);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el || open) return;
    const measure = () => setLong(el.scrollHeight > el.clientHeight + 1);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [text, open]);
  return (
    <div className="flex flex-col gap-1.5">
      <div ref={box} className={open ? undefined : "clamp-lines"} data-long={long && !open ? true : undefined}>{children}</div>
      {(long || open) && (
        <button type="button" className="linkbtn self-start text-sm" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
          {open ? t.showLess : t.showAll}
        </button>
      )}
    </div>
  );
}

/** Who got this request, in one line; opening it says why. */
function RoutedTo({ targets, why, router, agents, meta }: { targets: string[]; why?: string; router?: string; agents: Record<string, AgentRecord>; meta: ThreadMeta }) {
  const t = useT();
  const line = targets.length
    ? <>{t.routedTo} <span className="mono text-fg">{t.list(targets.map((id) => whoAddress(id, agents, meta)))}</span>{router && <> · {t.router[router] ?? router}</>}</>
    : t.stepNoTarget;
  if (!why) return <div className="text-sm text-muted">{line}</div>;
  // Nobody got it: the reason is what the person needs, so it is not folded.
  return (
    <details className="fold text-sm text-muted" open={!targets.length}>
      <summary>{line}</summary>
      <div className="pt-1">{targets.length ? t.why : null}{why}</div>
    </details>
  );
}

/** The tasks handed out for one request, once and folded; open by itself when one needs attention. */
function LinkedTasks({ children, ended, meta, agents }: { children: ThreadMeta[]; ended?: Turn["linked"]; meta: ThreadMeta; agents: Record<string, AgentRecord> }) {
  const t = useT();
  const now = useNow(30_000);
  // What the person chose stays; until then it follows the tasks.
  const [chosen, setChosen] = useState<boolean>();
  // Work of this turn that is listed elsewhere now: a later request continued it, or it is not in this page's list.
  const moved = [...ended ?? []].filter(([id]) => !children.some((child) => child.threadId === id));
  const total = children.length + moved.length;
  if (!total) return null;
  const rows = children.map((child) => {
    const end = linkedChildOutcome(child);
    const state = outcome(t, child, agents, undefined, now);
    const unanswered = end === "failed" || end === "silent";
    const attention = unanswered || end === "awaiting_report" || child.taskStatus === "unknown" || !!child.openQuestions || (end === "open" && state.tone === "warn");
    const group = attention ? 0 : end === "open" ? 1 : end === "cancelled" ? 3 : 2;
    return { child, unanswered, state, group };
  }).sort((a, b) => a.group - b.group);
  const running = rows.filter((row) => row.group === 1).length;
  const complete = rows.filter((row) => row.group === 2).length;
  const unanswered = rows.filter((row) => row.unanswered).length + moved.filter(([, end]) => end.status === "failed").length;
  const attention = rows.filter((row) => row.group === 0).length - rows.filter((row) => row.unanswered).length;
  const open = chosen ?? rows.some((row) => row.group === 0);
  return (
    <section className="well flex flex-col gap-2 px-4 py-2.5 text-sm">
      <h2 className="m-0 text-sm font-normal">
        <button type="button" className="foldbtn" aria-expanded={open} onClick={() => setChosen(!open)}>
          {t.linkedTasks(total)}
          {complete > 0 && complete < total && <span className="text-muted"> · {t.linkedComplete(complete)}</span>}
          {running > 0 && <span className="text-muted"> · {t.linkedRunning(running)}</span>}
          {unanswered > 0 && <span className="text-warn"> · {t.linkedUnanswered(unanswered)}</span>}
          {attention > 0 && <span className="text-warn"> · {t.linkedAttention(attention)}</span>}
        </button>
      </h2>
      {open && <p className="m-0 text-xs text-muted">{t.linkedTaskSummaryNote}</p>}
      {open && rows.map(({ child, unanswered, state }) => {
        const reply = child.replies.at(-1);
        return (
          <div key={child.threadId} className="flex flex-col gap-0.5 border-t border-line pt-2">
            <a className="linkbtn clamp2" href={hashFor({ page: "thread", threadId: child.threadId, channel: child.channel ?? meta.channel ?? "default" })}>{child.summary}</a>
            <div className="flex flex-wrap gap-x-2 text-xs text-muted">
              <Pill tone={unanswered && state.tone === "ok" ? "warn" : state.tone}>{unanswered && state.tone === "ok" ? t.linkedTaskNoAnswer : state.text}</Pill>
              {shownTurns(child) > 1 && <span>· {t.turns(shownTurns(child))}</span>}
            </div>
            {reply && <p className="clamp2 m-0 text-xs text-muted">{reply.text}</p>}
          </div>
        );
      })}
      {open && moved.map(([threadId, end]) => (
        <div key={threadId} className="flex flex-col gap-0.5 border-t border-line pt-2">
          <a className="linkbtn clamp2" href={hashFor({ page: "thread", threadId, channel: meta.channel ?? "default" })}>{end.summary}</a>
          <div className="text-xs"><Pill tone={end.status === "failed" ? "danger" : undefined}>{end.status === "done" ? t.linkedRoundEnded : t.linkedEnded(end.status)}</Pill></div>
        </div>
      ))}
    </section>
  );
}

function Clarification({ parent, child, answerable, accepted, onAccepted }: {
  parent: string; child: ThreadMeta; answerable: boolean; accepted?: boolean; onAccepted?: (orderId: string) => void;
}) {
  const t = useT();
  const agents = useStore((s) => s.agents);
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string>();
  const question = child.clarification!;
  const progress = clarificationProgress(child);
  const submitted = accepted || progress === "accepted";
  const expired = !submitted && progress === "expired";
  const status = question.acknowledged ? t.clarificationReceived
    : expired ? expiredText(t, question)
    : submitted && child.status === "failed" ? t.clarificationFailed
    : submitted ? t.clarificationAccepted : answerable ? t.needsHuman : t.waitingPerson;
  const id = clarificationReplyId(child.threadId);
  const link = <a className="linkbtn self-start" href={hashFor({ page: "thread", threadId: child.threadId, channel: child.channel ?? "default" })}>{t.clarificationThread}</a>;
  const head = <>{status} · {partyLabel(child.from, agents, child)}</>;
  // Nothing left to do here: one line, and the question when it is opened.
  if (progress !== "awaiting") return (
    <details className="fold text-sm text-muted">
      <summary>{head}</summary>
      <div className="flex flex-col gap-1.5 pt-1">
        <div className="prose-text">{question.question}</div>
        {link}
      </div>
    </details>
  );
  return (
    <article className="well flex flex-col gap-2 px-3.5 py-2.5" data-tone={submitted ? undefined : "warn"}>
      <div role="status" className="text-sm font-medium">{head}</div>
      <div className="prose-text">{question.question}</div>
      {!submitted && !expired && answerable && (
        <form className="flex flex-col gap-2" onSubmit={(event) => {
          event.preventDefault();
          if (!text.trim() || sending) return;
          setSending(true);
          setError(undefined);
          void api.answerClarification(parent, child.threadId, question.orderId, text)
            .then(() => onAccepted?.(question.orderId))
            .catch((err: Error) => setError(err.message))
            .finally(() => setSending(false));
        }}>
          <label htmlFor={id} className="text-sm">{t.clarificationReply}</label>
          <textarea id={id} className="field" rows={3} value={text} maxLength={12_000} required onChange={(event) => setText(event.target.value)} />
          <button className="btn-sm self-start" type="submit" disabled={sending || !text.trim()}>{t.clarificationSubmit}</button>
          {error && <p role="alert" className="text-sm">{error}</p>}
        </form>
      )}
      {link}
    </article>
  );
}

function Replies({ turn, active, meta }: { turn: Turn; active: boolean; meta: ThreadMeta }) {
  const t = useT();
  const agents = useStore((s) => s.agents);
  const items = [
    ...turn.replies.map((r) => ({ key: r.eventId, eventId: r.eventId, who: r.agentId, at: r.at, tone: (r.late ? "info" : r.source === "operator" ? "warn" : r.final ? "ok" : "info") as Tone, kind: r.late && turn.closed?.status === "cancelled" ? t.kAfterCancel : r.report ? t.resultReport : r.late ? t.kLateAnswer : r.source === "operator" ? t.operatorOverrideLabel : r.final ? t.kAnswer : t.kPartial, text: r.text, md: true, attachments: r.attachments })),
    ...turn.declines.map((d) => ({ key: d.eventId, eventId: d.unavailable ? undefined : d.eventId, who: d.agentId, at: d.at, tone: "warn" as Tone, kind: declineKind(t, d), text: d.reason, md: false, attachments: undefined as Attachment[] | undefined })),
    ...turn.skips.map((d) => ({ key: `s-${d.at}-${d.agentId}`, who: d.agentId, at: d.at, tone: "info" as Tone, kind: t.kSkipped, text: d.reason, md: false, attachments: undefined as Attachment[] | undefined })),
  ].sort((a, b) => a.at - b.at);
  // Asked several: whoever could not be reached or never answered is not in the list above.
  const states = turn.orderId === meta.orderId && (meta.targetStates?.length ?? 0) > 1 ? meta.targetStates! : [];
  const silent = states.filter((s) => s.state === "failed" || s.state === "unanswered").map((s) => whoName(s.agentId, agents, meta));
  return (
    <section className="flex flex-col gap-2.5">
      <h2 className="section-cap">{t.replies}</h2>
      {items.map((r) => (
        <div key={r.key} data-message-event={"eventId" in r ? r.eventId : undefined} tabIndex={"eventId" in r && r.eventId ? -1 : undefined} className="card flex flex-col gap-2 px-4.5 py-3.5">
          <div className="flex flex-wrap items-center gap-2.5">
            <span className="mono text-sm text-fg-strong">{whoAddress(r.who, agents, meta)}</span>
            <KindTag a={agents[r.who]} />
            <Pill tone={r.tone} dot={false}>
              {r.kind}
            </Pill>
            <span className="text-xs text-muted">{clockOf(r.at)}</span>
          </div>
          {r.md ? (
            <div className="answer">
              <Markdown text={r.text} />
            </div>
          ) : (
            <div className="answer prose-text">{r.text}</div>
          )}
          <AttachmentList items={r.attachments} />
        </div>
      ))}
      {silent.length > 0 && <div className="hint">{t.noAnswerFrom(t.list(silent))}</div>}
      {turn.closed?.status === "cancelled" ? <div className="hint">{t.turnCancelled}</div>
        : items.length === 0 && <div className="hint">{active ? ((turn.decision?.targets ?? []).some((id) => waitsInTurn(agents[id], meta.threadId, turn.orderId)) ? t.noRepliesWaiting : isQueued(meta) ? t.noRepliesQueued : t.noRepliesYet) : t.noReplyFinal}</div>}
    </section>
  );
}

function EarlierWording({ turns }: { turns: Turn[] }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  if (!turns.length) return null;
  return (
    <div className="flex flex-col gap-1.5">
      <button type="button" className="linkbtn self-start text-sm text-muted" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        {open ? t.earlierWordingHide : t.earlierWordingShow}
      </button>
      {open && turns.map((turn) => <div key={turn.orderId} className="well prose-text px-3.5 py-2.5 text-sm text-muted">{turn.order?.body}</div>)}
    </div>
  );
}

/** `queued`: the current Order, while it waits in its member's queue and this viewer may edit it. */
function FollowUp({ meta, busy, queued }: { meta: ThreadMeta; busy: boolean; queued?: Order }) {
  const t = useT();
  const input = useRef<HTMLTextAreaElement>(null);
  const [body, setBody] = useState("");
  const [sending, setSending] = useState(false);
  const [err, setErr] = useState<string>();
  /** The Order being edited, and the follow-up that was being typed before. */
  const [editing, setEditing] = useState<{ orderId: string; draft: string }>();
  const [refused, setRefused] = useState(false);
  // It started, ended or was edited elsewhere: what was typed stays, as a follow-up.
  const missed = !!editing && !sending && (refused || queued?.orderId !== editing.orderId);
  useEffect(() => {
    if (!missed) return;
    // Both texts are the person's: neither is dropped.
    const { draft } = editing!;
    if (draft.trim()) setBody((edited) => `${edited}\n\n${draft}`);
    setEditing(undefined);
    setRefused(false);
    setErr(t.editQueuedStarted);
  }, [missed, editing, t]);
  const disabled = sending || (busy && !editing);

  const stopEditing = () => {
    setBody(editing?.draft ?? "");
    setEditing(undefined);
  };
  const send = async () => {
    if (!body.trim() || disabled) return;
    setSending(true);
    setErr(undefined);
    try {
      await api.createOrder({ body, threadId: meta.threadId, ...(editing ? { replaceOrderId: editing.orderId, replaceQueuedOnly: true } : {}) });
      if (editing) stopEditing();
      else setBody("");
    } catch (e) {
      const code = e instanceof ApiError ? e.code : undefined;
      if (editing && (code === "order_started" || code === "stale_order")) setRefused(true);
      else setErr(code === "thread_busy" ? t.threadBusy : (e as Error).message);
    } finally {
      setSending(false);
    }
  };

  return (
    <form
      className="flex flex-col gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        void send();
      }}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <label className="cap" htmlFor="cafe-fu">
          {editing ? t.editQueued : t.followUpTitle}
        </label>
        {queued && !editing && (
          <button type="button" className="btn-sm" onClick={() => { setErr(undefined); setEditing({ orderId: queued.orderId, draft: body }); setBody(queued.body); input.current?.focus(); }}>
            {t.editQueued}
          </button>
        )}
      </div>
      <div className="flex flex-wrap gap-2">
        <textarea
          id="cafe-fu"
          ref={input}
          className="field flex-[1_1_280px]"
          rows={editing ? 4 : 2}
          placeholder={t.followUpPh}
          value={body}
          disabled={sending}
          onChange={(e) => setBody(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) void send();
          }}
        />
        <button type="submit" className="btn-primary self-end" disabled={disabled || !body.trim()} aria-busy={sending}>
          {sending ? t.sending : editing ? t.editQueuedSave : t.send}
        </button>
        {editing && <button type="button" className="btn-sm self-end" disabled={sending} onClick={stopEditing}>{t.editQueuedDiscard}</button>}
      </div>
      <div className="hint">
        {editing ? t.editQueuedHint(queued?.attachments?.map((a) => a.name) ?? []) : queued ? t.followUpQueued : busy ? t.followUpBusy : t.followUpHint}
      </div>
      {err && (
        <div role="alert" className="well text-sm" data-tone="danger">
          {err}
        </div>
      )}
    </form>
  );
}

/** The delivery log in plain words; consecutive check-ins from one agent collapse into one line. */
function DeliveryLog({ events, meta }: { events: ThreadEnvelope[]; meta: ThreadMeta }) {
  const t = useT();
  const agents = useStore((s) => s.agents);
  const name = (id?: string) => (id ? whoName(id, agents, meta) : t.someone);
  const steps: { at: string; text: string; key: string }[] = [];
  let lastBeat: { agentId: string; n: number; idx: number } | undefined;
  const picked = (decision: RoutingDecision): string => {
    const who = t.list(decision.targets.map((id) => name(id)));
    if (decision.targets.length === 0) return t.stepNoTarget;
    if (decision.mode === "broadcast") return t.stepEveryone(who);
    return t.stepPicked(who, t.router[decision.router] ?? decision.router);
  };

  for (const env of events) {
    const ev = env.event;
    let text: string | undefined;
    if (ev.type === "order.heartbeat") {
      if (lastBeat && lastBeat.agentId === ev.agentId) {
        lastBeat.n++;
        steps[lastBeat.idx]!.text = t.stepCheckin(name(ev.agentId), lastBeat.n) + (ev.note ? ` · ${ev.note}` : "");
        continue;
      }
      text = t.stepCheckin(name(ev.agentId), 1) + (ev.note ? ` · ${ev.note}` : "");
      steps.push({ at: clockOf(env.at), text, key: env.eventId });
      lastBeat = { agentId: ev.agentId, n: 1, idx: steps.length - 1 };
      continue;
    }
    lastBeat = undefined;
    switch (ev.type) {
      case "order.created":
        text =
          ev.order.turn > 1
            ? t.stepFollowUp(ev.order.turn)
            : agents[ev.order.from.id] || ev.order.depth > 0
              ? t.stepReceivedFrom(partyLabel(ev.order.from, agents))
              : t.stepReceived;
        // v14 L9: a route known at creation is the next step of the same event.
        if (ev.decision) {
          steps.push({ at: clockOf(env.at), text, key: env.eventId });
          text = picked(ev.decision);
          steps.push({ at: clockOf(env.at), text, key: `${env.eventId}:routed` });
          continue;
        }
        break;
      case "order.routed":
        text = picked(ev.decision);
        break;
      case "order.delivered":
        text = t.stepDelivered(name(ev.agentId));
        break;
      case "order.acked":
        text = t.stepAccepted(name(ev.agentId));
        break;
      case "order.started":
        text = t.stepStarted(name(ev.agentId));
        break;
      case "order.replied":
        if (!ev.auditOnly) text = ev.final ? t.stepReplied(name(ev.agentId)) : t.stepPartial(name(ev.agentId));
        break;
      case "order.overridden":
        text = t.operatorOverride(name(ev.targetAgentId));
        break;
      case "order.replaced":
        text = t.stepReplaced;
        break;
      case "order.declined":
        text = declineStep(t, ev, name(ev.agentId));
        break;
      case "order.failed":
        text = t.stepFailed(name(ev.agentId), t.failReason[ev.reason] ?? ev.reason);
        break;
      case "order.cancelled":
        text = t.stepCancelled;
        break;
      case "subthread.closed":
        text = `${t.linkedEnded(ev.status)} · ${ev.summary}`;
        break;
      case "order.closed":
        text = t.stepClosed[ev.status] ?? ev.status;
        break;
    }
    if (text) steps.push({ at: clockOf(env.at), text, key: env.eventId });
  }

  return (
    <div className="flex flex-col gap-2 py-1">
      {steps.map((s) => (
        <div key={s.key} className="flex items-baseline gap-3 text-sm">
          <span className="mono w-[92px] flex-none text-muted">{s.at}</span>
          <span>{s.text}</span>
        </div>
      ))}
    </div>
  );
}

/**
 * v4-20 (#154): this Thread's Order belongs to another machine that has been away for a long time.
 * This is a copy: it cannot be cancelled here. A person may set it aside on this machine only; the
 * owner coming back shows its real state again (prototype web-feed-filter-mirror-2026-12-01.html).
 */
function MirrorBanner({ meta }: { meta: ThreadMeta }) {
  const t = useT();
  const now = useNow(60_000);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string>();
  const m = meta.mirror!;
  const local = typeof location !== "undefined" && ["127.0.0.1", "localhost", "::1", "[::1]"].includes(location.hostname);
  const text = m.state === "set_aside"
    ? t.mirrorBannerSetAside(m.owner, new Date(m.setAsideAt ?? m.since).toLocaleDateString())
    : m.forgotten ? t.mirrorBannerForgotten(m.owner) : t.mirrorBanner(m.owner, ago(t, m.since, now));
  const setAside = async () => {
    setBusy(true);
    setErr(undefined);
    try {
      await api.abandonCopy(meta.threadId);
      setConfirm(false);
      await openThread(meta.threadId);
      void refreshStore();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="well flex flex-col gap-2 text-sm" data-tone="warn" role="status">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <span>{text}</span>
        {m.state === "waiting" && !confirm && local && (
          <button type="button" className="btn-sm flex-none" onClick={() => setConfirm(true)}>{t.mirrorAbandon}</button>
        )}
      </div>
      {/* The route is loopback-only: a page opened from another device cannot use it, so say where. */}
      {m.state === "waiting" && !local && <div className="hint">{t.mirrorLocalOnly}</div>}
      {confirm && (
        <div className="card flex flex-col gap-2 px-3 py-2.5" role="alertdialog" aria-label={t.mirrorConfirmTitle}>
          <strong className="text-fg-strong">{t.mirrorConfirmTitle}</strong>
          <div className="hint">{t.mirrorConfirmBody(m.owner)}</div>
          <div className="flex justify-end gap-2">
            <button type="button" className="btn-sm" onClick={() => setConfirm(false)}>{t.cancel}</button>
            <button type="button" className="btn-sm btn-primary" disabled={busy} aria-busy={busy} onClick={() => void setAside()}>{t.mirrorConfirmOk}</button>
          </div>
        </div>
      )}
      {err && <div role="alert" className="hint text-danger">{err}</div>}
    </div>
  );
}
