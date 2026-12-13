import type { AgentRecord, DaemonRecord, ThreadEnvelope, ThreadMeta } from "./index.ts";

/**
 * #319 v18 §3.B.6: the shapes of the HTTP views the Web consumes. They used to be hand-written in
 * `packages/web/src/api.ts`, mirroring what the Daemon returns with nothing checking the two — a
 * field renamed on one side compiled on both and failed only in a browser. They live here so the
 * Daemon's producers and the Web's consumers share one type.
 *
 * Types only, deliberately: the Web imports no zod (the bundle-size trap recorded in the handoff).
 */

/** Bounded failure evidence from the HTTP exact Order result, not a peer event schema. */
export type OrderFailureEvent = Extract<ThreadEnvelope["event"], { type: "order.failed" | "order.declined" }>;
export type OrderFailureEvidence = OrderFailureEvent & Pick<ThreadEnvelope, "eventId" | "at">;
export interface OrderFailurePreview {
  failures?: OrderFailureEvidence[];
  failuresPartial?: true;
}

/** `/api/snapshot` (and every list payload built from it). */
export interface SnapshotView {
  host: string;
  displayName?: string;
  aliases?: string[];
  isRoot: boolean;
  rootOnline: boolean;
  /** This non-Root has a configured, enrolled or previously connected Root. Absent on older builds. */
  rootExpected?: boolean;
  router: string;
  registryVersion: number;
  agents: AgentRecord[];
  daemons: DaemonRecord[];
  threads: ThreadMeta[];
  /** Features the serving Daemon advertises (v4-12); absent = an older build (support unconfirmed). */
  features?: string[];
  /** The daemon's in-memory web UI is older than the build on disk; restart it. */
  webStale?: boolean;
  /** #266: the entry script of the web build this daemon serves (`/index-<hash>.js`). */
  webEntry?: string;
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