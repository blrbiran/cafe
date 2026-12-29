import { useSyncExternalStore } from "react";
import type { AgentRecord, DaemonRecord, RegistryDelta, RoutingDecision, ThreadEnvelope, ThreadMeta } from "@cafe/protocol";
import type { TeamNavigationView } from "@cafe/protocol/views";
import { clarificationProgress, isPersonId, threadAgents } from "@cafe/protocol/thread-facts";
import { PROTOCOL_VERSION } from "@cafe/protocol/version";
import { isOpenStatus } from "@cafe/protocol/status";
import { hubLink, type HubLink, type RootRefusal } from "@cafe/protocol/hub-link";
import { authState } from "./auth.ts";
import { channelOfRoute, parseRoute, withChannel } from "./route.ts";
import { loadedEntryScript, pageIsStale } from "./webBuild.ts";
import { api, bootPair, token, viewerKey, wsUrl, type ChannelInfo, type InboxView, type SearchHit, type Snapshot, type TeamView, type ThreadDetail } from "./api.ts";

/** #266: the build this page started from; the DOM keeps the original script tag. */
const LOADED_ENTRY = loadedEntryScript();

export interface State {
  loaded: boolean;
  connected: boolean;
  /** The channel the Feed is showing (v4-11); `default` unless the URL says otherwise. */
  channel: string;
  error?: string;
  /** #319: the daemon refused `initialize` (usually a version mismatch). Kept apart from the
   *  transient `error` slot so a successful HTTP snapshot cannot erase the upgrade instruction. */
  initializeError?: string;
  host: string;
  displayName?: string;
  isRoot: boolean;
  rootOnline: boolean;
  /** Only an explicit false means local-only. A legacy snapshot without Hub evidence is unknown. */
  rootExpected?: boolean;
  /** #428: the hub refused this machine; render with `hubLinkOf(state)`, never on its own. */
  rootRefusal?: RootRefusal;
  router: string;
  registryVersion: number;
  agents: Record<string, AgentRecord>;
  daemons: DaemonRecord[];
  threads: ThreadMeta[];
  /** Channel index for the Feed chips and Teams page (v4-11). */
  channels: ChannelInfo[];
  /** Teams for the composer's front-door default and the Teams page (v4-13). */
  teams: TeamView[];
  /** Committed roster facts, independent of conversation statistics and live presence. */
  teamNavigation?: TeamNavigationView[];
  teamDirectoryVersion?: string;
  /** The running daemon still serves an older web build than the one on disk. */
  webStale?: boolean;
  /** #266: this open page runs an older web build than the daemon now serves; a reload fixes it. */
  pageStale?: { loaded: string; served: string };
  /** The open Thread detail, kept live while open. */
  detail?: ThreadDetail & {
    loading?: boolean;
    loadingOlder?: boolean;
    loadingLatest?: boolean;
    beforeEventId?: string;
    /** A reconnect has yet to join this window to the new stream. */
    resync?: { after?: string };
  };
  /** Latest update of a linked task while its parent is open, including across channels. */
  linkedActivity?: string;
  /** Per-thread facts about the latest turn that ThreadMeta does not carry. */
  live: Record<string, LiveTurn>;
  /** Newest first, capped: the global "Live" page. */
  events: ThreadEnvelope[];
  /** The newest event id, used to resume Live after a WebSocket reconnect. */
  lastEventId?: string;
  /** #319: the reconnect cursor fell out of the daemon's ring; the Live list has a visible hole. */
  eventsGap?: boolean;
  /** The "Ask" composer on the feed; `to` prefilled by "Ask it". */
  composer?: { to?: string };
  /** Older threads fetched with "Load older" (beyond the snapshot's newest SNAPSHOT_LIMIT). */
  older: Paging;
  /**
   * Round 198 (#569): the older conversations of the Agent whose list is open. `threads` has the newer
   * ones, so its paging starts where that list ends, and paging it moves nothing in that list.
   */
  agentList?: Paging & { agent: string; rows: ThreadMeta[] };
  /**
   * Spec 2026-12-19 one person §4.4: this browser's inbox. `keyless`: this page cannot send its owner
   * key (remote plain HTTP), so it has no inbox here.
   */
  inbox?: InboxState;
  /** Spec 2026-12-19 one person §4.2: this browser (at this address) acts as the person on this Home. */
  ownerLinked?: boolean;
  /** §4.2: a pair code from the address this page was opened with, waiting for the person to confirm. */
  pendingPair?: string;
  /** §4.2: the outcome of the last link/unlink, shown once. */
  pairNotice?: { tone: "ok" | "warn"; text: string };
  /** Feed search; results replace the list while `q` is non-empty. */
  search: { q: string; loading: boolean; results?: SearchResult[]; error?: string };
}

/** `more`: the person loaded later pages; a refresh of the head keeps them. */
export type InboxState = (InboxView & { loadingMore?: boolean; more?: true; keyless?: undefined }) | { keyless: true };

export interface SearchResult {
  meta: ThreadMeta;
  hits: SearchHit[];
}

/** The daemon's snapshot carries this many newest threads (server.ts / daemon.snapshot()). */
const SNAPSHOT_LIMIT = 200;
const OLDER_PAGE = 50;
export const SEARCH_LIMIT = 20;

/** Where a list that is loaded page by page stands: the next page is older than `cursor`. */
export interface Paging { loading: boolean; loaded: boolean; done: boolean; cursor?: Pick<ThreadMeta, "createdAt" | "threadId"> }

export interface LiveTurn {
  orderId: string;
  /** When the latest Order (turn) was created. */
  startedAt: number;
  reason?: string;
  router?: string;
  mode?: string;
  targets?: string[];
  demoted?: string[];
  llmError?: string;
}

let state: State = {
  loaded: false,
  connected: false,
  channel: "default",
  host: "",
  isRoot: false,
  rootOnline: false,
  router: "",
  registryVersion: 0,
  agents: {},
  daemons: [],
  threads: [],
  channels: [],
  teams: [],
  live: {},
  events: [],
  older: { loading: false, loaded: false, done: false },
  search: { q: "", loading: false },
  ...(bootPair ? { pendingPair: bootPair } : {}),
};

