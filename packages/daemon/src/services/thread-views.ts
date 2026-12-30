import { DEFAULT_THREAD_PAGE, isOpenStatus, projectTaskStatus, projectThreadTaskStatus, reportCovers, type TaskStopView, type ThreadMeta } from "@cafe/protocol";
import type { ThreadDetailView } from "@cafe/protocol/views";
import { clipThreadSummary, currentFinalReport } from "../domain/thread-view.ts";
import type { ThreadRows } from "../store/threads.ts";

export type ThreadViewClip = "live" | "list" | "detail" | "full";
export type ThreadPageOptions = { limit?: number; before?: string; heartbeats?: boolean };
/** Keep a local miss distinct from an empty page until linked-host lookup completes. */
export type ThreadDetailRead = ThreadDetailView & { cursorStatus?: "found" | "missing" | "unverified" };
export type TaskParent = Pick<ThreadMeta, "threadId" | "orderId">;
/** `questionIds`: first-turn clarifications the Root holds for this parent, so its Home can fetch missed ones. */
export type TaskStatusRow = TaskParent & Pick<ThreadMeta, "taskStatus" | "pendingChildren" | "reportedOrderId"> & { childrenPartial: boolean; questionIds?: string[] };

interface ViewDeps {
  host: string;
  isRoot: boolean;
  rootOnline(): boolean;
  threads: Pick<ThreadRows, "listByParent" | "listByParentOrder" | "currentOrderIds" | "childrenForParents">;
  liveActivity(threadId: string): number | undefined;
  cachedMeta(threadId: string): ThreadMeta | undefined;
  metaOf(threadId: string): ThreadMeta | undefined;
  clarificationState(meta: ThreadMeta): Pick<NonNullable<ThreadMeta["clarification"]>, "state" | "expiredReason">;
  /** #397: a first-turn clarification child this Home can answer now (the same evidence `answerClarification` needs). */
  openQuestion(child: ThreadMeta): boolean;
  /** #410: the stop of the task this Thread's current Order belongs to. */
  taskStop(view: ThreadMeta): TaskStopView | undefined;
  /** #397: fetch clarifications the Root holds for a local parent that this Home never received. */
  fetchMissedQuestions(parentThreadId: string, threadIds: string[]): void;
  mirrorOf(meta: ThreadMeta): ThreadMeta["mirror"];
  fullLatestReply(meta: ThreadMeta): { reply: ThreadMeta["replies"][number]; eventId?: string } | undefined;
  isFrontDoorOrder(meta: ThreadMeta): boolean;
  rootTaskStatuses(parents: TaskParent[]): Promise<TaskStatusRow[] | undefined>;
  readEventsPage(file: string, limit: number, before: string | undefined, opts: { heartbeats: boolean }): Pick<ThreadDetailView, "events" | "hasMore" | "hiddenHeartbeats"> & { missingCursor?: true };
  openingOrderBody(file: string): string | undefined;
}

/** Maximum number of exact parent references in one Root projection RPC. */
export const TASK_STATUS_BATCH = 200;

/** Per list request: a failed uplink read should not impose another timeout on every later batch. */
export type TaskProjectionRead = { rootUnavailable?: true };

/** Thread views at the HTTP, RPC, and live push boundaries. */
export class ThreadViews {
  private readonly deps: ViewDeps;

  constructor(deps: ViewDeps) {
    this.deps = deps;
  }

  localChildren(threadId: string, limit: number, beforeId?: string): ThreadMeta[] {
    return this.deps.threads.listByParent(threadId, limit, beforeId).map((meta) => this.threadView(this.deps.cachedMeta(meta.threadId) ?? meta, "list"));
  }

  localTaskChildren(threadId: string, orderId: string, limit = 10_001): ThreadMeta[] {
    // `order.created`/`order.closed` are written to SQLite synchronously, so the row carries the
    // durable lifecycle status; an in-memory meta may still hold an earlier snapshot of it.
    return this.deps.threads.listByParentOrder(threadId, orderId, limit).map((meta) => {
      const live = this.deps.cachedMeta(meta.threadId);
      return this.threadView(live
        ? { ...meta, lastActivityAt: Math.max(meta.lastActivityAt ?? 0, live.lastActivityAt ?? 0) }
        : meta, "list");
    });
  }

  /** #244: a copy of `meta` carrying the derived clarification state, if it has a clarification. */
  private withClarificationState(meta: ThreadMeta): ThreadMeta {
    const withState = meta.clarification ? { ...meta, clarification: { ...meta.clarification, ...this.deps.clarificationState(meta) } } : meta;
    // v4-20: every read path (lists, snapshot, detail, the live UI push) goes through here, so a
    // copy waiting on an offline owner never flickers back to "in progress".
    const mirror = this.deps.mirrorOf(meta);
    if (mirror) return { ...withState, mirror };
    if (withState.mirror) {
      const { mirror: _drop, ...rest } = withState;
      return rest;
    }
    return withState;
  }

