import { isLoopbackAddr } from "./urls.ts";
import * as nodeTls from "node:tls";
import { daemonWsUrl } from "./urls.ts";
import {
  DEFAULT_PORT,
  type TaskGrant,
  type TaskStopView,
  HEARTBEAT_INTERVAL_MS,
  Methods,
  PROTOCOL_VERSION,
  ReportReceipt, type ReportBasis,
  type AgentIdentity,
  type AgentRecord,
  type AgentStatus,
  type WaitingFor,
  type Attachment,
  type CancelResult,
  type ChannelDigest,
  type CreateOrderParams,
  type Order,
  type RoutingDecision,
  type TeamContext,
  type TeamRosterUpdate,
  type ThreadEnvelope,
  type ChildFact,
  isOrchestratorDuty,
  renderTeamPlaybook,
} from "./index.ts";
import { Peer, RpcCodes, RpcError } from "./peer.ts";

const assignmentRetryCodes: ReadonlySet<string> = new Set([RpcCodes.assignmentPending, RpcCodes.timeout, RpcCodes.closed]);
/** `begin()`: the daemon gave no verdict on the Order (yet). */
const undecidedCodes: ReadonlySet<string> = new Set([...assignmentRetryCodes, "not_registered", "not_ready"]);

export interface OrderResultReply {
  agentId: string;
  address?: string;
  eventId?: string;
  text: string;
  at: number;
  source?: string;
}

export interface AgentResumeState {
  agentId: string;
  proof: string;
  scope: string;
}

export interface AgentAssignment {
  assignmentId: string;
  order: Order;
  attachmentPaths?: Record<string, string>;
}

export interface AgentResumeStore {
  daemonScope?: string;
  load(): AgentResumeState | undefined;
  save(state: AgentResumeState): void;
  queue?: {
    put(assignment: AgentAssignment): void;
    list(): AgentAssignment[];
    claim(assignmentId: string): boolean;
    isClaimed(assignmentId: string): boolean;
    /** #552: not started after all: redeliver it after a restart, and say it was put off. */
    hold(assignmentId: string): void;
    isHeld(assignmentId: string): boolean;
    forgetOrder(orderId: string, threadId: string): void;
  };
  /** Round 192: the session's place in its conversations, for the process after this one. */
  work?: { load(): unknown; save(work: unknown): void };
}

/** The refusal of a local daemon names its protocol (cross-version contract, item 9). */
const newerProtocol = (err: unknown): boolean => {
  const theirs = ((err as RpcError).issues as { protocolVersion?: unknown } | undefined)?.protocolVersion;
  return typeof theirs === "number" && theirs > PROTOCOL_VERSION;
};

export interface ClientOptions {
  /** `host:port` of the Daemon; defaults to the local one. */
  daemon?: string;
  token?: string;
  /** Local storage for an explicitly managed Agent identity. */
  resumeStore?: AgentResumeStore;
  /**
   * For a holder that can load new code (a process that re-executes itself, an extension that reloads).
   * When the daemon on this machine refuses this client because it speaks a newer protocol, the newer
   * code is on this machine: redialling with the old code cannot work, so `replace` is called instead
   * and this client stops. While `canReplace` is false it redials as for any other refusal.
   */
  outdated?: { canReplace(): boolean; replace(): void };
  /** Reconnect automatically and re-register (long-lived agents). */
  reconnect?: boolean;
  /** cafe release of this client, for the daemon's mismatch message. */
  cafeVersion?: string;
  /** Longest wait between reconnect attempts. Default: 5 s for a Daemon on this machine, 30 s otherwise. */
  reconnectMaxMs?: number;
  log?: (msg: string) => void;
  /**
   * TLS transport (v4-6). When set, the socket uses `wss://` and the Root CA is added to the trust
   * store — via the per-client `WebSocket` options under Node's `ws`-compatible API, or by extending
   * the process-wide default CA list (Node ≥ 22.19), never by disabling verification.
   */
  tls?: { ca?: string; caFingerprint?: string; servername?: string };
}