const listeners = new Set<() => void>();

function set(patch: Partial<State> | ((s: State) => Partial<State>)): void {
  state = { ...state, ...(typeof patch === "function" ? patch(state) : patch) };
  for (const l of listeners) l();
}

function subscribe(l: () => void): () => void {
  listeners.add(l);
  return () => listeners.delete(l);
}

export function useStore<T>(select: (s: State) => T): T {
  return useSyncExternalStore(subscribe, () => select(state));
}

/** Where this machine stands with its hub: the shared classification the CLI and doctors use too. */
export function hubLinkOf(s: Pick<State, "isRoot" | "rootOnline" | "rootRefusal" | "rootExpected">): HubLink {
  return hubLink(s);
}

export function getState(): State {
  return state;
}

/** Threads written by older daemons lack the newer list fields. */
function norm(m: ThreadMeta): ThreadMeta {
  return { ...m, turns: m.turns ?? 1, replies: m.replies ?? [], declines: m.declines ?? [] };
}

type AgentChanges = Map<string, { version: number; value?: AgentRecord }>;
let snapshotAgents: AgentChanges | undefined;

function applySnapshot(s: Snapshot, newerDaemons: DaemonRecord[] | undefined, newlyExpected: boolean, changes: AgentChanges): void {
  // The refresh can finish after a newer WebSocket frame. Keep that daemon list and its Hub link.
  const liveRoot = newerDaemons?.find((d) => d.isRoot);
  const rootOnline = s.isRoot || (liveRoot?.online ?? s.rootOnline);
  const rootExpected = s.isRoot ? false : newlyExpected || liveRoot || rootOnline ? true
    : typeof s.rootExpected === "boolean" ? s.rootExpected : s.daemons.some((d) => d.isRoot) || undefined;
  const previousById = new Map(state.threads.map((thread) => [thread.threadId, thread]));
  const fresh = s.threads.map((thread) => mergeProjectedMeta(previousById.get(thread.threadId), norm(thread), "projected"));
  // A re-snapshot (reconnect) must not drop older threads the user already loaded.
  const ids = new Set(fresh.map((t) => t.threadId));
  const boundary = fresh.at(-1);
  const kept = state.threads.filter((t) => !ids.has(t.threadId) && (!boundary || t.createdAt < boundary.createdAt ||
    (t.createdAt === boundary.createdAt && t.threadId < boundary.threadId)) && (t.channel ?? "default") === state.channel);
  // Older pages hold as long as this one still meets them; after a long time offline there is a gap.
  const joined = state.older.loaded && (fresh.length < SNAPSHOT_LIMIT || fresh.some((t) => previousById.has(t.threadId)));
  const done = joined ? state.older.done : fresh.length < SNAPSHOT_LIMIT;
  const cursor = joined ? state.older.cursor : boundary;
  const agents = Object.fromEntries(s.agents.map((a) => [a.agentId, a]));
  let registryVersion = s.registryVersion;
  for (const [id, { version, value }] of changes) {
    if (version <= s.registryVersion) continue;
    registryVersion = Math.max(registryVersion, version);
    if (value) agents[id] = value;
    else delete agents[id];
  }
  set({
    loaded: true,
    error: undefined,
    host: s.host,
    displayName: s.displayName,
    isRoot: s.isRoot,
    rootOnline,
    rootExpected,
    rootRefusal: rootOnline ? undefined : s.rootRefusal,
    router: s.router,
    registryVersion,
    agents,
    daemons: newerDaemons ?? s.daemons,
    threads: [...fresh, ...kept],
    older: { ...state.older, loaded: joined, cursor, done },
    // The boundary may have moved, so an Agent's paging starts again there; the rows it has stay.
    agentList: state.agentList && { ...state.agentList, loading: false, loaded: false, cursor, done },
    webStale: s.webStale,
    // #266: checked on every snapshot — a daemon restart always reconnects, and a reconnect refetches.
    pageStale: LOADED_ENTRY && s.webEntry && pageIsStale(LOADED_ENTRY, s.webEntry) ? { loaded: LOADED_ENTRY, served: s.webEntry } : undefined,
  });
}

/** The next older page of the open list: one Agent's when its list is open, else the channel's. */
export async function loadOlder(): Promise<void> {
  const { agentList, channel, older } = state;
  const agent = agentList?.agent;
  const list = agentList ?? older;
  if (list.loading || list.done || (agentList && !agentList.cursor)) return;
  // A generation that only changes with the list: a same-channel reconnect/refresh must not
  // strand `loading` forever (and hide pagination) (v4-11 review).
  const gen = channelGen;
  const current = () => gen === channelGen && (!agent || state.agentList?.agent === agent);
  const atStart = new Set(state.threads);
  const update = (paging: Partial<Paging>, page: ThreadMeta[] = []) => set((s) => {
    const fresh = page.map((t) => mergeProjectedMeta(undefined, t, "projected"));
    if (agent && s.agentList) {
      const byId = new Map(fresh.map((t) => [t.threadId, t]));
      return {
        agentList: { ...s.agentList, ...paging, rows: [...s.agentList.rows.filter((t) => !byId.has(t.threadId)), ...fresh] },
        // The page is newer than a copy that no live update touched while it was on its way.
        ...(byId.size ? { threads: s.threads.map((t) => (atStart.has(t) && byId.get(t.threadId)) || t) } : {}),
      };
    }
    const ids = new Set(s.threads.map((t) => t.threadId));
    return { older: { ...s.older, ...paging }, threads: [...s.threads, ...fresh.filter((t) => !ids.has(t.threadId))] };
  });
  update({ loading: true });
  try {
    const page = (await api.threads(list.cursor, OLDER_PAGE, channel, agent)).map(norm);
    if (current()) update({ loading: false, loaded: true, done: page.length < OLDER_PAGE, cursor: page.at(-1) ?? list.cursor }, page);
  } catch (err) {
    if (!current()) return;
    update({ loading: false });
    set({ error: (err as Error).message });
  }
}

/**
 * Switch the Feed's channel (v4-11). The Thread list is per channel: reset it and re-snapshot rather
 * than merging, so "Load older" and search can never mix scopes.
 */