  /**
   * Round 92 (#319 v9 B1): the one outbound `ThreadMeta` view. Every list, page, detail, snapshot and
   * live push goes through here, so the derived state (#244 clarification, v4-20 mirror) and the
   * clipping rules cannot drift per endpoint again (#123, #244, #292 all did). `clip` is required:
   *
   *   - `live`   — the WebSocket push: derived state, nothing clipped (an open conversation must not
   *                be cut to a 160-char preview).
   *   - `list`   — lists, search, snapshot, children: replies/declines clipped, the current turn's
   *                report clipped to 600 chars, an earlier turn's report omitted (#292 r55).
   *   - `detail` — one Thread: the list view plus the whole stored report (the row keeps 4,000 chars).
   *   - `full`   — a `full=1` channel page (#123/#292): the latest reply's whole body from the journal
   *                and the current turn's report unclipped.
   *
   * `list` is idempotent (`threadView(threadView(m, "list"), "list")` equals `threadView(m, "list")`),
   * which is what lets a caller project a stored row exactly once.
   */
  threadView(meta: ThreadMeta, clip: ThreadViewClip): ThreadMeta {
    const live = this.deps.liveActivity(meta.threadId);
    if (live !== undefined && live > (meta.lastActivityAt ?? 0)) meta = { ...meta, lastActivityAt: live };
    const state = this.withClarificationState(meta);
    if (clip === "live") return state;
    const listed = clipThreadSummary(state);
    if (clip === "list") return listed;
    if (clip === "detail") return meta.finalReport ? { ...listed, finalReport: meta.finalReport } : listed;
    const latest = this.deps.fullLatestReply(meta);
    if (!latest?.eventId) return listed;
    const { repliesTruncated: _clipped, repliesOmitted: _omitted, finalReport: _preview, ...rest } = listed;
    return { ...rest, replies: [latest.reply], repliesFull: true, ...(currentFinalReport(meta) ? { finalReport: meta.finalReport } : {}) };
  }

