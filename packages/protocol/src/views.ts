import type { AgentRecord, DaemonRecord, ThreadEnvelope, ThreadMeta } from "./index.ts";
import type { RootRefusal } from "./hub-link.ts";

/**
 * #319 v18 §3.B.6: the shapes of the HTTP views the Web consumes. They used to be hand-written in
 * `packages/web/src/api.ts`, mirroring what the Daemon returns with nothing checking the two — a
 * field renamed on one side compiled on both and failed only in a browser. They live here so the
 * Daemon's producers and the Web's consumers share one type.
 *
 * Types only, deliberately: the Web imports no zod (the bundle-size trap recorded in the handoff).
 */

/** `/api/snapshot` (and every list payload built from it). */
export interface SnapshotView {
  host: string;
  displayName?: string;
  aliases?: string[];
  isRoot: boolean;
  rootOnline: boolean;
  /** This non-Root has a configured, enrolled or previously connected Root. Absent on older builds. */
  rootExpected?: boolean;
  /** #428: the hub answered this machine and refused it (see `hubLink`); absent when not refused. */
  rootRefusal?: RootRefusal;
  router: string;
  registryVersion: number;
  agents: AgentRecord[];
  daemons: DaemonRecord[];
  threads: ThreadMeta[];
  /** The daemon's in-memory web UI is older than the build on disk; restart it. */
  webStale?: boolean;
  /** #266: the entry script of the web build this daemon serves (`/index-<hash>.js`). */
  webEntry?: string;
}

/**
 * #397: `/api/inbox` — the caller's (owner credential's) view: the questions they can answer now,
 * then the Threads they started, newest first. `nextCursor` continues `threads`; `partial` means the
 * walk stopped at its bound before filling the page (continue with `nextCursor`).
 */
export interface InboxView {
  questions: Array<{ parent: ThreadMeta; question: ThreadMeta }>;
  /** More answerable questions than the response carries. */
  questionsOmitted?: number;
  threads: ThreadMeta[];
  hasMore: boolean;
  nextCursor?: string;
  partial?: true;
}

/** `/api/threads/:id` (and the SSE page it mirrors). */
export interface ThreadDetailView {
  meta: ThreadMeta;
  events: ThreadEnvelope[];
  /** There are older events before the returned page. */
  hasMore?: boolean;
  /** Legacy `order.heartbeat` rows the default page skipped (#153). */
  hiddenHeartbeats?: number;
  /** #291: the first Order's whole body, even when the returned page starts later. */
  openingBody?: string;
  /** #319 v18 §3.B.4: the client dropped newer events to keep the buffer bounded. */
  truncated?: boolean;
  /** Spec 2026-12-19 one person §4.3: what the caller's owner credential may do here (sent with a key only). */
  viewer?: ViewerFacts;
}

/** What one viewer may do on a conversation, by the predicates the actions authorize with. */
export interface ViewerFacts {
  /** May cancel the conversation's current Order. */
  cancel: boolean;
  /** May put another request in the place of the current Order. The Web offers it while `isQueued(meta)` (#552). */
  replace: boolean;
  /** May stop the whole task (its root began on this Host and is this viewer's). */
  stop: boolean;
  /** The task began on this other Host, so it is stopped there. */
  stopHost?: string;
}

/** Lifecycle of a requested background member. `online` means registered, not necessarily idle. */
export type WorkerStartup =
  | { phase: "starting" | "needs_attention" }
  | { phase: "retrying"; retryAt: number }
  | { phase: "online"; address: string };

/** `/api/baristas`; phase and instance identify new daemons without changing the legacy fields. */
export interface SupervisedWorker {
  dir: string;
  cwd?: string;
  member?: string;
  rosterDir?: string;
  joinedThread?: string;
  agent: string;
  access?: "workspace-write";
  slot: number;
  pid?: number;
  restarts: number;
  startedAt?: number;
  running: boolean;
  state?: "running" | "waiting" | "failed";
  instanceId?: string;
  startup?: WorkerStartup;
  warning?: string;
  lastError?: string;
  /** Why it gave up, when known: `not_found` or `unsupported_runtime`. */
  failureCode?: string;
  log: string;
  logRotated?: boolean;
  dialogCancellations?: { at: number; count: number };
}

/** `/api/channels`. */
export interface ChannelInfoView {
  name: string;
  threads: number;
  lastActivityAt?: number;
  /** Terminal Threads by outcome, so the channel list can show a failure rate (#190). */
  failedThreads?: number;
  doneThreads?: number;
  teams: { team: string; host: string }[];
  /** More than one team uses this channel; a message without a target is ambiguous (v4-13). */
  conflict?: boolean;
  /** #119: hidden from lists (only in `?all=1`); content activity or a team lists it again. */
  hidden?: boolean;
  hiddenAt?: number;
}

/** `/api/teams`. */
/** WebSocket roster facts. Presence still comes from the registry, and usage from `/api/teams`. */
export type TeamNavigationView = Pick<TeamView, "host" | "team" | "channel" | "revision"> & {
  roster: Array<Pick<TeamView["roster"][number], "name" | "mode" | "duty" | "run">>;
};

export interface TeamView {
  team: string;
  host: string;
  channel: string;
  hostOnline?: boolean;
  online: number;
  total: number;
  openThreads: number;
  /** Terminal Threads by outcome for this team channel (#190). */
  failedThreads?: number;
  doneThreads?: number;
  lastActivityAt?: number;
  partial?: boolean;
  /** v4-13: the roster came from `.cafe`; its revision moves on every real change. */
  authoritative?: boolean;
  revision?: number;
  /** v4-31: on the team's own Host, how its .cafe file differs from the running team. */
  rosterFile?: Omit<import("./index.ts").RosterDrift, "error">;
  roster: {
    name: string;
    duty?: string;
    mode: string;
    run?: import("./index.ts").MemberRunState;
    dir: string;
    observer?: boolean;
    address?: string;
    status?: string;
    currentThread?: string;
    /** v4-25: the member is waiting at a dialog in its terminal. */
    waitingFor?: import("./index.ts").WaitingFor;
  }[];
}

/** A search hit as `/api/search` returns it. */
export interface SearchHit {
  orderId: string;
  who: string;
  text: string;
  at: number;
}

/** A program that outlived the background agent that started it (#553), from `/api/leftovers`. */
export interface LeftoverProcess {
  pid: number;
  /** The program and its first argument, file names only: a command line can hold a secret. */
  command: string;
  startedAt: number;
  /** The team's roster directory, or the directory of an agent started by itself; absent when unknown. */
  dir?: string;
  member?: string;
}