export function setChannel(channel: string): void {
  if (channel === state.channel) return;
  snapshotSeq++;
  channelGen++;
  searchSeq++;
  set((s) => ({
    channel,
    threads: [],
    older: { loading: false, loaded: false, done: false },
    agentList: undefined,
    search: { q: "", loading: false },
    live: {},
    // Keep `loaded` true: the Feed owns the unsent composer draft, and unmounting it for the
    // re-snapshot threw the draft away (v4-11 review). The list is empty until the new page lands.
  }));
  void refresh();
}

/**
 * What the list shows, from the URL: a channel and, with a filter, one Agent in it. An Agent's first
 * older page loads by itself, but only once the channel's snapshot says where to start.
 */
export function syncList(channel: string, agent?: string): void {
  if (channel !== state.channel) setChannel(channel);
  if (agent === state.agentList?.agent) return;
  const { done, cursor } = state.older;
  set({ agentList: agent ? { agent, rows: [], loading: false, loaded: false, done, cursor } : undefined });
  startAgentList();
}

function startAgentList(): void {
  const list = state.agentList;
  if (list && !list.loaded && list.cursor) void loadOlder();
}

/** The conversations an Agent is part of: the loaded ones of the channel, then its older ones. */
export function agentThreads(agent: string, threads: ThreadMeta[], list: State["agentList"]): ThreadMeta[] {
  const own = threads.filter((t) => threadAgents(t).includes(agent));
  if (list?.agent !== agent) return own;
  const seen = new Set(own.map((t) => t.threadId));
  return [...own, ...list.rows.filter((t) => !seen.has(t.threadId))];
}

/** Whether a linked Thread of this one is in either list. */
const hasChild = (threadId: string) => [...state.threads, ...(state.agentList?.rows ?? [])].some((t) => t.parentThreadId === threadId);

/** The copy this page has of a Thread, whichever list holds it. */
function knownThread(threadId: string): ThreadMeta | undefined {
  const is = (t: ThreadMeta) => t.threadId === threadId;
  return state.threads.find(is) ?? state.agentList?.rows.find(is);
}

/**
 * #119: switch the workspace channel from anywhere and carry it into the URL, so the choice survives
 * a page change, a refresh and a shared link. Every page keeps the channel; only the Feed renders it.
 */
export function chooseChannel(channel: string): void {
  const next = channel === "" ? "default" : channel;
  setChannel(next);
  if (typeof window === "undefined") return;
  const r = parseRoute(window.location.hash);
  window.location.hash = withChannel(r, next);
}

/** #119: the workspace channel encoded in the current URL (feed query, thread query, or prefix). */
export function routeChannel(): string {
  return typeof window === "undefined" ? "default" : channelOfRoute(window.location.hash);
}



let snapshotSeq = 0;

/** Channel generation: only a channel switch changes it (not a reconnect/re-snapshot). */
let channelGen = 0;

let searchSeq = 0;
let searchTimer: ReturnType<typeof setTimeout> | undefined;

/** Update the feed search; queries the daemon after a short pause in typing. */
export function setSearch(q: string): void {
  const seq = ++searchSeq;
  if (searchTimer) clearTimeout(searchTimer);
  if (!q.trim()) {
    set({ search: { q, loading: false } });
    return;
  }
  set((s) => ({ search: { ...s.search, q, loading: true, error: undefined } }));
  const channel = state.channel;
  searchTimer = setTimeout(() => {
    api
      .search(q.trim(), SEARCH_LIMIT, channel)
      .then((rows) => {
        if (seq !== searchSeq || channel !== state.channel) return;
        set({ search: { q, loading: false, results: rows.map((r) => ({ meta: norm(r.meta), hits: r.hits })) } });
      })
      .catch((err) => {
        if (seq !== searchSeq || channel !== state.channel) return;
        set({ search: { q, loading: false, error: (err as Error).message } });
      });
  }, 250);
}

export type MetaSource = "raw" | "projected";

/**
 * Merge one Thread row. A raw event meta never carries the daemon projection, so it preserves the
 * last value; a complete projected response is authoritative and clears it; an incomplete projected
 * response preserves it, or reports `unknown` when there is nothing to preserve.
 */
export function mergeProjectedMeta(previous: ThreadMeta | undefined, raw: ThreadMeta, source: MetaSource): ThreadMeta {
  const sameOrder = previous?.orderId === raw.orderId;
  const projectedPartial = source === "projected" && raw.childrenPartial === true;
  const preserve = sameOrder && (source === "raw" || projectedPartial);
  const taskStatus = raw.taskStatus ?? (preserve ? previous?.taskStatus : undefined) ?? (projectedPartial ? "unknown" : undefined);
  const question = raw.clarification;
  const seenQuestion = previous?.clarification;
  const sameQuestion = question && question.orderId === seenQuestion?.orderId;
  const clarification = sameQuestion && previous && clarificationProgress(previous) === "accepted" && clarificationProgress(raw) !== "accepted"
    // A committed answer for this exact question cannot become unsubmitted on a stale replica.
    ? { ...question, state: "accepted" as const, expiredReason: undefined }
    : preserve && sameQuestion && !question.state && seenQuestion?.state
      ? { ...question, state: seenQuestion.state, expiredReason: seenQuestion.expiredReason }
      : question;
  return norm({
    ...raw,
    ...(clarification ? { clarification } : {}),
    ...(taskStatus !== undefined ? { taskStatus } : {}),
    ...(preserve && raw.pendingChildren === undefined && previous?.pendingChildren !== undefined ? { pendingChildren: previous.pendingChildren } : {}),
    // #397: a raw push carries no derived attention; the next projected read corrects it.
    ...(preserve && source === "raw" && previous?.openQuestions !== undefined ? { openQuestions: previous.openQuestions } : {}),
    // #410: a raw push does not carry the derived stop state; keep the last projected one.
    ...(preserve && source === "raw" && previous?.taskStop !== undefined ? { taskStop: previous.taskStop } : {}),
    // #176: a raw push carries no derived delegation view; keep the projected counts across it.
    ...(preserve && raw.delegatedChildren === undefined && previous?.delegatedChildren !== undefined ? { delegatedChildren: previous.delegatedChildren } : {}),
    ...(preserve && raw.delegationTarget === undefined && previous?.delegationTarget !== undefined ? { delegationTarget: previous.delegationTarget } : {}),
    ...(preserve && raw.childrenPartial === undefined && previous?.childrenPartial !== undefined ? { childrenPartial: previous.childrenPartial } : {}),
  });
}