  /** Stored rows → outbound views (`threadView` at `clip`) carrying the derived task status. */
  async projectTaskMetas(metas: ThreadMeta[], clip: ThreadViewClip = "list", listRead?: TaskProjectionRead): Promise<ThreadMeta[]> {
    const parents = this.deps.isRoot ? [] : metas.filter((meta) => meta.from.host === this.deps.host);
    let remote: Map<string, TaskStatusRow> | undefined;
    if (parents.length && this.deps.rootOnline() && !listRead?.rootUnavailable) {
      try {
        const rows = await this.deps.rootTaskStatuses(parents.map(({ threadId, orderId }) => ({ threadId, orderId })));
        if (rows) remote = new Map(rows.map((row) => [`${row.threadId}:${row.orderId}`, row]));
      } catch {
        // A remote result that cannot be projected leaves the local evidence usable.
      }
      if (!remote && listRead) listRead.rootUnavailable = true;
    }
    // Read the current turn after the Root RPC: a parent can advance while we wait.
    const missing = new Set(metas.map(({ threadId }) => threadId).filter((id) => this.deps.cachedMeta(id) === undefined));
    const stored = this.deps.threads.currentOrderIds([...missing]);
    const threadScopedOf = (meta: ThreadMeta) => (this.deps.cachedMeta(meta.threadId)?.orderId ?? stored.get(meta.threadId)) === meta.orderId;
    // Round 91 (#319 v8 B2): one batched child lookup for the page instead of two queries per row.
    // The exact-Order form is only used for a Thread whose metadata describes a different (later)
    // turn, so the two kinds are split exactly as the per-Thread code did.
    const childParents = metas.map((meta) => ({
      threadId: meta.threadId,
      ...(threadScopedOf(meta) ? {} : { orderId: meta.orderId }),
    }));
    const childRows = this.deps.threads.childrenForParents(childParents, { cap: 10_000 });
    return metas.map((meta) => {
      const view = this.threadView(meta, clip);
      const threadScoped = threadScopedOf(meta);
      // Only persisted child facts feed the reducers. Rendering a child here adds
      // reply clipping and clarification journal reads whose output is discarded.
      const childView = childRows.get(meta.threadId) ?? { children: [], partial: false };
      const children = childView.children;
      const partial = threadScoped && childView.partial;
      const localStatus = threadScoped
        ? projectThreadTaskStatus(meta, children, partial)
        : projectTaskStatus(meta, children, childView.partial);
      // #236: the count of linked children still running, from the same evidence as the status.
      // Only a complete view writes an integer; a partial view leaves it to the Root's answer.
      const localPending = threadScoped && !partial ? this.pendingChildCount(children) : undefined;
      // #176: how many linked children this Thread has, from the same complete evidence as the status.
      // A front door that finished alone shows 0; a delegated Thread shows its children's count.
      const localDelegated = threadScoped && !partial
        ? children.filter((c) => !c.clarification || c.turns > 1).length
        : undefined;
      // #176: a team-channel Order routed to the front door — did the front door delegate, or finish
      // alone? Only set from a complete view, and only for a front-door route.
      const localDelegation = localDelegated === undefined ? undefined
        : this.deps.isFrontDoorOrder(meta) ? (localDelegated > 0 ? "delegated" as const : "self" as const) : undefined;
      const projected = remote?.get(`${meta.threadId}:${meta.orderId}`);
      // #397: only this Home judges whether a question can be answered here; the Root only says which
      // ones it holds, so a question this Home never received is fetched and counted once it lands.
      const openQuestions = children.filter((child) => child.clarification && (child.turns ?? 1) === 1 && this.deps.openQuestion(child)).length;
      if (projected?.questionIds?.length) {
        const missed = projected.questionIds.filter((id) => !this.deps.cachedMeta(id) && !this.deps.metaOf(id));
        if (missed.length) this.deps.fetchMissedQuestions(meta.threadId, missed);
      }
      const taskStop = this.deps.taskStop(view);
      const attention = { ...(openQuestions ? { openQuestions } : {}), ...(taskStop ? { taskStop } : {}) };
      if (projected) {
        // The Root sees every Host's children, so its answer wins when it has one. Local evidence only
        // fills a status Root omitted (work created here that has not synced yet) or a view Root
        // called incomplete.
        let taskStatus = projected.taskStatus;
        if (localStatus === "working" || taskStatus === undefined || (projected.childrenPartial && localStatus)) taskStatus = localStatus ?? taskStatus;
        const rootKnows = projected.reportedOrderId === meta.orderId;
        // This Home may hold a report the Root has not received; one the Root knows is in its status already.
        const reportedHere = !rootKnows && reportCovers(meta, children);
        const reported = rootKnows || meta.reportedOrderId === meta.orderId;
        // A predecessor Root sees the children but may not recognize the producer's declaration.
        if (meta.status === "done" && meta.resultPending && !reported && taskStatus === "done") taskStatus = "awaiting_report";
        if (reportedHere && taskStatus !== "working" && taskStatus !== "unknown") taskStatus = "done";
        const pendingChildren = projected.childrenPartial === false && projected.pendingChildren !== undefined ? projected.pendingChildren : localPending ?? projected.pendingChildren;
        const { questionIds: _ids, ...row } = projected;
        return { ...view, ...row, ...(reported && view.resultPending ? { resultPending: undefined } : {}), ...(taskStatus ? { taskStatus } : {}), ...(pendingChildren !== undefined ? { pendingChildren } : {}), ...(localDelegated !== undefined ? { delegatedChildren: localDelegated } : {}), ...(localDelegation ? { delegationTarget: localDelegation } : {}), ...attention };
      }
      if (localStatus) return { ...view, taskStatus: localStatus, ...(localPending !== undefined ? { pendingChildren: localPending } : {}), ...(localDelegated !== undefined ? { delegatedChildren: localDelegated } : {}), ...(localDelegation ? { delegationTarget: localDelegation } : {}), ...attention };
      if (localDelegated !== undefined) return { ...view, delegatedChildren: localDelegated, ...(localDelegation ? { delegationTarget: localDelegation } : {}), ...attention };
      return { ...view, ...attention };
    });
  }

  /** Linked children still in an open state (routing/delivering/working), excluding unanswered clarifications. */
  private pendingChildCount(children: ThreadMeta[]): number {
    return children.filter((child) => (!child.clarification || child.turns > 1) &&
      isOpenStatus(child.status)).length;
  }

  thread(threadId: string, opts: ThreadPageOptions = {}): ThreadDetailRead | undefined {
    const meta = this.deps.metaOf(threadId);
    if (!meta) return undefined;
    // A default page rather than the whole JSONL: the Web UI, SSE replay and `cafe thread` all hit this
    // path, and parsing a long Thread whole blocked the event loop (#31). Callers that truly need
    // everything page backwards from the end.
    const limit = opts.limit === undefined ? DEFAULT_THREAD_PAGE : Math.max(1, opts.limit);
    const { missingCursor, ...page } = this.deps.readEventsPage(meta.file, limit, opts.before, { heartbeats: opts.heartbeats === true });
    // #153: tell a viewer how many legacy heartbeat rows the default page skipped, so a long
    // Thread's hidden history is not silently invisible.
    // #291: the first Order's whole body. The creation is the Thread's first event, so this is one
    // indexed row — it used to decode the whole Thread for every detail view past the first page.
    const openingBody = this.deps.openingOrderBody(meta.file);
    return { meta, ...page, ...(opts.before ? { cursorStatus: missingCursor ? "missing" : "found" } : {}), ...(openingBody !== undefined ? { openingBody } : {}) };
  }
}