function newProof(): string {
  return Array.from(globalThis.crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** A local Daemon restarts in seconds (launchd, `cafe daemon start`); do not leave its Agents waiting 30 s. */
export function defaultReconnectMaxMs(daemon: string): number {
  return isLoopbackAddr(daemon) ? 5_000 : 30_000;
}

export interface OrderHandle {
  order: Order;
  /** Attachments downloaded to this Host, with the absolute path when available. */
  attachments?: Array<Attachment & { path?: string }>;
  ack(): Promise<void>;
  /**
   * #257: the Order was actually handed to the runtime (injected / run), so a reconnect must not
   * redeliver it. `ack()` is a delivery receipt, not a claim: an Order that was acked but never
   * dispatched stays recoverable. Optional so a client without a durable queue ignores it.
   */
  markDispatched?(): void;
  heartbeat(note?: string): Promise<void>;
  /**
   * Round 194: record that work on this Order begins now. Call it before the runtime gets the Order.
   * `false`: the Order ended meanwhile (or is not this Agent's any more), so drop it. It throws when the
   * daemon did not answer: keep the Order and ask again. Asking twice is safe.
   */
  begin(): Promise<boolean>;
  /** #552: put this Order back in the member's own queue, saying what it waits behind; `begin` again when its turn comes. */
  hold(text: string): Promise<void>;
  /** #552: an earlier process of this Agent put it off. */
  held?: true;
  reply(text: string, final?: boolean, attachments?: Attachment[]): Promise<void>;
  /**
   * `unavailable`: declined for an operational reason (timeout, shutdown, crash), not because the topic is not ours.
   * `started` (v4-30, with `unavailable` only): whether the work began. Set it only when the decliner knows.
   */
  decline(reason: string, opts?: { unavailable?: boolean; started?: boolean }): Promise<void>;
}

type Listener<T> = (x: T) => void;

/**
 * Agent-side connection to a Daemon. Registers an identity, receives Orders,
 * and can create Orders as a Customer. Uses the global WebSocket (Node ≥ 22, browsers).
 */
function isRegistrationTransition(code?: string): boolean {
  return code === "team_starting" || code === "team_handover";
}

export class CafeClient {
  private opts: Required<Pick<ClientOptions, "daemon" | "reconnect">> & ClientOptions;
  private peer?: Peer;
  private ws?: WebSocket;
  private identity?: AgentIdentity;
  private resumeProof = newProof();
  /** A refused resume was dropped once in this connection episode (reset on a successful register). */
  private droppedResume = false;
  /** Consecutive registrations in which the daemon did not restore the saved ID. */
  private restoreMisses = 0;
  private firstMissAt?: number;
  private resumeState?: AgentResumeState;
  private resumeScope?: string;
  private registeredBefore = false;
  /** Rows the previous process was on, until the daemon has recorded that they ended. */
  private readonly interrupted = new Set<string>();
  private readonly interruptedListeners = new Set<Listener<Order>>();
  private closedByUser = false;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private connectGeneration = 0;
  private retry = 0;
  private connecting = false;
  private readonly clarificationDeliveries = new Map<string, boolean>();
  private readonly dispatchedAssignments = new Map<string, string>();
  private readonly acceptingAssignments = new Map<string, Peer>();
  private orderListeners = new Set<Listener<OrderHandle>>();
  private cancelListeners = new Set<Listener<{ orderId: string; threadId: string; by: string }>>();
  private expiryListeners = new Set<Listener<{ orderId: string; threadId: string }>>();
  /** #410: the daemon stopped the task these grants belong to. */
  private taskStoppedListeners = new Set<Listener<{ grantIds: string[]; threadId?: string; orderId?: string }>>();
  /** #410: this session's unsettled grants, re-announced after every (re)registration. */
  private grantSource?: () => TaskGrant[];
  private eventListeners = new Set<Listener<ThreadEnvelope>>();
  private digestListeners = new Set<Listener<ChannelDigest>>();
  /** Digest ids already dispatched on this connection (reconnect/replay protection). */
  private seenDigests = new Set<string | number>();
  /** `(publisher, channel, since)` already dispatched; catches a replayed window with a new id. */
  private seenSince = new Set<string>();
  /** Process-local revision guard; registration is the reconnect catch-up. */
  private teamRosterRevision?: number;
  /** The playbook/roster from `agent/register` (v4-13); absent for a member of no team. */
  private _teamContext?: TeamContext;
  /** Identity of the last playbook card sent; a re-register with the same one is silent. */
  private teamContextKey?: string;
  private teamContextListeners = new Set<Listener<TeamContext>>();
  private rosterListeners = new Set<Listener<TeamRosterUpdate>>();
  private warnings: string[] = [];
  private warningListeners = new Set<Listener<string>>();
  /** Recent events, so a listener attached after a fast thread closed can still read it. */
  private recent: ThreadEnvelope[] = [];
  private connectListeners = new Set<Listener<AgentRecord | undefined>>();
  record?: AgentRecord;

  constructor(opts: ClientOptions = {}) {
    this.opts = { daemon: `127.0.0.1:${DEFAULT_PORT}`, reconnect: false, ...opts };
  }

  get connected(): boolean {
    return !!this.peer && !this.peer.isClosed;
  }

  /** A warning raised on this connection; not an error. */
  onWarning(fn: Listener<string>): () => void {
    this.warningListeners.add(fn);
    return () => this.warningListeners.delete(fn);
  }

  /** Take the warnings raised so far (a tool result prepends them once). */
  drainWarnings(): string[] {
    return this.warnings.splice(0);
  }

  private warn(text: string): void {
    this.warnings.push(text);
    for (const fn of this.warningListeners) fn(text);
  }

  /**
   * #410: this session asks before every start and wake (`orderStart`) and keeps its unsettled
   * grants; `source` is read after each (re)registration so the daemon learns them again.
   */
  manageTaskGrants(source: () => TaskGrant[]): void {
    this.grantSource = source;
  }

  /** #410: the daemon stopped a task; abort runs holding these grants and start nothing more of it. */
  onTaskStopped(fn: Listener<{ grantIds: string[]; threadId?: string; orderId?: string }>): () => void {
    this.taskStoppedListeners.add(fn);
    return () => this.taskStoppedListeners.delete(fn);
  }

  /** The issuer ended an execution at its fixed deadline. Not a whole-task stop or a wake. */
  onExecutionExpired(fn: Listener<{ orderId: string; threadId: string }>): () => void {
    this.expiryListeners.add(fn);
    return () => this.expiryListeners.delete(fn);
  }

  /** #410: ask before a start or wake. Throws when the daemon cannot answer (do not start then). */
  async orderStart(grant: TaskGrant): Promise<{ granted: boolean; reason?: string }> {
    if (!this.peer) throw new Error("not connected to cafe daemon");
    return this.peer.request(Methods.orderStart, grant, 10_000);
  }

  /** #410: these grants' runs settled, or never started. */
  async orderSettled(grantIds: string[]): Promise<void> {
    if (!this.peer || !grantIds.length) return;
    await this.peer.request(Methods.orderSettled, { grantIds });
  }

  /** #410: stop the whole task an Order belongs to (as its registered creator). */
  async stopTask(threadId: string, orderId: string): Promise<TaskStopView> {
    if (!this.peer) throw new Error("not connected to cafe daemon");
    return this.peer.request(Methods.taskStop, { threadId, orderId });
  }

  /** An Order delivered to this Agent was cancelled by its Customer; stop working on it. */
  onCancel(fn: Listener<{ orderId: string; threadId: string; by: string }>): () => void {
    this.cancelListeners.add(fn);
    return () => this.cancelListeners.delete(fn);
  }

  onOrder(fn: Listener<OrderHandle>): () => void {
    this.orderListeners.add(fn);
    return () => this.orderListeners.delete(fn);
  }

  onThreadEvent(fn: Listener<ThreadEnvelope>): () => void {
    this.eventListeners.add(fn);
    return () => this.eventListeners.delete(fn);
  }

  /** A channel digest for an observer (v4-11). One summarized notification, not an Order. */
  onDigest(fn: Listener<ChannelDigest>): () => void {
    this.digestListeners.add(fn);
    return () => this.digestListeners.delete(fn);
  }

  /** The team playbook/roster delivered with registration (v4-13); undefined for a loose team. */
  get teamContext(): TeamContext | undefined {
    return this._teamContext;
  }

  /** Fires once per registration that carried a team context (and again after a reconnect). */
  onTeamContext(fn: Listener<TeamContext>): () => void {
    this.teamContextListeners.add(fn);
    if (this._teamContext) fn(this._teamContext);
    return () => this.teamContextListeners.delete(fn);
  }

  /** A roster change pushed by the daemon; never an Order and never a turn by itself. */
  onRoster(fn: Listener<TeamRosterUpdate>): () => void {
    this.rosterListeners.add(fn);
    return () => this.rosterListeners.delete(fn);
  }

  /**
   * Apply one roster push (#115/#116). The front door is re-derived from the new roster with the one
   * duty rule, and `self` is re-read from it too: a demoted orchestrator must stop receiving the
   * orchestrator playbook, and an ad-hoc "Orchestrator" (any case) must be recognised.
   */
  private onRosterUpdate(update: TeamRosterUpdate): void {
    if (this.teamRosterRevision !== undefined && update.revision <= this.teamRosterRevision) return;
    this.teamRosterRevision = update.revision;
    if (update.removedTeam) this.setTeamContext(undefined);
    else if (this._teamContext) {
      const orchestrator = update.members.find((member) => isOrchestratorDuty(member.duty))?.name ?? this._teamContext.orchestrator;
      // Take the current duty from the roster, not the revision that started the session.
      const selfEntry = update.members.find((member) => member.name === this._teamContext!.self.name);
      const selfDuty = selfEntry ? selfEntry.duty : this._teamContext.self.duty;
      this.setTeamContext({
        ...this._teamContext,
        revision: update.revision,
        roster: update.members,
        orchestrator,
        self: (({ duty: _old, ...kept }) => ({ ...kept, ...(selfDuty ? { duty: selfDuty } : {}) }))(this._teamContext.self),
        playbook: renderTeamPlaybook({
          team: this._teamContext.team,
          channel: this._teamContext.channel,
          self: selfEntry ?? { name: this._teamContext.self.name, ...(selfDuty ? { duty: selfDuty } : {}), online: true },
          orchestrator,
          roster: update.members,
          ...(this.record?.agent ? { runtime: this.record.agent } : {}),
          // #296: a roster note carries no descriptions; keep the one registration gave.
          ...(this._teamContext.self.description ? { selfDescription: this._teamContext.self.description } : {}),
          ...(this._teamContext.self.rosterDir ? { rosterDir: this._teamContext.self.rosterDir } : {}),
        }),
      });
    }
    for (const fn of this.rosterListeners) fn(update);
  }

  private setTeamContext(ctx: TeamContext | undefined): void {
    // Re-registering with the same playbook must not re-render the whole orientation card. A roster
    // revision alone is a compact `onRoster` note; only a new playbook (or role) earns the full card.
    const key = ctx && JSON.stringify([ctx.team, ctx.channel, ctx.self.name, ctx.self.duty ?? "", ctx.playbook]);
    if (key === this.teamContextKey) {
      this._teamContext = ctx;
      return;
    }
    this.teamContextKey = key;
    this._teamContext = ctx;
    if (ctx) for (const fn of this.teamContextListeners) fn(ctx);
  }

  /** Thread events already seen by this client (newest last), for late subscribers. */
  recentEvents(threadId?: string): ThreadEnvelope[] {
    return (threadId ? this.recent.filter((e) => e.threadId === threadId) : this.recent).slice();
  }

  /** Round 192: an Order the previous process of this supervised Agent started and did not answer; it is declined here. */
  onInterrupted(fn: Listener<Order>): void { this.interruptedListeners.add(fn); }

  onConnect(fn: Listener<AgentRecord | undefined>): () => void {
    this.connectListeners.add(fn);
    return () => this.connectListeners.delete(fn);
  }

  /** #222: when this client process started; stable across reconnects within one process. */
  private readonly processStartedAt = Math.round(Date.now() - process.uptime() * 1000);

  async connect(identity?: AgentIdentity): Promise<AgentRecord | undefined> {
    this.identity = identity;
    if (identity) this.resumeScope = JSON.stringify([this.opts.resumeStore?.daemonScope ?? this.opts.daemon, identity.name, identity.team, identity.teamChannel, identity.member]);
    if (identity && this.opts.resumeStore) {
      const saved = this.opts.resumeStore.load();
      if (saved) {
        // A stale proof (different daemon/dir/mode) must not brick startup: drop it and register as a
        // new identity. This matters for a TUI team member whose working dir moved (#208).
        if (saved.scope !== this.resumeScope || !/^[a-f0-9]{64}$/.test(saved.proof) || !saved.agentId) this.opts.resumeStore.save({ agentId: "", proof: "", scope: "" });
        else { this.resumeState = saved; this.resumeProof = saved.proof; }
      }
    }
    this.clearReconnect();
    this.closedByUser = false;
    const generation = ++this.connectGeneration;
    const deadline = Date.now() + 30_000;
    this.connecting = true;
    try {
      for (;;) {
        if (generation !== this.connectGeneration) throw new Error("cafe client closed or replaced");
        try { return await this.open(); }
        catch (error) {
          if (!(error instanceof RpcError) || !isRegistrationTransition(error.code) || generation !== this.connectGeneration || Date.now() >= deadline) throw error;
          await new Promise((resolve) => setTimeout(resolve, 500));
        }
      }
    } finally {
      if (generation === this.connectGeneration) this.connecting = false;
    }
  }

  /**
   * Open the WebSocket with the right scheme. Plaintext uses the global `WebSocket`; TLS adds the
   * Root CA to Node's default trust store before the handshake (`tls.setDefaultCACertificates`,
   * Node ≥ 22.19). The CA is *added*, never swapped for "accept everything", so a leaf outside it
   * still fails.
   */
  private connectSocket(): WebSocket {
    const url = daemonWsUrl(this.opts.daemon, { tls: !!this.opts.tls });
    if (this.opts.tls?.ca) applyCa(this.opts.tls.ca);
    return new WebSocket(url);
  }

  /** What another client needs to be this same Agent (a `resumeStore` loads it): for code that replaces this one. */
  resumeAs(): AgentResumeState | undefined {
    const agentId = this.record?.agentId ?? this.resumeState?.agentId;
    return agentId && this.resumeScope ? { agentId, proof: this.resumeProof, scope: this.resumeScope } : undefined;
  }

  /** An Order an earlier client of this same Agent received and did not start (`resumeAs`). */
  adoptOrder(order: Order, attachments: OrderHandle["attachments"]): OrderHandle {
    return { ...this.handle(order), ...(attachments ? { attachments } : {}) };
  }

  /** Dial again with the identity of the last `connect`: for a holder whose `outdated.replace` did not work out. */
  redial(): void {
    void this.open().catch((e) => this.opts.log?.(`reconnect failed: ${(e as Error).message}`));
  }

  private open(): Promise<AgentRecord | undefined> {
    if (this.closedByUser) return Promise.reject(new Error("cafe client closed"));
    return new Promise((resolve, reject) => {
      this.seenDigests.clear();
      this.seenSince.clear();
      this._teamContext = undefined;
      this.teamRosterRevision = undefined;
      // #257: a reconnect re-runs acceptQueuedAssignment from the durable queue; the in-process
      // dedupe for the previous connection must not make an already-dispatched assignment look new
      // (or hide a recoverable one). Redelivery of a dispatched row is prevented by queue.isClaimed.
      this.dispatchedAssignments.clear();
      this.acceptingAssignments.clear();
      const ws = this.connectSocket();
      this.ws = ws;
      const peer = new Peer(ws);
      let settled = false;
      let gone = false;
      const generation = this.connectGeneration;
      const current = () => !gone && generation === this.connectGeneration && this.ws === ws;
      let retryOnConnect = false;
      let replaced = false;
      peer.on(Methods.orderCancelled, (x: { orderId: string; threadId: string; by: string }) => {
        this.forgetQueuedOrder(x.orderId, x.threadId);
        for (const fn of this.cancelListeners) fn(x);
      });
      const expired = (pair: { orderId: string; threadId: string }) => {
        if (current()) for (const fn of this.expiryListeners) fn(pair);
      };
      peer.on(Methods.orderExpired, expired);
      peer.on(Methods.taskStopped, (x: { grantIds?: string[]; threadId?: string; orderId?: string }) => {
        const grantIds = Array.isArray(x?.grantIds) ? x.grantIds : [];
        for (const fn of this.taskStoppedListeners) fn({ ...x, grantIds });
      });
      peer.on(Methods.orderDeliver, ({ order, attachmentPaths, assignmentId }: { order: Order; attachmentPaths?: Record<string, string>; assignmentId?: string }) => {
        const queue = this.opts.resumeStore?.queue;
        // Round 102 (#319): an Order can arrive in the same socket read as the registration answer, before
        // `record` is set. A client with a queue asked for durable assignments, and the daemon only sends
        // to a registered Agent, so until the answer says otherwise the delivery is durable.
        if (queue && assignmentId && (this.record ? this.record.durableAssignments === true : true)) {
          const item = { order, attachmentPaths, assignmentId };
          queue.put(item);
          return this.acceptQueuedAssignment(peer, item);
        }
        const h = this.handle(order, attachmentPaths, assignmentId);
        if (order.clarificationRecipient) {
          const prior = this.clarificationDeliveries.get(order.orderId);
          if (prior !== undefined) {
            if (prior) void h.ack().catch(() => {});
            return;
          }
          this.clarificationDeliveries.set(order.orderId, false);
          if (this.clarificationDeliveries.size > 512) this.clarificationDeliveries.delete(this.clarificationDeliveries.keys().next().value!);
        }
        for (const fn of this.orderListeners) fn(h);
      });
      peer.on(Methods.threadEvent, (env: ThreadEnvelope) => {
        if (env.event.type === "order.closed") this.forgetQueuedOrder(env.orderId, env.threadId);
        this.recent.push(env);
        if (this.recent.length > 500) this.recent.splice(0, this.recent.length - 500);
        for (const fn of this.eventListeners) fn(env);
      });
      peer.on(Methods.channelDigest, ({ digest }: { digest: ChannelDigest }) => {
        // A reconnect may replay a digest. The id is a publisher-local sequence (`host:seq` since
        // v4-13), so the sets are cleared on every open. `(publisher, channel, since)` also
        // catches the same window re-sent under a new id.
        const publisher = String(digest.digestId).split(":")[0] ?? "";
        // v4-25: a waiting-only digest keeps the Thread cursor, so the waiting set is part of the key.
        const waitingKey = digest.waiting ? `|${digest.waiting.map((w) => `${w.agentId}:${w.since}`).join(",")}` : "";
        const dialogKey = digest.headlessDialogCancellations?.length
          ? `|headless:${JSON.stringify(digest.headlessDialogCancellations.map((w) => [w.launchId, w.count]))}` : "";
        const sinceKey = `${publisher}|${digest.channel}|${digest.since}${waitingKey}${dialogKey}`;
        if (this.seenDigests.has(digest.digestId) || this.seenSince.has(sinceKey)) return;
        this.seenDigests.add(digest.digestId);
        this.seenSince.add(sinceKey);
        if (this.seenDigests.size > 1000) {
          const oldest = this.seenDigests.values().next().value;
          if (oldest !== undefined) this.seenDigests.delete(oldest);
        }
        if (this.seenSince.size > 1000) {
          const oldest = this.seenSince.values().next().value;
          if (oldest !== undefined) this.seenSince.delete(oldest);
        }
        for (const fn of this.digestListeners) fn(digest);
      });
      peer.on(Methods.teamRoster, ({ update }: { update: TeamRosterUpdate }) => this.onRosterUpdate(update));
      // #276 (v4-18): the Daemon closes a socket that stops answering pings, but a client whose own
      // side is half-open (a laptop that slept through the close) never hears it: the global
      // WebSocket cannot see pings, and an idle client never writes. After a quiet spell it asks the
      // Daemon anything — every Daemon answers — and treats
      // silence as a dead link, which runs the ordinary reconnect.
      let lastInbound = Date.now();
      ws.addEventListener("message", (e) => {
        if (!current()) return;
        lastInbound = Date.now();
        void peer.receive(String(e.data));
      });
      const quietMs = (typeof process !== "undefined" && Number(process.env?.CAFE_CLIENT_KEEPALIVE_MS)) || 45_000;
      let probing = false;
      const keepalive = this.opts.reconnect ? setInterval(() => {
        if (probing || !current() || ws.readyState !== 1 || Date.now() - lastInbound < quietMs) return;
        probing = true;
        peer.request(Methods.ping, {}, Math.max(1000, Math.min(10_000, quietMs))).then(
          () => { lastInbound = Date.now(); },
          (err: RpcError) => {
            if (err?.code !== RpcCodes.timeout) { lastInbound = Date.now(); return; }
            this.opts.log?.("cafe daemon stopped answering; reconnecting");
            try { ws.close(); } catch { /* already closing */ }
            onGone();
          },
        ).finally(() => { probing = false; });
      }, Math.max(250, Math.min(quietMs, 15_000))) : undefined;
      (keepalive as { unref?: () => void } | undefined)?.unref?.();
      ws.addEventListener("open", async () => {
        try {
          if (!current()) throw new Error("cafe connection closed");
          await peer.request(Methods.initialize, {
            protocolVersion: PROTOCOL_VERSION,
            kind: "agent",
            token: this.opts.token,
            cafeVersion: this.opts.cafeVersion,
            ...(this.opts.outdated?.canReplace() ? { replacesItself: true } : {}),
          });
          if (!current()) throw new Error("cafe connection closed");
          this.peer = peer;
          // Keep the same agentId across reconnects so in-flight Orders stay attributable.
          const identity = this.identity ? { ...this.identity, resumeAgentId: this.record?.agentId ?? this.resumeState?.agentId ?? this.identity.resumeAgentId } : undefined;
          if (identity) {
            const registered = await peer.request<AgentRecord & { teamContext?: TeamContext; resumeRefused?: "not_issued_here" }>(Methods.agentRegister, {
              ...identity, resumeProof: this.resumeProof,
              ...(process.env.CAFE_HEADLESS === "1" ? { supervisedSession: true } : {}),
              // #222: `registeredAt` moves on every reconnect, so it cannot answer "is this process
              // older than the extension file?". Report the process start once, from the client itself,
              // so every client (pi, omp, serve, bridges, MCP) is covered without touching call sites.
              // An explicit value from the caller wins (a bridge that knows its own start time).
              processStartedAt: identity.processStartedAt ?? this.processStartedAt,
              ...(this.opts.resumeStore?.queue ? { durableAssignments: true } : {}),
            });
            if (!current()) throw new Error("cafe connection closed");
            if (this.resumeScope && this.opts.resumeStore) {
              if (this.resumeState && registered.agentId !== this.resumeState.agentId) {
                // Round 101 (#319): an ID this daemon never issued (another Host's, or a home that was
                // reset) can never be restored here; adopt the new one now. Any other miss may be a stale
                // connection still holding the ID, so it is retried as before.
                if (registered.resumeRefused === "not_issued_here") this.opts.log?.("the saved Agent ID belongs to another Host or an earlier cafe home; registered as a new Agent");
                else throw new RpcError("bad_identity", "daemon did not restore the saved Agent ID");
              }
              this.resumeState = { agentId: registered.agentId, proof: this.resumeProof, scope: this.resumeScope };
              this.opts.resumeStore.save(this.resumeState);
            }
            this.teamRosterRevision = registered.teamContext?.revision;
            this.record = registered;
            if (registered.durableAssignments) {
              const queue = this.opts.resumeStore?.queue;
              const items = queue?.list() ?? [];
              // Round 192: a row handed to the runtime before this process first registered was the last
              // process's run. A terminal's may still be answered by the person who reopens it.
              if (process.env.CAFE_HEADLESS === "1" && !this.registeredBefore) for (const i of items) if (queue!.isClaimed(i.assignmentId)) this.interrupted.add(i.assignmentId);
              for (const item of items) {
                void this.acceptQueuedAssignment(peer, item).catch((err: unknown) => {
                  this.warn(`could not restore queued Cafe assignment: ${(err as Error).message}`);
                });
              }
            }
            this.registeredBefore = true;
            this.setTeamContext(registered.teamContext);
            // #410: tell the daemon which runs of ours may still be going (it forgets on restart).
            if (this.grantSource) {
              void peer.request<{ stopped?: string[]; expired?: Array<{ threadId: string; orderId: string }> }>(Methods.taskGrants, { grants: this.grantSource() }).then((r) => {
                if (!current()) return;
                if (r?.stopped?.length) for (const fn of this.taskStoppedListeners) fn({ grantIds: r.stopped });
                for (const pair of r?.expired ?? []) expired(pair);
              }).catch((err: unknown) => this.warn(`could not report running Cafe work: ${(err as Error).message}`));
            }
            // #293 (r76): a reconnect (or a daemon restart) registers this process as idle; a session
            // still working must say so again, or the Agent looks free while it holds an Order.
            if ((this.lastStatus && this.lastStatus !== registered.status) || this.lastWaitingFor) {
              void peer.request(Methods.agentStatus, this.statusParams(this.lastStatus ?? registered.status)).catch(() => {});
            }
          }
          // The backoff restarts only once the whole registration succeeded: a refused registration
          // used to reset it at `initialize` and then retry every 500 ms forever.
          this.retry = 0;
          this.droppedResume = false;
          this.restoreMisses = 0;
          this.firstMissAt = undefined;
          for (const fn of this.connectListeners) fn(this.record);
          settled = true;
          resolve(this.record);
        } catch (err) {
          settled = true;
          if (!current()) {
            reject(err);
            return;
          }
          const code = (err as RpcError)?.code;
          retryOnConnect = isRegistrationTransition(code) && this.connecting;
          // Only the daemon's definite refusal of the proof drops the saved ID. "Did not restore" can
          // be a live previous connection the daemon has not dropped yet; keep retrying (with backoff).
          // A daemon that keeps not restoring the ID (it was renamed, or another Host) is definite too.
          // Counted over time, not attempts: a stale socket can take up to a minute to go.
          if (code === "bad_identity" && /did not restore/.test((err as Error).message)) {
            this.restoreMisses++;
            this.firstMissAt ??= Date.now();
          }
          const persistent = this.restoreMisses >= 3 && Date.now() - (this.firstMissAt ?? Date.now()) >= 60_000;
          const definite = code === "bad_identity" && (/proof does not match/.test((err as Error).message) || persistent);
          if (definite && this.identity && !this.droppedResume) {
            // The daemon will refuse this resume every time (another proof owns the Agent ID, or it
            // did not restore it). Retrying the same resume looped forever; register once as a new
            // Agent instead — a new ID takes nothing from anyone, and the person is told.
            this.droppedResume = true;
            this.opts.log?.(`the saved Agent ID was refused (${(err as Error).message}); registering as a new Agent`);
            this.record = undefined;
            this.resumeState = undefined;
            this.resumeProof = newProof();
            this.identity = { ...this.identity, resumeAgentId: undefined };
            this.opts.resumeStore?.save({ agentId: "", proof: "", scope: "" });
          } else if (code === "protocol_mismatch" && newerProtocol(err) && this.opts.outdated?.canReplace()) {
            replaced = true;
            this.opts.outdated.replace();
          } else if (code === "team_handover") {
            this.opts.log?.((err as Error).message);
          } else if (code === "member_already_online" || code === "agent_online") {
            // The old connection of this member is still registered (often half-open after a sleep);
            // the liveness ping reaps it within a minute and the next attempt succeeds.
            this.opts.log?.("waiting for this member's previous connection to close; retrying");
          }
          reject(err);
          ws.close();
        }
      });
      // Node's WebSocket fires only `error` (no `close`) when the connection attempt
      // fails, so a reconnect chain driven by `close` alone stops after one failure.
      const onGone = () => {
        if (gone) return;
        gone = true;
        if (keepalive) clearInterval(keepalive);
        peer.closed();
        if (this.ws !== ws) return;
        this.peer = undefined;
        if (!settled) {
          settled = true;
          reject(new Error(`cannot connect to cafe daemon at ${this.opts.daemon}`));
        }
        if (this.opts.reconnect && !this.closedByUser && !retryOnConnect && !replaced) {
          const delay = Math.min(this.opts.reconnectMaxMs ?? defaultReconnectMaxMs(this.opts.daemon), 500 * 2 ** this.retry++);
          this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = undefined;
            if (generation !== this.connectGeneration || this.ws !== ws) return;
            this.redial();
          }, delay);
        }
      };
      ws.addEventListener("close", onGone);
      ws.addEventListener("error", () => {
        onGone();
        try {
          ws.close();
        } catch {}
      });
    });
  }

  private forgetQueuedOrder(orderId: string, threadId: string): void {
    for (const [assignmentId, queuedOrderId] of this.dispatchedAssignments) {
      if (queuedOrderId === orderId) this.dispatchedAssignments.delete(assignmentId);
    }
    this.opts.resumeStore?.queue?.forgetOrder(orderId, threadId);
  }

  private async acceptQueuedAssignment(peer: Peer, item: AgentAssignment): Promise<void> {
    const queue = this.opts.resumeStore?.queue;
    if (!queue) return;
    const { order, assignmentId, attachmentPaths } = item;
    if (this.acceptingAssignments.get(assignmentId) === peer) return;
    this.acceptingAssignments.set(assignmentId, peer);
    try {
      // Whether an Order without a deadline of its own is still open is the daemon's to say: it may have
      // waited in the queue for hours (#552).
      const deadline = order.deadlineMs === undefined ? Date.now() + 7_200_000 : order.createdAt + order.deadlineMs;
      while (!peer.isClosed && this.peer === peer && Date.now() < deadline) {
        let receipt: { active: boolean };
        try {
          receipt = await peer.request(Methods.orderReceive, { assignmentId, orderId: order.orderId, threadId: order.threadId }, 3000);
        } catch (err) {
          if (!(err instanceof RpcError) || !assignmentRetryCodes.has(err.code)) throw err;
          if (peer.isClosed) return;
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 100);
            if (typeof timer === "object") timer.unref?.();
          });
          continue;
        }
        if (!receipt.active) {
          queue.forgetOrder(order.orderId, order.threadId);
          return;
        }
        if (this.interrupted.has(assignmentId) && !peer.isClosed && this.peer === peer) {
          for (const fn of this.interruptedListeners) fn(order);
          await this.handle(order, undefined, assignmentId).decline("its session ended before it answered; it may already have changed something", { unavailable: true, started: true });
          this.interrupted.delete(assignmentId);
          queue.forgetOrder(order.orderId, order.threadId);
          return;
        }
        if (peer.isClosed || this.peer !== peer || queue.isClaimed(assignmentId) || this.dispatchedAssignments.has(assignmentId)) return;
        this.dispatchedAssignments.set(assignmentId, order.orderId);
        const handle = this.handle(order, attachmentPaths, assignmentId);
        // #257: claim (mark dispatched) only once the Order is handed to the runtime, never on ack.
        // A claimed row blocks redelivery, so claiming before dispatch made "acked but never
        // injected" a dead end. The consumer calls markDispatched at hand-off; until then the row
        // stays acked-only and is recoverable after a restart.
        if (queue) handle.markDispatched = () => { queue.claim(assignmentId); };
        if (queue.isHeld(assignmentId)) handle.held = true;
        for (const listener of this.orderListeners) listener(handle);
        return;
      }
    } finally {
      if (this.acceptingAssignments.get(assignmentId) === peer) this.acceptingAssignments.delete(assignmentId);
    }
  }

  private handle(order: Order, attachmentPaths?: Record<string, string>, assignmentId?: string): OrderHandle {
    const base = { orderId: order.orderId, threadId: order.threadId, ...(assignmentId ? { assignmentId } : {}) };
    return {
      order,
      ...(order.attachments?.length
        ? { attachments: order.attachments.map((a) => ({ ...a, ...(attachmentPaths?.[a.id] ? { path: attachmentPaths[a.id] } : {}) })) }
        : {}),
      ack: async () => {
        if (!order.clarificationRecipient) return this.req(Methods.orderAck, base);
        await this.ackClarification(order, base);
        this.clarificationDeliveries.set(order.orderId, true);
      },
      begin: async () => {
        try {
          await this.req(Methods.orderBegin, base);
          return true;
        } catch (error) {
          // Only these mean "nobody decided". Any other refusal is final: retrying it would block the queue behind it.
          if (!(error instanceof RpcError) || undecidedCodes.has(error.code)) throw error;
          return false;
        }
      },
      heartbeat: (note) => this.req(Methods.orderHeartbeat, { ...base, note }),
      hold: async (text) => {
        await this.req(Methods.orderReply, { ...base, text, final: false, queued: true });
        if (assignmentId) this.opts.resumeStore?.queue?.hold(assignmentId);
      },
      reply: (text, final = true, attachments) => this.req(Methods.orderReply, { ...base, text, final, ...(attachments?.length ? { attachments } : {}) }),
      decline: (reason, opts) => this.req(Methods.orderDecline, { ...base, reason, ...(opts?.unavailable ? { unavailable: true, ...(typeof opts.started === "boolean" ? { started: opts.started } : {}) } : {}) }),
    };
  }

  /** Keep the original handler waiting across a transient disconnect. */
  private async ackClarification(order: Order, params: { orderId: string; threadId: string; assignmentId?: string }): Promise<void> {
    const until = order.createdAt + (order.deadlineMs ?? 300_000);
    for (;;) {
      const peer = this.peer;
      if (peer && this.connected) {
        try {
          await peer.request(Methods.orderAck, params);
          return;
        } catch (err) {
          if (!peer.isClosed && this.peer === peer) throw err;
        }
      }
      const remaining = until - Date.now();
      if (!this.opts.reconnect || this.closedByUser || remaining <= 0) throw new Error("could not confirm receipt of the clarification answer");
      if (this.peer && this.peer !== peer && this.connected) continue;
      await new Promise<void>((resolve, reject) => {
        const off = this.onConnect(() => {
          clearTimeout(timeout);
          off();
          resolve();
        });
        const timeout = setTimeout(() => {
          off();
          reject(new Error("clarification answer acknowledgment timed out"));
        }, remaining);
        // An outstanding network acknowledgment should not keep a closed CLI process alive.
        if (typeof timeout === "object") timeout.unref?.();
      });
    }
  }

  private async req(method: string, params: unknown): Promise<void> {
    if (!this.peer) throw new Error("not connected to cafe daemon");
    await this.peer.request(method, params);
  }

  /**
   * #209: reply to any Order this Agent was delivered, by its own identifiers, not only the one a
   * client currently considers "active". Used for interim progress on a second Order.
   */
  async replyToOrder(threadId: string, orderId: string, text: string, opts: { final?: boolean; attachments?: Attachment[] } = {}): Promise<void> {
    await this.req(Methods.orderReply, { threadId, orderId, text, final: opts.final ?? false, ...(opts.attachments?.length ? { attachments: opts.attachments } : {}) });
  }

  async setStatus(status: AgentStatus): Promise<void> {
    this.lastStatus = status;
    if (this.peer && this.record) await this.peer.request(Methods.agentStatus, this.statusParams(status));
  }
  /**
   * v4-25: the session is (or is no longer) waiting at a dialog. Every later `agent/status` carries
   * it, so a plain `setStatus("busy")` never wipes it; a missing field means "not waiting".
   */
  async setWaitingFor(waitingFor: WaitingFor | undefined): Promise<void> {
    this.lastWaitingFor = waitingFor;
    const status = this.lastStatus ?? "busy";
    if (this.peer && this.record) await this.peer.request(Methods.agentStatus, this.statusParams(status));
  }
  private statusParams(status: AgentStatus): { status: AgentStatus; waitingFor?: WaitingFor } {
    return { status, ...(this.lastWaitingFor ? { waitingFor: this.lastWaitingFor } : {}) };
  }
  /** #293 (r76): the status this process last reported; a re-registration starts at idle, so it is re-sent. */
  private lastStatus: AgentStatus | undefined;
  private lastWaitingFor: WaitingFor | undefined;

  /**
   * External session id stored by this Agent's Daemon for a cafe Thread (bridged Codex / Claude Baristas).
   * Keyed by `kind`, this Agent's directory and the Thread, so any slot of the same Barista can resume it.
   */
  async getSession(threadId: string, kind: string): Promise<string | undefined> {
    if (!this.peer) throw new Error("not connected to cafe daemon");
    const r = await this.peer.request<{ sessionId?: string }>(Methods.agentSessionGet, { threadId, kind });
    return r.sessionId;
  }

  async setSession(threadId: string, kind: string, sessionId: string): Promise<void> {
    await this.req(Methods.agentSessionSet, { threadId, kind, sessionId });
  }

  async agents(): Promise<AgentRecord[]> {
    if (!this.peer) throw new Error("not connected to cafe daemon");
    return this.peer.request(Methods.agentsList, {});
  }

  /** Create an Order as a Customer; Thread events arrive via onThreadEvent. */
  async ask(params: Partial<CreateOrderParams> & { body: string }): Promise<{ orderId: string; threadId: string; parentThreadId?: string; parentOrderId?: string; decision: RoutingDecision }> {
    if (!this.peer) throw new Error("not connected to cafe daemon");
    const res = await this.peer.request<{ orderId: string; threadId: string; parentThreadId?: string; parentOrderId?: string; decision: RoutingDecision }>(Methods.orderCreate, { kind: "order", ...params }, 120_000);
    this.askedOrders.delete(res.threadId);
    this.askedOrders.set(res.threadId, res.orderId);
    if (this.askedOrders.size > 1024) this.askedOrders.delete(this.askedOrders.keys().next().value!);
    return res;
  }

  async reportBasis(pair: { threadId: string; orderId: string }): Promise<ReportBasis | null> {
    if (!this.peer) throw new Error("not connected to cafe daemon");
    return this.peer.request(Methods.orderReportBasis, pair, 2_000);
  }

  async report(params: { threadId: string; orderId: string; text: string; basis?: string }): Promise<ReportReceipt | undefined> {
    if (!this.peer) throw new Error("not connected to cafe daemon");
    const result = await this.peer.request(Methods.orderReport, params);
    // Older same-protocol daemons return {}. Never infer an event or sync status from it.
    if (result && typeof result === "object" && Object.keys(result).length === 0) return undefined;
    const receipt = ReportReceipt.parse(result);
    if (receipt.threadId !== params.threadId || receipt.orderId !== params.orderId) throw new Error("the report receipt names a different Order");
    return receipt;
  }

  /**
   * Round 120 (#304): declare that this accepted Order has no result yet; the Order closes done but
   * its result reads as pending until `report()` delivers it.
   */
  async defer(params: { threadId: string; orderId: string; text: string }): Promise<void> {
    await this.req(Methods.orderDefer, params);
  }

  async resumeOrderResults(threadId: string, orderId: string): Promise<ThreadEnvelope[]> {
    if (!this.peer) throw new Error("not connected to cafe daemon");
    return this.peer.request(Methods.orderResumeResults, { threadId, orderId });
  }

  /** v4-21: the whole result of an Order this Agent asked (replies, result reports, declines). */
  async orderResult(threadId: string, orderId: string): Promise<{
    threadId: string; orderId: string; status: string; taskStatus?: string; finalReplyAt?: number; resultPending?: true;
    /** Linked tasks known to the closing Host at this Order's close, not their current status. */
    linkedOpen?: number;
    replies: OrderResultReply[];
    reports: Array<{ agentId: string; text: string }>;
    declines: Array<{ agentId: string; address?: string; reason: string; unavailable?: boolean; started?: boolean }>;
    /** E4 (#350): linked child outcomes, unresolved first; absent when there are none. */
    children?: ChildFact[];
    childrenPartial?: true;
  }> {
    if (!this.peer) throw new Error("not connected to cafe daemon");
    return this.peer.request(Methods.orderResult, { threadId, orderId });
  }

  /** v4-26 rev.3: a roster observer reads a Thread of its own channels (latest Order by default). */
  async observerRead(threadId: string, orderId?: string): Promise<{
    threadId: string; orderId: string; summary: string; status: string; from: string;
    body: string; bodyLength?: number; attachments: Array<{ name: string; size: number }>;
    replies: OrderResultReply[];
    reports: Array<{ agentId: string; text: string }>;
    declines: Array<{ agentId: string; address?: string; reason: string; unavailable?: boolean; started?: boolean }>;
    children?: ChildFact[];
    childrenPartial?: true;
  }> {
    if (!this.peer) throw new Error("not connected to cafe daemon");
    return this.peer.request("observer/read", { threadId, ...(orderId !== undefined ? { orderId } : {}) });
  }

  private readonly askedOrders = new Map<string, string>();

  async cancel(threadId: string, orderId = this.askedOrders.get(threadId)): Promise<CancelResult> {
    if (!orderId) throw new RpcError("bad_request", "give the exact Order ID to cancel");
    return this.peer!.request(Methods.orderCancelExact, { threadId, orderId });
  }

  private clearReconnect(): void {
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
  }

  close(): void {
    this.closedByUser = true;
    this.connectGeneration++;
    this.connecting = false;
    this.clearReconnect();
    this.ws?.close();
    this.peer?.closed();
    this.peer = undefined;
  }
}