function upsertThread(raw: ThreadMeta, source: MetaSource): void {
  set((s) => {
    // Live events from other channels must not leak into the visible Feed (v4-11).
    const previous = knownThread(raw.threadId) ?? (s.detail?.meta.threadId === raw.threadId ? s.detail.meta : undefined);
    const meta = mergeProjectedMeta(previous, raw, source);
    const detail = s.detail && s.detail.meta.threadId === meta.threadId ? { ...s.detail, meta } : s.detail;
    if ((meta.channel ?? "default") !== s.channel) return { detail };
    const i = s.threads.findIndex((t) => t.threadId === meta.threadId);
    const threads = i >= 0 ? s.threads.map((t, j) => (j === i ? meta : t)) : [meta, ...s.threads];
    return { threads, detail };
  });
}

function scheduleTaskStatusRefresh(threadId: string): void {
  if (!knownThread(threadId) && state.detail?.meta.threadId !== threadId) return;
  taskStatusRefreshes.add(threadId);
  if (taskStatusRefreshTimer) return;
  taskStatusRefreshTimer = setTimeout(() => {
    taskStatusRefreshTimer = undefined;
    const ids = [...taskStatusRefreshes];
    taskStatusRefreshes.clear();
    void Promise.all(ids.map(async (id) => {
      try {
        // The open conversation's current Order may have changed: re-learn what this viewer may do.
        const open = state.detail?.meta.threadId === id;
        const detail = await api.thread(id, { limit: 1, asViewer: open });
        upsertThread(detail.meta, "projected");
        if (open) set((s) => s.detail?.meta.threadId === id ? { detail: { ...s.detail, ...(detail.viewer ? { viewer: detail.viewer } : {}) } } : {});
      } catch {
        // The last projection remains visible; opening detail reports a partial view if Root is down.
      }
    }));
  }, 80);
}

let taskStatusRefreshTimer: ReturnType<typeof setTimeout> | undefined;
const taskStatusRefreshes = new Set<string>();

/** Fold one event into the per-thread latest-turn facts. */
function foldLive(live: Record<string, LiveTurn>, env: ThreadEnvelope): Record<string, LiveTurn> {
  const ev = env.event;
  const cur = live[env.threadId];
  const routed = (turn: LiveTurn, d: RoutingDecision): LiveTurn =>
    ({ ...turn, reason: d.reason, router: d.router, mode: d.mode, targets: d.targets, demoted: d.demoted, llmError: d.llmError });
  if (ev.type === "order.created") {
    if (cur && cur.startedAt > ev.order.createdAt) return live;
    // v14 L9: a route known at creation arrives with the creation.
    const turn: LiveTurn = { orderId: ev.order.orderId, startedAt: ev.order.createdAt };
    return { ...live, [env.threadId]: ev.decision ? routed(turn, ev.decision) : turn };
  }
  if (ev.type === "order.routed" && cur && cur.orderId === env.orderId) {
    return { ...live, [env.threadId]: routed(cur, ev.decision) };
  }
  return live;
}

function liveFromEvents(events: ThreadEnvelope[], live: Record<string, LiveTurn>): Record<string, LiveTurn> {
  let next = live;
  for (const e of events) next = foldLive(next, e);
  return next;
}

function appendEvent(env: ThreadEnvelope): void {
  pendingEvents.push(env);
  if (flushScheduled) return;
  flushScheduled = true;
  // Coalesce a burst (SSE/backfill often delivers several) into one set() and one array copy (#33).
  queueMicrotask(() => {
    flushScheduled = false;
    const batch = pendingEvents;
    pendingEvents = [];
    if (!batch.length) return;
    appendEvents(batch);
  });
}

let pendingEvents: ThreadEnvelope[] = [];
let flushScheduled = false;

/**
 * #319 v18 §3.B.4: a long conversation used to accumulate every event in memory and rebuild a `Set`
 * of ids on each live batch — O(history) work per event while the thread stayed open. The buffer is
 * capped: when the newest events push it past the limit, the *tail* is dropped (the oldest events, and
 * the ones `loadOlderEvents` walks back through, are kept) and the reader is told it is truncated.
 */
export const DETAIL_EVENT_MAX = 2_000;

function boundedDetail(events: ThreadEnvelope[]): ThreadEnvelope[] {
  return events.length <= DETAIL_EVENT_MAX ? events : events.slice(0, DETAIL_EVENT_MAX);
}

function appendEvents(batch: ThreadEnvelope[], replay?: { after: string; startedAtCursor: string | undefined }): void {
  if (!batch.length) return;
  const uniq = [...new Map(batch.map((e) => [e.eventId, e])).values()];
  // A newest page can race genuinely new frames. Replay is historical and may include rows from
  // before the page's oldest event. It can only extend a window at a proven boundary below.
  const request = newestDetailRead;
  // The journal page omits heartbeats. Keep them in Live for diagnosis, not in the reader's window.
  const forDetail = (event: ThreadEnvelope, threadId: string) => event.threadId === threadId && event.event.type !== "order.heartbeat";
  if (!replay && request?.epoch === detailStreamEpoch) {
    for (const event of uniq) {
      if (!forDetail(event, request.threadId) || request.arrivals.has(event.eventId)) continue;
      if (request.arrivals.size < DETAIL_EVENT_MAX) request.arrivals.set(event.eventId, event);
      else request.truncated = true;
    }
  }
  set((s) => {
    // Use ring/delivery order, never wall-clock: peer clocks and replication can reorder `at`.
    // The cursor advances to the batch tail unless a live frame OUTSIDE this batch arrived after
    // the request began — that one is newer in transport order and must win. A live frame that is
    // inside the batch is already accounted for by the tail.
    const current = s.lastEventId;
    const keepLive = replay && current !== undefined && current !== replay.startedAtCursor
      && !uniq.some((e) => e.eventId === current);
    const lastEventId = keepLive ? current : uniq[uniq.length - 1]!.eventId;
    const seen = new Set(s.events.map((e) => e.eventId));
    const fresh = uniq.filter((e) => !seen.has(e.eventId));
    const live = liveFromEvents(replay ? fresh : uniq, s.live);
    // One bounded descending merge for both paths: a transport-later frame can carry an older
    // `at` (cross-host clocks), and a blind prepend would put it above newer rows — the Live page
    // renders in array order and reads "last update" from the head (#319).
    const events = fresh.length
      ? [...fresh, ...s.events].sort((a, b) => b.at - a.at).slice(0, 300)
      : s.events;
    const detail = s.detail;
    const stream = { live, events, lastEventId };
    if (!detail) return stream;
    const openId = detail.meta.threadId;
    let suffix = uniq;
    let resync = detail.resync;
    if (replay) {
      if (!resync || detail.truncated || (request?.reset && request.threadId === openId)) return stream;
      if (resync.after !== replay.after) {
        const tail = detail.events.at(-1)?.eventId;
        const boundary = uniq.findIndex((event) => event.eventId === tail);
        if (boundary < 0) return stream;
        suffix = uniq.slice(boundary + 1);
      }
      // This fills the lost interval the ring can prove. A newest HTTP page still has to join the
      // resumed live stream, which may already have advanced beyond the end of this replay.
      resync = { after: uniq.at(-1)!.eventId };
    } else if (resync) {
      // A frame on the new connection alone cannot prove that the missing interval was filled.
      return stream;
    }
    const mine = suffix.filter((event) => forDetail(event, openId));
    if (!mine.length && resync === detail.resync) return stream;
    const known = new Set(detail.events.map((event) => event.eventId));
    const add = mine.filter((event) => !known.has(event.eventId));
    if (!add.length && resync === detail.resync) return stream;
    const merged = boundedDetail(add.length ? [...detail.events, ...add] : detail.events);
    const dropped = merged.length < detail.events.length + add.length;
    return { ...stream, detail: { ...detail, resync, events: merged, ...(dropped ? { truncated: true } : {}) } };
  });
}

function applyDelta(d: RegistryDelta): void {
  const changes = snapshotAgents;
  if (changes) {
    for (const r of d.upsert) changes.set(r.agentId, { version: d.version, value: r });
    for (const id of d.remove) changes.set(id, { version: d.version });
  }
  set((s) => {
    const agents = { ...s.agents };
    for (const r of d.upsert) agents[r.agentId] = r;
    for (const id of d.remove) delete agents[id];
    return { agents, registryVersion: Math.max(s.registryVersion, d.version) };
  });
}

function onNotification(method: string, params: any): void {
  switch (method) {
    case "thread/event": {
      const { env, meta } = params as { env: ThreadEnvelope; meta?: ThreadMeta };
      if (meta) upsertThread(meta, "raw");
      if (meta?.parentThreadId && meta.parentThreadId === state.detail?.meta.threadId && env.event.type !== "order.heartbeat") {
        set({ linkedActivity: env.eventId });
      }
      // #294: cancelling the open Conversation expires its pending clarifications (a derived state);
      // re-read the linked list so the answer form does not stay up for a question that is gone.
      if (env.threadId === state.detail?.meta.threadId && env.event.type === "order.closed" && env.event.status === "cancelled") {
        set({ linkedActivity: env.eventId });
      }
      // A follow-up changes the latest Order; re-project so delegated work that is still running
      // comes back instead of waiting for a reconnect (#219/#220).
      if ((env.event.type === "order.created" || env.event.type === "order.replaced") &&
          (hasChild(env.threadId) || state.detail?.meta.threadId === env.threadId)) {
        scheduleTaskStatusRefresh(env.threadId);
      }
      if (meta?.parentThreadId && env.event.type !== "order.heartbeat") scheduleTaskStatusRefresh(meta.parentThreadId); else if (env.event.type === "order.reported" || (env.event.type === "order.closed" && hasChild(env.threadId))) {
        scheduleTaskStatusRefresh(env.threadId);
      }
      // A question appears, is answered or ends on a child Thread; a conversation of a person on this
      // Home starts or ends on a top-level one. Other channels' agent traffic does not re-read it.
      const personal = !!meta && meta.from.host === state.host && isPersonId(meta.from.id);
      if ((meta?.parentThreadId && env.event.type !== "order.heartbeat") || ((env.event.type === "order.created" || env.event.type === "order.closed") && personal)) scheduleInboxRefresh();
      if (state.search.q.trim() && (env.event.type === "order.reported" || (meta?.parentThreadId && env.event.type !== "order.heartbeat"))) setSearch(state.search.q);
      appendEvent(env);
      break;
    }
    case "registry/delta":
      applyDelta(params as RegistryDelta);
      break;
    case "web/team-rosters": {
      const teamNavigation = params as TeamNavigationView[];
      // Membership or roster details changed only when the roster revision changed.
      const teamDirectoryVersion = JSON.stringify(teamNavigation.map((t) => [t.host, t.team, t.channel, t.revision]));
      set({ teamNavigation, teamDirectoryVersion });
      break;
    }
    case "root/refusal":
      set({ rootRefusal: (params as { refusal?: RootRefusal } | undefined)?.refusal });
      break;
    case "root/expected":
      rootExpectedSeq++;
      set({ rootExpected: true });
      break;
    case "daemons/changed": {
      const daemons = params as DaemonRecord[];
      const root = daemons.find((d) => d.isRoot);
      set((s) => ({ daemons, rootOnline: s.isRoot || !!root?.online, rootExpected: s.isRoot ? false : root ? true : s.rootExpected }));
      break;
    }
  }
}

let rootExpectedSeq = 0;
let teamsSeq = 0;
let teamsAppliedSeq = 0;

/** Refresh the one roster view shared by Teams and the navigation rail. */
export async function refreshTeamRosters(): Promise<void> {
  const seq = ++teamsSeq;
  const teams = await api.teams();
  if (seq > teamsAppliedSeq) {
    teamsAppliedSeq = seq;
    set({ teams });
  }
}