/**
 * The interval `keepAlive()` uses when no explicit one is passed.
 * `CAFE_HEARTBEAT_INTERVAL_MS` is a test hook: the test daemon's lease is the FAST
 * 200 ms × 3, far below production's 30 s × 3, so an unmodified Bridge would lose
 * any Order that takes longer than 600 ms (#6).
 */
export function heartbeatIntervalMs(): number {
  const ms = Number(process.env.CAFE_HEARTBEAT_INTERVAL_MS);
  return Number.isFinite(ms) && ms > 0 ? ms : HEARTBEAT_INTERVAL_MS;
}

/**
 * Add a CA to Node's default trust store so the global `fetch`/`WebSocket` accept the Daemon's leaf
 * (v4-6 §2). Idempotent and additive: the system roots stay trusted, and verification is never
 * turned off. A no-op outside Node (the Web UI never calls this — it stays on plaintext 4777).
 */
const appliedCas = new Set<string>();
function applyCa(caPem: string): void {
  if (appliedCas.has(caPem)) return;
  try {
    // `setDefaultCACertificates` is Node ≥ 22.19 only; Bun (omp) lacks it. Detect rather than assume,
    // so importing this module never throws under an alternate runtime.
    const set = (nodeTls as { setDefaultCACertificates?: (certs: string[]) => void }).setDefaultCACertificates;
    const get = (nodeTls as { getCACertificates?: (kind: string) => string[] }).getCACertificates;
    if (typeof set !== "function" || typeof get !== "function") return;
    // Additive: the system roots stay trusted, and verification is never turned off.
    set([...get("default"), caPem]);
    appliedCas.add(caPem);
  } catch {
    // A runtime without this API keeps the system roots only; the handshake then fails closed
    // rather than silently trusting everything.
  }
}

/** Keep an Order alive while long work runs: sends a heartbeat every interval until stopped. */
export function keepAlive(h: OrderHandle, intervalMs = heartbeatIntervalMs()): () => void {
  const t = setInterval(() => void h.heartbeat().catch(() => {}), intervalMs);
  return () => clearInterval(t);
}