async function refresh(): Promise<void> {
  const channel = state.channel;
  const seq = ++snapshotSeq;
  const daemonsAtStart = state.daemons;
  const expectedAtStart = rootExpectedSeq;
  const changes: AgentChanges = new Map();
  snapshotAgents = changes;
  try {
    const [snap, channels] = await Promise.all([
      api.snapshot(channel),
      api.channels().catch(() => [] as ChannelInfo[]),
      refreshTeamRosters().catch(() => {}),
    ]);
    if (seq !== snapshotSeq) return; // a channel switch happened while this request was in flight
    if (snapshotAgents === changes) snapshotAgents = undefined;
    applySnapshot(snap, state.daemons === daemonsAtStart ? undefined : state.daemons, expectedAtStart !== rootExpectedSeq, changes);
    startAgentList();
    set({ channels });
    void refreshInbox();
    void refreshOwnerStatus();
    const open = state.detail?.meta.threadId;
    if (open) await openThread(open);
  } catch (err) {
    if (seq !== snapshotSeq) return;
    set({ error: (err as Error).message });
  } finally {
    if (snapshotAgents === changes) snapshotAgents = undefined;
  }
}

/**
 * After a reconnect the WebSocket only resumes from now; fill the gap from the daemon's ring
 * using the cursor the previous connection last applied. A manual refresh or channel switch
 * does not replay history (#319): only a successful re-initialize does.
 */
async function backfillEvents(sock: WebSocket, after: string): Promise<void> {
  const startedAtCursor = state.lastEventId;
  try {
    const { events, gap } = await api.eventHistory(after);
    if (ws !== sock) return; // this connection died mid-replay; its successor owns the cursor
    if (gap) {
      // Too old for the ring: the snapshot resyncs the thread list, but the Live list keeps a
      // hole. Say so instead of silently presenting a partial stream. The notice stays for this
      // page's lifetime — neither a snapshot nor a later contiguous stretch proves the hole filled.
      set({ eventsGap: true });
    } else {
      // Apply the replay as one batch: the cursor advances to the ring's tail in transport order
      // unless a newer live frame already moved it while the request was in flight.
      appendEvents(events, { after, startedAtCursor });
    }
  } catch {
    // The ring could not be read: the same detectable hole, not a silent partial stream.
    if (ws === sock) set({ eventsGap: true });
  }
}

let ws: WebSocket | undefined;
let retry = 0;
let started = false;
let hadConnection = false;
/** The predecessor cursor of an in-flight reconnect replay; survives another disconnect. */
let replayCursor: string | undefined;

function scheduleConnect(): void {
  const delay = Math.min(10_000, 500 * 2 ** retry++);
  setTimeout(() => { if (ws === undefined) connect(); }, delay);
}

function connect(): void {
  let sock: WebSocket;
  try {
    sock = new WebSocket(wsUrl());
  } catch {
    // A bad URL can throw before a socket exists or any close event fires.
    httpFallback();
    scheduleConnect();
    return;
  }
  ws = sock;
  let nextId = 1;
  sock.addEventListener("open", () => {
    if (ws !== sock) return;
    sock.send(JSON.stringify({ id: nextId++, method: "initialize", params: { protocolVersion: PROTOCOL_VERSION, kind: "ui", token } }));
  });
  sock.addEventListener("message", (e) => {
    if (ws !== sock) return;
    let frame: any;
    try {
      frame = JSON.parse(String(e.data));
    } catch {
      return;
    }
    if ("method" in frame) {
      if (!("id" in frame)) onNotification(frame.method, frame.params);
      return;
    }
    // Response to initialize: we are subscribed; take a fresh snapshot so nothing between load and subscribe is lost.
    if ("error" in frame) {
      if (frame.error?.code === "unauthorized") authState.markRequired();
      // The daemon answers an initialize error WITHOUT closing the socket (e.g. protocol
      // mismatch), so no close-driven fallback would ever fire: bootstrap over HTTP once (#319).
      // The message lives in its own slot (a snapshot must not erase the upgrade instruction),
      // and the refused socket is closed so the normal backoff path keeps retrying.
      set({ initializeError: frame.error?.message ?? "initialize failed" });
      httpFallback();
      try { sock.close(); } catch { /* already closed */ }
      return;
    }
    retry = 0;
    const reconnect = hadConnection;
    hadConnection = true;
    if (reconnect) detailStreamEpoch++;
    const detail = state.detail;
    set({ connected: true, initializeError: undefined,
      ...(reconnect && detail && !detail.resync ? { detail: { ...detail, resync: {} } } : {}) });
    void refresh();
    // Only a RE-connect replays history: the first subscription is covered by the snapshot.
    // The successor takes over the pending cursor, so a replay interrupted by another disconnect
    // resumes from the same predecessor instead of stranding the gap.
    if (reconnect) {
      const after = replayCursor ?? state.lastEventId;
      if (after) {
        replayCursor = after;
        void backfillEvents(sock, after).finally(() => {
          if (ws === sock) replayCursor = undefined;
        });
      }
    }
  });
  sock.addEventListener("close", () => {
    if (ws !== sock) return;
    ws = undefined;
    detailStreamEpoch++;
    const detail = state.detail;
    const after = detail?.loading || detail?.truncated ? undefined : state.lastEventId;
    set({ connected: false, ...(detail && !detail.resync ? { detail: { ...detail, resync: { after } } } : {}) });
    httpFallback();
    scheduleConnect();
  });
}

/** One HTTP bootstrap when the WebSocket path cannot deliver data; never stacks with a live refresh. */
let bootHttpStarted = false;
function httpFallback(): void {
  if (bootHttpStarted || state.loaded || state.connected || snapshotSeq > 0) return;
  bootHttpStarted = true;
  void refresh();
}

/** Start the live store once: subscribe over the WebSocket, then take the snapshot it authorizes. */
export function start(): void {
  if (started) return;
  started = true;
  // #319: the initialize response already triggers a refresh that covers everything up to the
  // subscription; a second full bootstrap here doubled the healthy-start requests. If the socket
  // never establishes (proxy blocks WS, daemon serves HTTP only) or opens but stalls without
  // answering, a bounded timer falls back to one HTTP bootstrap. Arm it before connecting so a
  // synchronous constructor throw cannot leave the page without a fallback.
  const fallback = setTimeout(httpFallback, 1500);
  fallback.unref?.();
  connect();
}

/** Re-fetch the snapshot after a settings write (display names, router). */
let inboxSeq = 0;

/** Spec 2026-12-19 one person §4.4: re-read the first inbox page (questions and newest conversations). */
export async function refreshInbox(): Promise<void> {
  const key = viewerKey();
  if (!key) return set({ inbox: { keyless: true } });
  const seq = ++inboxSeq;
  // An older daemon has no inbox; the page keeps whatever it last showed.
  const view = await api.inbox(key).catch(() => undefined);
  if (seq !== inboxSeq || !view) return;
  set((s) => {
    const cur = s.inbox;
    if (!cur || cur.keyless || !cur.more) return { inbox: view };
    // Later pages stay: the fresh head goes first, the older rows and their cursor are kept.
    const head = new Set(view.threads.map((t) => t.threadId));
    return { inbox: { ...cur, questions: view.questions, ...(view.questionsOmitted ? { questionsOmitted: view.questionsOmitted } : { questionsOmitted: undefined }),
      threads: [...view.threads, ...cur.threads.filter((t) => !head.has(t.threadId))] } };
  });
}

/** §4.2: whether this browser is linked; it changes only by linking or unlinking, so read it at start and after those. */
export async function refreshOwnerStatus(): Promise<void> {
  const key = viewerKey();
  if (!key) return;
  const status = await api.ownerStatus(key).catch(() => undefined);
  if (status) set({ ownerLinked: status.linked });
}

/** After linking or unlinking, what this browser may do changed: re-read the open conversation and its questions. */
function rereadViewer(): void {
  void refreshInbox();
  const open = state.detail?.meta.threadId;
  if (open) {
    void openThread(open);
    set({ linkedActivity: `owner-${Date.now()}` });
  }
}

/**
 * §4.2: link this browser after the person confirmed the prompt a `cafe web` link opened. A code is
 * never redeemed without that click, so a link someone else sent cannot link this browser silently.
 */
export async function confirmPair(accept: boolean): Promise<void> {
  const code = state.pendingPair;
  if (!code) return;
  set({ pendingPair: undefined });
  if (!accept) return;
  try {
    await api.pair(code);
    set({ ownerLinked: true, pairNotice: { tone: "ok", text: "linked" } });
    rereadViewer();
  } catch (err) {
    set({ pairNotice: { tone: "warn", text: (err as Error).message } });
  }
}

/** §4.2: Settings → unlink this browser. */
export async function unlinkBrowser(): Promise<void> {
  try {
    await api.unpair();
    set({ ownerLinked: false, pairNotice: { tone: "ok", text: "unlinked" } });
    rereadViewer();
  } catch (err) {
    set({ pairNotice: { tone: "warn", text: (err as Error).message } });
  }
}

export function dismissPairNotice(): void {
  set({ pairNotice: undefined });
}

/** The next page of this browser's conversations. */
export async function loadMoreInbox(): Promise<void> {
  const current = state.inbox;
  const key = viewerKey();
  if (!key || !current || current.keyless || !current.nextCursor || current.loadingMore) return;
  set({ inbox: { ...current, loadingMore: true } });
  // A refresh of the head does not void this page (refreshInbox keeps loaded pages).
  try {
    const page = await api.inbox(key, current.nextCursor);
    set((s) => {
      const now = s.inbox;
      if (!now || now.keyless) return {};
      const known = new Set(now.threads.map((t) => t.threadId));
      const { nextCursor: _old, partial: _partial, ...rest } = now;
      return { inbox: { ...rest, threads: [...now.threads, ...page.threads.filter((t) => !known.has(t.threadId))], hasMore: page.hasMore, loadingMore: false, more: true,
        ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}), ...(page.partial ? { partial: page.partial } : {}) } };
    });
  } catch {
    set((s) => (s.inbox && !s.inbox.keyless ? { inbox: { ...s.inbox, loadingMore: false } } : {}));
  }
}

let inboxTimer: ReturnType<typeof setTimeout> | undefined;
/** Events that can add, answer or end a question, or start or end a conversation, re-read the inbox once a second at most. */
function scheduleInboxRefresh(): void {
  if (inboxTimer) return;
  inboxTimer = setTimeout(() => {
    inboxTimer = undefined;
    void refreshInbox();
  }, 1000);
}

/** The Threads this viewer's "your answer" wording is true for: its questions and their parents (one Set per inbox). */
export function mineOf(inbox: InboxState | undefined): ReadonlySet<string> {
  if (!inbox || inbox.keyless) return EMPTY;
  let mine = MINE.get(inbox);
  if (!mine) MINE.set(inbox, mine = new Set(inbox.questions.flatMap((q) => [q.question.threadId, q.parent.threadId])));
  return mine;
}
const MINE = new WeakMap<object, ReadonlySet<string>>();
const EMPTY: ReadonlySet<string> = new Set();

export async function refreshStore(): Promise<void> {
  await refresh();
}

let newestDetailRead: { threadId: string; reset: boolean; epoch: number; arrivals: Map<string, ThreadEnvelope>; truncated: boolean } | undefined;
let detailStreamEpoch = 0;
let olderDetailSeq = 0;
const DETAIL_PAGE = 100;

export async function openThread(threadId: string): Promise<void> {
  if (newestDetailRead?.threadId === threadId) return;
  const entering = state.detail?.meta.threadId !== threadId;
  if (entering) {
    olderDetailSeq++;
    const meta = knownThread(threadId);
    set({ detail: meta ? { meta, events: [], loading: true } : undefined });
  }
  await readNewestDetail(threadId, entering ? "enter" : "refresh");
}

/** Reset the window only when its newest events are missing. The caller can then position the viewport. */
export async function jumpToLatest(): Promise<boolean> {
  const detail = state.detail;
  if (!detail || detail.loading || detail.loadingLatest) return false;
  olderDetailSeq++;
  if (!detail.truncated && !detail.resync) {
    if (detail.loadingOlder) set({ detail: { ...detail, loadingOlder: false } });
    return true;
  }
  set({ detail: { ...detail, loadingOlder: false, loadingLatest: true } });
  return readNewestDetail(detail.meta.threadId, "jump");
}

async function readNewestDetail(threadId: string, reason: "enter" | "jump" | "refresh"): Promise<boolean> {
  const read = { threadId, reset: reason !== "refresh", epoch: detailStreamEpoch, arrivals: new Map<string, ThreadEnvelope>(), truncated: false };
  newestDetailRead = read;
  try {
    const page = await api.thread(threadId, { limit: DETAIL_PAGE, asViewer: true });
    if (newestDetailRead !== read) return false;
    // The detail response is the authoritative projection; propagate it to the Feed row too.
    upsertThread(page.meta, "projected");
    set((s) => {
      const current = s.detail;
      const meta = knownThread(threadId) ?? current?.meta ?? norm(page.meta);
      const crossedReconnect = read.epoch !== detailStreamEpoch;
      const resync = crossedReconnect || (current?.resync && !s.connected) ? {} : undefined;
      const pageIds = new Set(page.events.map((e) => e.eventId));
      const arrivals = crossedReconnect ? [] : [...read.arrivals.values()];
      // If this stream also appears in the page, only keep frames beyond its last shared row.
      const suffix = arrivals.slice(arrivals.findLastIndex((event) => pageIds.has(event.eventId)) + 1);
      if (!read.reset && current?.events.length) {
        // While reconnecting, `current.events` contains only the proven window. A new socket
        // frame cannot create an overlap across a gap. A whole-history page also proves a join.
        const firstShared = current.events.findIndex((event) => pageIds.has(event.eventId));
        if (current.truncated || crossedReconnect || (firstShared < 0 && page.hasMore)) {
          return { detail: { ...current, meta, viewer: page.viewer, truncated: true } };
        }
        if (firstShared >= 0) {
          const first = current.events[firstShared]!;
          const pageStart = page.events.findIndex((event) => event.eventId === first.eventId);
          const lastShared = current.events.findLastIndex((event) => pageIds.has(event.eventId));
          const throughPage = [...current.events.slice(0, firstShared), ...page.events.slice(pageStart), ...current.events.slice(lastShared + 1)];
          const known = new Set(throughPage.map((event) => event.eventId));
          const merged = [...throughPage, ...suffix.filter((event) => !known.has(event.eventId))];
          const events = boundedDetail(merged);
          return { detail: { ...current, meta, viewer: page.viewer, events, resync, truncated: read.truncated || events.length < merged.length },
            live: liveFromEvents(page.events, s.live) };
        }
      }
      const merged = [...page.events, ...suffix];
      const events = boundedDetail(merged);
      return {
        detail: { ...page, meta, events, resync, beforeEventId: page.events[0]?.eventId,
          ...(read.truncated || events.length < merged.length ? { truncated: true } : {}) },
        live: liveFromEvents(events, s.live),
      };
    });
    return true;
  } catch (err) {
    if (newestDetailRead !== read) return false;
    const detail = state.detail;
    set({ detail: reason === "enter" || !detail ? undefined : { ...detail, loadingLatest: false }, error: (err as Error).message });
    return false;
  } finally {
    if (newestDetailRead === read) newestDetailRead = undefined;
  }
}

export function closeThread(): void {
  newestDetailRead = undefined;
  olderDetailSeq++;
  set({ detail: undefined });
}

/** Fetch the page before the oldest persisted event returned by the detail API. */
export async function loadOlderEvents(): Promise<void> {
  const detail = state.detail;
  if (!detail || detail.loading || detail.loadingOlder || detail.loadingLatest || !detail.hasMore || !detail.beforeEventId) return;
  const seq = ++olderDetailSeq;
  set({ detail: { ...detail, loadingOlder: true } });
  try {
    const page = await api.thread(detail.meta.threadId, { limit: DETAIL_PAGE, before: detail.beforeEventId });
    const current = state.detail;
    if (seq !== olderDetailSeq || !current) return;
    const known = new Set(current.events.map((e) => e.eventId));
    const merged = [...page.events.filter((e) => !known.has(e.eventId)), ...current.events];
    const events = boundedDetail(merged);
    set({ detail: {
      ...current,
      events,
      hasMore: page.hasMore,
      beforeEventId: page.events[0]?.eventId ?? current.beforeEventId,
      loadingOlder: false,
      ...(events.length < merged.length ? { truncated: true } : {}),
    } });
  } catch (err) {
    const current = state.detail;
    if (seq === olderDetailSeq && current) set({ detail: { ...current, loadingOlder: false }, error: (err as Error).message });
  }
}

/** Address of an agent id, or the id itself if unknown. */
export function addressOf(agents: Record<string, AgentRecord>, id: string): string {
  return agents[id]?.address ?? id.slice(-8);
}

const fetching = new Set<string>();

/** Fill `live` for a thread loaded from the snapshot (no events seen yet). Deduplicated, best effort. */
export function ensureLive(threadId: string): void {
  if (state.live[threadId] || fetching.has(threadId)) return;
  // Newer daemons put the latest turn's timing and routing reason on the thread record itself.
  const meta = knownThread(threadId);
  if (meta?.turnStartedAt !== undefined && meta.reason !== undefined) {
    const turn: LiveTurn = { orderId: meta.orderId, startedAt: meta.turnStartedAt, reason: meta.reason, router: meta.router, mode: meta.mode, targets: meta.targets };
    set((s) => ({ live: { ...s.live, [threadId]: turn } }));
    return;
  }
  fetching.add(threadId);
  api
    .thread(threadId)
    .then((d) => set((s) => ({ live: liveFromEvents(d.events, s.live) })))
    .catch(() => {})
    .finally(() => fetching.delete(threadId));
}

export function openComposer(to?: string): void {
  set({ composer: { to } });
}

export function closeComposer(): void {
  set({ composer: undefined });
}

export function isActive(status: string): boolean {
  return isOpenStatus(status);
}

/** The agent name part of an Address (`billing#1@host` → `billing`). */
export function nameOf(address: string): string {
  return address.replace(/[#@].*$/, "");
}
