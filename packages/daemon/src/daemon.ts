import { projectWorkState, reportedTerminalWait } from "@cafe/protocol/work-state";
import { batchedFrames } from "./net/batched-socket.ts";
import { broadcastDecision, channelFailure, emptyRouterDecision, escalationDecision, frontDoorDecision, withChannelAlternatives } from "./orders/routing.ts";
import { networkInterfaces } from "node:os";
import { EventEmitter } from "node:events";
import { Agent as HttpsAgent } from "node:https";
import { createHash, randomBytes, X509Certificate } from "node:crypto";
import { existsSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { join } from "node:path";
import { ulid } from "ulid";
import WebSocket from "ws";
import { isAssignedOrigin, isRecordedOwner, matchesAcceptedReply, sameCreation } from "./domain/assignment-evidence.ts";
import { StorageConflict } from "./store/errors.ts";
import { projectOrderResult } from "./domain/order-result.ts";
import { clarificationPublication, type OrderFacts } from "./order-facts.ts";
import type { InboxView, SnapshotView, ViewerFacts } from "@cafe/protocol/views";
import { applyThreadState, isContentActivity, newThreadMeta, turnResponders } from "./domain/thread-state.ts";
import {
  finalizeReplay,
  initialOrderState,
  QUEUED_MAX_MS,
  routeDeadlines,
  reduceOrder,
  type OrderContext,
  type OrderEffect,
  type OrderInput,
} from "./domain/order-core.ts";
import { ThreadViews, type TaskParent, type TaskStatusRow, type ThreadDetailRead, type ThreadPageOptions, type ThreadViewClip } from "./services/thread-views.ts";
import { publishedJson } from "./wire.ts";
import { Artifacts, attachmentMetadata, attachmentPullAllowanceMs } from "./artifacts.ts";
import { Mirrors } from "./mirrors.ts";
import { OpsMetrics } from "./ops-metrics.ts";
/** What a drain returns (`cafe daemon drain`, `POST /api/drain`, part of the cross-version contract). */
export interface DrainResult {
  waitedMs: number;
  openThreads: number;
  retryable: string[];
}
import type { Handover } from "./release/handover.ts";
import type { FollowController } from "./release/follow.ts";
import { OPERATOR_KEY_NEXT, OperatorCredentials } from "./api/operator-credentials.ts";
import { HomePerson } from "./home-person.ts";
import { machineChecks, type Check, type DoctorSnapshot, type TlsSnapshot } from "./health.ts";
import { OrderShell, type ShellTracking } from "./orders/shell.ts";
import { watchLiveness, type LivenessWatch } from "./liveness.ts";
import {
  assertDaemonAddress,
  assertRootAddress,
  parseSavedRootAddress,
  ROOT_ADDRESS_REQUIREMENT,
  bareHost,
  hostWithPort,
  joinAddresses,
  joinAddressProblem,
  lanAddress,
  pinnedDialAddress,
  verifiedDialAddress,
} from "./net/addresses.ts";
import { hostFetch, type HostRequestInit } from "./net/host-fetch.ts";
import { discoverRoots } from "./discovery.ts";
import type { TLSSocket } from "node:tls";
import { tlsAddressOf } from "./tls/bootstrap.ts";
import { hostIdFromCertificate, keyFingerprintOf, keyFingerprintOfPublicKey, localAddresses, missingSans, pinnedServerIdentity, sanCovers, sanList, validSanName, verifyHostRenewal } from "./tls/certs.ts";
import { routingStats as computeRoutingStats } from "./routing-stats.ts";
import { readAncestors, readProcessGroup } from "./proc/processStart.ts";
import { canonicalPathOrMissing, readPathGrants, revokeMemberPath, validateMemberPath, type PathGrant } from "./team-paths.ts";
import { rosterDrift } from "./team-drift.ts";
import { observeCancelLinkedWork, observeDeleteDependencies, retainDependencyThreads, StaleOrderWithLinkedWork } from "./order-dependencies.ts";
import { agentsByMember, isTeamMember, liveRosters, recipientNames, resolveDuty, resolveTeamTarget, rosterRecipient, teamFrontDoor, teamScope, type TeamView } from "./teams/resolution.ts";
import { releaseRosterPins, rosterKey as rosterKeyOf } from "./teams/roster-store.ts";
import { RosterBook } from "./services/roster-book.ts";
import { RootAddresses } from "./services/root-addresses.ts";
import { LinkTable } from "./services/link-table.ts";
import { managedAgentResumeStore, memberLaunchHash, rosterSuggestionKey } from "@cafe/protocol/cafe-file";
import {
  ACK_TIMEOUT_MS,
  AgentIdentity,
  BROADCAST_DEADLINE_MS,
  CreateOrderParams,
  DEFAULT_CHANNEL,
  HEARTBEAT_INTERVAL_MS,
  HEARTBEAT_MISSES,
  InitializeParams,
  MAX_ORDER_DEPTH,
  MAX_CLIENT_REQUEST_BYTES, Methods,
  PROTOCOL_VERSION,
  RegistryDelta,
  channelsOf,
  clarificationProgress,
  isPersonId,
  compactHistoryText,
  formatAddress,
  isOrchestratorDuty,
  memberAccess,
  type AccessMember,
  ChannelName,
  parseAddress,
  orderReplyView,
  type AgentRecord,
  AgentStatus,
  WaitingFor,
  isAbortableOrderPrompt,
  type CancelResult,
  type CancelWaiting,
  type Attachment,
  type EventActor,
  HostIdentity,
  type DaemonRecord,
  type Order,
  OrderAssignmentDelivery,
  OrderAssignmentReference,
  RelayRefFrame,
  type RelayRefItem,
  type Party,
  type RoutingDecision,
  type ReportReceipt,
  type RoutingHint,
  ThreadEnvelope,
  type ThreadEventBody,
  eventAssignments,
  eventRoute,
  addressOn,
  recordedAddresses,
  type ThreadMeta,
  TeamRecord,
  type TeamSpec,
  type ChannelDigest,
  type TeamContext,
  type TeamRosterEntry,
  type TeamRosterUpdate,
  TeamLaunchSpec,
  renderTeamPlaybook,
  SUBTHREAD_REPLY_CHARS,
  canonicalJson,
  hasStarted,
  askedInChild,
  declineStartedNote,
  handedOutAfter,
  isOpenStatus,
  TaskGrant,
  TaskRef,
  TaskStopReport,
  type TaskStopView,
} from "@cafe/protocol";
import { hubRefusalNext } from "@cafe/protocol/protocol-advice";
import { agentKey, CUSTOMER_NAME_RULE, hostUsesLabel, isAddressLabel, isCustomerName, isHostId, resolveHostLabel, workChannel } from "@cafe/protocol/names";
import { editHostNames, normalizeHostDisplayName } from "./host-names.ts";
import { rememberedMachines, savedMachines, type SavedMachine } from "./machine-list.ts";
import { ReleaseArtifact, type ReleaseInfo } from "./release-artifact.ts";
import { closeNames, didYouMean } from "@cafe/protocol/suggest";
import { invalidInput, Peer, RpcCodes, RpcError, type OutboundGate } from "@cafe/protocol/peer";
import { classifyRecordFailure, Stopped, type RecordOutcome } from "./record-outcome.ts";
import { CLOSED_HISTORY, ReplicationRefusals } from "./replication-refusals.ts";
import { PENDING_MAX_AGE_MS } from "./store/pending.ts";
import { type CafeConfig, type RouterConfig, type RouterEdit, commitRouterEdit, diffConfig, loadConfig, parseRouterEdit, patchConfig, sameRouterConfig, savedRouterField, saveRootAddress, unknownConfigKeys } from "./config.ts";
import { identityOf, orderKeywords } from "./hints.ts";
import { ObserverDigests, type DigestChildClose } from "./services/observer-digest.ts";
import { Retention } from "./services/retention.ts";
import { RoutingHints } from "./services/routing-hints.ts";
import { Registry } from "./registry.ts";
import { LlmRouter, RulesRouter, piComplete, type CompleteFn, type Router } from "./router.ts";
import { InvariantError, Store, type MissingEventAuthority, type TaskStopRecord } from "./store.ts";
import type { ThreadCursor } from "./store/threads.ts";
import { orderStopKey, recordKey, stopKey, TaskStopControl, taskKey, withdrawalKey } from "./task-stop.ts";
import { ForwardRetry } from "./forward-retry.ts";
import { z } from "zod";
import { EMPTY_HOME, revokedMessage, type EnrollmentRequest, type HostInviteRecord, type NameHolder, type NetworkNames } from "./store/hosts.ts";
import { allowsEventAfterClose, prepareEventDisposition } from "./event-preparation.ts";
import { nextFollowupOutcome } from "./followup-outcome.ts";
import { summarize } from "./summary.ts";
import { assignmentHash, verifyRelayProof } from "./orders/relay-proof.ts";
import { describeFetchError } from "./net-errors.ts";
import { LogSender } from "./links/sender.ts";
import { LogReceiver, RETRY_MS, type ApplyContext, type ClosedHistoryPage } from "./links/receiver.ts";
import { closedOrderFacts, historicalRoute, indexClosedHistory, type ClosedHistoryStatus, type ClosedOrderFacts } from "./closed-history.ts";
import type { HistoryKey } from "./store/log-scan.ts";
import { pushBounded } from "./bounded.ts";

/** #275: names a person uses by default (`cafe ask --as` defaults to `cli`; the Web posts as `web`). */
const PERSON_LABELS = new Set(["cli", "web"]);
const rosterKey = rosterKeyOf;
/** #397: the most questions one inbox response carries (far above any real backlog; the rest are counted). */
const INBOX_QUESTIONS = 50;
const OwnershipKey = AgentIdentity.shape.resumeAgentId.unwrap().regex(/^[0-9a-f]{64}$/);
const ownershipDigest = (key: string): string => createHash("sha256").update(key).digest("hex");
/** Spec 2026-12-19 one person §4.2: a pair code lasts 5 minutes; at most 16 are live. */
const PAIR_CODE_TTL_MS = 5 * 60_000;
const PAIR_CODES_MAX = 16;
const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
/** RFC 4648 base32 without padding: 16 bytes → 26 characters, safe in a URL fragment. */
function base32(bytes: Uint8Array): string {
  let out = "";
  let bits = 0;
  let value = 0;
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
  return out;
}
/** The route of an Order that a person must answer (an escalation back to the human). */
const HUMAN_ROUTE: RoutingDecision = { targets: [], mode: "unicast", reason: "escalate to the person in the original conversation", router: "explicit", candidates: [], needsHuman: true };
/** A shared assignment is a public reference: no body, and the reference schema's exact shape. */
const isPublicReference = (assignment: unknown): boolean =>
  !(typeof assignment === "object" && assignment !== null && "body" in assignment) && OrderAssignmentReference.safeParse(assignment).success;
/** A shared route (v14 L9): no private per-target variants, and only public assignment references. */
const publicRoute = (event: ThreadEventBody): boolean =>
  !eventRoute(event)?.decision.variants && eventAssignments(event).every(isPublicReference);

export interface DaemonOptions {
  /** Fail-stop when a group commit fails (see RunOptions.onFatal). */
  onFatal?: (error: Error) => void;
  /** Runs before an older database is changed (`StoreOptions.beforeUpdate`). */
  beforeDatabaseUpdate?: () => void;
  config: CafeConfig;
  /** Effective role resolved by startup. The config remains the persisted fallback. */
  mode?: CafeConfig["mode"];
  home: string;
  /** cafe release, exchanged in `initialize` (default "dev"). */
  version?: string;
  /** Override the router (tests inject a fake LLM). */
  router?: Router;
  /** Build the LLM router for a configured model (tests inject a fake). */
  routerFactory?: (model: string) => Promise<Router>;
  /** Override the timing constants (tests). */
  timing?: Partial<Timing>;
  /** A managed startup has not yet run the local legacy Order recovery pass. */
  recoveringOrders?: boolean;
  log?: (msg: string) => void;
}

export interface Timing {
  ackTimeoutMs: number;
  heartbeatIntervalMs: number;
  broadcastDeadlineMs: number;
  /**
   * Upper bound for a unicast Order. Heartbeats only prove the Barista is alive, not that it will ever
   * answer; without this a queued Order could hold `cafe ask` open for hours (#60). Much longer than
   * the broadcast deadline because a single Barista may legitimately work for a while.
   */
  unicastDeadlineMs: number;
  /**
   * #181: how long an Order may go without an ack/heartbeat before it fails as `deadline_idle`.
   * Defaults to `unicastDeadlineMs`, so existing configs keep their number as an *idle* window.
   */
  deadlineIdleMs?: number;
  /** #181: the absolute cap from `createdAt`; progress never extends it (`deadline_hard`). */
  deadlineHardMs?: number;
  /** After the first final answer in a multicast/broadcast, skip silent targets after this long (#39). */
  graceMs: number;
  /** Observer channel digest cadence (v4-11). */
  digestIntervalMs: number;
  reconnectMinMs: number;
  reconnectMaxMs: number;
  /** Root: how often to recompute and push routing hints when there are new outcomes. */
  hintsIntervalMs: number;
  /** Direct links (Root offline): give up connecting to another Daemon after this long. */
  linkConnectTimeoutMs: number;
  /** Direct links: close an outgoing link after this long without traffic. */
  linkIdleMs: number;
  /** Daemon↔Daemon sockets: ping this often; two missed pongs close the link (#99, v4-10). */
  linkPingMs: number;
  /** Agent sockets: ping this often; three missed pongs close the socket (#276, v4-18). */
  agentPingMs: number;
  /** After an Order fails `no ack`, the target's socket must answer a ping within this (#276). */
  agentProbeMs: number;
  terminalReconnectMs?: number;
  /** How often to check the TLS leaf while running: expiry (v4-6 §5 B) and addresses it must name (#91). */
  leafCheckIntervalMs: number;
  /** A refused plaintext link counts as "still trying" (a doctor failure) for this long after its last attempt (#93). */
  refusedRecentMs: number;
  /** …and is forgotten this long after its last attempt (#93). */
  refusedForgetMs: number;
  /** v4-20: a copy of another Host's open Order waits on that Host once it has been offline this long. */
  mirrorStaleMs: number;
  /** A child waiting to join a TLS network retries enrolment after this, doubling (v4-6 §10.3). */
  enrolRetryBaseMs: number;
  /** …up to this. */
  enrolRetryMaxMs: number;
}

/** Round 92 (#319 v9 B1): how much of a Thread an outbound view carries; see `Daemon.threadView`. */
export type { ThreadViewClip } from "./services/thread-views.ts";

/** Recompute hints at least this often even without new outcomes, so time decay shows. */

/** Live delivery state of one Order on its origin Daemon. */
interface Tracking extends ShellTracking {
  order: Order;
  creation: OrderAssignmentDelivery["creation"];
  /** Durable, target-specific assignment records, reused for every transport retry. */
  assignments: Map<string, OrderAssignmentDelivery>;
  /**
   * Round 102 (#319): targets whose journaled assignment recovery could not use (a legacy body form or
   * another Host's write). They must not be given a second assignment.
   */
  skippedAssignments?: Set<string>;
  /** Anonymous protocol customers own their Orders for the lifetime of their connection. */
  customerPeer?: Peer;
}

interface OwnerAssignmentChange {
  order: Order;
  creationEventId: string;
  assignment: OrderAssignmentReference;
}

/**
 * `received`: the event came over a Host link (#319 v16 §3.4): an event already held is consumed by
 * one key read, a stop is a retryable throw, and what follows the commit only logs.
 * `log`: how a log entry is applied (protocol 5; absent for a live push).
 */
type RecordEventOptions = { skipTrack?: boolean; from?: Peer; replaying?: boolean; received?: boolean; log?: ApplyContext };
/**
 * Round 85: whether the assignment append committed. The SQLite transaction is the commit point, so
 * there are two outcomes — committed, or thrown before the commit — and no "unknown" state. The
 * witness records the first so a later failure in the same call does not redispatch an event that
 * is already durable. Round 93: it is set only after the event's transaction commits.
 */
type AssignmentAppendWitness = { state: "unwritten" | "appended" };
type WrittenEvent = {
  kind: "stored" | "live-only";
  env: ThreadEnvelope;
  meta: ThreadMeta | undefined;
  tracking: Tracking | undefined;
};

/** In-memory caches are bounded so a long-running Daemon does not grow with history (#31). */
function cacheLimit(name: string, fallback: number): number {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}
const META_CACHE_MAX = () => cacheLimit("CAFE_META_CACHE_MAX", 2_000);
const KNOWN_ORDERS_MAX = () => cacheLimit("CAFE_KNOWN_ORDERS_MAX", 10_000);

/** How long `CreateOrderParams.idempotencyKey` keeps returning the first Order (v4-3 Q4). */
const IDEMPOTENCY_WINDOW_MS = 10 * 60_000;
const IDEMPOTENCY_MAX_ENTRIES = 1000;

type CreatedOrder = { orderId: string; threadId: string; /** The linked parent this Order belongs to. */ parentThreadId?: string; parentOrderId?: string; decision: RoutingDecision };
type CallerPrincipal = { kind: "human" | "connector" | "agent"; principalId: string };

/** One in-flight or completed idempotent create, keyed by authenticated caller and caller key. */
interface IdempotentOrder {
  at: number;
  expiresAt: number;
  requestHash: string;
  /** The first request is still routing: concurrent duplicates await it. */
  pending?: Promise<CreatedOrder>;
  result?: CreatedOrder;
}

type DaemonEvents = {
  thread: [ThreadEnvelope, ThreadMeta | undefined];
  registry: [RegistryDelta];
  daemons: [DaemonRecord[]];
};

/** v4-24: a headless member's effective access on its roster entry (none for a terminal). */
function effectiveAccessEntry(member: AccessMember, roster: readonly AccessMember[]): { access?: "read-only" | "write" } {
  const { access } = memberAccess(member, roster);
  return access === "host-managed" ? {} : { access };
}

/** Round 96 (#319 v12 A5): how often a child Host rewrites its registry cache at most. */
const REGISTRY_CACHE_MS = 2_000;

/**
 * One Daemon per Host. With `config.mode === "root"` it is also the Root Daemon:
 * it owns the authoritative Registry and relays every Order (ADR-0001, ADR-0002).
 */

/** Cross-Home forwards: Order IDs per withdrawal message, and how long a forward keeps retrying. */
const WITHDRAWAL_CHUNK = 256;
const FORWARD_LIFETIME_MS = 24 * 3600_000;

/** #376 §3.5: the kv mark of the one replay of the Root's log after the legacy-history fix. */
const LEGACY_REPLAY_MARK = "legacyHistoryReplay376";
const CLOSED_HISTORY_SCAN = "closedHistoryRepair474";
const HISTORY_SCAN_PAGE = 64;

interface ClosedHistoryScan {
  rootId: string;
  logId: string;
  end?: HistoryKey;
  after: HistoryKey;
  done: boolean;
  unverified: number;
  recent: ClosedHistoryStatus["recent"];
}

/** The Threads this Agent works on right now, the one started last being last. */
function currentThreads(agent: AgentRecord): string[] {
  return [...new Set((agent.activeOrders ?? []).filter((o) => o.started).map((o) => o.threadId))];
}

/** #414: the answer to a children cursor that is not a linked task of that Thread here. */
function unknownChildCursor(threadId: string, beforeId: string): RpcError {
  return new RpcError("bad_request", `unknown children cursor ${beforeId}: it is not a linked task of Thread ${threadId} (deleted, or from another Thread); start again without a cursor`);
}

/** The fields of an `initialize` hello every protocol carries, read without its schema (Round 171). */
type LooseHello = { token?: string; protocolVersion?: number; kind?: string; host?: string; cafeVersion?: string; replacesItself?: boolean };
function looseHello(raw: unknown): LooseHello {
  const o = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === "string" ? v : undefined);
  return { token: str(o.token), protocolVersion: typeof o.protocolVersion === "number" ? o.protocolVersion : undefined, kind: str(o.kind), host: str(o.host), cafeVersion: str(o.cafeVersion), replacesItself: o.replacesItself === true };
}

/** #428: what a person does about a Root's refusal of this Host, by its code. */
function refusalNext(code: string, host: string, encrypted: boolean): string | undefined {
  if (code === "host_revoked" || code === "credential_superseded") return `on the hub: cafe host invite --replace ${host}, then run the command it prints on this machine`;
  if (code === "protocol_mismatch") return hubRefusalNext(encrypted);
  if (code === "unauthorized") return "cafe config get token on the hub, then cafe connect <hub> --token <token> here";
  return undefined;
}

/** A refusal retrying cannot change: a link without enrolment, another owner, a malformed request. */
function refusesForwards(error: unknown): boolean {
  const code = (error as { code?: unknown })?.code;
  return code === "unauthorized" || code === "not_task_owner" || code === "bad_request";
}

export class Daemon extends EventEmitter<DaemonEvents> {
  readonly config: CafeConfig;
  readonly store: Store;
  /** #319 v18 §3.A: ops counters (COMMIT latency, memory, disk, backlog, HTTP). */
  readonly ops: OpsMetrics;
  /** Named journal facts (#319 route B); one seam for the reads that are "last matching line". */
  readonly facts: OrderFacts;
  /** Round 88 (#319 v6 P1.2): attachment blobs, pull-later queue and orphan GC. */
  readonly artifacts: Artifacts;
  /** Round 88 (#319 v6 P1.3): copies of another Host's open Order (v4-20). */
  readonly mirrors: Mirrors;
  readonly registry = new Registry();
  readonly isRoot: boolean;
  /** Headless Barista process supervisor (set by runDaemon). */
  supervisor?: import("./supervisor.ts").Supervisor;
  private readonly terminalClaims = new Map<string, {
    dir: string; name: string; team: string; channel: string; proof?: string; agentId?: string; timer?: ReturnType<typeof setTimeout>;
  }>();
  private supervisorBooting = false;
  private readonly removingTeams = new Set<string>();

  prepareSupervisorRestore(supervisor: NonNullable<Daemon["supervisor"]>): void {
    this.supervisor = supervisor;
    const hints = this.store.getKv<Array<{ team: string; channel: string; name: string; dir: string }>>("team-terminal-holds") ?? [];
    for (const hint of hints) {
      const spec = supervisor.syncedSpec(hint.dir);
      if (!spec?.members.some((member) => member.name === hint.name && member.mode !== "tui") ||
        spec.name !== hint.team || spec.channel !== hint.channel || this.teamRemoved(hint.team, hint.channel)) continue;
      const key = this.terminalClaimKey(hint.dir, hint.name);
      this.terminalClaims.set(key, hint);
      supervisor.holdByTerminal(hint.dir, hint.name);
      this.scheduleTerminalRelease(key);
    }
  }

  setSupervisorBooting(booting: boolean): void { this.supervisorBooting = booting; }

  assertSupervisorReady(): void {
    if (this.supervisorBooting) throw new RpcError("unavailable", "Cafe is still restoring its background workers; retry shortly");
  }

  private assertTeamNotRemoving(key: string): void {
    if (this.removingTeams.has(key)) throw new RpcError("conflict", "the team is being removed; wait for its workers to stop");
  }

  private terminalClaimKey(dir: string, name: string): string { return JSON.stringify([dir, name]); }

  private saveTerminalHints(): void {
    this.store.setKv("team-terminal-holds", [...this.terminalClaims.values()].map(({ dir, name, team, channel }) => ({ dir, name, team, channel })));
  }

  private scheduleTerminalRelease(key: string, delay = this.timing.terminalReconnectMs ?? 15_000): void {
    const claim = this.terminalClaims.get(key);
    const supervisor = this.supervisor;
    if (!claim || !supervisor || this.stopped) return;
    clearTimeout(claim.timer);
    claim.timer = setTimeout(() => {
      void supervisor.withRosterOperation(claim.dir, () => {
        if (this.stopped || this.terminalClaims.get(key) !== claim || claim.agentId) return;
        if (supervisor.hasRetiringTeamGroup(claim.dir, claim.name)) {
          this.scheduleTerminalRelease(key, 1000);
          return;
        }
        supervisor.releaseTerminalHold(claim.dir, claim.name);
        const spec = supervisor.syncedSpec(claim.dir);
        try {
          if (spec?.name === claim.team && spec.channel === claim.channel && !this.teamRemoved(claim.team, claim.channel)) {
            this.assertRosterOwner(claim.dir, spec);
            supervisor.restoreTeamMember(claim.dir, claim.name);
          }
        } catch (error) {
          if (/still stopping/.test((error as Error).message)) {
            supervisor.holdByTerminal(claim.dir, claim.name);
            this.scheduleTerminalRelease(key, 1000);
            return;
          }
          this.log(`could not return ${claim.name} to the background: ${(error as Error).message}`);
        }
        this.terminalClaims.delete(key);
        this.saveTerminalHints();
      }).catch((error: Error) => this.log(`could not return ${claim.name} to the background: ${error.message}`));
    }, delay);
    claim.timer.unref?.();
  }
  /**
   * TLS state shared with the server and the CLI (v4-6): the CA PEM, its fingerprint and the
   * currently active leaf. Set by `runDaemon`; undefined when `security.mode: plaintext`.
   */
  tlsContext?: {
    ca: string;
    caFingerprint: string;
    /**
     * False while this Host is running on a temporary local CA because its Root was unreachable at
     * boot: agent traffic is TLS, but daemon-to-daemon links stay on their established scheme until
     * the real CA is enrolled.
     */
    network?: boolean;
    current(): { cert: string; key: string };
    replace(next: { cert: string; key: string }): void;
    /** Called after `replace`; the TLS listener swaps in the new leaf for new connections. */
    onRenew(fn: () => void): () => void;
    /**
     * Root only: issue a Host leaf for a child (has the CA key). Absent on a child, which asks the
     * Root for one over TLS. `publicKey` (SPKI PEM) keeps the caller's key, so a peer's pin on that
     * Host still matches.
     */
    issueHost?(sans: string[], hostId: string, publicKey: string): Promise<{ cert: string; key: string }>;
    /**
     * Reissue this Host's leaf and swap it in (v4-6 §5 B). A long-running Daemon would otherwise
     * outlive its 90-day leaf and the whole fleet would fail closed at once. The renewal keeps the
     * existing key (so a peer's pin still matches) and writes through to disk.
     */
    renew?(sans?: string[]): Promise<void>;
    /**
     * Child only: this Host booted on a temporary local CA because its Root was unreachable. Calling
     * this enrols the Root's real CA and obtains a leaf from it, in place (v4-6 §3.3).
     */
    enrol?(): Promise<void>;
  };
  readonly host: string;
  hostId: string;
  rootHostId?: string;
  readonly version: string;
  private router: Router;
  private routerFactory?: (model: string) => Promise<Router>;
  /** An explicitly injected router (tests) is not replaced by rules when no model is configured. */
  private hasInjectedRouter = false;
  /** Model the running LLM router was built for (undefined: rules). */
  routerModel?: string;
  private lastRouterError?: string;
  /** User-visible name for this Host; `host` stays the stable routing key. */
  private displayName: string;
  private hostAliases: string[];
  private hostLegacyAliases: string[];
  private timing: Timing;
  readonly log: (msg: string) => void;

  /** Local Agent connections by agentId. */
  private agents = new Map<string, Peer>();
  /** Customer subscriptions: threadId → peers wanting thread/event. */
  private subscribers = new Map<string, Set<Peer>>();
  /** #319 v9: the reverse of `subscribers`, so a closing peer leaves only its own Threads (not a scan of every Thread). */
  private subscriptionsOf = new WeakMap<Peer, Set<string>>();
  /** Orders originated here. */
  private tracking = new Map<string, Tracking>();
  /** #410: stopped tasks by root (`taskKey`), loaded before recovery; mirrors the durable rows. */
  private taskStops = new Map<string, TaskStopRecord>();
  /** #401 cross-Home: Orders their creator Home withdrew (`withdrawalKey`), mirrors `withdrawn_orders`. */
  private withdrawn = new Set<string>();
  /** Cross-Home stops and withdrawals still being delivered to other Homes. */
  private readonly forwards = new ForwardRetry((id, error) => this.log(`forward ${id} failed: ${error.message}`));
  /** #410: grants of managed sessions and what a stop has achieved. */
  private readonly taskControl = new TaskStopControl({
    host: () => this.host,
    stops: this.taskStops,
    order: (threadId, orderId) => {
      const order = this.findParentOrder(orderId, threadId);
      return order?.threadId === threadId ? order : undefined;
    },
    openOrders: () => [...this.tracking.values()].filter((t) => t.state.status === "open").map((t) => t.order),
    openThreads: () => this.openThreads(),
    listByParent: (threadId, limit) => this.store.threads.listByParent(threadId, limit),
    thread: (threadId) => this.metaOf(threadId),
    readEvents: (file) => this.store.readEvents(file),
    agent: (agentId) => this.local.get(agentId) ?? this.registry.get(agentId),
  });
  /** Set for the duration of one reduceOrder call so `assignmentIdOf` can read the shell's map. */
  private activeTracking?: Tracking;
  /**
   * #319 v18 §3.F (protocol 7): Root-mediated relays, batched per receiving Host and flushed in one
   * microtask (the delivery path itself is synchronous; one frame per Host per callback).
   */
  private relayRefQueue = new Map<Peer, RelayRefItem[]>();
  private relayRefFlushQueued = false;
  /** Round 89 (#319 v6 P1.5): owns every Order timer; `activeTracking` is set for its reducer call. */
  private orders!: OrderShell<Tracking>;
  /** #319 v16 §4: log shipping — this Host's log to each Host link, and each link's log into it. */
  readonly logSender!: LogSender;
  readonly logReceiver!: LogReceiver;
  /**
   * Round 97 (#319 v13 §3.2): the last heartbeat per Thread, merged into outbound views only. Not a
   * copy of stored state (heartbeats are never stored); lost on restart, when leases restart too.
   */
  private readonly liveActivity = new Map<string, number>();
  /** Thread metadata cache for threads seen here (origin or relay). */
  private metas = new Map<string, ThreadMeta>();
  private uis = new Set<Peer>();
  /** Orders seen here (origin or relayed), for parent/chain lookup. */
  private knownOrders = new Map<string, Order>();
  /** The exact prompt excerpt associated with an Order delivered to a local recipient. */
  private deliveredParentBodies = new Map<string, string>();
  /** idempotencyKey → the first Order created with it (short window, bounded; v4-3 Q4). */
  private idempotentOrders = new Map<string, IdempotentOrder>();
  /** Agents registered on this Host (authoritative local set, survives Registry snapshots). */
  private local = new Map<string, AgentRecord>();
  /** Channels already reported as used by more than one team (one log line per channel). */
  private teamConflicts = new Set<string>();
  /** Tombstoned rosters already explained in the log (one line per roster, not per reconnect). */
  private teamRemovedLogged = new Set<string>();
  /**
   * v4-11 rosters by `<host>/<team>/<channel>` (#319 v9 Teams). The Root is
   * authoritative and children replicate; rosters survive a restart and the Root replays them.
   */
  readonly rosterBook: RosterBook;

  /** Root side: connected child Daemons by host. */
  private children = new Map<string, Peer>();
  /**
   * #319 v16 §3.3 (rev.4 M5): the same child links keyed by hostId (TLS children only), so a
   * `thread_hosts` key that is a hostId resolves to the link `children` holds under the name.
   */
  private childByHostId = new Map<string, Peer>();
  /** #319 v16 §3.4: the outcomes of received events that are not stored (health; §4.9's names). */
  private readonly replicationStats = {
    skipped: new Map<string, number>(),
    /** Retryable failures per link (counted; the link's position holds and it retries, §4.6). */
    stalled: new Map<string, number>(),
    pendingFull: 0,
    pendingExpired: 0,
    afterCommitFailed: 0,
    /** §4.5 (rev.9 m1): orphans passed because their sender could not build the Thread either. */
    orphanUnresolved: 0,
    /** §4.5 (rev.9 m-b): repair marks dropped after `min(7 d, retention)`. */
    repairExpired: 0,
  };
  /** The parent Order's Host of each child Thread recorded here (§3.3 I6); bounded. */
  private parentHosts = new Map<string, string>();
  /**
   * On the hub, every machine it remembers, online or not (spec 2026-12-23 machine list): filled at start
   * from what the last run saved, removed only by `forgetHost`. On a child, itself and the hub.
   */
  private daemonRecords = new Map<string, DaemonRecord>();
  /** The list as last written, so an event that changes nothing in it costs no write. */
  private machinesWritten = "";
  /** Child side: uplink to the Root. */
  private uplink?: Peer;
  private uplinkSocket?: WebSocket;
  private reconnectDelay = 0;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private stopped = false;
  /** Explicit operator drain stays in place until restart. */
  private manualDraining = false;
  /** Round 172 (#27 A2): this process's in-place update (set by runDaemon when `daemon run` started it). */
  handover?: Handover;
  /** Round 172: called at every completed Host link (a trial's "networked" phase). */
  onHostLinked?: () => void;
  /** Round 172 (#27 A2): a child following its hub's release (set by runDaemon on a child). */
  follow?: FollowController;
  /** Round 172 (review I9): the last terminal session on this machine refused for an older protocol. */
  refusedSession?: { at: number; version?: string };
  private recoveringOrders: boolean;
  private rootHost?: string;
  /** cafe release of the Root, from the last handshake. */
  private rootVersion?: string;
  private rootDisplayName?: string;

  /** Round 92 (#319 v9 S3): routing hints — own, the Root's, and the Root's push to children. */
  readonly hints: RoutingHints;
  /** Child side (Round 98): roster key → the revision the Root acknowledged; and publications in flight. */
  private readonly rosterAcked = new Map<string, number>();
  private readonly rosterInFlight = new Map<string, Promise<void>>();

  /**
   * Direct links between Daemons, used only while the Root is offline (ADR-0004). Round 92 (#319 v9
   * S6b): open links, dials in flight, per-Thread links, other Hosts' URLs (kv) and the idle sweep.
   */
  readonly linkTable: LinkTable;
  /** Round 92 (#319 v9 S2): search, the search/participant backfills and the daily prune timer. */
  readonly retention: Retention;
  private readonly views: ThreadViews;
  private stagingTimer?: ReturnType<typeof setInterval>;
  /** Round 92 (#319 v9 S1): the per-channel observer digests and their persisted cursors. */
  readonly digests: ObserverDigests;

  constructor(opts: DaemonOptions) {
    super();
    this.recoveringOrders = opts.recoveringOrders ?? false;
    this.config = opts.config;
    this.version = opts.version ?? "dev";
    this.isRoot = (opts.mode ?? opts.config.mode) === "root";
    // Round 102: a Root's remote records come only from live child links, never from a cache.
    this.remoteRoutesFresh = this.isRoot;
    this.host = opts.config.host;
    this.displayName = opts.config.displayName ?? opts.config.host;
    this.hostAliases = [...opts.config.aliases];
    this.hostLegacyAliases = [...(opts.config.legacyAliases ?? [])];
    // #319 v16 §3.6: the daemon is the one writer (it runs under the writer lease), so its Store runs
    // the leased schema steps and is the only one that arms the event log (below).
    this.store = new Store(opts.home, { migrate: true, host: this.host, beforeUpdate: opts.beforeDatabaseUpdate });
    // Round 169: refusals of other Hosts' events survive a restart (they are history this Home lacks).
    // Written in the current group (a savepoint inside a transaction): nothing outside the process
    // waits on these rows, so they ride the next group COMMIT; a closed store writes nothing.
    this.receivedRefusals = new ReplicationRefusals(this.store.state, (fn) => { if (!this.store.isClosed) this.store.group(fn); });
    this.closedHistoryScan = this.store.getKv<ClosedHistoryScan>(CLOSED_HISTORY_SCAN);
    // #319 v18 §3.A: the operational numbers (COMMIT latency, memory, disk, backlog). The Store feeds
    // the commit histogram; the rest is sampled on read.
    this.ops = new OpsMetrics(opts.home);
    this.store.commitTiming = (ms) => this.ops.observeCommit(ms);
    // #319 group commit: frames, SSE lines and HTTP bodies wait for the group that wrote what they
    // reflect; a failed group COMMIT is fail-stop (nothing held has left the process).
    this.store.onGroupCommitted = () => this.releaseOutbox();
    const fatal = (what: string) => (error: Error) => {
      this.outbox = [];
      this.log(`fatal: ${what}: ${error.message}`);
      (opts.onFatal ?? ((e: Error) => { console.error(`[cafe] fatal: ${e.message}`); process.exit(70); }))(error);
    };
    this.store.onGroupFailed = fatal("group commit failed");
    this.store.onFatal = fatal("event log invariant");
    // Round 93: the search index catches up after commits; it names agents by their current address.
    this.store.searchAddressOf = (agentId) => this.registry?.get(agentId)?.address ?? agentId;
    this.facts = this.store.orderFacts;
    try {
      this.#homePerson = new HomePerson(opts.home, (m) => this.log(m));
      this.#operatorCredentials = new OperatorCredentials(opts.home, {
        read: () => this.store.getKv<string>("operator-key-digest"),
        commit: (digest) => { this.store.durably(() => this.store.setKv("operator-key-digest", digest)); },
      }, opts.log ?? ((m) => console.error(`[cafe] ${m}`)));
      this.hostId = this.store.hosts.getHostIdentityByHost(this.host)?.hostId ?? this.host;
      // #319 v16 §3.3 (rev.4 I-B): a Root's `thread_hosts` must cover every Thread before its first
      // write (a backfill again if the home ran as a child since); a child stops claiming that.
      this.store.threadHosts.setSelf(this.host, this.hostId);
      this.store.threadHosts.parentHostOf = (threadId, env) => this.parentOrderHost(threadId, env);
      this.store.prepareThreadHosts(this.isRoot);
      // #351: before the first Thread write, so no channel is left with a zero-based counter row.
      this.store.prepareChannelStats();
      // #319 v16 §3.1: this Store may now open the event log; the epoch opens with the run's first event.
      this.store.armLog();
      this.rootHostId = this.isRoot ? this.hostId : this.store.getKv<string>("rootHostId");
      this.rootBindings = new Map((this.store.getKv<HostIdentity[]>("rootHostBindings") ?? []).map((binding) => [binding.hostId, binding]));
      this.rosterBook = new RosterBook(this.store, (m) => this.log(m));
      this.linkTable = new LinkTable({ kv: { get: (key) => this.store.getKv(key), set: (key, value) => this.store.setKv(key, value) }, idleMs: () => this.timing.linkIdleMs });
      this.rootAddresses = new RootAddresses({ kv: { get: (key) => this.store.getKv(key), set: (key, value) => this.store.setKv(key, value) } });
      // Digest cursors survive a restart; otherwise stored activity would be re-emitted (v4-11 review).
      // Every dependency is read when it is used (#319 v9 rule 6): `supervisor` is assigned after this
      // constructor, and a captured value would silently drop headless dialog cancellations.
      this.digests = new ObserverDigests({
        changedIn: (channel, after, limit) => this.store.threads.listInByContentAfter(channel, after, limit),
        kv: { get: (key) => this.store.getKv(key), set: (key, value) => this.store.setKv(key, value) },
        registry: () => this.registry,
        role: () => ({ isRoot: this.isRoot, rootOnline: this.rootOnline, host: this.host }),
        connected: (r) => {
          const peer = r.host === this.host ? this.agents.get(r.agentId) : this.children.get(r.host);
          return !!peer && !peer.isClosed;
        },
        latestReply: (meta) => this.fullLatestReply(meta),
        latestChildClose: (meta) => this.digestChildClose(meta),
        takeDialogCancellations: (channel) => this.supervisor?.takeDialogCancellations?.(channel) ?? [],
        notify: (agentId, digest) => this.notifyAgent(agentId, Methods.channelDigest, { digest }),
        log: (message) => this.log(message),
      });
      this.digests.load();
      // Every SSE stream and Web UI attaches a "thread" listener; the default limit of 10 is far below
      // normal use (one tab per Thread, `cafe tail`, MCP) and the warning was hidden by --no-warnings (#70).
      this.setMaxListeners(0);
      this.startLagSampler();
      this.log = opts.log ?? ((m) => console.error(`[cafe ${this.host}] ${m}`));
      // Round 95: the Store's own diagnostics (mirror failures).
      this.store.logMessage = (m) => this.log(m);
      // #319 v16 §4: log shipping. The sender frames each commit for its live links from the commit
      // hook; frames of a standalone transaction (no group, so no gate to open) leave right after it.
      (this as { logSender: LogSender }).logSender = new LogSender({
        store: this.store, selfKeys: () => [this.host, this.hostId], log: (m) => this.log(m),
        // §4.4 (rev.7 M10): a peer read rows this Host lost — ask every peer for this Host's own rows.
        onLostRows: () => { this.logReceiver.armOwnOrigin(); },
      });
      // #376 §3.5: rows this child refused from the Root's legacy history before this release are behind
      // its position for good. Read the Root's log once more from its start (held rows cost one key
      // read each); a kv mark keeps it to one time.
      if (!this.isRoot && !this.store.getKv<boolean>(LEGACY_REPLAY_MARK)) {
        this.store.transaction(() => {
          const dropped = this.store.logReceived.forgetMode("fromRoot");
          this.store.setKv(LEGACY_REPLAY_MARK, true);
          if (dropped) this.log(`replaying the Root's log from its start once, so history refused by an older release is read again (#376)`);
        });
      }
      // Round 169: events another Host sent that an older release here refused stay missing behind the
      // link's position. While any remain, read each refusing link's log again from its start on every
      // start (held rows cost one key read each), so this release decides them; what it accepts is
      // stored and its refusal goes. Refusals past retention or of a deleted Thread go first.
      this.receivedRefusals.sweep((threadId) => this.store.tombstoneAt(threadId) !== undefined, this.config.retention.days);
      const reread = [...this.receivedRefusals.modes()];
      if (reread.length) {
        this.store.transaction(() => { for (const mode of reread) this.store.logReceived.forgetMode(mode); });
        this.log(`reading ${reread.join(", ")} log(s) again from the start: ${this.receivedRefusals.summary().count} refused event(s) are still missing here`);
      }
      (this as { logReceiver: LogReceiver }).logReceiver = new LogReceiver({
        store: this.store,
        apply: (env, peer, ctx) => this.applyReceived(env, { from: peer, log: ctx }, peer.meta.host as string | undefined),
        classify: (error) => classifyRecordFailure(error, this.isRoot),
        skipped: (code, refused) => {
          this.countSkipped(code);
          if (refused) this.receivedRefusals.note(refused.env, code, refused.message, refused.from, refused.mode);
        },
        wouldOrphan: (env, ctx) => this.wouldOrphan(env, ctx),
        unresolvedOrphan: () => { this.replicationStats.orphanUnresolved++; },
        onLive: (peer) => this.scheduleClosedHistory(peer),
        log: (m) => this.log(m),
      });
      // §4.7: changed log positions ride the next transaction's BEGIN.
      this.store.onBegin = this.logReceiver.beginHook;
      this.store.onCommitted = (journal, relevance, grouped) => {
        this.logSender.onCommitted(journal, relevance);
        if (!grouped) this.releaseOutbox();
      };
      this.store.onCommitHookFailed = (grouped) => {
        this.logSender.hookFailed();
        if (!grouped) this.releaseOutbox();
      };
      this.rosterBook.load();
      // A Root keeps no registry cache; one left by its time as a child goes once (#319 v12 A5).
      if (this.isRoot) this.store.dropRegistryCache();
      this.store.startJournal();
      this.mirrors = new Mirrors({
        store: this.store,
        host: this.host,
        isRoot: this.isRoot,
        ownerState: (host) => this.ownerState(host),
        rootOnline: () => this.rootOnline,
        forgotten: (host) => this.forgotten.has(host),
        unknownThread: (threadId) => this.unknownThread(threadId),
        mirrorStaleMs: () => this.timing.mirrorStaleMs,
        startedAt: () => this.startedAt,
        orderOwner: (meta) => this.findParentOrder(meta.orderId, meta.threadId)?.from.host,
        log: (m) => this.log(m),
      });
      this.artifacts = new Artifacts({
        store: this.store,
        host: this.host,
        attachments: this.config.attachments,
        request: (host, path, init) => this.hostRequest(host, path, init),
        log: (m) => this.log(m),
        isStopping: () => this.stopped,
      });
      this.timing = {
        ackTimeoutMs: ACK_TIMEOUT_MS,
        heartbeatIntervalMs: HEARTBEAT_INTERVAL_MS,
        broadcastDeadlineMs: BROADCAST_DEADLINE_MS,
        unicastDeadlineMs: 2 * 60 * 60_000,
        deadlineHardMs: 6 * 60 * 60_000,
        graceMs: 2_000,
        reconnectMinMs: 500,
        reconnectMaxMs: 30_000,
        hintsIntervalMs: 30_000,
        linkConnectTimeoutMs: 3000,
        linkIdleMs: 5 * 60_000,
        linkPingMs: Number(process.env.CAFE_LINK_PING_MS) || 30_000,
        agentPingMs: Number(process.env.CAFE_AGENT_PING_MS) || 15_000,
        agentProbeMs: Number(process.env.CAFE_AGENT_PROBE_MS) || 5_000,
        leafCheckIntervalMs: 5 * 60_000,
        digestIntervalMs: Number(process.env.CAFE_DIGEST_INTERVAL_MS) || 60_000,
        refusedRecentMs: 10 * 60_000,
        refusedForgetMs: 24 * 3600_000,
        mirrorStaleMs: 24 * 3600_000,
        enrolRetryBaseMs: 5_000,
        enrolRetryMaxMs: 5 * 60_000,
        ...opts.timing,
      };
      this.hints = new RoutingHints({
        outcomeSummary: (since) => this.store.agents.outcomeSummary(since),
        role: () => ({ isRoot: this.isRoot, rootOnline: this.rootOnline }),
        children: () => this.children.values(),
        learn: () => this.config.router.learn,
        stopped: () => this.stopped,
        log: (message) => this.log(message),
        intervalMs: () => this.timing.hintsIntervalMs,
      });
      this.views = new ThreadViews({
        host: this.host,
        isRoot: this.isRoot,
        rootOnline: () => this.rootOnline,
        threads: this.store.threads,
        liveActivity: (id) => this.liveActivity.get(id),
        cachedMeta: (id) => this.metas.get(id),
        metaOf: (id) => this.metaOf(id),
        clarificationState: (meta) => this.clarificationState(meta),
        openQuestion: (child) => this.answerableQuestion(child),
        taskStop: (view) => this.taskStopOf(view.threadId, view.orderId, view.task ?? { threadId: view.threadId, orderId: view.orderId, host: view.from.host }),
        fetchMissedQuestions: (parentThreadId, ids) => this.fetchMissedQuestions(parentThreadId, ids),
        mirrorOf: (meta) => this.mirrorOf(meta),
        fullLatestReply: (meta) => this.fullLatestReply(meta),
        isFrontDoorOrder: (meta) => this.isFrontDoorOrder(meta),
        rootTaskStatuses: (parents) => this.rootTaskStatuses(parents),
        readEventsPage: (file, limit, before, opts) => this.store.readEventsPage(file, limit, before, opts),
        openingOrderBody: (file) => this.store.openingOrderBody(file),
      });
      this.retention = new Retention({
        store: this.store,
        meta: (threadId) => this.metaOf(threadId),
        addressOf: (agentId) => this.registry.get(agentId)?.address ?? agentId,
        retentionDays: () => this.config.retention.days,
        prune: (days) => {
          this.prune(days, false);
          // §3.5: tombstones older than the retention horizon go with the sweep (kept forever when off).
          this.store.pruneTombstones(Date.now() - days * 24 * 3600_000);
        },
        expirePending: (days) => {
          // §4.5 (rev.9 m-b): repair marks expire on the same horizon, by the same hand.
          const marks = this.store.expireRepairs(Date.now() - Math.min(PENDING_MAX_AGE_MS, days ? days * 24 * 3600_000 : Number.POSITIVE_INFINITY));
          if (marks) {
            this.replicationStats.repairExpired += marks;
            this.log(`dropped ${marks} orphan repair mark(s) that never finished (replication.repair_expired)`);
          }
          const removed = this.store.transaction(() => this.store.pending.expire(Date.now(), days));
          // #319 v18 §3.F: a relayed target whose proof never arrived expires on the same 7-day bound.
          const staleRelays = this.store.pendingRelays.expire(Date.now());
          if (staleRelays) this.log(`dropped ${staleRelays} staged relay target(s) whose proof never arrived`);
          if (!removed) return;
          this.replicationStats.pendingExpired += removed;
          this.log(`dropped ${removed} staged event(s) whose evidence never arrived (replication.pending_expired)`);
        },
        stopped: () => this.stopped,
        log: (message) => this.log(message),
      });
      // Round 89 (#319 v6 P1.5): the shell that owns the Order timers. The daemon supplies the
      // meaning of each effect; the shell owns when a lease is armed and when it is cleared.
      this.orders = new OrderShell<Tracking>({
        timing: {
          ackTimeoutMs: this.timing.ackTimeoutMs,
          heartbeatIntervalMs: this.timing.heartbeatIntervalMs,
          heartbeatMisses: HEARTBEAT_MISSES,
          unicastDeadlineMs: this.timing.unicastDeadlineMs,
          deadlineIdleMs: this.timing.deadlineIdleMs,
          broadcastDeadlineMs: this.timing.broadcastDeadlineMs,
          deadlineHardMs: this.timing.deadlineHardMs,
          graceMs: this.timing.graceMs,
        },
        assignmentIdOf: (agentId) => this.trackingOfAssignment(agentId),
        // E3 (#293): only the live fold asks. A bound dialog on this exact Thread/Order keeps the
        // target's idle window still, so the existing deadline bounds the terminal wait.
        isWaitingForInput: (order, agentId) => {
          const agent = this.local.get(agentId);
          const session = this.agents.get(agentId);
          return !!agent && !!session && !session.isClosed &&
            projectWorkState(agent, { threadId: order.threadId, orderId: order.orderId, open: true }).kind === "waiting-input";
        },
        emit: (t, event) => this.emitEvent(t.order, event, { skipTrack: true }),
        dispatch: (t, agentId) => this.dispatch(t, agentId),
        probe: (t, agentId) => {
          // #276: a target that never acknowledged may be frozen. A target busy with another Order
          // may just be blocked in a long step; the periodic ping still catches it if it is gone.
          if (this.registry.get(agentId)?.status !== "busy") {
            (this.agents.get(agentId)?.meta.liveness as LivenessWatch | undefined)?.probe(this.timing.agentProbeMs);
          }
        },
        retryAck: (t, agentId) => this.retryClarificationAck(t, agentId),
        close: (t, status) => this.closeOrder(t, status),
        park: (t, agentId) => this.park(t, agentId),
        // #319: a target on another Host downloads the Order's foreign attachments before its
        // Barista is told; the lease must not run out during that download. A local target needs
        // none: `deliverLocal` clears the lease while it pulls and re-arms it once delivered.
        ackAllowanceMs: (t, agentId) => {
          const host = this.registry.get(agentId)?.host ?? this.host;
          return host === this.host ? 0 : attachmentPullAllowanceMs(t.order, host);
        },
        active: (t) => { this.activeTracking = t; },
      });
      this.router = opts.router ?? new RulesRouter();
      this.hasInjectedRouter = opts.router !== undefined;
      this.routerFactory = opts.routerFactory;
      this.registry.on("delta", (d) => {
        // Round 102 (#319): a record that is (still) reachable may be the route a parked target waits for.
        for (const r of d.upsert) if (r.status !== "offline" && this.awaitingRoute.has(r.agentId)) this.scheduleWake(r.agentId);
        this.emit("registry", d);
        this.scheduleRegistryCache();
        for (const ui of this.uis) ui.notify(Methods.registryDelta, d);
      });
      // Replica restored from disk; the Root will resync on connect.
      const cached = this.store.agents.loadRegistry();
      if (!this.isRoot && cached.records.length) this.registry.applySnapshot(cached.version, cached.records.filter((r) => r.host !== this.host));
      this.daemonRecords.set(this.host, { host: this.host, hostId: this.hostId, displayName: this.displayName, aliases: this.hostAliases, legacyAliases: this.hostLegacyAliases, url: this.url(), isRoot: this.isRoot, online: true, connectedAt: Date.now(), lastSeenAt: Date.now(), version: this.version });
      this.retention.start();
      this.artifacts.start();
      const cleanStaged = () => {
        try {
          this.artifacts.cleanStaged();
        } catch (err) {
          this.log(`staging cleanup failed: ${(err as Error).message}`);
        }
      };
      cleanStaged(); // a daemon that is restarted often must not keep them forever
      this.stagingTimer = setInterval(cleanStaged, 10 * 60_000);
      this.stagingTimer.unref?.();
      this.digests.start(this.timing.digestIntervalMs);
      if (this.isRoot) {
        for (const rec of rememberedMachines({
          self: this.host, tls: this.config.security.mode === "tls", config: this.config,
          saved: this.store.getKv<Record<string, SavedMachine>>("machines") ?? {},
          identities: this.store.hosts.listHostIdentities(), seenAt: (host) => this.mirrors.seenAt(host),
        })) this.daemonRecords.set(rec.host, rec);
        this.hints.start();
      } else {
        this.linkTable.load();
        // Show the Root's real host name before the first (re)connection.
        this.rootHost = this.store.getKv<string>("rootHost");
        // Where the Root was reachable last time, and where it said it could be reached (v4-10).
        this.rootAddresses.load();
        this.linkTable.start();
      }
    } catch (error) {
      this.stopped = true;
      this.clearBackgroundTimers();
      try { this.store.close(); } catch { /* preserve the constructor failure */ }
      throw error;
    }
  }

  setLocalHostIdentity(identity: HostIdentity): void {
    if (identity.host !== this.host) throw new Error(`Host identity slug ${identity.host} does not match this Daemon (${this.host})`);
    // A hub's table is its member directory; everyone else keeps only its own identity there.
    if (this.isRoot) this.store.hosts.putHostIdentity(identity);
    else this.store.hosts.putOwnIdentity(identity);
    this.hostId = identity.hostId;
    this.store.threadHosts.setSelf(identity.hostId);
    if (this.isRoot) {
      this.rootHostId = identity.hostId;
      this.store.setKv("rootHostId", identity.hostId);
    } else if (this.rootHostId === identity.hostId) {
      // Round 165: a Root turned back into a plain daemon (`cafe config set mode daemon`) still has its
      // own ID stored as the Root's; left there it would make this standalone expect a hub that is itself.
      this.rootHostId = undefined;
      this.store.deleteKv("rootHostId");
    }
    const record = this.daemonRecords.get(this.host);
    if (record) record.hostId = identity.hostId;
    this.emitDaemons();
  }

  readonly #operatorCredentials: OperatorCredentials;
  /** Spec one person §4.6: this Home's CLI owner key, the person who controls its work. */
  readonly #homePerson: HomePerson;

  private get operatorKeyDigest(): string {
    const { digest } = this.#operatorCredentials;
    if (!digest) throw new RpcError("operator_required", `this Host has no operator key\nnext: ${OPERATOR_KEY_NEXT}`);
    return digest;
  }


  verifyOperatorCredential(candidate: string | undefined): boolean {
    return this.#operatorCredentials.verify(candidate);
  }

  acceptsNetworkToken(candidate: unknown): boolean {
    const token = this.config.token;
    return !!token && candidate === token;
  }

  /** Rotate the local operator key in place; `reset` is the explicit recovery when the old key is lost. */
  rotateOperatorKey(opts: { currentKey?: string; reset?: boolean }): { rotated: true } {
    this.store.flushBeforeDurableWrite();
    this.#operatorCredentials.rotate(opts, (m) => this.log(m));
    return { rotated: true };
  }

  createHostInvite(input: { name?: string; replaceHost?: string }): { inviteCode: string; expiresAt: number; name?: string; replaceHost?: string } {
    if (!this.isRoot) throw new RpcError("not_root", "Host invitations can only be created on the Root");
    if (input.name && input.replaceHost) throw new RpcError("bad_request", "a machine that comes back keeps its name; use either --name or --replace\nnext: cafe host invite --help");
    const now = Date.now();
    const expiresAt = now + 30 * 60_000;
    let named: Pick<HostInviteRecord, "name" | "replaceHost"> = {};
    let expected: Pick<HostInviteRecord, "expectedHostRevision" | "expectedKeyFingerprint"> = {};
    if (input.replaceHost) {
      const current = this.daemonRecords.get(input.replaceHost);
      const identity = this.store.hosts.getHostIdentityByHost(input.replaceHost);
      const holder = this.hostNameHolder(input.replaceHost);
      if (input.replaceHost === this.host || !holder || holder.kind === "label") throw new RpcError("not_found", `no machine '${input.replaceHost}'\nnext: cafe host removed lists the machines that can be let back in`);
      if (current?.online) throw new RpcError("host_online", `'${input.replaceHost}' is connected; it must be offline before it joins again\nnext: run cafe daemon stop on it, then create the invitation`);
      named = { replaceHost: input.replaceHost };
      if (identity) expected = { expectedHostRevision: identity.revision ?? 1, expectedKeyFingerprint: identity.keyFingerprint };
    } else if (input.name !== undefined) {
      const name = normalizeHostDisplayName(input.name);
      if (this.store.hosts.getHostIdentityByHost(name)?.state === "revoked") {
        throw new RpcError("conflict", `'${name}' was removed from the network\nnext: to let that machine back in, run cafe host invite --replace ${name}`);
      }
      const holder = this.hostNameHolder(name);
      if (holder) throw new RpcError("conflict", `the name '${name}' is already used by ${holder.host}\nnext: choose another name${holder.kind === "label" ? "" : `, or let that machine join again: cafe host invite --replace ${holder.host}`}`);
      named = { name };
    }
    const inviteCode = randomBytes(32).toString("hex");
    this.store.hosts.createHostInvite({ inviteDigest: ownershipDigest(inviteCode), createdAt: now, expiresAt, ...named, ...expected, state: "issued" });
    return { inviteCode, expiresAt, ...named };
  }

  /**
   * Who uses `name` in this network, other than the machine `hostId`. The machine list alone is not
   * enough: it leaves out removed machines, whose names stay reserved.
   */
  private hostNameHolder(name: string, hostId?: string): NameHolder | undefined {
    const member = this.store.hosts.getHostIdentityByHost(name);
    if (member) return member.hostId === hostId ? undefined : { host: name, kind: "member" };
    if (name === this.host) return { host: name, kind: "member" };
    if (this.daemonRecords.has(name) || this.registry.hasHost(name)) return { host: name, kind: "plaintext" };
    const labelled = [...this.daemonRecords.values()].find((d) => hostUsesLabel(d, name));
    return labelled && { host: labelled.host, kind: "label" };
  }

  /** Register the identity a joining machine brings (spec 2026-12-23 permanent identity §4). */
  async redeemHostInvite(input: { inviteCode: string; requestId: string; publicKey: string; sans: string[]; hostId: string; host: string; settled: boolean; signature: string }): Promise<{ hostId: string; host: string; cert: string; caFingerprint: string; retry: boolean }> {
    if (!this.isRoot || !this.tlsContext?.issueHost) throw new RpcError("not_root", "only an enrolled Root can issue Host identity certificates");
    if (!/^[0-9a-f]{64}$/.test(input.inviteCode) || !input.requestId || !input.publicKey.includes("PUBLIC KEY")) {
      throw new RpcError("bad_request", "inviteCode, requestId, and an SPKI public key are required");
    }
    if (!isHostId(input.hostId)) throw new RpcError("bad_request", "hostId must be a ULID");
    // Some lookups take a slug or a Host ID in one column, so a slug may not look like an ID.
    if (!isAddressLabel(input.host) || input.host.length > 64 || !validSanName(input.host) || isHostId(input.host.toUpperCase()) || input.host === "root" || input.host === "__root__") {
      throw new RpcError("bad_request", `the machine name '${input.host}' cannot be used in a network (letters, numbers, dot, underscore or dash, at most 64 characters, and no dash at the start or end)\nnext: ${EMPTY_HOME}`);
    }
    const sans = [...new Set(input.sans.map((name) => name.trim()).filter(Boolean))].sort();
    if (!sans.length || sans.length > 64 || !input.sans.every(validSanName)) {
      throw new RpcError("bad_request", "sans must contain 1–64 valid DNS names or IPv4/IPv6 addresses");
    }
    if (!verifyHostRenewal(input.publicKey, input.hostId, input.inviteCode, input.signature)) {
      throw new RpcError("bad_signature", "the join request was not signed by the key it presents");
    }
    const request: EnrollmentRequest = {
      inviteDigest: ownershipDigest(input.inviteCode), now: Date.now(), requestId: input.requestId, publicKeyFingerprint: keyFingerprintOfPublicKey(input.publicKey),
      sansHash: createHash("sha256").update(JSON.stringify(sans)).digest("hex"), hostId: input.hostId, host: input.host, settled: input.settled,
    };
    const names: NetworkNames = { online: (host) => !!this.daemonRecords.get(host)?.online, holder: (name, hostId) => this.hostNameHolder(name, hostId) };
    const plan = this.store.hosts.plan(request, names);
    if (plan.replay) return { hostId: plan.identity.hostId, host: plan.identity.host, cert: plan.replay.certificate!, caFingerprint: this.tlsContext.caFingerprint, retry: true };
    const leaf = await this.tlsContext.issueHost(sans, plan.identity.hostId, input.publicKey);
    // Signing yields: a machine may have connected or a name been taken meanwhile, so the commit decides again.
    const result = this.store.commitHostEnrollment({ ...request, now: Date.now() }, names, plan, leaf.cert);
    // A Home without history may come back under another slug; it is still one machine.
    for (const [host, d] of this.daemonRecords) if (d.hostId === result.identity.hostId && host !== result.identity.host) this.daemonRecords.delete(host);
    const previous = this.daemonRecords.get(result.identity.host);
    this.daemonRecords.set(result.identity.host, {
      host: result.identity.host,
      hostId: result.identity.hostId,
      displayName: previous?.displayName ?? result.identity.host,
      aliases: previous?.aliases ?? [],
      legacyAliases: previous?.legacyAliases ?? [],
      url: previous?.url ?? this.config.knownDaemons[result.identity.host] ?? "",
      isRoot: false,
      online: previous?.online ?? false,
      lastSeenAt: previous?.lastSeenAt ?? Date.now(),
      ...(previous?.version ? { version: previous.version } : {}),
    });
    for (const link of this.hostLinks) {
      const id = link.hostIdentity!;
      if (id.hostId === result.identity.hostId && id.keyFingerprint !== result.identity.keyFingerprint) link.close();
    }
    const bindings = this.store.hosts.listHostIdentities();
    for (const child of this.children.values()) if (child.hostIdentity) child.notify(Methods.hostBindings, bindings);
    this.emitDaemons();
    if (plan.invite.name && plan.invite.name !== result.identity.host) {
      // The name was free when the invitation was made; if it was taken since, the machine still joins.
      try { this.renameHost(result.identity.host, plan.invite.name); }
      catch (error) { this.log(`${result.identity.host} joined without the name '${plan.invite.name}': ${(error as Error).message}`); }
    }
    return { hostId: result.identity.hostId, host: result.identity.host, cert: result.certificate, caFingerprint: this.tlsContext.caFingerprint, retry: result.retry };
  }

  /** Root: short-lived nonces for enrolled Host leaf renewal (hostId → nonce/expiry). */
  private hostChallenges = new Map<string, { nonce: string; expiresAt: number }>();

  issueHostChallenge(hostId: string): { nonce: string; expiresAt: number } {
    if (!this.isRoot) throw new RpcError("not_root", "only the Root issues Host renewal challenges");
    const identity = this.store.hosts.getHostIdentity(hostId);
    if (identity?.state === "revoked") throw new RpcError("host_revoked", revokedMessage(identity.host));
    if (!identity || identity.state !== "enrolled") throw new RpcError("not_found", "no enrolled Host with that Host ID");
    const now = Date.now();
    for (const [id, challenge] of this.hostChallenges) if (challenge.expiresAt <= now) this.hostChallenges.delete(id);
    const challenge = { nonce: randomBytes(32).toString("hex"), expiresAt: now + 2 * 60_000 };
    this.hostChallenges.set(hostId, challenge);
    if (this.hostChallenges.size > 1000) this.hostChallenges.delete(this.hostChallenges.keys().next().value!);
    return challenge;
  }

  async renewHostLeaf(input: { hostId: string; nonce: string; signature: string; publicKey: string; sans: string[] }): Promise<{ cert: string; hostId: string; caFingerprint: string }> {
    if (!this.isRoot || !this.tlsContext?.issueHost) throw new RpcError("not_root", "only the Root issues Host certificates");
    const identity = this.store.hosts.getHostIdentity(input.hostId);
    if (identity?.state === "revoked") throw new RpcError("host_revoked", revokedMessage(identity.host));
    if (!identity || identity.state !== "enrolled") throw new RpcError("not_found", "no enrolled Host with that Host ID");
    const challenge = this.hostChallenges.get(input.hostId);
    if (!challenge || challenge.nonce !== input.nonce || challenge.expiresAt <= Date.now()) {
      throw new RpcError("challenge_expired", "request a fresh renewal challenge from the Root");
    }
    if (keyFingerprintOfPublicKey(input.publicKey) !== identity.keyFingerprint) {
      throw new RpcError("credential_superseded", "this key is not the enrolled identity for that Host; create a new invite to re-key");
    }
    if (!verifyHostRenewal(input.publicKey, input.hostId, input.nonce, input.signature)) {
      throw new RpcError("bad_signature", "the renewal proof was not signed by the enrolled Host key");
    }
    const sans = [...new Set(input.sans.map((name) => name.trim()).filter(Boolean))].sort();
    if (!sans.length || sans.length > 64 || !input.sans.every(validSanName)) {
      throw new RpcError("bad_request", "sans must contain 1–64 valid DNS names or IPv4/IPv6 addresses");
    }
    this.hostChallenges.delete(input.hostId);
    const leaf = await this.tlsContext.issueHost(sans, input.hostId, input.publicKey);
    const binding = this.store.hosts.getHostIdentity(input.hostId);
    // Removed while the leaf was being signed: say so, not "re-key".
    if (binding?.state === "revoked") throw new RpcError("host_revoked", revokedMessage(binding.host));
    if (binding?.state !== "enrolled" || binding.keyFingerprint !== identity.keyFingerprint || binding.revision !== identity.revision) {
      throw new RpcError("credential_superseded", "Host key changed during certificate renewal");
    }
    if (hostIdFromCertificate(leaf.cert) !== input.hostId) throw new RpcError("bad_identity", "issued certificate does not carry the Host ID");
    return { cert: leaf.cert, hostId: input.hostId, caFingerprint: this.tlsContext.caFingerprint };
  }

  private routerIntent?: { supersede: () => void };
  private routerChangesStopped = false;
  private routerStartup?: { saved: RouterConfig; promise: Promise<void>; resolve: () => void };
  private readonly loadingProviders = new Map<string, Promise<{ complete: CompleteFn } | { router: Router }>>();
  private activeProvider?: { model: string; value: { complete: CompleteFn } | { router: Router } };

  private prepareProvider(model: string) {
    if (this.activeProvider?.model === model) return Promise.resolve(this.activeProvider.value);
    const existing = this.loadingProviders.get(model);
    if (existing) return existing;
    if (this.loadingProviders.size >= 2) throw new RpcError("router_busy", "router models are still loading; retry shortly");
    const loading = Promise.resolve().then(async () => this.routerFactory
      ? { router: await this.routerFactory(model) } : { complete: await piComplete(model) })
      .finally(() => { this.loadingProviders.delete(model); });
    this.loadingProviders.set(model, loading);
    return loading;
  }

  /** Change one field of the active router and save it only after successful preparation. */
  setRouterSetting(edit: RouterEdit) {
    const startup = edit.key !== "model" ? this.routerStartup?.saved : undefined;
    const expected = savedRouterField(this.store.home, edit.key);
    return this.installRouter({ ...(startup ?? this.config.router), [edit.key]: edit.value }, () => {
      commitRouterEdit(this.store.home, edit, expected, startup);
    });
  }

  setRouterModel(model: string | null) {
    return this.setRouterSetting(parseRouterEdit("router.model", model ?? ""));
  }

  /** Adopt saved settings without writing any file, and leave failed settings pending. */
  applySavedRouter() {
    return this.reconcileRouter(loadConfig(this.store.home).router);
  }

  private reconcileRouter(saved: RouterConfig) {
    return this.installRouter(saved, () => {
      if (!sameRouterConfig(loadConfig(this.store.home).router, saved)) {
        throw new RpcError("router_conflict", "saved router settings changed during preparation; apply them again");
      }
    });
  }

  private async installRouter(next: RouterConfig, commit: () => void) {
    const active = () => ({ router: this.router.name, ...(this.routerModel ? { model: this.routerModel } : {}) });
    const failure = (code: string, error: string) => ({ ok: false as const, ...active(), code, error });
    if (this.routerChangesStopped) return failure("router_stopped", "this daemon is stopping; no change was applied");
    let supersede!: () => void;
    const cancelled = new Promise<undefined>((resolve) => { supersede = () => resolve(undefined); });
    this.routerIntent?.supersede();
    const intent = { supersede };
    this.routerIntent = intent;
    const current = () => this.routerIntent === intent;
    const superseded = () => failure("router_superseded", "a newer router setting took precedence; this change was not applied");
    const { model, timeoutMs, concurrency } = next;
    try {
      let router = this.router;
      let provider = this.activeProvider;
      if (model && (this.routerModel !== model || this.config.router.timeoutMs !== timeoutMs || this.config.router.concurrency !== concurrency)) {
        const value = await Promise.race([this.prepareProvider(model), cancelled]);
        if (!value || !current()) return superseded();
        provider = { model, value };
        router = "complete" in value
          ? new LlmRouter(value.complete, new RulesRouter(), { timeoutMs, concurrency }) : value.router;
      } else if (!model && (this.routerModel || !this.hasInjectedRouter)) {
        if (this.router.name !== "rules" || this.routerModel) router = new RulesRouter();
        provider = undefined;
      }
      if (!current()) return superseded();
      commit();
      const changed = this.router !== router;
      this.config.router = next;
      this.router = router;
      this.routerModel = model;
      this.activeProvider = provider;
      this.lastRouterError = undefined;
      if (changed) this.log(model ? `router: llm (${model})` : "router: rules");
      return { ok: true as const, ...active() };
    } catch (error) {
      if (!current()) return superseded();
      this.lastRouterError = (error as Error).message;
      this.log(`router change failed (${this.lastRouterError}); using ${this.router.name}`);
      return failure(error instanceof RpcError ? error.code : "router_unavailable", this.lastRouterError);
    } finally {
      if (current()) {
        this.routerIntent = undefined;
        this.routerStartup?.resolve();
        this.routerStartup = undefined;
      }
    }
  }

  /** The first published (or rejected) current startup intent releases waiting Orders. */
  startRouter(): void {
    const saved = this.config.router;
    if (!saved.model) return;
    this.config.router = { ...saved, model: undefined };
    let resolve!: () => void;
    const promise = new Promise<void>((done) => { resolve = done; });
    this.routerStartup = { saved, promise, resolve };
    void this.reconcileRouter(saved);
  }

  stopRouterChanges(): void {
    this.routerChangesStopped = true;
    this.routerIntent?.supersede();
    this.routerIntent = undefined;
    this.routerStartup?.resolve();
    this.routerStartup = undefined;
  }

  private async routerReady(): Promise<void> {
    await this.routerStartup?.promise;
  }

  routerStatus(): { router: string; model?: string; error?: string; routerLoading?: true } {
    return {
      router: this.router.name,
      ...(this.routerModel ? { model: this.routerModel } : {}),
      ...(this.lastRouterError ? { error: this.lastRouterError } : {}),
      ...(this.routerStartup ? { routerLoading: true as const } : {}),
    };
  }

  /**
   * The address other Daemons use for this one. On a TLS network it names the TLS endpoint
   * (`wss://<advertise>:<tls port>`), so Root records, `knownDaemons` and the children's direct-link
   * addresses carry TLS too (v4-6 §10.3, #80). Plaintext mode keeps `ws://<advertise>:<port>`.
   */
  url(): string {
    const advertised = this.config.advertise ?? lanAddress();
    if (this.tlsContext?.network && this.tlsPort) return `wss://${hostWithPort(bareHost(advertised), this.tlsPort)}`;
    return `ws://${hostWithPort(advertised, this.config.port)}`;
  }

  /** The TLS listener's port (set by `runDaemon`); advertised in `/api/tls` and in `url()`. */
  tlsPort?: number;
  tlsBind?: string;
  /** Why this child has not joined the TLS network yet (v4-6 §10.3); cleared once it has. */
  tlsWaiting?: string;
  tlsNeedsEnrollment = false;

  /** `host:port` (a main, plaintext-port address) → the `wss://` endpoint that Host answered with (#92). */
  private tlsEndpoints = new Map<string, string>();
  /** Root: the address each child reported in its latest handshake, so clearing a pin returns to it (#92). */
  private reportedUrls = new Map<string, string>();
  /** Root: Hosts forgotten (v4-8) → when. An address probe that started before that must not write them back. */
  private forgotten = new Map<string, number>();
  /**
   * Hosts whose Daemon link arrived on the plaintext port while TLS is on, and was refused (#89).
   * Cleared when that Host next connects over TLS.
   */
  private refusedPlaintext = new Map<string, { host: string; kind: "daemon" | "peer"; at: number; version?: string; ownRecord?: boolean }>();

  /**
   * The refusals still worth reporting, each marked `recent` while that Host is still trying (#93). A
   * refusal nobody repeats for `refusedForgetMs` is dropped, with the Network-page record it alone
   * created: one probe must not keep `cafe doctor` failing forever.
   */
  private refusals(now = Date.now(), emit = true): Array<{ host: string; kind: "daemon" | "peer"; at: number; version?: string; recent: boolean }> {
    for (const [host, r] of this.refusedPlaintext) {
      if (now - r.at < this.timing.refusedForgetMs) continue;
      this.refusedPlaintext.delete(host);
      const rec = this.daemonRecords.get(host);
      if (rec && !rec.online) {
        if (r.ownRecord) this.daemonRecords.delete(host);
        else delete rec.refused;
        if (emit) this.emitDaemons();
      }
    }
    return [...this.refusedPlaintext.values()].map(({ ownRecord: _own, ...r }) => ({ ...r, recent: now - r.at < this.timing.refusedRecentMs }));
  }

  /** This Daemon's main (plaintext-port) address as other machines reach it: what `root:` / `cafe connect` take. */
  mainAddress(): string {
    return hostWithPort(this.config.advertise ?? lanAddress(), this.config.port);
  }

  /**
   * The names this Host's leaf must carry: host, `advertise`, every local IPv4 address and the
   * configured `security.tls.sans` (#91). Read live, so a VPN that comes up later, or a name a person
   * adds, is noticed by the renewal check and by `cafe doctor`.
   */
  desiredSans(): string[] {
    return sanList({ host: this.config.host, advertise: this.config.advertise, lan: localAddresses(), extra: this.config.security.tls.sans });
  }

  /**
   * What another machine needs to join this Root with `cafe connect` (the token is read on the Root).
   * `addresses` lists every local IPv4 address unless `advertise` is set (#95): a Root on a LAN and a
   * VPN is reached at a different address from each, and only the person knows which one the other
   * machine can reach. `address` is the first, kept for older clients.
   */
  joinHint(): { address: string; addresses: string[]; advertised: boolean; caFingerprint?: string; rootHostId?: string } {
    const fp = this.tlsStatus().caFingerprint;
    const j = joinAddresses({ advertise: this.config.advertise, port: this.config.port, tlsPort: this.tlsPort, lan: localAddresses() });
    return { address: j.addresses[0]!, ...j, ...(fp ? { caFingerprint: `sha256:${fp}` } : {}), ...(this.isRoot && isHostId(this.hostId) ? { rootHostId: this.hostId } : {}) };
  }

  /** An external forwarded port is a candidate, not a claim about what this socket accepts. */
  joinAddressProblem(): { detail: string; next: string } | undefined {
    return joinAddressProblem({
      advertise: this.config.advertise, bind: this.tlsBind, addresses: this.joinHint().addresses,
      ipv6Available: Object.values(networkInterfaces()).some((list) => list?.some((ni) => ni.family === "IPv6" && !ni.internal)),
      port: this.config.port, tlsPort: this.tlsPort,
    });
  }

  /**
   * Encrypted Web addresses for other devices (v4-9): the TLS port serves the same Web UI. One
   * `https://` per address `joinAddresses()` offers, keeping only those the current leaf names (a
   * DHCP change waits for the next renewal) and never a loopback address. `undefined` while TLS is
   * off or the Host is not on the network yet: its temporary CA is replaced at enrolment, so a
   * person must not be asked to trust it.
   */
  webHttps(): string[] | undefined {
    const ctx = this.tlsContext;
    if (!ctx?.network || !this.tlsPort || this.joinAddressProblem()) return undefined;
    const cert = ctx.current().cert;
    const advertise = this.config.advertise ? bareHost(this.config.advertise) : undefined;
    return joinAddresses({ advertise, port: this.tlsPort, lan: localAddresses() })
      .addresses.map((a) => bareHost(a))
      .filter((h) => {
        const name = h.replace(/^\[|\]$/g, "");
        return !/^127\.|^localhost$|^::1$/.test(name) && sanCovers(cert, name);
      })
      .map((h) => `https://${hostWithPort(h, this.tlsPort!)}/`);
  }

  tlsStatus(): {
    mode: "plaintext" | "tls";
    port?: number;
    network?: boolean;
    caFingerprint?: string;
    waiting?: string;
    refused?: Array<{ host: string; kind: "daemon" | "peer"; at: number; version?: string; recent: boolean }>;
  } {
    if (!this.tlsContext) return { mode: "plaintext" };
    const network = !!this.tlsContext.network;
    const refused = this.refusals();
    return {
      mode: "tls",
      ...(this.tlsPort ? { port: this.tlsPort } : {}),
      network,
      caFingerprint: this.tlsContext.caFingerprint,
      ...(!network ? { waiting: this.tlsWaiting ?? "enrolling the network CA" } : {}),
      ...(refused.length ? { refused } : {}),
    };
  }

  /**
   * Fail-closed on the accepting side (#89): with TLS on, a Daemon↔Daemon handshake (a child's
   * uplink, a direct link) must arrive on the TLS port. The token in that `initialize` frame has
   * already crossed the network in the clear, so the link is refused, not tolerated.
   */
  private refusePlaintextLink(p: InitializeParams): never {
    const host = p.host ?? "unknown host";
    const kind = p.kind === "daemon" ? "daemon" : "peer";
    const first = !this.refusedPlaintext.has(host);
    const ownRecord = this.refusedPlaintext.get(host)?.ownRecord ?? (kind === "daemon" && this.isRoot && !!p.host && !this.daemonRecords.has(p.host));
    this.refusedPlaintext.set(host, { host, kind, at: Date.now(), ownRecord, ...(p.cafeVersion ? { version: p.cafeVersion } : {}) });
    if (kind === "daemon" && this.isRoot && p.host) {
      // Show the Host as refused rather than letting it vanish; its plaintext address is not kept.
      const now = Date.now();
      const prev = this.daemonRecords.get(p.host);
      if (!prev || !prev.online || this.children.get(p.host) === undefined) {
        this.daemonRecords.set(p.host, {
          ...(prev ?? { host: p.host, hostId: p.host, displayName: p.displayName ?? p.host, aliases: [], legacyAliases: [], url: "", isRoot: false }),
          online: false,
          lastSeenAt: prev?.lastSeenAt ?? now,
          ...(p.cafeVersion ? { version: p.cafeVersion } : {}),
          refused: { reason: "plaintext", at: now },
        });
        this.emitDaemons();
      }
    }
    if (first) this.log(`tls: refused a plaintext ${kind === "daemon" ? "uplink" : "direct link"} from ${host}${p.cafeVersion ? ` (cafe ${p.cafeVersion})` : ""}; it must connect over TLS`);
    const tlsPort = this.tlsPort ? ` (TLS port ${this.tlsPort})` : "";
    throw new RpcError(
      "tls_required",
      `${this.host} requires TLS${tlsPort}, but ${host} connected in plaintext. On ${host}: upgrade cafe to ${this.version} or later, ` +
        "set security.mode to tls (cafe config set security.mode tls), and restart it (cafe daemon restart); it then joins over wss automatically",
    );
  }

  /**
   * The WebSocket base URL (no `/ws`) to dial another Daemon at `addr` — a `wss://` / `ws://` URL or a
   * bare `host:port` (v4-6 §10.3). On a TLS network a plaintext address (a hand-set pin, the Root's main
   * address, an older Daemon's self-report) is upgraded by asking that Host for its TLS port; it is
   * never dialled in plaintext. A Host still waiting to join the network dials nothing.
   */
  private async resolveDaemonUrl(addr: string): Promise<string> {
    const trimmed = addr.replace(/\/+$/, "").replace(/\/ws$/, "");
    if (!this.tlsContext) return /^wss?:\/\//.test(trimmed) ? trimmed : `ws://${trimmed}`;
    if (!this.tlsContext.network) throw new Error(`not on the TLS network yet (${this.tlsWaiting ?? "enrolling"}); nothing is sent in plaintext`);
    if (trimmed.startsWith("wss://")) return trimmed;
    const plain = trimmed.replace(/^ws:\/\//, "");
    try {
      const resolved = `wss://${await tlsAddressOf(plain, { ca: this.tlsContext.ca })}`;
      this.tlsEndpoints.set(plain, resolved);
      return resolved;
    } catch (err) {
      // Keep the original error as `cause`: `describeFetchError` reads the code from it, and dropping
      // it turned every TLS-port discovery failure back into "fetch failed" (#103).
      throw new Error(`cannot find the TLS port of ${plain}: ${(err as Error).message}`, { cause: err });
    }
  }

  /**
   * One HTTP request to another machine. The caller names the machine, never an address: which address,
   * whether it is encrypted and the network token are decided here only. An attachment download that
   * built its own `http://` address failed on the TLS port, and sent the token and the file in the clear
   * to a hub's plaintext port (#535).
   */
  async hostRequest(host: string, path: string, init: HostRequestInit = {}): Promise<Response> {
    // The listed address first: a pin that never answered does not replace the one a machine is online with (#103).
    const rec = this.daemons().find((d) => d.host === host);
    const address = rec?.url || this.dialAddress(host, rec);
    if (!address) throw new Error(`no address is known for ${host}`);
    return this.requestAt(address, path, init);
  }

  /** `hostRequest` for an address that is still being proven, or that must be exactly this one. */
  private async requestAt(address: string, path: string, init: HostRequestInit = {}): Promise<Response> {
    const url = `${(await this.resolveDaemonUrl(address)).replace(/^ws/, "http")}${path}`;
    const headers = { ...(this.config.token ? { authorization: `Bearer ${this.config.token}` } : {}), ...init.headers };
    return hostFetch(url, { ...init, headers }, this.tlsContext?.ca);
  }

  /** `ws` client options for a Daemon link: trust exactly the network's CA, never disable verification. */
  private linkOptions(host: string | undefined, verified: (cert: X509Certificate) => void): import("ws").ClientOptions {
    if (!this.tlsContext?.network) return {};
    const expected = host === undefined ? this.rootHostId : [...this.rootBindings.values()].find((binding) => binding.host === host)?.hostId ?? (this.isRoot ? this.store.hosts.getHostIdentityByHost(host)?.hostId : undefined);
    if (!expected) throw new RpcError("host_auth_required", "no authenticated Host binding; reconnect to an enrolled Root first");
    const check = pinnedServerIdentity(expected, {
      error: (message) => new RpcError("bad_identity", message),
      then: (certificate) => {
        if (host !== undefined) {
          const binding = this.trustBinding(expected);
          if (binding?.state !== "enrolled" || binding.host !== host || binding.keyFingerprint !== keyFingerprintOf(certificate.toString())) {
            return new RpcError("bad_identity", "server certificate does not match the current Root binding");
          }
        }
        verified(certificate);
        return undefined;
      },
    });
    return {
      ...this.tlsContext.current(), ca: this.tlsContext.ca, agent: new HttpsAgent({ maxCachedSessions: 0 }),
      checkServerIdentity: check as unknown as import("ws").ClientOptions["checkServerIdentity"],
    };
  }

  private hostLinkHello(): Pick<InitializeParams, "hostId" | "hostAuthVersion" | "rootHostId"> {
    return { hostId: this.hostId, hostAuthVersion: 1, rootHostId: this.rootHostId };
  }

  private verifyHostHello(hello: { protocolVersion?: number; hostAuthVersion?: number; hostId?: string; rootHostId?: string }, certificate: X509Certificate): string {
    if (hello.protocolVersion !== PROTOCOL_VERSION) throw new RpcError("protocol_mismatch", "remote Host uses a different protocol version");
    // The TLS Host-authentication handshake is claimed explicitly, and a peer that does not claim it
    // fails closed (tls-peer-pin), whatever its protocol number says.
    if (hello.hostAuthVersion !== 1) throw new RpcError("host_auth_required", "upgrade and enroll the remote Host");
    const id = hostIdFromCertificate(certificate.toString());
    if (!id || hello.hostId !== id || hello.rootHostId !== this.rootHostId) throw new RpcError("bad_identity", "remote Host hello does not match the certificate or pinned Root");
    return id;
  }

  /**
   * #428: the Root's last refusal of this Host's handshake (its code and reason), cleared by the next
   * connection. Status, doctor and `cafe root test` read it, so a refused machine is not reported as
   * one that merely cannot reach the hub.
   */
  rootRefusal?: { code: string; message: string; at: number; next?: string };

  /**
   * #428: record (or clear) the hub's refusal. A refusal repeats on every retry: a new reason is
   * logged once and pushed to the Web once; the same reason again only refreshes its time.
   */
  private setRootRefusal(refusal: { code: string; message: string; at: number; next?: string } | undefined): void {
    const changed = refusal?.code !== this.rootRefusal?.code || refusal?.message !== this.rootRefusal?.message;
    if (refusal && changed) this.log(`root refused this machine (${refusal.code}): ${refusal.message}`);
    this.rootRefusal = refusal;
    if (changed) for (const ui of this.uis) ui.notify(Methods.rootRefusal, refusal ? { refusal } : {});
  }

  get rootOnline(): boolean {
    return this.isRoot || (this.uplink !== undefined && !this.uplink.isClosed);
  }

  // -------------------------------------------------------------------------
  // Connections
  // -------------------------------------------------------------------------

  private rootBindings = new Map<string, HostIdentity>();
  private hostLinks = new Set<Peer>();

  private trustBinding(hostId: string): HostIdentity | undefined {
    return this.isRoot ? this.store.hosts.getHostIdentity(hostId) : this.rootBindings.get(hostId);
  }

  /**
   * Round 171: the one test that a verified client certificate (`tls.authorized` already checked by
   * the listener) is another Host enrolled in this network: an enrolled binding whose key matches,
   * not this Host. `initialize` adds its own hello checks on top; the hub's release download and its
   * memory of refused machines use it as is.
   */
  enrolledBinding(certificate: X509Certificate | undefined): { id: string; binding: HostIdentity } | undefined {
    if (!certificate || !this.tlsContext?.network) return undefined;
    const pem = certificate.toString();
    const id = hostIdFromCertificate(pem);
    const binding = id ? this.trustBinding(id) : undefined;
    if (!id || !binding || binding.state !== "enrolled" || binding.keyFingerprint !== keyFingerprintOf(pem) || id === this.hostId) return undefined;
    return { id, binding };
  }

  /** Round 171 (#27): the release this hub serves to its children (made on first request). */
  private releaseArtifact?: ReleaseArtifact;

  /** At start, on a TLS hub: remember what this process runs, so it never serves anything else. */
  recordRunningRelease(home: string): void {
    if (!this.isRoot || !this.tlsContext?.network || this.releaseArtifact) return;
    this.releaseArtifact = new ReleaseArtifact(home, this.version, (m) => this.log(m));
    this.releaseArtifact.recordStart();
  }

  /**
   * Round 171 (#27): the hub's release for `GET /api/release(.tgz)`. One gate: the TLS listener, a
   * certificate the listener verified, and an enrolled, unrevoked binding of another Host
   * (`enrolledBinding`, the predicate `initialize` uses). No token path: a plaintext network does not
   * fetch code.
   */
  async releaseFor(tls: TLSSocket | undefined): Promise<ReleaseInfo & { file: string }> {
    if (!tls?.encrypted) throw new RpcError("tls_required", "a release is served only on this hub's TLS port");
    const certificate = tls.authorized ? tls.getPeerX509Certificate() : undefined;
    const presented = certificate ? hostIdFromCertificate(certificate.toString()) : undefined;
    const known = presented ? this.trustBinding(presented) : undefined;
    if (known?.state === "revoked") throw new RpcError("host_revoked", revokedMessage(known.host));
    if (!this.enrolledBinding(certificate)) throw new RpcError("host_auth_required", "a release is served only to a machine enrolled in this network");
    if (!this.isRoot || !this.releaseArtifact) throw new RpcError("release_unavailable", "only the hub of an encrypted network serves its release");
    return this.releaseArtifact.get();
  }

  /**
   * Machines this one refused for running another protocol (Round 171, walkthrough P2-2), keyed by the
   * enrolled binding's host on TLS (a token alone cannot name another machine), for the machines check.
   * Cleared by that machine's next successful handshake; forgotten after `refusedForgetMs`.
   */
  private refusedProtocol = new Map<string, { version?: string; protocolVersion: number; at: number }>();

  private noteProtocolRefusal(p: LooseHello, certificate: X509Certificate | undefined): void {
    if (p.kind !== "daemon" && p.kind !== "peer") return;
    const host = this.tlsContext ? this.enrolledBinding(certificate)?.binding.host : p.host;
    if (!host || (this.refusedProtocol.size >= 256 && !this.refusedProtocol.has(host))) return;
    this.refusedProtocol.set(host, { protocolVersion: p.protocolVersion ?? 1, at: Date.now(), ...(p.cafeVersion ? { version: p.cafeVersion } : {}) });
  }

  private protocolRefusalOf(host: string, now: number): { version?: string; protocolVersion: number } | undefined {
    const r = this.refusedProtocol.get(host);
    if (!r) return undefined;
    if (now - r.at >= this.timing.refusedForgetMs) {
      this.refusedProtocol.delete(host);
      return undefined;
    }
    return { protocolVersion: r.protocolVersion, ...(r.version ? { version: r.version } : {}) };
  }

  private installRootBindings(raw: unknown): void {
    if (!Array.isArray(raw)) throw new RpcError("host_auth_required", "Root did not supply Host identity bindings");
    const bindings = new Map<string, HostIdentity>();
    for (const item of raw) {
      const binding = HostIdentity.parse(item);
      if (bindings.has(binding.hostId)) throw new RpcError("bad_identity", "duplicate Root Host binding");
      bindings.set(binding.hostId, binding);
    }
    this.rootBindings = bindings;
    this.store.setKv("rootHostBindings", [...bindings.values()]);
    for (const link of this.hostLinks) {
      const identity = link.hostIdentity!;
      const current = bindings.get(identity.hostId);
      if (current?.state !== "enrolled" || current.keyFingerprint !== identity.keyFingerprint) link.close();
    }
  }

  private bindHostCertificate(peer: Peer, certificate: X509Certificate, hostId: string): void {
    peer.bindHostIdentity({ hostId, keyFingerprint: keyFingerprintOf(certificate.toString()) });
    this.hostLinks.add(peer);
    const expiry = Date.parse(certificate.validTo);
    let timer: ReturnType<typeof setTimeout>;
    const checkExpiry = () => {
      const remaining = expiry - Date.now();
      if (remaining <= 0) peer.close();
      else {
        timer = setTimeout(checkExpiry, Math.min(remaining, 2_147_483_647));
        timer.unref();
      }
    };
    checkExpiry();
    this.hostLinkCleanup.set(peer, () => clearTimeout(timer));
  }

  private hostLinkCleanup = new WeakMap<Peer, () => void>();
  private dropHostCertificate(peer: Peer): void {
    this.hostLinkCleanup.get(peer)?.();
    this.hostLinks.delete(peer);
  }

  /** Attach a freshly accepted socket. `local` = loopback (no token required for UI and Agents). */
  accept(ws: WebSocket, local: boolean, secure = false, certificate?: X509Certificate): void {
    const peer = new Peer(batchedFrames(ws));
    peer.gate = this.outboundGate;
    ws.on("message", (data: Buffer) => {
      const hostLink = peer.meta.kind === "daemon" || peer.meta.kind === "peer";
      const refusal = !hostLink && data.length > MAX_CLIENT_REQUEST_BYTES
        ? new RpcError("too_large", `the message is larger than ${MAX_CLIENT_REQUEST_BYTES >> 20} MB\nnext: attach the text as a file`)
        : undefined;
      void peer.receive(data.toString(), refusal);
    });
    ws.on("close", () => {
      this.dropHostCertificate(peer);
      peer.closed();
      this.onPeerClosed(peer);
    });
    ws.on("error", () => ws.close());
    peer.on(Methods.initialize, (raw) => {
      if (peer.meta.kind) throw new RpcError("bad_identity", "connection already initialized");
      // Round 171 (cross-version contract, version.ts): the token and the protocol are read from the
      // raw hello before its schema, so a hello from another protocol is `protocol_mismatch` even when
      // the shape of InitializeParams changed between the two releases.
      const hello = looseHello(raw);
      if (!local && !this.acceptsNetworkToken(hello.token)) throw new RpcError("unauthorized", "bad token");
      if (hello.protocolVersion !== PROTOCOL_VERSION) {
        this.noteProtocolRefusal(hello, certificate);
        // Round 172 (#27 A2, review I9): after an unattended update, a terminal session on this machine
        // still runs the old extension. Round 187: it loads the new one by itself when it can; one that
        // cannot hears what to do, and status counts it.
        if (local && hello.kind === "agent") {
          const older = (hello.protocolVersion ?? 0) < PROTOCOL_VERSION;
          if (older && !hello.replacesItself) this.refusedSession = { at: Date.now(), ...(hello.cafeVersion ? { version: hello.cafeVersion } : {}) };
          throw new RpcError("protocol_mismatch", older
            ? `this session runs cafe ${hello.cafeVersion ?? "(older)"}, but this machine now runs cafe ${this.version}; ${hello.replacesItself ? "it loads the new one by itself" : "restart this session to load it"}`
            : `this session runs a newer cafe${hello.cafeVersion ? ` (${hello.cafeVersion})` : ""} than this machine's daemon (${this.version})\nnext: cafe daemon restart`, { protocolVersion: PROTOCOL_VERSION });
        }
        throw new RpcError("protocol_mismatch", this.mismatchMessage(hello));
      }
      const p = InitializeParams.parse(raw);
      const hostLink = p.kind === "daemon" || p.kind === "peer";
      if (hostLink && this.tlsContext) {
        if (!secure) this.refusePlaintextLink(p);
        if (!certificate || !this.tlsContext.network || p.hostAuthVersion !== 1) {
          throw new RpcError("host_auth_required", "Host links require an enrolled certificate. Upgrade cafe and enroll with a Root invitation.");
        }
        const presented = hostIdFromCertificate(certificate.toString());
        const known = presented ? this.trustBinding(presented) : undefined;
        if (known?.state === "revoked") throw new RpcError("host_revoked", revokedMessage(known.host));
        const enrolled = this.enrolledBinding(certificate);
        if (!enrolled || p.hostId !== enrolled.id || p.host !== enrolled.binding.host || p.rootHostId !== this.rootHostId) {
          throw new RpcError("bad_identity", "Host identity does not match the enrolled certificate binding");
        }
        const { id, binding } = enrolled;
        if (!this.acceptsNetworkToken(p.token)) throw new RpcError("unauthorized", "bad token");
        this.bindHostCertificate(peer, certificate, id);
        this.refusedPlaintext.delete(binding.host);
      }
      peer.meta.kind = p.kind;
      if (hostLink && p.host) this.refusedProtocol.delete(p.host);
      // Bind the agent RPC surface only after a successful handshake (token + protocol). Binding it
      // on accept let any network socket that could open /ws create Orders or register a Barista
      // before initialize (v4-11 review).
      this.bindAgentMethods(peer, local);
      // Both directions check: an idle accepted link whose peer died looks exactly like a healthy one.
      if (p.kind === "daemon" || p.kind === "peer") this.watchLink(ws);
      // #276 (v4-18): a frozen or half-open Agent never sends FIN, so without a probe it stays
      // "online · idle" forever. A dead socket is closed and the ordinary close path runs; there is
      // no separate "unresponsive" state. Browser (`ui`) sockets are not pinged.
      if (p.kind === "agent") peer.meta.liveness = this.watchSocket(ws, this.timing.agentPingMs, 3);
      if (hostLink) this.onHostLinked?.();
      if (p.kind === "daemon") return this.onChildDaemon(peer, p);
      if (p.kind === "peer") {
        peer.meta.host = p.host;
        if (p.host && p.url && !this.isRoot) this.learnPeers([{ host: p.host, url: p.url }]);
        this.bindLink(peer);
        return { protocolVersion: PROTOCOL_VERSION, cafeVersion: this.version, ...this.hostLinkHello(), host: this.host, displayName: this.displayName, aliases: this.hostAliases, isRoot: this.isRoot };
      }
      if (p.kind === "ui") this.uis.add(peer);
      return { protocolVersion: PROTOCOL_VERSION, cafeVersion: this.version, host: this.host, displayName: this.displayName, aliases: this.hostAliases, isRoot: this.isRoot };
    });
  }

  /** Why a connection from another cafe release was refused, with the fix. */
  private mismatchMessage(p: LooseHello): string {
    const who = p.host ? `${p.host} (cafe ${p.cafeVersion ?? "unknown"})` : `this client (cafe ${p.cafeVersion ?? "unknown"})`;
    return `${who} speaks protocol ${p.protocolVersion ?? 1}, but ${this.host} (cafe ${this.version}) speaks protocol ${PROTOCOL_VERSION}; every machine of a network runs the same release`;
  }

  private onPeerClosed(peer: Peer): void {
    this.uis.delete(peer);
    this.taskControl.disconnected(peer);
    this.detachLog(peer);
    if (peer.meta.kind === "peer") this.linkTable.drop(peer);
    // Drop the key with its last subscriber, as dropLink() does for threadLinks; otherwise every
    // thread ever subscribed keeps an empty Set for the life of the process (#85).
    for (const threadId of this.subscriptionsOf.get(peer) ?? []) {
      const subs = this.subscribers.get(threadId);
      subs?.delete(peer);
      if (subs?.size === 0) this.subscribers.delete(threadId);
    }
    this.subscriptionsOf.delete(peer);
    // A Root shutting down does not mark its children's Agents offline: they may keep working over direct links.
    if (peer.meta.kind === "daemon" && peer.meta.host && !this.stopped) {
      const host = peer.meta.host as string;
      // rev.5 M-2: a reconnect registers the new link before the old one closes; only the link's own
      // entries go.
      const hostId = peer.hostIdentity?.hostId;
      if (hostId && this.childByHostId.get(hostId) === peer) this.childByHostId.delete(hostId);
      if (this.children.get(host) === peer) {
        this.children.delete(host);
        const rec = this.daemonRecords.get(host);
        if (rec) Object.assign(rec, { online: false, lastSeenAt: Date.now() });
        this.noteHostSeen(host, true);
        // Agents behind a disconnected Daemon go offline in the Registry.
        const offline = this.registry.all().filter((r) => r.host === host).map(({ waitingFor: _w, ...r }) => ({ ...r, status: "offline" as const }));
        if (offline.length) this.broadcastDelta(this.registry.upsert(offline));
        this.emitDaemons();
        this.log(`daemon ${host} disconnected`);
      }
    }
    // A shutdown is not a disconnect verdict (#265): sockets close after stop() closed the store, and
    // failing their Orders from here walked into the closed store (noteChildClosed → getThread) as
    // an uncaught exception. The open Orders are recovered on the next start.
    if (this.stopped) return;
    const agentId = peer.meta.agentId as string | undefined;
    if (agentId && this.agents.get(agentId) === peer) {
      const terminalClaim = peer.meta.terminalClaim as string | undefined;
      const claim = terminalClaim ? this.terminalClaims.get(terminalClaim) : undefined;
      if (claim?.agentId === agentId) {
        delete claim.agentId;
        this.scheduleTerminalRelease(terminalClaim!);
      }
      const durable = this.local.get(agentId)?.durableAssignments === true;
      this.agents.delete(agentId);
      this.local.delete(agentId);
      this.unregister(agentId);
      // Fail anything that agent was working on — except a durable assignment that was acknowledged but
// not yet answered: that Order is recoverable (the client redelivers the acked-only queue row on
// restart, #257) and its lease/deadline governs it, so it must not be failed on disconnect. An
// acked assignment that is already answered never reaches here; an in-process reconnect re-attaches.
      for (const t of this.tracking.values()) {
        const s = t.state.targets.get(agentId);
        const durableAcked = durable && s === "acked";
        if ((s === "pending" || s === "acked") && !durableAcked && !(s === "pending" && (t.order.clarificationRecipient || durable))) {
          this.orderInput(t, { kind: "command", command: "fail-target", agentId, reason: "agent disconnected", emit: true });
        }
      }
    }
  }

  private bindAgentMethods(peer: Peer, local = false): void {
    // #276: a quiet client checks the link; answering is the whole job (no events, no state).
    peer.on(Methods.ping, () => ({}));
    peer.on(Methods.agentRegister, async (raw) => {
      if (peer.meta.agentId) throw new RpcError("conflict", "connection is already registered");
      const { resumeAgentId, resumeProof, ...identity } = AgentIdentity.extend({ resumeProof: OwnershipKey.optional() }).parse(raw);
      if (identity.team && identity.teamChannel && this.supervisorBooting) throw new RpcError("team_starting", "Cafe is restoring this team's members; retrying shortly");
      if (identity.supervisedSession && identity.team && identity.teamChannel && this.teamRemoved(identity.team, identity.teamChannel)) {
        throw new RpcError("team_removed", `team ${identity.team} was removed`);
      }
      const takeover = identity.team && identity.teamChannel ? this.checkTuiLaunch(identity) : undefined;
      const register = () => {
        if (peer.isClosed || peer.meta.agentId || this.stopped) throw new RpcError(RpcCodes.closed, "registration is no longer active");
        this.refuseDuplicateMember(identity);
        // #183: a headless member started outside its roster directory is visible, not refused.
        const teamKey = identity.team && identity.teamChannel ? rosterKey({ host: this.host, team: identity.team, channel: identity.teamChannel }) : undefined;
        const teamRec = teamKey ? this.rosterBook.get(teamKey) : undefined;
        const dirMismatch = teamKey
          ? this.headlessMemberDirMismatch(identity, teamRec, teamKey, teamRec?.members.find((m) => m.name === (identity.member ?? identity.name)), identity.member ?? identity.name)
          : false;
        const proof = resumeProof ? ownershipDigest(resumeProof) : undefined;
        const priorProof = resumeAgentId ? this.store.getKv<string>(`agent-proof:${resumeAgentId}`) : undefined;
        if (priorProof && priorProof !== proof) throw new RpcError("bad_identity", "agent resume proof does not match");
        // Round 101 (#319): an agentId is resumable only with the proof this Host stored when it issued
        // the ID. An ID this Host never issued (another Host's, or a home that was reset) gets a new ID,
        // so an Agent never moves between Hosts under one ID and a Thread's targets stay on the Host
        // that assigned them.
        const resumableProof = !!priorProof && priorProof === proof;
        // The rightful owner (it holds the proof) is reconnecting while its previous socket is still
        // registered — a ping timeout, a busy daemon, a client that reopened. Handing it a new ID cost
        // the Agent its identity (in-flight Orders, results, queued rows). The proof is the owner's
        // secret, so the new connection takes over and the stale one is closed; its close path skips
        // cleanup because `agents` no longer points at it.
        // Only against a proof this Host stored: an Agent that never stored one cannot be taken over by
        // anyone who merely knows its (public) ID.
        if (resumeAgentId && priorProof && resumableProof && this.agents.has(resumeAgentId)) {
          const held = this.local.get(resumeAgentId);
          const stale = this.agents.get(resumeAgentId);
          if (held && held.name === identity.name && stale && stale !== peer) {
            this.agents.delete(resumeAgentId);
            this.log(`agent ${held.address} reconnected; closing its previous connection`);
            try {
              stale.close();
            } catch {
              // already closing
            }
          }
        }
        const availableId = resumeAgentId && resumableProof && !this.agents.has(resumeAgentId) ? resumeAgentId : undefined;
        const prev = availableId ? (this.local.get(availableId) ?? this.registry.get(availableId)) : undefined;
        const resumable = prev && prev.host === this.host && prev.name === identity.name ? prev : undefined;
        const now = Date.now();
        const record: AgentRecord = {
          ...identity,
          agentId: resumable?.agentId ?? (prev ? undefined : availableId) ?? ulid(),
          address: resumable?.address ?? formatAddress(identity.name, this.registry.nextInstance(identity.name, this.host, this.local.values()), this.host),
          host: this.host,
          status: "idle",
          registeredAt: now,
          lastSeenAt: now,
          aliases: resumable?.aliases ?? [],
          legacyAliases: resumable?.legacyAliases ?? [],
          ...(resumable?.displayName ? { displayName: resumable.displayName } : {}),
          ...(dirMismatch ? { memberDirMismatch: true } : {}),
        };
        // #293 (r76): after a daemon restart the Agent record starts empty, so the Thread said "acked"
        // while the Agent looked free. An Order still open and acked by this same Agent ID is still its
        // work: put it back on the record. Matched by Agent ID only, so a new process (a new ID) never
        // inherits another's work. A copy whose owner is gone (a marked mirror) is nobody's work now.
        const held = record.agentId === resumeAgentId ? this.heldOrders(record.agentId) : [];
        if (held.length) record.activeOrders = held;
        if (proof) this.store.setKv(`agent-proof:${record.agentId}`, proof);
        peer.meta.agentId = record.agentId;
        peer.meta.loopback = local;
        peer.meta.party = { id: record.agentId, address: record.address, host: this.host } satisfies Party;
        peer.meta.rosterMember = !!teamRec?.authoritative && !teamRec.removed && isTeamMember(record, teamRec, true);
        this.agents.set(record.agentId, peer);
        this.local.set(record.agentId, record);
        if (local && this.supervisor && record.supervisedSession) {
          const current = () => !this.stopped && !peer.isClosed && this.agents.get(record.agentId) === peer;
          void this.supervisor.observeRegistration(record, current, () => current() && this.local.get(record.agentId)?.status !== "offline");
        }
        if (takeover) {
          const key = this.terminalClaimKey(takeover, identity.member ?? identity.name);
          const claim = this.terminalClaims.get(key)!;
          clearTimeout(claim.timer);
          delete claim.timer;
          claim.agentId = record.agentId;
          peer.meta.terminalClaim = key;
        }
        const terminalOf = local && teamKey && record.mode === "tui" && record.pid ? this.rosterOwnerOf(teamKey) : undefined;
        if (terminalOf) this.supervisor?.terminalOpened(terminalOf, record.member ?? record.name, record.pid!);
        this.publishAgents([record]);
        this.learnTeam(record);
        this.log(`registered ${record.address} (${identity.mode}, ${identity.role})`);
        // v4-13: a team member gets its playbook and roster in the registration result. Extra fields
        // are ignored by an old client, and the replicated AgentRecord never carries them.
        const teamContext = this.teamContextFor(record);
        // Round 101 (#319): say why a saved ID was not resumed when it never can be here (this Host did
        // not issue it), so the client adopts the new ID at once instead of retrying for a minute.
        const notIssuedHere = !!resumeAgentId && !priorProof && record.agentId !== resumeAgentId;
        const result = notIssuedHere ? { ...record, resumeRefused: "not_issued_here" as const } : record;
        return teamContext ? { ...result, teamContext } : result;
      };
      if (!takeover) {
        if (identity.team && identity.teamChannel && identity.mode !== "tui") {
          const owner = this.rosterOwnerOf(rosterKey({ host: this.host, team: identity.team, channel: identity.teamChannel }));
          if (owner && this.terminalClaims.has(this.terminalClaimKey(canonicalPathOrMissing(owner), identity.member ?? identity.name))) {
            throw new RpcError("member_already_online", `${identity.member ?? identity.name} is in a terminal`);
          }
        }
        return register();
      }
      const supervisor = this.supervisor!;
      return supervisor.withRosterOperation(takeover, async () => {
        if (peer.isClosed || this.stopped || peer.meta.agentId) throw new RpcError(RpcCodes.closed, "registration is no longer active");
        if (!local || identity.supervisedSession) throw new RpcError("operator_required", "open this member's terminal on its own Host");
        if (this.checkTuiLaunch(identity) !== takeover) throw new RpcError("team_launch_mismatch", "the running roster changed; reopen this member's terminal");
        const name = identity.member ?? identity.name;
        const key = this.terminalClaimKey(takeover, name);
        const proof = resumeProof ? ownershipDigest(resumeProof) : undefined;
        const storedProof = resumeAgentId ? this.store.getKv<string>(`agent-proof:${resumeAgentId}`) : undefined;
        if (storedProof && storedProof !== proof) throw new RpcError("bad_identity", "agent resume proof does not match");
        const prior = this.terminalClaims.get(key);
        const headless = [...this.local.values()].find((record) => record.team === identity.team && record.teamChannel === identity.teamChannel &&
          (record.member ?? record.name) === name && this.agents.has(record.agentId));
        const supervised = supervisor.list().find((worker) => worker.rosterDir === takeover && worker.member === name);
        if (headless?.mode === "tui" || (prior?.proof && prior.proof !== proof) ||
          (headless && (!headless.pid || !supervised?.pid || await readProcessGroup(headless.pid) !== supervised.pid))) {
          throw new RpcError("member_already_online", `${name} already has a session; close it before opening another terminal`);
        }
        if (peer.isClosed || this.stopped) throw new RpcError(RpcCodes.closed, "registration is no longer active");
        const claim = { dir: takeover, name, team: identity.team!, channel: identity.teamChannel!, proof };
        clearTimeout(prior?.timer);
        this.terminalClaims.set(key, claim);
        supervisor.holdByTerminal(takeover, name);
        this.saveTerminalHints();
        try {
          const retired = await supervisor.retireTeamWorkers(takeover, name, { reason: "the member was taken over at its terminal", forget: false });
          if (retired.pending) throw new RpcError("team_handover", `${name}'s background worker is still stopping`);
          if (headless) this.dropAgent(headless.agentId);
          return register();
        } finally {
          if (!this.terminalClaims.get(key)?.agentId) this.scheduleTerminalRelease(key);
        }
      });
    });
    peer.on(Methods.agentStatus, (raw: { status: AgentStatus; waitingFor?: unknown }) => {
      const rec = peer.meta.agentId ? this.local.get(peer.meta.agentId) : undefined;
      const status = AgentStatus.safeParse(raw?.status);
      if (!rec || !status.success) return {};
      // v4-25: a dialog the session reported travels with every status; an absent or invalid field
      // means "not waiting". Validate it: the title is model text that reaches other Hosts.
      const parsed = raw.waitingFor === undefined ? undefined : WaitingFor.safeParse(raw.waitingFor);
      const waitingFor = parsed?.success && status.data !== "offline" ? parsed.data : undefined;
      if (rec.status !== status.data || JSON.stringify(rec.waitingFor) !== JSON.stringify(waitingFor)) {
        const { waitingFor: _old, ...rest } = rec;
        const next = { ...rest, status: status.data, lastSeenAt: Date.now(), ...(waitingFor ? { waitingFor } : {}) };
        this.local.set(rec.agentId, next);
        this.publishAgents([next]);
      }
      return {};
    });
    peer.on(Methods.agentsList, () => this.registry.all());
    peer.on(Methods.agentRename, (x: { agentId: string; displayName?: string; alias?: string; removeAlias?: string }) => {
      if (typeof x.agentId !== "string") throw new RpcError("bad_request", "agentId is required");
      if (x.displayName) return this.renameAgent(x.agentId, x.displayName);
      if (x.alias) return this.aliasAgent(x.agentId, x.alias);
      if (x.removeAlias) return this.removeAgentAlias(x.agentId, x.removeAlias);
      throw new RpcError("bad_request", "displayName, alias or removeAlias is required");
    });
    peer.on(Methods.orderCreate, (raw) => {
      const parsed = CreateOrderParams.safeParse(raw);
      if (!parsed.success) throw invalidInput(parsed.error.issues, CreateOrderParams);
      return this.createOrder(parsed.data, peer);
    });
    peer.on(Methods.orderReceive, (p: { orderId: string; threadId: string; assignmentId: string }) => this.acceptRecipientAssignment(peer, p));
    peer.on(Methods.orderAck, (p: { orderId: string; threadId: string }) => this.agentEvent(peer, p, { type: "order.acked", agentId: peer.meta.agentId }));
    peer.on(Methods.orderBegin, (p: { orderId: string; threadId: string; assignmentId?: string }) => this.beginOrder(peer, p));
    peer.on(Methods.orderHeartbeat, (p: { orderId: string; threadId: string; assignmentId?: string; note?: string }) => {
      const result = this.agentEvent(peer, p, { type: "order.heartbeat", agentId: peer.meta.agentId, note: p.note });
      // #552: the row's own deadline is the one the Order was routed with; it may wait or work for much longer.
      if (p.assignmentId) this.store.keepRecipientAssignment(p.assignmentId, Date.now() + QUEUED_MAX_MS);
      return result;
    });
    peer.on(Methods.orderReply, (p: { orderId: string; threadId: string; assignmentId?: string; text: string; final?: boolean; queued?: boolean; attachments?: Attachment[] }) => {
      const queued = p.queued === true;
      if (queued && p.final !== false) throw new RpcError("bad_request", "only an interim reply can put the Order back in the queue");
      // Another recipient's answer or the short broadcast window would end it while it still waits.
      if (queued && this.metaOf(p.threadId)?.mode !== "unicast") throw new RpcError("queue_unsupported", "only an Order sent to one member can wait in its queue");
      const result = this.agentEvent(peer, p, { type: "order.replied", agentId: peer.meta.agentId, text: p.text, final: p.final ?? true, ...(queued ? { queued } : {}), ...(p.attachments?.length ? { attachments: p.attachments } : {}) });
      if (queued) this.noteOrder(peer.meta.agentId as string, p, "waits");
      return result;
    });
    peer.on(Methods.orderDefer, (p: { orderId: string; threadId: string; text: string }) => this.deferAgentResult(peer, p));
    peer.on(Methods.orderDecline, (p: { orderId: string; threadId: string; reason: string; unavailable?: boolean; started?: unknown }) =>
      this.agentEvent(peer, p, { type: "order.declined", agentId: peer.meta.agentId, reason: p.reason, ...(p.unavailable ? { unavailable: true, ...(typeof p.started === "boolean" ? { started: p.started } : {}) } : {}) }),
    );
    peer.on(Methods.orderReport, async (p: { threadId: string; orderId: string; text: string }) => {
      const agentId = peer.meta.agentId as string | undefined;
      if (!agentId || this.agents.get(agentId) !== peer) throw new RpcError("not_registered", "agent/register first");
      if (typeof p.threadId !== "string" || typeof p.orderId !== "string" || typeof p.text !== "string" || !p.text.trim() || p.text.length > 12_000) {
        throw new RpcError("bad_request", "threadId, orderId and report text (up to 12000 characters) are required");
      }
      const order = this.findParentOrder(p.orderId, p.threadId);
      const delivery = order?.threadId === p.threadId && this.findDelivery(order, agentId, this.host, true);
      // v4-22: a report goes to whoever asked — a person or an Agent. Authorization is about the
      // reporter: a protected delivered recipient of this exact Order, after it closed.
      if (!order || !delivery) {
        throw new RpcError("not_a_target", "only a recipient of the original Order can report its result");
      }
      if (!this.closingEvent(p.threadId, p.orderId)) throw new RpcError("order_open", "reply to the open Order instead");
      const meta = this.metaOf(order.threadId)!;
      const duplicate = this.existingResultReport(order, meta.file, p.text, { agentId });
      const report: ThreadEnvelope = duplicate ?? {
        eventId: ulid(), threadId: order.threadId, orderId: order.orderId, host: this.host, at: Date.now(),
        ...(this.tlsContext?.network ? { eventHostId: this.hostId } : {}),
        actor: { kind: "agent", principalId: agentId },
        event: { type: "order.reported", agentId, ...(this.tlsContext?.network ? { assignmentId: delivery.assignmentId } : {}), text: p.text },
      };
      return this.saveResultReport(report, !duplicate);
    });
    const cancel = (p: { threadId: string; orderId: string }) => this.cancel(p?.threadId, p?.orderId, { peer });
    peer.on(Methods.orderCancel, cancel);
    peer.on(Methods.orderCancelExact, cancel);
    // #410: managed sessions ask before every start and wake, and say when the run settled.
    const managed = () => {
      const agentId = peer.meta.agentId as string | undefined;
      const rec = agentId && this.agents.get(agentId) === peer ? this.local.get(agentId) : undefined;
      if (!agentId || !rec) throw new RpcError("not_registered", "agent/register first");
      return { agentId, address: rec.address };
    };
    peer.on(Methods.orderStart, (p: unknown) => {
      const grant = TaskGrant.safeParse(p);
      if (!grant.success) throw invalidInput(grant.error.issues);
      const { agentId, address } = managed();
      return this.taskControl.start(agentId, address, peer, grant.data);
    });
    peer.on(Methods.orderSettled, (p: { grantIds?: unknown }) => {
      const ids = Array.isArray(p?.grantIds) ? p.grantIds.filter((id): id is string => typeof id === "string").slice(0, 256) : [];
      this.taskControl.settled(managed().agentId, ids);
      return {};
    });
    peer.on(Methods.taskGrants, (p: { grants?: unknown }) => {
      const grants = z.array(TaskGrant).max(256).safeParse(p?.grants ?? []);
      if (!grants.success) throw invalidInput(grants.error.issues);
      const { agentId, address } = managed();
      return { stopped: this.taskControl.announce(agentId, address, peer, grants.data) };
    });
    peer.on(Methods.taskStop, (p: { threadId: string; orderId: string }) => this.stopTask(p?.threadId, p?.orderId, { peer }));
    // Bridged Baristas (Codex / Claude) remember which external session continues a Thread (v3-1 Q79).
    const sessionKey = (p: { threadId?: unknown; kind?: unknown }) => {
      const rec = peer.meta.agentId ? this.local.get(peer.meta.agentId as string) : undefined;
      if (!rec) throw new RpcError("not_registered", "agent/register first");
      if (typeof p.threadId !== "string" || typeof p.kind !== "string") throw new RpcError("bad_request", "threadId and kind are required");
      // Team members commonly share `dir: .`, so cwd is not an identity. Use team/member for them;
      // a plain Barista keeps the cwd key so a restarted process resumes its session (v4-11 review).
      const scope = rec.team && rec.member ? `team:${rec.team}/${rec.member}` : rec.cwd;
      return { kind: p.kind, cwd: scope, threadId: p.threadId };
    };
    peer.on(Methods.agentSessionGet, (p: { threadId: string; kind: string }) => {
      const k = sessionKey(p);
      return { sessionId: this.store.agents.getSession(k.kind, k.cwd, k.threadId) };
    });
    peer.on(Methods.agentSessionSet, (p: { threadId: string; kind: string; sessionId: string }) => {
      const k = sessionKey(p);
      if (typeof p.sessionId !== "string" || !p.sessionId) throw new RpcError("bad_request", "sessionId is required");
      this.store.agents.setSession(k.kind, k.cwd, k.threadId, p.sessionId);
      return {};
    });
    // The asker of an Order, and the member whose piece of work it is a round of: that one answers for
    // the piece, also when another member of it started the round.
    const followsResult = (order: Order): boolean => {
      const agentId = peer.meta.agentId as string | undefined;
      if (!agentId) return false;
      if (order.from.id === agentId) return true;
      const parent = order.parentOrderId && order.parentThreadId ? this.findParentOrder(order.parentOrderId, order.parentThreadId) : undefined;
      return !!parent && this.wasDelivered(parent, agentId, this.host);
    };
    peer.on(Methods.orderResumeResults, (p: { threadId: string; orderId: string }) => {
      const meta = this.metaOf(p.threadId);
      const order = meta ? this.findParentOrder(p.orderId, p.threadId) : undefined;
      if (!meta || !order || order.threadId !== p.threadId || !followsResult(order)) {
        throw new RpcError("not_found", "no matching Order for this agent");
      }
      this.subscribe(p.threadId, peer);
      return this.store.readOrderEvents(meta.file, p.orderId).flatMap((env) => {
        const reply = orderReplyView(env.event);
        if (reply?.final) return [{ ...env, event: { ...env.event, text: reply.text.slice(0, 1500), attachments: undefined } } as ThreadEnvelope];
        if (env.event.type === "order.replaced" && env.event.previousOrderId === p.orderId) {
          return [{ ...env, orderId: p.orderId, event: { type: "order.closed", status: "cancelled" } } satisfies ThreadEnvelope];
        }
        // v4-22: a report on the Order after it closed, so a briefly disconnected asker catches up.
        return env.event.type === "order.closed" || env.event.type === "order.declined" || env.event.type === "order.reported" ? [env] : [];
      }).slice(-21);
    });
    // v4-21: the whole result of an Order this Agent asked, for a member whose context received a
    // clipped copy (read-only members have no shell to run `cafe thread`). Same authorization as
    // resume-results.
    peer.on(Methods.orderResult, async (p: { threadId: string; orderId: string }) => {
      const meta = this.metaOf(p.threadId);
      const order = meta && typeof p.orderId === "string" ? this.findParentOrder(p.orderId, p.threadId) : undefined;
      if (!meta || !order || order.threadId !== p.threadId || !followsResult(order)) {
        throw new RpcError("not_found", "no matching Order this agent asked");
      }
      const evidence = await this.readOrderResult(p.threadId, p.orderId, meta,
        (child) => !child.mirror && (child.channel ?? meta.channel ?? DEFAULT_CHANNEL) === (meta.channel ?? DEFAULT_CHANNEL));
      if (!evidence?.result.order) throw new RpcError("not_found", "no matching Order this agent asked");
      const { result, declines } = evidence;
      return { threadId: p.threadId, orderId: p.orderId, status: result.status, taskStatus: result.taskStatus, finalReplyAt: result.finalReplyAt, ...(result.resultPending ? { resultPending: true } : {}), replies: result.replies, reports: result.reports, ...(result.children ? { children: result.children } : {}), ...(result.childrenPartial ? { childrenPartial: true } : {}), declines };
    });
    // v4-26 rev.3: a roster observer reads a Thread of its own roster channels. Identity fields are
    // client-supplied, so only a loopback connection plus this Host's authoritative roster authorize.
    peer.on("observer/read", async (p: { threadId?: unknown; orderId?: unknown }) => {
      const hidden = () => new RpcError("not_found", "no Thread you can read here; ask the orchestrator for its detail");
      const rec = peer.meta.agentId ? this.registry.get(peer.meta.agentId) : undefined;
      if (!local || !rec || rec.host !== this.host || !rec.team || !rec.teamChannel || !rec.member || typeof p?.threadId !== "string") throw hidden();
      const roster = this.rosterBook.get(rosterKey({ host: this.host, team: rec.team, channel: rec.teamChannel }));
      const entry = roster?.authoritative && !roster.removed ? roster.members.find((m) => m.name === rec.member) : undefined;
      if (!entry?.observer) throw hidden();
      const allowed = new Set(entry.channels?.length ? entry.channels : [roster!.channel]);
      const meta = this.metaOf(p.threadId);
      if (!meta || meta.mirror) throw hidden();
      const parent = !meta.channel && meta.parentThreadId ? this.metaOf(meta.parentThreadId) : undefined;
      const channel = meta.channel ?? parent?.channel ?? DEFAULT_CHANNEL;
      if (!allowed.has(channel)) throw hidden();
      const orderId = typeof p.orderId === "string" ? p.orderId : meta.orderId;
      const order = this.findParentOrder(orderId, meta.threadId);
      if (!order || order.threadId !== meta.threadId) {
        if (typeof p.orderId !== "string") throw hidden();
        // Both an unknown ID and an ID from another Thread get the same scoped answer.
        const problem = orderId === meta.threadId ? "You passed the Thread ID as orderId." : "That Order is not in this Thread.";
        throw new RpcError("order_not_in_thread", `${problem} The current Order is ${meta.orderId}. Omit orderId to read it.`);
      }
      // E4 (#350): name only children whose own channel this observer may read. The aggregate
      // taskStatus still counts all of them; a filtered-out child sets childrenPartial instead.
      const evidence = await this.readOrderResult(meta.threadId, orderId, meta,
        (child) => !child.mirror && allowed.has(child.channel ?? meta.channel ?? DEFAULT_CHANNEL));
      if (!evidence) throw hidden();
      const { result, declines } = evidence;
      const BODY = 8000;
      return {
        threadId: meta.threadId, orderId, summary: meta.orderId === orderId ? meta.summary : summarize(order.body),
        status: result.status,
        from: order.from.address,
        body: order.body.length > BODY ? order.body.slice(0, BODY) : order.body,
        ...(order.body.length > BODY ? { bodyLength: order.body.length } : {}),
        attachments: (order.attachments ?? []).map((a) => ({ name: a.name, size: a.size })),
        replies: result.replies, reports: result.reports, declines,
        ...(result.children ? { children: result.children } : {}), ...(result.childrenPartial ? { childrenPartial: true } : {}),
      };
    });
    peer.on("thread/subscribe", (p: { threadId: string }) => {
      this.subscribe(p.threadId, peer);
      return {};
    });
  }

  private assignmentIsActive(order: Order, assignmentId: string, targetHostId: string, deadlineAt?: number): boolean {
    const tracking = this.tracking.get(order.orderId);
    if (order.from.host !== this.host || tracking?.state.status !== "open" || (tracking.state.deadlineAt !== undefined && Date.now() >= tracking.state.deadlineAt)) return false;
    const assignment = [...tracking.assignments.values()].find(({ assignment }) => assignment.assignmentId === assignmentId)?.assignment;
    if (!assignment || assignment.targetHostId !== targetHostId ||
        (deadlineAt !== undefined && assignment.deadlineAt !== deadlineAt)) return false;
    const state = tracking.state.targets.get(assignment.targetAgentId);
    return state === "pending" || state === "acked";
  }

  private async remoteAssignmentStatus(order: Order, assignmentId: string, deadlineAt?: number): Promise<boolean> {
    const direct = [...(this.linkTable.peersOf(order.threadId) ?? [])].find((peer) => !peer.isClosed && peer.meta.host === order.from.host);
    const route = direct ?? (this.isRoot ? this.children.get(order.from.host) : this.uplink);
    if (!route || route.isClosed) throw new RpcError(RpcCodes.assignmentPending, "waiting for the assignment's owner Host");
    const result = await route.request<{ active: boolean }>(Methods.assignmentStatus, {
      threadId: order.threadId, orderId: order.orderId, assignmentId, deadlineAt,
      ...(this.isRoot ? { targetHostId: this.assignmentTargetHostId(this.host) } : {}),
    }, 2000);
    return result.active === true;
  }

  private async answerAssignmentStatus(peer: Peer, p: { threadId: string; orderId: string; assignmentId: string; targetHostId?: string; deadlineAt?: number }): Promise<{ active: boolean }> {
    if (typeof p?.threadId !== "string" || !p.threadId || typeof p.orderId !== "string" || !p.orderId ||
        typeof p.assignmentId !== "string" || !p.assignmentId || (p.deadlineAt !== undefined && !Number.isFinite(p.deadlineAt))) {
      return { active: false };
    }
    const allowedRootRelay = !this.isRoot && peer === this.uplink;
    const targetHostId = allowedRootRelay ? p.targetHostId ?? peer.hostIdentity?.hostId ?? this.rootHost
      : peer.hostIdentity?.hostId ?? peer.meta.host;
    if (typeof targetHostId !== "string" || !targetHostId) return { active: false };
    const order = this.findParentOrder(p.orderId, p.threadId);
    if (!order) throw new RpcError(RpcCodes.assignmentPending, "waiting for the Order's assignment evidence");
    if (order.threadId !== p.threadId) return { active: false };
    if (order.from.host === this.host) {
      // Only this Host's tracking is recovering. A Root can still proxy a different owner.
      if (this.recoveringOrders) throw new RpcError(RpcCodes.assignmentPending, "waiting for the Order owner's recovery");
      return { active: this.assignmentIsActive(order, p.assignmentId, targetHostId, p.deadlineAt) };
    }
    if (!this.isRoot) return { active: false };
    const owner = this.children.get(order.from.host);
    if (!owner || owner.isClosed) throw new RpcError(RpcCodes.assignmentPending, "waiting for the assignment's owner Host");
    return owner.request(Methods.assignmentStatus, { threadId: p.threadId, orderId: p.orderId, assignmentId: p.assignmentId, targetHostId, deadlineAt: p.deadlineAt }, 1500);
  }

  private async acceptRecipientAssignment(peer: Peer, p: { orderId: string; threadId: string; assignmentId: string }): Promise<{ active: boolean }> {
    const agentId = peer.meta.agentId as string | undefined;
    if (!agentId || this.agents.get(agentId) !== peer || !this.local.get(agentId)?.durableAssignments) {
      throw new RpcError("not_registered", "durable Agent registration is required");
    }
    const assignment = this.store.getRecipientAssignment(p.assignmentId);
    if (!assignment || assignment.orderId !== p.orderId || assignment.threadId !== p.threadId || assignment.targetAgentId !== agentId) {
      return { active: false };
    }
    const order = this.findParentOrder(p.orderId, p.threadId);
    if (!order || order.threadId !== p.threadId || !this.canDeliverLocal(order, agentId, peer)) return { active: false };
    // An Agent can register before startup recovery installs the local owner's tracking. An
    // inactive receipt would make the SDK forget this exact durable assignment instead of
    // retrying it. A remote-owned Order is decided by its owner Host, not by this restart.
    if (this.recoveringOrders && order.from.host === this.host) {
      throw new RpcError(RpcCodes.assignmentPending, "waiting for local Order recovery");
    }
    const active = order.from.host === this.host
      ? this.assignmentIsActive(order, p.assignmentId, assignment.targetHostId, assignment.deadlineAt)
      : await this.remoteAssignmentStatus(order, p.assignmentId, assignment.deadlineAt);
    if (!active || !this.canDeliverLocal(order, agentId, peer)) return { active: false };
    this.subscribe(order.threadId, peer);
    if (!this.store.getRecipientAssignmentReceipt(p.assignmentId)) {
      this.store.putRecipientAssignmentReceipt({ assignmentId: p.assignmentId, agentId, acceptedAt: Date.now() });
    }
    if (this.findDelivery(order, agentId, this.host)?.assignmentId !== p.assignmentId) {
      this.recordAgentDelivery(order, agentId, p.assignmentId);
    }
    return { active: true };
  }

  /** A same-Host producer can close its accepted Order while leaving the result pending. */
  private deferAgentResult(peer: Peer, p: { orderId: string; threadId: string; text: string }): {} {
    const agentId = peer.meta.agentId as string | undefined;
    if (!agentId || this.agents.get(agentId) !== peer) throw new RpcError("not_registered", "agent/register first");
    if (typeof p?.orderId !== "string" || !p.orderId || typeof p.threadId !== "string" || !p.threadId ||
        typeof p.text !== "string" || !p.text.trim() || p.text.length > 12_000) {
      throw new RpcError("bad_request", "threadId, orderId and text (up to 12000 characters) are required");
    }
    const meta = this.metaOf(p.threadId);
    const order = meta && this.findParentOrder(p.orderId, p.threadId);
    if (!meta || order?.threadId !== p.threadId) throw new RpcError("not_found", "no matching Order on this Thread");
    if (order.from.host !== this.host) throw new RpcError("defer_unsupported", "only the Order's own Host can mark a result pending");
    const delivery = this.findDelivery(order, agentId, this.host, true);
    if (!delivery) throw new RpcError("not_a_target", "only the original protected recipient can mark a result pending");

    const tracking = this.tracking.get(order.orderId);
    if (!tracking || tracking.state.status !== "open") {
      const prior = this.store.readOrderEvents(meta.file, order.orderId).some(({ event }) => {
        const reply = orderReplyView(event);
        if (!reply?.resultPending || reply.agentId !== agentId) return false;
        if (reply.text !== p.text) throw new RpcError("defer_conflict", "the Order already has a different pending declaration");
        return true;
      });
      if (prior) return {};
      throw new RpcError("order_closed", "that Order is no longer open");
    }
    if (this.recoveringOrders) throw new RpcError("not_ready", "the daemon is recovering Orders; retry shortly");
    if (tracking.state.deadlineAt !== undefined && Date.now() >= tracking.state.deadlineAt) {
      throw new RpcError("order_closed", "that Order's deadline has passed");
    }
    if (meta.orderId !== order.orderId || tracking.order.threadId !== p.threadId || order.kind !== "order" ||
        order.clarificationRecipient || order.needsHuman || order.parentOrderId || order.parentThreadId ||
        tracking.state.decision?.mode !== "unicast" ||
        tracking.state.targets.size !== 1 || tracking.state.targets.get(agentId) !== "acked") {
      throw new RpcError("defer_unsupported", "marking a result pending requires a current, acknowledged single-recipient Order outside a delegation or clarification");
    }
    return this.agentEvent(peer, { ...p, assignmentId: delivery.assignmentId }, {
      type: "order.replied", agentId, text: p.text, final: true, resultPending: true,
    });
  }

  private agentEvent(peer: Peer, p: { orderId: string; threadId: string; assignmentId?: string }, event: ThreadEventBody): {} {
    const agentId = peer.meta.agentId as string | undefined;
    if (!agentId || this.agents.get(agentId) !== peer) throw new RpcError("not_registered", "agent/register first");
    return this.recordAgentEvent(agentId, p, event);
  }

  /**
   * Round 194: the one place where work begins. Check and record are one synchronous step, so a
   * replacement on this Host sees either a waiting Order or a started one. A refusal means: drop it.
   * It reads this Host's own copy (`targetStates`): only the owner has `tracking`.
   */
  private beginOrder(peer: Peer, p: { orderId: string; threadId: string; assignmentId?: string }): {} {
    const agentId = peer.meta.agentId as string | undefined;
    if (!agentId || this.agents.get(agentId) !== peer) throw new RpcError("not_registered", "agent/register first");
    if (typeof p?.orderId !== "string" || typeof p.threadId !== "string") throw new RpcError("bad_request", "orderId and threadId are required");
    const meta = this.metaOf(p.threadId);
    const order = meta && this.findParentOrder(p.orderId, p.threadId);
    if (!meta || order?.threadId !== p.threadId) throw new RpcError("not_found", "no matching Order on this Thread");
    const target = () => meta.orderId === p.orderId ? this.metaOf(p.threadId)?.targetStates?.find((t) => t.agentId === agentId) : undefined;
    const close = this.closingEvent(p.threadId, p.orderId);
    const tracking = this.tracking.get(p.orderId);
    if (close || (tracking && tracking.state.status !== "open") || !this.taskAdmits(order)) {
      // A Notice closes after a short window, read or not: a member that was busy still reads it.
      if (order.kind === "notice" && close?.event.type === "order.closed" && close.event.status === "done" && this.taskAdmits(order)) return {};
      throw new RpcError("order_closed", "that Order has ended; do not start it");
    }
    const state = target()?.state;
    if (state && state !== "pending" && state !== "acked") throw new RpcError("order_inactive", "that Order is not this Agent's any more; do not start it");
    if (target()?.startedAt === undefined) {
      try {
        this.recordAgentEvent(agentId, p, { type: "order.started", agentId });
      } catch (error) {
        if (error instanceof RpcError) throw error;
        this.log(`cannot record the start of ${p.orderId}: ${(error as Error).message}`);
        throw new RpcError("not_ready", "the start could not be recorded; try again");
      }
      if (target()?.startedAt === undefined) throw new RpcError("order_inactive", "the start was not recorded; do not start it");
    }
    this.noteOrder(agentId, p, "started");
    return {};
  }

  private recordAgentEvent(agentId: string, p: { orderId: string; threadId: string; assignmentId?: string }, event: ThreadEventBody): {} {
    if (typeof p?.orderId !== "string" || !p.orderId || typeof p.threadId !== "string" || !p.threadId) {
      throw new RpcError("bad_request", "orderId and threadId are required");
    }
    const meta = this.metaOf(p.threadId);
    const order = meta ? this.findParentOrder(p.orderId, p.threadId) : undefined;
    if (!order || order.threadId !== p.threadId) throw new RpcError("not_found", "no matching Order on this Thread");
    const delivery = this.findDelivery(order, agentId, this.host);
    if (!delivery) throw new RpcError("not_a_target", "this Agent was not delivered the Order");
    if (p.assignmentId !== undefined && p.assignmentId !== delivery.assignmentId) {
      throw new RpcError("bad_assignment", "Agent event does not match its delivery assignment");
    }

    const tracking = this.tracking.get(order.orderId);
    const closed = tracking ? tracking.state.status !== "open" : !!this.closingEvent(p.threadId, p.orderId);
    const interim = event.type === "order.replied" && !event.final;
    if (closed && interim) throw new RpcError("order_closed", "that Order is closed; interim progress was not recorded");
    if (closed && !(event.type === "order.replied" && event.final)) return {};
    if (tracking?.state.targets.get(agentId) === "failed" && !(event.type === "order.replied" && event.final)) {
      if (interim) throw new RpcError("order_inactive", "the delivery is no longer active; interim progress was not recorded");
      return {};
    }
    if (tracking && !tracking.state.targets.has(agentId)) this.orderInput(tracking, { kind: "command", command: "ensure-target", agentId });

    let accepted = event;
    if (event.type === "order.replied" && event.attachments?.length) {
      accepted = { ...event, attachments: this.artifacts.commit(event.attachments, p.threadId) };
    }
    const assignmentId = p.assignmentId ?? (this.tlsContext?.network ? delivery.assignmentId : undefined);
    if (assignmentId && (accepted.type === "order.acked" || accepted.type === "order.started" || accepted.type === "order.heartbeat" || accepted.type === "order.replied" || accepted.type === "order.declined")) {
      accepted = { ...accepted, assignmentId };
    }
    if (!closed && ((accepted.type === "order.replied" && accepted.final) || accepted.type === "order.declined")) {
      this.clearActiveOrder(agentId, p.threadId, p.orderId);
    }
    this.recordEvent(
      {
        eventId: ulid(), threadId: p.threadId, orderId: p.orderId, host: this.host, at: Date.now(),
        ...(this.tlsContext?.network ? { eventHostId: this.hostId } : {}),
        actor: { kind: "agent", principalId: agentId }, event: accepted,
      },
      closed ? { skipTrack: true } : {},
    );
    return {};
  }

  subscribe(threadId: string, peer: Peer): void {
    let s = this.subscribers.get(threadId);
    if (!s) this.subscribers.set(threadId, (s = new Set()));
    s.add(peer);
    let mine = this.subscriptionsOf.get(peer);
    if (!mine) this.subscriptionsOf.set(peer, (mine = new Set()));
    mine.add(threadId);
  }

  // -------------------------------------------------------------------------
  // Registry publication
  // -------------------------------------------------------------------------

  private publishAgents(records: AgentRecord[]): void {
    if (this.isRoot) this.broadcastDelta(this.registry.upsert(records));
    else if (this.rootOnline) this.uplink!.notify(Methods.registryUpsert, { records });
    else this.registry.upsert(records); // Root down: keep a local view; resynced on reconnect.
  }

  // -------------------------------------------------------------------------
  // Teams (v4-11)
  // -------------------------------------------------------------------------

  /** Published and loose rosters, without computing any Thread statistics. */
  private liveRosters(): TeamRecord[] {
    return liveRosters(this.rosterBook.view, this.registry.all());
  }

  /** Round 92 (#319 v9 S5b): one snapshot of rosters and agents for a team-name resolution. */
  private teamView(): TeamView {
    const agents = this.registry.all();
    return {
      rosters: liveRosters(this.rosterBook.view, agents), agents,
      agent: (id) => id ? this.registry.get(id) : undefined,
      hasOrderRoute: (host) => this.hasOrderRoute(host),
      canAddress: (record) => record.host !== this.host || this.currentLocalRoute(record),
    };
  }

  /** Roster key (`host/team/channel`) → the directory of the `.cafe` that owns it on this Host. */
  private rosterOwners(): Record<string, string> {
    return this.store.getKv<Record<string, string>>("rosterOwners") ?? {};
  }

  private rosterOwnerOf(key: string): string | undefined {
    return this.rosterOwners()[key];
  }

  /** The directory of a roster this Host publishes, for a client that knows only its name. */
  localRosterDir(team: string, channel: string): string {
    const dir = this.rosterOwnerOf(rosterKey({ host: this.host, team, channel }));
    if (!dir) throw new RpcError("not_found", `no team '${team}' in #${channel} on ${this.host}`);
    return dir;
  }

  /**
   * Round 98 (#319 v14 A): a child's roster is published when the Root answered its `team/upsert`
   * for the current revision (the answer leaves the Root after its group committed). One writer per
   * roster (the Host that owns the directory) and a revision that only grows: no CAS is needed.
   */
  teamPublishPending(rosterDir: string): boolean {
    if (this.isRoot) return false;
    const keys = this.rosterKeysIn(rosterDir);
    return !keys.length || keys.some((key) => (this.rosterAcked.get(key) ?? -1) < (this.rosterBook.get(key)?.revision ?? 0));
  }

  /** Wait (bounded) for this directory's in-flight publications, so a sync can report the Root's answer. */
  async rosterPublished(rosterDir: string, timeoutMs = this.timing.ackTimeoutMs): Promise<void> {
    const pending = this.rosterKeysIn(rosterDir).map((key) => this.rosterInFlight.get(key)).filter((p): p is Promise<void> => !!p);
    if (!pending.length) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([Promise.all(pending), new Promise<void>((resolve) => { timer = setTimeout(resolve, timeoutMs); })]);
    clearTimeout(timer);
  }

  private rosterKeysIn(rosterDir: string): string[] {
    const dir = canonicalPathOrMissing(rosterDir);
    return Object.entries(this.rosterOwners()).filter(([, path]) => canonicalPathOrMissing(path) === dir).map(([key]) => key);
  }

  /** Child side: send one of this Host's roster records to the Root and remember the revision it acknowledged. */
  private publishToRoot(team: TeamRecord | undefined, peer = this.uplink): void {
    if (!team || this.isRoot || !this.rootOnline || !peer || peer.isClosed) return;
    const key = rosterKey(team);
    const revision = team.revision ?? 0;
    const sent: Promise<void> = peer.request<{ revision?: number }>(Methods.teamUpsert, { team }, this.timing.ackTimeoutMs)
      .then((answer) => {
        if ((answer?.revision ?? -1) < revision) return this.log(`roster ${team.team}: the Root holds revision ${answer?.revision ?? "none"}, not ${revision}`);
        this.rosterAcked.set(key, Math.max(this.rosterAcked.get(key) ?? -1, revision));
      })
      .catch((err: Error) => this.log(`roster ${team.team} was not acknowledged by the Root (${err.message}); it is sent again on reconnect`))
      .finally(() => { if (this.rosterInFlight.get(key) === sent) this.rosterInFlight.delete(key); });
    this.rosterInFlight.set(key, sent);
  }

  /**
   * The live team view used by /api/teams and the Web. `only` narrows the rosters before anything is built (v10 A4: an Agent registration
   * needs one team, and used to pay a pass over every cached Thread and every roster for it).
   */
  teams(only?: (roster: { host: string; team: string; channel: string }) => boolean) {
    const rosters = only ? this.liveRosters().filter(only) : this.liveRosters();
    if (!rosters.length) return [];
    const channels = new Set(rosters.map((t) => t.channel));
    const outcomes = this.store.threads.channelOutcomes();
    // One pass over the registry and one over the Thread metas, not one of each per roster (G2).
    const all = this.registry.all();
    const byMember = agentsByMember(all);
    const onlineHosts = new Set(all.filter((r) => r.status !== "offline").map((r) => r.host));
    const threadsByChannel = new Map<string, ThreadMeta[]>();
    for (const m of this.metas.values()) {
      const channel = m.channel ?? DEFAULT_CHANNEL;
      if (!channels.has(channel)) continue;
      const list = threadsByChannel.get(channel);
      if (list) list.push(m);
      else threadsByChannel.set(channel, [m]);
    }
    return rosters
      .map((t) => {
        const agents = byMember.get(rosterKey(t));
        const roster = t.members.map((m) => {
          const a = agents?.get(m.name);
          return {
            name: m.name,
            ...(m.duty ? { duty: m.duty } : {}),
            ...(m.dutyAliases?.length ? { dutyAliases: m.dutyAliases } : {}),
            mode: m.mode,
            dir: m.dir,
            ...(m.observer ? { observer: true } : {}),
            ...(a ? { address: a.address, status: a.status, registeredAt: a.registeredAt, ...(currentThreads(a).length ? { currentThread: currentThreads(a).at(-1)! } : {}), ...(a.processStartedAt ? { processStartedAt: a.processStartedAt } : {}), ...(a.agent ? { agent: a.agent } : {}), ...(a.toolFeatures?.length ? { toolFeatures: a.toolFeatures } : {}), ...(a.toolProblem ? { toolProblem: a.toolProblem } : {}), ...(reportedTerminalWait(a) ? { waitingFor: a.waitingFor } : {}) } : {}),
          };
        });
        const threads = threadsByChannel.get(t.channel) ?? [];
        const outcome = outcomes.get(t.channel);
        return {
          ...t,
          // A child sees the network registry (and therefore whether any member is online) but only
          // its own Threads: mark the view local instead of letting zero counts read as "idle"
          // (v4-11 review). Membership itself is replicated, so the roster is still complete.
          hostOnline: t.host === this.host || onlineHosts.has(t.host),
          ...(this.isRoot ? {} : { partial: true }),
          roster,
          online: roster.filter((m) => "status" in m && m.status !== "offline").length,
          total: t.members.length,
          authoritative: t.authoritative === true,
          revision: t.revision,
          openThreads: threads.filter((m) => isOpenStatus(m.status)).length,
          ...(outcome ? { failedThreads: outcome.failed, doneThreads: outcome.done + outcome.cancelled } : {}),
          ...(threads.length ? { lastActivityAt: threads.reduce((max, m) => Math.max(max, m.lastActivityAt ?? m.createdAt), 0) } : {}),
        };
      });
  }

  /**
   * #119: hide a channel from the lists. Only a marker (name → when) is stored; nothing is renamed,
   * merged or deleted. A channel with activity after it was hidden, or one a team uses, is listed
   * again without anyone un-hiding it. `default` cannot be hidden.
   */
  setChannelHidden(name: string, hidden: boolean): { name: string; hidden: boolean } {
    const channel = ChannelName.safeParse(name);
    if (!channel.success || channel.data === DEFAULT_CHANNEL) throw new RpcError("bad_request", `${name} cannot be hidden`);
    const marks = { ...(this.store.getKv<Record<string, number>>("hiddenChannels") ?? {}) };
    if (hidden) marks[channel.data] = Date.now();
    else delete marks[channel.data];
    this.store.setKv("hiddenChannels", marks);
    return { name: channel.data, hidden };
  }

  channels(opts: { all?: boolean } = {}) {
    const hiddenMarks = this.store.getKv<Record<string, number>>("hiddenChannels") ?? {};
    const stats = new Map(this.store.threads.channelStats().map((s) => [s.channel, s]));
    const outcomes = this.store.threads.channelOutcomes();
    const teamsByChannel = new Map<string, { team: string; host: string }[]>();
    for (const { team, host, channel } of this.liveRosters()) {
      const teams = teamsByChannel.get(channel) ?? [];
      teams.push({ team, host });
      teamsByChannel.set(channel, teams);
    }
    // Without `all`: the channels in use. With it: every channel that exists.
    for (const channel of opts.all ? this.channelsWithoutThreads() : teamsByChannel.keys()) {
      if (!stats.has(channel)) stats.set(channel, { channel, threads: 0, lastActivityAt: 0, contentActivityAt: 0 });
    }
    return [...stats.values()]
      .map((s) => {
        const teams = teamsByChannel.get(s.channel) ?? [];
        const outcome = outcomes.get(s.channel);
        return {
          name: s.channel,
          threads: s.threads,
          lastActivityAt: s.lastActivityAt || undefined,
          ...(outcome ? { failedThreads: outcome.failed, doneThreads: outcome.done + outcome.cancelled } : {}),
          teams,
          ...(teams.length > 1 ? { conflict: true } : {}),
          // A heartbeat moves lastActivityAt (#261); only content activity counts as "used again".
          ...(hiddenMarks[s.channel] !== undefined && !teams.length && (s.contentActivityAt || 0) <= hiddenMarks[s.channel]! ? { hidden: true, hiddenAt: hiddenMarks[s.channel] } : {}),
        };
      })
      .filter((c) => opts.all || !c.hidden)
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * v4-23: a channel exists once it is `default`, holds a Thread, belongs to a team, carries a hide
   * mark, or a registered Agent (offline records included) lists it.
   */
  private channelExists(name: string): boolean {
    return this.store.threads.channelHasAny(name) || this.channelsWithoutThreads().has(name);
  }

  /** The channels that exist whether or not they hold a Thread. */
  private channelsWithoutThreads(): Set<string> {
    return new Set([DEFAULT_CHANNEL, ...this.liveRosters().map((t) => t.channel),
      ...Object.keys(this.store.getKv<Record<string, number>>("hiddenChannels") ?? {}),
      ...this.registry.all().flatMap((r) => channelsOf(r))]);
  }

  /** A page of one channel's Threads for an observer (v4-11), newest activity first. */
  channelThreads(channel: string, opts: { after?: number; before?: number; cursor?: { at: number; threadId: string }; limit?: number } = {}) {
    const limit = Number.isInteger(opts.limit) && opts.limit! > 0 ? Math.min(opts.limit!, 200) : 50;
    const all = this.store.threads.listInByActivity(channel, { ...opts, limit: limit + 1 });
    const last = all.length > limit ? all[limit - 1] : undefined;
    return {
      // #123: an observer's digest carries a 200-char preview; `--full` is one call that returns the
      // latest reply's whole body, so "what did the front door say" does not need a `cafe thread` per id.
      // Stored rows; the caller projects them once with `projectTaskMetas(rows, full ? "full" : "list")`.
      threads: all.slice(0, limit),
      hasMore: !!last,
      ...(last ? { nextCursor: `${last.lastActivityAt ?? last.createdAt}:${last.threadId}` } : {}),
      exists: all.length > 0 || this.channelExists(channel),
    };
  }
  /**
   * #123: the latest reply's WHOLE body. `meta.replies` keeps only 600 chars per reply, so the text
   * comes from the journal (the latest final reply of the Thread's current Order); the meta copy is
   * the fallback for a Thread whose journal is not on this Host.
   */
  private fullLatestReply(meta: ThreadMeta): { reply: ThreadMeta["replies"][number]; eventId?: string } | undefined {
    const cached = [...(meta.replies ?? [])].sort((a, b) => b.at - a.at)[0];
    if (!cached) return undefined;
    try {
      const addresses = recordedAddresses(meta);
      // Round 91 (#319 v8 A6): the indexed fact answers "the last final answer" with one seek
      // (`final_answer = 1`, partial-indexed). Decoding the Order's whole history was 0.67 ms at 500
      // events — paid for every digest row, every `full=1` channel page and every child close — for
      // a question the events table already has a column for (0.03 ms here, 0.009 ms on the index).
      const final = meta.orderId ? this.facts.latestFinalReplyByTime(meta.file, meta.orderId) : undefined;
      if (final) {
        const reply = orderReplyView(final.event);
        if (reply?.final) {
          return {
            reply: { agentId: reply.agentId, address: addresses.get(reply.agentId) ?? cached.address, at: final.at, text: reply.text, source: reply.source },
            eventId: final.eventId,
          };
        }
      }
    } catch {
      // A replica without the journal falls back to the meta's copy.
    }
    return { reply: cached };
  }

  private digestChildClose(meta: ThreadMeta): DigestChildClose | undefined {
    if (!meta.orderId || !meta.closedChildren?.length) return;
    const closed = this.facts.latestChildClose(meta.file, meta.orderId, meta.contentActivityAt ?? meta.lastActivityAt ?? 0);
    if (!closed || closed.threadId !== meta.threadId || closed.orderId !== meta.orderId || closed.event.type !== "subthread.closed") return;
    const { childThreadId, childOrderId, status } = closed.event;
    if (!meta.closedChildren.includes(childOrderId ?? childThreadId)) return;
    const activity = { at: closed.at };
    const child = childOrderId ? this.store.threads.get(childThreadId) : undefined;
    if (!child || !childOrderId) return activity;
    const creation = this.facts.creation(child.file, childOrderId);
    if (!creation || creation.threadId !== childThreadId || creation.orderId !== childOrderId ||
        (creation.event.type !== "order.created" && creation.event.type !== "order.replaced")) return activity;
    const order = creation.event.order;
    if (order.threadId !== childThreadId || order.orderId !== childOrderId ||
        order.parentThreadId !== meta.threadId || order.parentOrderId !== meta.orderId) return activity;
    return { ...activity, evidence: { childThreadId, childOrderId, status, eventId: closed.eventId, at: closed.at } };
  }

  /** Send a notification to an Agent wherever it is registered (v4-11 digests). */
  private notifyAgent(agentId: string, method: string, params: Record<string, unknown>): void {
    const local = this.agents.get(agentId);
    if (local) return local.notify(method, params);
    const rec = this.registry.get(agentId);
    if (!rec || rec.host === this.host) return;
    if (this.isRoot) {
      this.children.get(rec.host)?.notify(method, { ...params, agentId });
      return;
    }
    if (this.rootOnline) return this.uplink!.notify(method, { ...params, agentId });
    this.linkTable.get(rec.host)?.peer.notify(method, { ...params, agentId });
  }

  /** The compact roster in a `team/roster` update / `teamContext`. */
  private rosterEntries(rec: TeamRecord): TeamRosterEntry[] {
    const agents = agentsByMember(this.registry.all()).get(rosterKey(rec));
    // #115: mark the front door on the entry itself, so a handover note names the new one from data
    // rather than each client re-deriving it (and the note is never sent bare).
    const frontDoor = rec.members.find((m) => isOrchestratorDuty(m.duty))?.name;
    return rec.members.map((m) => {
      const a = agents?.get(m.name);
      return { name: m.name, ...(m.duty ? { duty: m.duty } : {}), ...(m.dutyAliases?.length ? { dutyAliases: m.dutyAliases } : {}), online: !!a && a.status !== "offline", ...(m.observer ? { observer: true } : {}), ...(m.name === frontDoor ? { frontDoor: true } : {}), ...(a?.toolFeatures?.length ? { toolFeatures: a.toolFeatures } : {}), ...effectiveAccessEntry(m, rec.members) };
    });
  }

  /** Tell local members that a roster changed. Remote members hear it from their own daemon. */
  private notifyRosterChange(current: TeamRecord | undefined, next: TeamRecord, opts: { skipAgentId?: string } = {}): void {
    const before = new Map((current?.members ?? []).map((m) => [m.name, m]));
    const after = new Map(next.members.map((m) => [m.name, m]));
    const added = [...after.keys()].filter((n) => !before.has(n));
    const removed = [...before.keys()].filter((n) => !after.has(n));
    const updated = [...after.keys()].filter((n) => before.has(n) && JSON.stringify(before.get(n)) !== JSON.stringify(after.get(n)));
    if (!next.removed && !added.length && !removed.length && !updated.length) return;
    const update: TeamRosterUpdate = {
      team: next.team,
      channel: next.channel,
      revision: next.revision ?? 0,
      members: this.rosterEntries(next),
      change: { added, removed, updated },
      ...(next.removed ? { removedTeam: true } : {}),
      by: { host: next.host, ...(this.rosterOwnerOf(rosterKey(next)) ? { dir: this.rosterOwnerOf(rosterKey(next))! } : {}) },
    };
    for (const r of this.registry.all()) {
      if (r.host !== this.host || r.team !== next.team || r.teamChannel !== next.channel || r.agentId === opts.skipAgentId) continue;
      this.notifyAgent(r.agentId, Methods.teamRoster, { update });
    }
  }

  /** One warning per channel that more than one team claims (v4-13, #113). */
  private noteChannelConflict(rec: TeamRecord): void {
    if (rec.removed) return;
    const others = [...this.rosterBook.values()].filter((t) => !t.removed && t.channel === rec.channel && (t.host !== rec.host || t.team !== rec.team));
    if (!others.length || this.teamConflicts.has(rec.channel)) return;
    this.teamConflicts.add(rec.channel);
    this.log(`channel #${rec.channel} is used by ${[...others, rec].map((t) => `${t.team}@${t.host}`).join(", ")}; a message without a target is ambiguous`);
  }

  private storeTeam(rec: TeamRecord, from?: Peer, opts: { skipAgentId?: string; requireDurable?: boolean } = {}): void {
    const stored = this.rosterBook.put(rec, opts.requireDurable);
    if (!stored) return;
    const { current, next } = stored;
    this.noteChannelConflict(next);
    this.notifyRosterChange(current, next, opts);
    if (this.isRoot) for (const child of this.children.values()) if (child !== from) child.notify(Methods.teamUpsert, { team: next });
  }

  quarantineTeamRoster(rosterDir: string): void {
    const canonical = canonicalPathOrMissing(rosterDir);
    const owners = this.rosterOwners();
    const affected = new Set<string>();
    for (const [key, value] of Object.entries(owners)) {
      if (canonicalPathOrMissing(value) === canonical) affected.add(key);
    }
    for (const record of this.local.values()) {
      if (!record.team || !record.teamChannel) continue;
      const key = rosterKey({ host: this.host, team: record.team, channel: record.teamChannel });
      const peer = affected.has(key) ? this.agents.get(record.agentId) : undefined;
      if (peer) {
        peer.close();
        this.onPeerClosed(peer);
      }
    }
    for (const key of affected) this.store.setKv(`team-tui-launches:${key}`, []);
  }

  quarantineTeamMember(rosterDir: string, memberName: string): void {
    const canonical = canonicalPathOrMissing(rosterDir);
    const owners = this.rosterOwners();
    for (const record of this.local.values()) {
      if (!record.team || !record.teamChannel || (record.member ?? record.name) !== memberName) continue;
      const key = rosterKey({ host: this.host, team: record.team, channel: record.teamChannel });
      let owner: string | undefined;
      try { owner = owners[key] ? realpathSync(owners[key]!) : undefined; } catch { /* stale owner */ }
      if (owner === canonical) this.agents.get(record.agentId)?.close();
    }
  }

  revokeTeamPath(grantId: string): PathGrant {
    const grant = revokeMemberPath(this.store, grantId, "revoked-pending");
    const owners = this.rosterOwners();
    for (const record of this.local.values()) {
      if (record.team !== grant.team || (record.member ?? record.name) !== grant.member || !record.teamChannel) continue;
      const key = rosterKey({ host: this.host, team: record.team, channel: record.teamChannel });
      if (owners[key] !== grant.rosterRoot) continue;
      let cwd: string | undefined;
      try { cwd = realpathSync(record.cwd); } catch { /* a removed directory still lacks authority */ }
      if (cwd === undefined || cwd === grant.target) this.agents.get(record.agentId)?.close();
    }
    this.supervisor?.holdAfterSafetyStop(grant.rosterRoot, grant.member);
    this.supervisor?.killTeam(grant.rosterRoot, grant.member, grant.target, { reason: "the member may no longer use its directory", forget: true });
    return this.localTeamPathGrants().find((entry) => entry.grantId === grantId)!;
  }

  localTeamPathGrants(): PathGrant[] {
    return readPathGrants(this.store).map((grant) => {
      if (grant.state !== "revoked-pending" || this.supervisor?.isStoppingTeamPath(grant.rosterRoot, grant.target)) return grant;
      return revokeMemberPath(this.store, grant.grantId);
    });
  }

  /**
   * #165: a roster member is one member per Host. A second live registration under the same
   * (team, channel, member) made `to: <duty>` permanently `ambiguous_duty`, with an error that
   * wrongly blamed "different Hosts". Ordinary agents are untouched: §4 says two instances are two
   * Agents, so the rule only applies to a member named in an authoritative roster.
   */
  private refuseDuplicateMember(identity: AgentIdentity): void {
    if (!identity.team || !identity.teamChannel) return;
    const name = identity.member ?? identity.name;
    const roster = this.rosterBook.get(rosterKey({ host: this.host, team: identity.team, channel: identity.teamChannel }));
    if (!roster?.authoritative) return;
    if (!roster.members.some((m) => m.name === name)) return;
    const live = [...this.local.values()].find((r) => r.host === this.host && r.team === identity.team && r.teamChannel === identity.teamChannel && (r.member ?? r.name) === name && this.agents.has(r.agentId));
    if (live) throw new RpcError("member_already_online", `${name} is already online for team ${identity.team}; stop that session before starting another`);
  }

  private checkTuiLaunch(identity: AgentIdentity): string | undefined {
    const key = rosterKey({ host: this.host, team: identity.team!, channel: identity.teamChannel! });
    const relocation = this.supervisor?.pendingTeamRelocation();
    if (relocation?.ownerKey === key || this.supervisor?.relocationFenceBlocks(canonicalPathOrMissing(identity.cwd))) {
      throw new RpcError("team_relocating", "this team is relocating; retry after cafe team relocate completes");
    }
    const roster = this.rosterBook.get(key);
    const memberName = identity.member ?? identity.name;
    const member = roster?.members.find((entry) => entry.name === memberName);
    if (identity.mode !== "tui" && member?.mode !== "tui") return;
    // #558: whether its directory is free again is read from the process.
    if (identity.mode === "tui" && member && !identity.pid) throw new RpcError("bad_request", "a team member's terminal must send its process ID; restart the session to load the current Cafe extension");
    if (!roster?.authoritative || roster.removed) {
      throw new RpcError("team_not_published", "publish this team with cafe team sync before opening its terminal session");
    }
    const owner = this.rosterOwnerOf(key);
    if (identity.mode === "tui" && member?.mode !== "tui" && owner && this.supervisor) {
      const dir = canonicalPathOrMissing(owner);
      const synced = this.supervisor.syncedSpec(dir);
      const entry = synced?.members.find((candidate) => candidate.name === memberName && candidate.mode !== "tui");
      if (!synced || !entry || synced.name !== identity.team || synced.channel !== identity.teamChannel || this.supervisor.relocationFenceBlocks(dir)) {
        throw new RpcError("team_launch_mismatch", "sync the team before opening this member's terminal");
      }
      if (this.supervisor.heldMembers(dir).includes(memberName)) throw new RpcError("team_launch_mismatch", "this member was held after a safety stop; run cafe team sync first");
      const memberDir = validateMemberPath(this.store, dir, memberName, entry.dir).realPath;
      if (canonicalPathOrMissing(identity.cwd) !== memberDir) throw new RpcError("team_launch_mismatch", `open this member's terminal in ${memberDir}`);
      if (!identity.memberLaunchHash) throw new RpcError("team_terminal_outdated", "this terminal's cafe extension predates the daemon; install the current extension and reopen the terminal");
      if (identity.memberLaunchHash !== memberLaunchHash(dir, synced, entry, memberDir)) {
        throw new RpcError("team_launch_mismatch", "this terminal's launch settings differ from the running team; cafe team sync applies the file");
      }
      return dir;
    }
    const launches = this.store.getKv<Array<{ name: string; cwd: string; hash: string }>>(`team-tui-launches:${key}`);
    const launch = launches?.find((entry) => entry.name === memberName);
    let cwd: string | undefined;
    let allowed: string | undefined;
    try {
      cwd = realpathSync(identity.cwd);
      if (owner && member) allowed = validateMemberPath(this.store, owner, memberName, member.dir).realPath;
    } catch { /* fail closed on a stale or revoked path */ }
    // #228: separate "this terminal is in the wrong directory" from "this terminal runs an older
    // build". They need different next steps, and after an upgrade the second is the common one.
    // When the cwd and the roster path agree and only the launch hash differs, the fix is a restart.
    const cwdMatches = cwd !== undefined && cwd === launch?.cwd;
    const pathMatches = allowed === launch?.cwd;
    if (cwdMatches && pathMatches && identity.memberLaunchHash !== launch.hash) {
      throw new RpcError("team_terminal_outdated", "this terminal's cafe extension predates the running daemon; exit this session and start a new one to load the current extension");
    }
    if (!launch || identity.memberLaunchHash !== launch.hash || cwd !== launch.cwd || allowed !== launch.cwd) {
      throw new RpcError("team_launch_mismatch", "open this member's terminal in its committed roster directory and reload Cafe after team changes");
    }
  }

  /**
   * #183: whether a headless-declared roster member registered from a different directory than the
   * roster names. This is a diagnostic, not a refusal: a supervised worker always starts in its
   * member directory, but a person may run a member from a worktree or a copy, and refusing that
   * would break legitimate manual starts. #165 already makes a second live copy of the same member
   * impossible, so the remaining risk is a single misrouted claim — worth showing, not blocking.
   */
  private headlessMemberDirMismatch(
    identity: AgentIdentity,
    roster: TeamRecord | undefined,
    key: string,
    member: TeamRecord["members"][number] | undefined,
    memberName: string,
  ): boolean {
    if (!member || member.mode === "tui" || !roster?.authoritative || roster.removed) return false;
    const owner = this.rosterOwnerOf(key);
    if (!owner) return false;
    try {
      const expected = validateMemberPath(this.store, owner, memberName, member.dir).realPath;
      return realpathSync(identity.cwd) !== expected;
    } catch {
      return false;
    }
  }

  /** A registering member teaches this daemon its roster (from teamDir when readable) and publishes it. */
  private learnTeam(rec: AgentRecord): void {
    if (!rec.team || !rec.teamChannel) return;
    const key = rosterKey({ host: rec.host, team: rec.team, channel: rec.teamChannel });
    const current = this.rosterBook.get(key);
    if (current?.removed) {
      if (!this.teamRemovedLogged.has(key)) {
        this.teamRemovedLogged.add(key);
        this.log(`team ${rec.team} was removed; ${rec.member ?? rec.name} stays registered but the roster is ignored (run cafe team start to restore it)`);
      }
      return;
    }
    // Registration reports presence. Only a local operator publishing a roster can set its membership.
    if (current?.authoritative) return;
    const members = current?.members ?? [];
    const name = rec.member ?? rec.name;
    if (members.some((m) => m.name === name)) return;
    const member: TeamRecord["members"][number] = { name, duty: rec.duty, description: rec.description, tags: rec.tags, scope: rec.scope, mode: "headless", dir: rec.cwd, channels: rec.channels, observer: rec.observer };
    const revision = Math.max(Date.now(), (current?.revision ?? 0) + 1);
    const team: TeamRecord = { team: rec.team, host: rec.host, channel: rec.teamChannel, members: [...members, member], revision, authoritative: false };
    this.storeTeam(team, undefined, { skipAgentId: rec.agentId });
    this.publishToRoot(this.rosterBook.get(key));
  }

  /**
   * Publish a roster read from disk even when no worker starts (a TUI-only team), so the Teams
   * page and `to: <team>` do not have to wait for the first registration (v4-11 review). v4-13:
   * this is the only operation that clears a tombstone, and it always publishes the full roster.
   */
  restoreLocalRosterWriteScopes(supervisor: NonNullable<Daemon["supervisor"]>): void {
    const owners = this.rosterOwners();
    const rosters: Array<{ directory: string; team: TeamSpec }> = [];
    for (const [key, record] of this.rosterBook.entries()) {
      if (record.host !== this.host || !record.authoritative || record.removed || !owners[key]) continue;
      if (!record.members.some((member) => member.mode === "tui" || memberAccess(member, record.members).access === "write")) continue;
      rosters.push({ directory: owners[key], team: { name: record.team, channel: record.channel, members: record.members } });
    }
    supervisor.bootstrapRosterWriteScopes(rosters);
  }

  /** #189: a roster directory that is not there is the caller's mistake, said plainly (not a raw ENOENT). */
  private canonicalRosterDir(rosterDir: string): string {
    try {
      return realpathSync(rosterDir);
    } catch (err) {
      const missing = (err as NodeJS.ErrnoException).code === "ENOENT";
      throw new RpcError("bad_request", `team directory ${rosterDir} ${missing ? "does not exist" : "cannot be read"}; run cafe team start in the directory that holds the team's .cafe`);
    }
  }

  assertRosterOwner(rosterDir: string, team: TeamSpec): void {
    if (!team.name || !team.channel) return;
    const key = rosterKey({ host: this.host, team: team.name, channel: team.channel });
    this.assertTeamNotRemoving(key);
    const canonical = this.canonicalRosterDir(rosterDir);
    const owner = this.rosterOwnerOf(key);
    if (!owner) return;
    let canonicalOwner: string | undefined;
    try { canonicalOwner = realpathSync(owner); } catch { /* a missing legacy owner cannot authorize a new path */ }
    if (canonicalOwner !== canonical) throw new RpcError("bad_request", `team ${team.name} uses roster directory ${owner}; run \`cafe team sync\` there, or \`cafe team relocate\` to move it`);
  }

  async relocateTeam(oldRosterDir: string, newRosterDir: string, targetSpec: TeamSpec, targetHash: string): Promise<{ relocated: boolean; pending: string[]; publishPending: boolean }> {
    if (!this.supervisor) throw new RpcError("unavailable", "barista supervisor disabled");
    const source = canonicalPathOrMissing(oldRosterDir);
    const destination = realpathSync(newRosterDir);
    if (source === destination) throw new RpcError("bad_request", "source and destination are the same roster directory");
    const parsed = TeamLaunchSpec.safeParse(targetSpec);
    if (!parsed.success || !parsed.data.name || !parsed.data.channel) throw new RpcError("bad_request", "destination must contain a valid named team roster");
    const { name, channel } = parsed.data;
    if (!name || !channel) throw new RpcError("bad_request", "destination must contain a valid named team roster");
    const team = parsed.data;
    const ownerKey = rosterKey({ host: this.host, team: name, channel });
    const owners = this.rosterOwners();
    const pending = this.supervisor.pendingTeamRelocation();
    if (pending && (pending.ownerKey !== ownerKey || pending.fromPath !== source || pending.toPath !== destination ||
        pending.targetHash !== targetHash || canonicalJson(pending.targetSpec) !== canonicalJson(team))) {
      throw new RpcError("conflict", "retry the pending relocation with its original destination roster");
    }
    if (owners[ownerKey] !== source && !(pending && owners[ownerKey] === destination)) {
      throw new RpcError("conflict", `this Host does not own ${team.name} from ${source}`);
    }
    const destinationOwner = Object.entries(owners).find(([key, path]) => key !== ownerKey && path === destination);
    if (destinationOwner || (owners[ownerKey] && owners[ownerKey] !== source && owners[ownerKey] !== destination)) {
      throw new RpcError("conflict", `destination ${destination} already has a roster owner`);
    }
    const currentSource = this.rosterBook.get(ownerKey);
    if (currentSource && (currentSource.team !== team.name || currentSource.channel !== team.channel)) {
      throw new RpcError("conflict", "relocation must retain the exact saved team and channel identity");
    }
    const oldFile = join(source, ".cafe");
    const newFile = join(destination, ".cafe");
    const committedHash = existsSync(oldFile) ? createHash("sha256").update(readFileSync(oldFile)).digest("hex") : "";
    if (!existsSync(newFile) || createHash("sha256").update(readFileSync(newFile)).digest("hex") !== targetHash) {
      throw new RpcError("conflict", "destination roster changed during relocation; retry with the current file");
    }
    for (const member of team.members) validateMemberPath(this.store, destination, member.name, member.dir);
    let result: Awaited<ReturnType<NonNullable<Daemon["supervisor"]>["relocateTeam"]>>;
    try {
      result = await this.supervisor.relocateTeam({
        rosterRootId: pending?.rosterRootId ?? createHash("sha256").update(source).digest("hex"),
        ownerKey, fromPath: source, toPath: destination, committedHash, targetHash, targetSpec: team,
        quarantineSource: () => this.quarantineTeamRoster(source),
      });
    } catch (error) {
      throw new RpcError("conflict", (error as Error).message);
    }
    if (result.pending.length) return { relocated: false, pending: result.pending, publishPending: false };
    await this.recoverTeamRelocation();
    await this.rosterPublished(destination);
    return { relocated: true, pending: [], publishPending: this.teamPublishPending(destination) };
  }

  async recoverTeamRelocation(): Promise<void> {
    const relocation = this.supervisor?.pendingTeamRelocation();
    if (!relocation || relocation.phase !== "committing") return;
    const owners = this.rosterOwners();
    const file = join(relocation.toPath, ".cafe");
    if (!existsSync(file) || createHash("sha256").update(readFileSync(file)).digest("hex") !== relocation.targetHash) {
      throw new RpcError("conflict", "destination roster changed while relocation was pending");
    }
    const destinationTeam = TeamLaunchSpec.safeParse(relocation.targetSpec);
    if (!destinationTeam.success) throw invalidInput(destinationTeam.error.issues);
    for (const member of destinationTeam.data.members) validateMemberPath(this.store, relocation.toPath, member.name, member.dir);
    if (Object.entries(owners).some(([key, path]) => key !== relocation.ownerKey && canonicalPathOrMissing(path) === relocation.toPath)) {
      throw new RpcError("conflict", "destination acquired a different roster owner during relocation");
    }
    if (owners[relocation.ownerKey] !== relocation.toPath) {
      if (owners[relocation.ownerKey] !== relocation.fromPath) throw new RpcError("conflict", "relocation owner changed while recovery was pending");
      this.quarantineTeamRoster(relocation.fromPath);
      this.store.setKv("rosterOwners", { ...owners, [relocation.ownerKey]: relocation.toPath });
    }
    for (const grant of readPathGrants(this.store)) if (grant.rosterRoot === relocation.fromPath && grant.state !== "revoked") revokeMemberPath(this.store, grant.grantId);
    this.publishRoster(relocation.toPath, relocation.targetSpec, relocation.id);
    this.supervisor!.completeTeamRelocation(relocation.id);
  }

  publishRoster(rosterDir: string, team: TeamSpec, relocationId?: string, options?: { preserveCommittedWriterIdentity?: boolean }): void {
    const parsed = TeamLaunchSpec.safeParse(team);
    if (!parsed.success) throw invalidInput(parsed.error.issues);
    team = parsed.data;
    if (!team.name || !team.channel) return;
    const key = rosterKey({ host: this.host, team: team.name, channel: team.channel });
    this.assertTeamNotRemoving(key);
    const previous = this.rosterBook.get(key);
    const canonical = this.canonicalRosterDir(rosterDir);
    const relocation = this.supervisor?.pendingTeamRelocation();
    if ((relocation?.fromPath === canonical || relocation?.toPath === canonical) && relocation.id !== relocationId) {
      throw new RpcError("conflict", `team directory ${canonical} is fenced by a roster relocation`);
    }
    const launches: Array<{ name: string; cwd: string; hash: string }> = [];
    try {
      for (const member of team.members) {
        const { realPath } = validateMemberPath(this.store, canonical, member.name, member.dir);
        if (member.mode === "tui") launches.push({ name: member.name, cwd: realPath, hash: memberLaunchHash(canonical, team, member, realPath) });
      }
    } catch (err) {
      throw new RpcError("bad_request", (err as Error).message);
    }
    const owners = new Map(Object.entries(this.rosterOwners()));
    const owner = owners.get(key);
    if (owner) {
      let canonicalOwner: string | undefined;
      try { canonicalOwner = realpathSync(owner); } catch { /* a missing legacy owner cannot authorize a new path */ }
      if (canonicalOwner !== canonical) {
        throw new RpcError("bad_request", `team ${team.name} uses roster directory ${owner}; run \`cafe team sync\` there, or \`cafe team relocate\` to move it`);
      }
      if (owner !== canonical) {
        owners.set(key, canonical);
        this.store.setKv("rosterOwners", Object.fromEntries(owners));
      }
    }
    try {
      this.supervisor?.commitRosterWriteScopes(canonical, team, options);
    } catch (err) {
      throw err instanceof RpcError ? err : new RpcError("bad_request", (err as Error).message);
    }
    owners.set(key, canonical);
    this.store.setKv("rosterOwners", Object.fromEntries(owners));
    this.store.setKv(`team-tui-launches:${key}`, launches);
    const members = team.members.map((m) => ({ ...m, channels: m.channels?.length ? m.channels : [team.channel!] }));
    this.storeTeam({ team: team.name, host: this.host, channel: team.channel, members, revision: Math.max(Date.now(), (previous?.revision ?? 0) + 1), authoritative: true, removed: false }, undefined, { requireDurable: true });
    for (const record of this.local.values()) {
      if (record.mode !== "tui" || record.team !== team.name || record.teamChannel !== team.channel) continue;
      try { this.checkTuiLaunch(record); } catch { this.agents.get(record.agentId)?.close(); }
    }
    this.publishToRoot(this.rosterBook.get(key));
    this.log(`roster ${team.name} published from ${rosterDir}`);
  }

  /** Every stored roster record, including tombstones (#264: the remove path must see them). */
  allTeamRecords(): TeamRecord[] {
    return [...this.rosterBook.values()];
  }

  /**
   * #264: tombstones (`removed: true`) exist so a delayed roster update cannot resurrect a team, but
   * they had no lifecycle end: they were filtered out of every view and could not be removed again.
   * A tombstone may be purged when nothing still refers to it — no open Thread in its channel and no
   * rosterOwner pin for one of its directories. `dryRun` reports the same decision without writing.
   */
  pruneTeams(opts: { dryRun?: boolean; host?: string } = {}): { purged: string[]; wouldPurge: string[]; skipped: Array<{ team: string; channel: string; reason: string }> } {
    const host = opts.host ?? this.host;
    const owners = this.rosterOwners();
    const purged: string[] = [];
    const purgedKeys: string[] = [];
    const wouldPurge: string[] = [];
    const skipped: Array<{ team: string; channel: string; reason: string }> = [];
    // #317: every Thread of the channel counts, not the newest page (a follow-up reopens an old one).
    const open = (channel: string) => this.store.threads.hasOpenIn(channel);
    for (const [key, t] of this.rosterBook.entries()) {
      if (!t.removed || t.host !== host) continue;
      if (this.removingTeams.has(key)) {
        skipped.push({ team: t.team, channel: t.channel ?? DEFAULT_CHANNEL, reason: "team removal is still in progress" });
        continue;
      }
      // #270: a pin whose directory no longer exists is stale — nobody can `team sync` from it — so
      // it does not keep the tombstone. A pin to a live directory still does; the person releases it
      // with `cafe team remove <team>` (idempotent on a removed team).
      const pins = Object.entries(owners).filter(([k]) => k.startsWith(`${t.host}/${t.team}/`));
      const livePins = pins.filter(([, dir]) => existsSync(dir));
      if (open(t.channel ?? DEFAULT_CHANNEL)) {
        skipped.push({ team: t.team, channel: t.channel ?? DEFAULT_CHANNEL, reason: "an open Thread still uses this channel" });
        continue;
      }
      if (livePins.length) {
        skipped.push({ team: t.team, channel: t.channel ?? DEFAULT_CHANNEL, reason: `a rosterOwner still points at ${livePins.map(([, dir]) => dir).join(", ")}; run \`cafe team remove ${t.team}\` to release it` });
        continue;
      }
      const sup = this.supervisor;
      const dirs = sup?.syncedRosters().filter(({ spec }) => spec.name === t.team && spec.channel === t.channel).map(({ rosterDir }) => rosterDir) ?? [];
      if (dirs.some((dir) => sup?.hasRetiringTeamGroup(dir) || sup?.list().some((worker) => worker.rosterDir === dir))) {
        skipped.push({ team: t.team, channel: t.channel ?? DEFAULT_CHANNEL, reason: "a team worker is still stopping" });
        continue;
      }
      if (pins.length && !opts.dryRun) this.releaseTeamPins(t.team, t.host, undefined, (dir) => !existsSync(dir));
      // Report the team name; the channel is carried separately in `skipped` for diagnosis.
      const name = t.team;
      if (opts.dryRun) wouldPurge.push(name);
      else {
        this.supervisor?.dropTeamRecords(t.team, t.channel);
        purgedKeys.push(key);
        purged.push(name);
      }
    }
    if (!opts.dryRun && purged.length) {
      this.rosterBook.deleteMany(purgedKeys);
      // A child cannot broadcast; the Root stores the purge and re-broadcasts the absence is implied
      // by the tombstone never returning. Only log here — peers drop a purged record on next sync.
      this.log(`purged ${purged.length} team tombstone(s): ${purged.join(", ")}`);
    }
    return { purged, wouldPurge, skipped };
  }

  /** The process behind this connection is gone; do not wait for the socket to say so. */
  private dropAgent(agentId: string): void {
    const peer = this.agents.get(agentId);
    if (!peer) return;
    peer.close();
    this.onPeerClosed(peer);
  }

  /**
   * Round 192: a background member left (stopped, removed, taken over) and its process is gone. End the
   * Orders it had received, from its own queue file: only that says which ones its runtime was given.
   * False while Orders are still being recovered; the supervisor asks again.
   */
  memberLeft(file: string, reason: string): boolean {
    if (this.stopped || this.recoveringOrders) return false;
    const queue = managedAgentResumeStore(file)!.queue!;
    let agentId: string | undefined;
    let left: Array<{ order: Order; assignmentId: string; started?: boolean }> = [];
    try {
      agentId = managedAgentResumeStore(file)!.load()?.agentId;
      // One that was put off was read by the model first, so nobody can say that nothing was done.
      left = queue.list().map(({ order, assignmentId }) => ({ order, assignmentId,
        ...(queue.isClaimed(assignmentId) ? { started: true } : queue.isHeld(assignmentId) ? {} : { started: false }) }));
    } catch (error) {
      this.log(`could not read what a stopped member had received: ${(error as Error).message}`);
    }
    if (!agentId) return true;
    this.dropAgent(agentId);
    for (const { order, assignmentId, ...started } of left) {
      try {
        // The queue keeps a row until its Order closes; others may still be answering this one.
        const meta = this.metaOf(order.threadId);
        if (meta && this.store.readOrderEvents(meta.file, order.orderId).some(({ event }) =>
          (event.type === "order.declined" && event.agentId === agentId) || (orderReplyView(event)?.final && orderReplyView(event)!.agentId === agentId))) continue;
        this.recordAgentEvent(agentId, { orderId: order.orderId, threadId: order.threadId, assignmentId }, { type: "order.declined", agentId, reason, unavailable: true, ...started });
      } catch (error) {
        this.log(`could not end Order ${order.orderId} of a stopped member: ${(error as Error).message}`);
      }
    }
    return true;
  }

  async removeLocalTeam(teamName: string, channel: string): Promise<{ removed: number; stopped: number; rosterDirs: string[] }> {
    const key = rosterKey({ host: this.host, team: teamName, channel });
    const sup = this.supervisor;
    const owner = this.rosterOwnerOf(key);
    const dirs = new Set(sup?.syncedRosters().filter(({ spec }) => spec.name === teamName && spec.channel === channel).map(({ rosterDir }) => rosterDir));
    if (owner) dirs.add(owner);
    const remove = async (): Promise<{ removed: number; stopped: number; rosterDirs: string[] }> => {
      const live = [...this.local.values()].filter((record) => record.team === teamName && record.teamChannel === channel);
      const terminals = live.filter((record) => record.mode === "tui").map((record) => record.member ?? record.name);
      if (terminals.length) throw new RpcError("conflict", `team ${teamName} has terminal members open: ${terminals.join(", ")}; close those terminals first`);
      this.removingTeams.add(key);
      const removed = this.removeTeam(teamName, this.host, undefined, channel, false);
      for (const [claimKey, claim] of this.terminalClaims) {
        if (claim.team !== teamName || claim.channel !== channel) continue;
        clearTimeout(claim.timer);
        sup?.releaseTerminalHold(claim.dir, claim.name);
        this.terminalClaims.delete(claimKey);
      }
      this.saveTerminalHints();
      const results = sup ? await Promise.all([...dirs].map((dir) => sup.retireTeamWorkers(dir, undefined, { reason: "the team was removed", forget: true }))) : [];
      if (results.some((result) => result.pending)) throw new RpcError("revocation_pending", `waiting for ${teamName}'s workers to stop; retry cafe team remove ${teamName}`);
      // A member a person connected by hand has no worker to stop.
      for (const record of live) this.dropAgent(record.agentId);
      sup?.dropTeamRecords(teamName, channel);
      // A team that was only published has no sync record. Another team may live in the directory by now.
      const inUse = new Set(Object.values(this.rosterOwners()).map(canonicalPathOrMissing));
      sup?.releaseRosterScopes([...dirs].filter((dir) => !inUse.has(dir)));
      this.removingTeams.delete(key);
      return { removed, stopped: results.reduce((count, result) => count + result.stopped, 0), rosterDirs: [...dirs] };
    };
    let operation = remove;
    if (sup) for (const dir of [...dirs].sort().reverse()) {
      const next = operation;
      operation = () => sup.withRosterOperation(dir, next);
    }
    return operation();
  }

  /** Remove a roster everywhere the network remembers it (v4-13, #113). Returns how many records were tombstoned. */
  removeTeam(teamName: string, host: string = this.host, from?: Peer, channel?: string, dropState = true): number {
    let removed = 0;
    for (const [key, t] of this.rosterBook.entries()) {
      if (t.host !== host || t.team !== teamName || t.removed) continue;
      // #252 review: same-named teams on one Host may differ by channel. A caller that names one
      // channel removes only that roster; without a channel every matching roster is removed.
      if (channel !== undefined && t.channel !== channel) continue;
      this.storeTeam({ ...t, members: [], removed: true, revision: Math.max(Date.now(), (t.revision ?? 0) + 1) }, from, { requireDurable: host === this.host });
      if (this.rosterBook.get(key)?.removed) removed++;
      // A child cannot broadcast to the network; the Root stores the tombstone and re-broadcasts it.
      this.publishToRoot(this.rosterBook.get(key));
    }
    // #195: remove the rosterOwner pins for this team's directories, so remove-then-rebuild in the
    // same directory is possible instead of being refused forever by a stale pin.
    this.releaseTeamPins(teamName, host, channel);
    // v4-32 (2.4): a removed team's sync records go away after its workers are stopped, so nothing
    // restores it. V4-31 set every member unused instead, which #305's purge then forgot.
    if (host === this.host && dropState) this.supervisor?.dropTeamRecords(teamName, channel);
    return removed;
  }

  /**
   * v4-31 (#301): `/api/teams` for the Web, with how each local running team's .cafe file differs.
   * Computed per request (it reads files), not in teams(), which registrations and channel lists call.
   * No error text (it names absolute paths); member dirs are roster-relative and already in the roster.
   */
  teamsWithRosterFiles() {
    const synced = (() => { try { return this.supervisor?.syncedRosters?.() ?? []; } catch { return []; } })();
    return this.teams().map((t) => {
      if (t.host !== this.host) return t;
      const local = synced.find((r) => r.spec.name === t.team && r.spec.channel === t.channel);
      if (!local) return t;
      const { error: _error, ...rosterFile } = rosterDrift(local.rosterDir, local.spec);
      return { ...t, rosterFile, roster: t.roster.map((member) => {
        const run = local.run[member.name];
        return run ? { ...member, run } : member;
      }) };
    });
  }

  /** A legacy sync with no record or owner has no evidence it was ever published on this Host. */
  skipSavedTeam(spec: TeamSpec, interrupted = false): boolean {
    if (!spec.name || !spec.channel) return false;
    const key = rosterKey({ host: this.host, team: spec.name, channel: spec.channel });
    const record = this.rosterBook.get(key);
    if (record?.removed) return true;
    if (record || !this.rosterBook.loaded || interrupted) return false;
    const owner = this.rosterOwnerOf(key);
    return !owner;
  }

  /** v4-31: whether this Host's roster of that team and channel was removed (tombstoned). */
  teamRemoved(team: string, channel: string): boolean {
    return this.rosterBook.get(rosterKey({ host: this.host, team, channel }))?.removed === true;
  }

  /**
   * #195/#270: drop the rosterOwner pins of a team that is (being) removed. Idempotent; called by
   * `removeTeam` and by a remove of an already-removed team, so a pin left behind by an older build
   * can be released by the same person action instead of blocking `team prune` forever.
   */
  releaseTeamPins(teamName: string, host: string = this.host, channel?: string, only?: (dir: string) => boolean): number {
    const { owners, released } = releaseRosterPins(this.rosterOwners(), host, teamName, channel, only);
    if (released) this.store.setKv("rosterOwners", owners);
    return released;
  }

  /** The playbook + roster a registering member receives (v4-13). */
  private teamContextFor(rec: AgentRecord): TeamContext | undefined {
    if (!rec.team || !rec.teamChannel) return undefined;
    const team = this.teams((t) => t.host === rec.host && t.team === rec.team && t.channel === rec.teamChannel)[0];
    if (!team) return undefined;
    const orch = team.roster.find((m) => isOrchestratorDuty(m.duty));
    const self = team.roster.find((m) => m.name === (rec.member ?? rec.name));
    if (!orch || !self) return undefined;
    const roster = this.rosterEntries(team);
    // #200: the playbook may only name tool parameters this member's process declared at registration.
    // v4-24: `self` carries the effective access too (a write observer got the read-only text before).
    const selfAccess = rec.mode === "tui" && self.mode !== "tui" ? undefined : roster.find((entry) => entry.name === self.name)?.access;
    // #296: the member's own description (a ledger path lives there) and the roster directory its
    // relative paths start from; the directory is known only for a roster published on this Host.
    const description = team.members.find((m) => m.name === self.name)?.description?.trim() || undefined;
    const rosterDir = team.host === this.host ? this.rosterOwnerOf(rosterKey(team)) : undefined;
    const playbook = renderTeamPlaybook({ team: team.team, channel: team.channel, self: { name: self.name, ...(self.duty ? { duty: self.duty } : {}), online: true, ...(self.observer ? { observer: true } : {}), ...(self.toolFeatures?.length ? { toolFeatures: self.toolFeatures } : {}), ...(selfAccess ? { access: selfAccess } : {}) }, orchestrator: orch.name, roster, ...(rec.agent ? { runtime: rec.agent } : {}), ...(description ? { selfDescription: description } : {}), ...(rosterDir ? { rosterDir } : {}) });
    return {
      team: team.team,
      channel: team.channel,
      ...(team.revision !== undefined ? { revision: team.revision } : {}),
      self: { name: self.name, ...(self.duty ? { duty: self.duty } : {}), mode: rec.mode, ...(description ? { description } : {}), ...(rosterDir ? { rosterDir } : {}) },
      orchestrator: orch.name,
      roster,
      playbook: rec.mode === "tui" && self.mode !== "tui"
        ? `${playbook}\nThis terminal uses its own permissions. It has a separate Cafe identity from the background worker and cannot report for that worker's closed Orders.`
        : playbook,
    };
  }

  // -------------------------------------------------------------------------
  // Identity: display names and aliases (internal host/agent ids never change)
  // -------------------------------------------------------------------------

  /** Rename this Host (hot) and/or add/remove aliases. Addresses embed the stable `host`, not this name. */
  setHostIdentity(displayName?: string, addAliases: string[] = [], removeAliases: string[] = []): DaemonRecord {
    const rec = this.applyHostNames(displayName, addAliases, removeAliases);
    this.log(`renamed host to ${this.displayName}${this.hostAliases.length ? ` (aliases: ${this.hostAliases.join(", ")})` : ""}`);
    return rec;
  }

  /** Remove a user-added alias of this Host. Legacy names (and the stable host id) stay routable. */
  removeHostAlias(alias: string): DaemonRecord {
    return this.applyHostNames(undefined, [], [alias]);
  }

  /**
   * The one place this Host's own names change: validate, update the config and the daemon record,
   * tell the UIs and children, and the Root (v10 C3: `setHostIdentity` and `removeHostAlias` were two
   * copies of this sequence).
   */
  private applyHostNames(displayName: string | undefined, addAliases: string[], removeAliases: string[]): DaemonRecord {
    const next = editHostNames(
      { host: this.host, displayName: this.displayName, aliases: this.hostAliases, legacyAliases: this.hostLegacyAliases },
      { displayName, aliases: addAliases, removeAliases },
      (label) => this.assertHostNameFree(label),
    );
    patchConfig(this.store.home, [
      ...(displayName === undefined ? [] : [[["displayName"], next.displayName]] as const),
      [["aliases"], next.aliases], [["legacyAliases"], next.legacyAliases],
    ]);
    if (displayName !== undefined) this.config.displayName = this.displayName = next.displayName!;
    this.hostAliases = this.config.aliases = next.aliases;
    this.hostLegacyAliases = this.config.legacyAliases = next.legacyAliases;
    const rec = this.daemonRecords.get(this.host)!;
    rec.displayName = this.displayName;
    rec.aliases = this.hostAliases;
    rec.legacyAliases = this.hostLegacyAliases;
    this.emitDaemons();
    if (!this.isRoot && this.rootOnline) this.uplink!.notify(Methods.hostIdentity, { displayName: this.displayName, aliases: this.hostAliases, removeAliases: next.removedAliases, legacyAliases: this.hostLegacyAliases });
    return rec;
  }

  /** Root: rename another Daemon. Works while it is offline (the alias is applied on reconnect). */
  renameHost(name: string, displayName?: string, opts: { aliases?: string[]; removeAliases?: string[] } = {}): DaemonRecord {
    if (!this.isRoot) throw new RpcError("not_root", "only the Root can rename another Host");
    const { host } = this.machine(name);
    const rec = this.daemonRecords.get(host)!;
    const { removedAliases, ...next } = editHostNames(rec, { ...opts, displayName }, (label) => this.assertHostNameFree(label, host));
    // `hostNames` wins over the name a machine gives itself, so an alias edit must not freeze that one.
    const override = displayName === undefined ? { ...next, displayName: this.config.hostNames[host]?.displayName } : next;
    patchConfig(this.store.home, [[["hostNames", host], override]]);
    Object.assign(rec, next);
    this.config.hostNames[host] = override;
    this.children.get(host)?.notify(Methods.hostIdentity, { ...next, removeAliases: removedAliases });
    this.emitDaemons();
    return rec;
  }

  /**
   * Change a local Agent's record and publish it: the one write path for a person's edits to a local
   * Agent (v10 C3; it was repeated in every rename/alias method).
   */
  private updateLocalAgent(agentId: string, change: (rec: AgentRecord) => AgentRecord): AgentRecord {
    const rec = this.local.get(agentId);
    if (!rec) throw new RpcError("not_found", "not a local agent");
    const next = change(rec);
    this.local.set(agentId, next);
    this.publishAgents([next]);
    return next;
  }

  /** Rename a local Agent: the Address (and agentId) stay stable; the old name stays routable as a legacy alias. */
  renameAgent(agentId: string, displayName: string): AgentRecord {
    return this.updateLocalAgent(agentId, (rec) => {
      this.assertAgentNameFree(displayName, rec.host, agentId);
      const name = displayName.trim();
      const prev = rec.displayName ?? rec.name;
      const legacyAliases = [...new Set([...rec.legacyAliases, ...(prev !== name && isAddressLabel(prev) ? [prev] : [])])];
      const aliases = rec.aliases.filter((a) => a !== name && !legacyAliases.includes(a));
      return { ...rec, displayName: name, aliases, legacyAliases };
    });
  }

  /**
   * Run a name edit on the Agent at `address`: locally, or at the Root on a connected child over
   * `agent/rename` (whose params carry the same edit).
   */
  private async agentNameEdit(address: string, local: (agentId: string) => AgentRecord, relay: Record<string, string>): Promise<AgentRecord> {
    const ids = this.registry.resolve(this.normalizeAddress(address));
    const rec = ids.length ? this.registry.get(ids[0]!) : undefined;
    if (!rec) throw new RpcError("not_found", `no agent at '${address}'`);
    if (rec.host === this.host) return local(rec.agentId);
    const child = this.children.get(rec.host);
    if (!child) throw new RpcError("unreachable", `${rec.host} is not connected to the Root`);
    return child.request<AgentRecord>(Methods.agentRename, { agentId: rec.agentId, ...relay });
  }

  /** Local agent or, at the Root, an Agent on a connected child (relayed over `agent/rename`). */
  renameAgentAny(address: string, displayName: string): Promise<AgentRecord> {
    return this.agentNameEdit(address, (id) => this.renameAgent(id, displayName), { displayName });
  }

  /** Add an alias that still resolves to a local Agent (no rename). */
  aliasAgent(agentId: string, alias: string): AgentRecord {
    return this.updateLocalAgent(agentId, (rec) => {
      this.assertAgentNameFree(alias, rec.host, agentId);
      const label = alias.trim();
      if (!isAddressLabel(label)) throw new RpcError("bad_request", "agent alias must use letters, digits, dot, underscore or dash");
      return { ...rec, aliases: [...new Set([...rec.aliases, label])] };
    });
  }

  /** Remove a user-added alias. Automatic legacy aliases stay routable and cannot be removed this way. */
  removeAgentAlias(agentId: string, alias: string): AgentRecord {
    return this.updateLocalAgent(agentId, (rec) => {
      const a = alias.trim();
      if (!rec.aliases.includes(a)) throw new RpcError("bad_request", `'${a}' is not a removable alias of ${rec.address}${rec.legacyAliases.includes(a) ? " (it is a legacy name kept for routing)" : ""}`);
      return { ...rec, aliases: rec.aliases.filter((x) => x !== a) };
    });
  }

  aliasAgentAny(address: string, alias: string): Promise<AgentRecord> {
    return this.agentNameEdit(address, (id) => this.aliasAgent(id, alias), { alias });
  }

  removeAgentAliasAny(address: string, alias: string): Promise<AgentRecord> {
    return this.agentNameEdit(address, (id) => this.removeAgentAlias(id, alias), { removeAlias: alias });
  }

  /**
   * Root: a person's hand-set address for another Host. It beats the address that Host reports about
   * itself, and — once proven reachable — is what the Root broadcasts to children (#75). `null` clears it.
   */
  async setHostAddress(name: string, url: string | null): Promise<DaemonRecord & { verified?: boolean; error?: string; code?: string }> {
    if (!this.isRoot) throw new RpcError("not_root", "only the Root can set another Host's address");
    const pin = url === null ? null : assertDaemonAddress(url).replace(/^ws:\/\//, "");
    const { host } = this.machine(name);
    if (host === this.host) throw new RpcError("bad_request", "this is the Root itself; set `advertise` instead");
    const view = (): DaemonRecord => this.daemons().find((d) => d.host === host)!;
    if (pin === null) {
      patchConfig(this.store.home, [[["pinnedDaemons", host], undefined]]);
      delete this.config.pinnedDaemons[host];
      const rec = this.daemonRecords.get(host);
      // A cleared pin must fall back to the address the Root verified, not keep the stale pin (#75).
      // A cleared pin goes back to what the child itself reports, then to the address the Root verified —
      // never to an older remembered one (#75, #92).
      if (rec) rec.url = this.reportedUrls.get(host) ?? this.verifiedAddress(host) ?? rec.url;
      this.emitDaemons();
      this.log(`cleared pinned address for ${host}`);
      return view();
    }
    // Prove the new address before it reaches the children: a hand-typed Docker address is as useless
    // to them as a self-reported one (#75). The probe goes first, so "saved" is never shown for an
    // address the Root just failed to reach (#83), and a failed probe never overwrites the address a
    // Host that is online right now is reachable at (#103).
    const probe = await this.rememberChildUrl(host, pin);
    const online = this.children.has(host);
    if (probe.verified) {
      patchConfig(this.store.home, [[["pinnedDaemons", host], pin]]);
      this.config.pinnedDaemons[host] = pin;
      const rec = this.daemonRecords.get(host);
      if (rec) rec.url = this.pinnedAddress(host)!;
      this.emitDaemons();
      this.log(`pinned ${host} -> ${pin}`);
    } else if (!online) {
      // The Host is away: remember where to look for it when it comes back. It stays unverified, so
      // it is never broadcast and never hides a reachable address (see `daemons()`).
      patchConfig(this.store.home, [[["pinnedDaemons", host], pin]]);
      this.config.pinnedDaemons[host] = pin;
      this.log(`saved unverified address for ${host} -> ${pin} (not reachable from the Root)`);
    } else {
      this.log(`not saving ${host} address ${pin}: not reachable from the Root; keeping ${view().url || "its current address"}`);
    }
    return { ...view(), ...probe };
  }

  /** Root: the remembered machine a person names by its id, display name or an alias; an id wins. */
  private machine(name: string): DaemonRecord {
    const n = name.trim();
    const found = this.daemonRecords.get(n) ?? [...this.daemonRecords.values()].find((d) => hostUsesLabel(d, n));
    if (!found) throw new RpcError("not_found", `no machine '${name}'\nnext: cafe daemon status lists the machines of this network`);
    return found;
  }

  /**
   * Root: forget an offline Host everywhere the network remembers it (v4-8). Threads are kept. On a
   * plaintext network it is not a ban: a machine that still has the token reconnects and reappears.
   * On a TLS network its certificate binding is revoked (spec 2026-12-18 host revocation): it comes
   * back only through a new `--replace` invitation.
   */
  async forgetHost(name: string): Promise<{ host: string; agents: number; config: string[]; openCopies?: number; revoked?: true }> {
    if (!this.isRoot) throw new RpcError("not_root", "only the hub can remove a machine; open the hub's Network page");
    // A removed machine is not listed any more; removing it again still voids invitations made since.
    const host = this.store.hosts.getHostIdentityByHost(name.trim())?.host ?? this.machine(name).host;
    if (host === this.host) throw new RpcError("bad_request", "this is the hub itself; it cannot be removed");
    const online = () => new RpcError("host_online", `${this.daemonRecords.get(host)?.displayName ?? host} is connected right now. Stop cafe on it first (cafe daemon stop), then remove it.`);
    const pinged = this.children.get(host);
    if (pinged && (await this.uplinkAlive(host))) throw online();
    // No await from here on: a child that reconnected during the check is a new peer and stays (§3.2).
    if (this.children.get(host) !== pinged) throw online();
    // Written first, so a failed write leaves the forget undone rather than half-done (review §6.3).
    // Only a TLS network checks bindings; a Root switched to plaintext would revoke nothing that matters.
    const identity = this.tlsContext?.network ? this.store.hosts.getHostIdentityByHost(host) : undefined;
    const maps = ["knownDaemons", "pinnedDaemons", "hostNames"] as const;
    const config: string[] = [];
    this.store.transaction(() => {
      if (identity?.state === "enrolled" || identity?.state === "revoked") {
        // A new revision invalidates even outstanding `--replace` invitations for an already revoked host.
        this.store.hosts.putHostIdentity({ ...identity, state: "revoked", revision: (identity.revision ?? 1) + 1, revokedAt: Date.now() });
      }
      // A rejected file edit rolls back the binding before we change live registrations.
      patchConfig(this.store.home, (raw) => maps.filter((key) => Object.hasOwn(raw[key] ?? {}, host)).map((key) => {
        config.push(`${key}.${host}`);
        return [[key, host], undefined] as const;
      }));
    });
    if (pinged) {
      // A connection that no longer answers: close it, so a machine that is in fact alive reconnects.
      this.children.delete(host);
      const hostId = pinged.hostIdentity?.hostId;
      if (hostId && this.childByHostId.get(hostId) === pinged) this.childByHostId.delete(hostId);
      pinged.close();
    }
    this.forgotten.set(host, Date.now());
    this.daemonRecords.delete(host);
    this.reportedUrls.delete(host);
    this.refusedPlaintext.delete(host);
    const ids = this.registry.all().filter((r) => r.host === host).map((r) => r.agentId);
    if (ids.length) this.broadcastDelta(this.registry.remove(ids));
    for (const key of maps) delete this.config[key][host];
    // A forgotten Host's rosters must not linger: a stale member name could make a bare team
    // address ambiguous or resolve to a machine that is no longer part of the network.
    this.rosterBook.deleteMany(this.rosterBook.entries().map(([key]) => key).filter((key) => key.startsWith(`${host}/`)));
    this.emitDaemons();
    this.forgetWithdrawalHost(host);
    for (const child of this.children.values()) child.notify(Methods.hostForgotten, { host });
    const revoked = identity !== undefined;
    if (identity) {
      for (const link of this.hostLinks) if (link.hostIdentity?.hostId === identity.hostId) link.close();
      // Children close their own links to it when the binding they hold stops being enrolled.
      const bindings = this.store.hosts.listHostIdentities();
      for (const child of this.children.values()) if (child.hostIdentity) child.notify(Methods.hostBindings, bindings);
    }
    this.log(`forgot host ${host} (${ids.length} agent(s)${config.length ? `; ${config.join(", ")}` : ""})${revoked ? "; its certificate is revoked" : ""}`);
    // v4-20: its open Orders' copies here now wait on it; say how many and how to set them aside.
    const openCopies = this.openCopies().filter((c) => c.owner === host).length;
    return { host, agents: ids.length, config, ...(openCopies ? { openCopies } : {}), ...(revoked ? { revoked: true as const } : {}) };
  }

  /**
   * Root on a TLS network: the machines removed from it (binding revoked), so a person can find one
   * again and invite it back with `--replace` (spec 2026-12-18 host revocation, user decision Round 155).
   */
  removedHosts(): Array<{ host: string; hostId: string }> {
    // #430: "not here" and "plaintext" are not "none removed"; an empty list only means the latter.
    if (!this.isRoot) throw new RpcError("not_root", "only the hub lists removed machines; run this on the hub");
    if (!this.tlsContext?.network) {
      throw new RpcError("tls_required", "machines are removed (certificate revoked) only on a TLS network; on this plaintext network a forgotten machine can reconnect with the network token");
    }
    return this.store.hosts.listHostIdentities().filter((b) => b.state === "revoked").map((b) => ({ host: b.host, hostId: b.hostId }));
  }

  /** Child: the Root forgot `host` (v4-8). Drop its address and direct link. */
  private onHostForgotten(x: { host: string }): void {
    const host = x?.host;
    if (!host || host === this.host || host === this.rootHost || host === "__root__") return;
    this.forgetWithdrawalHost(host);
    this.linkTable.dropHost(host);
    if (this.linkTable.forgetUrl(host) === undefined) return;
    this.log(`hub forgot host ${host}; dropped its address`);
  }

  /** The pinned address if a person set one; also the only child address worth broadcasting. */
  private pinnedAddress(host: string): string | undefined {
    return this.shownAddress(this.config.pinnedDaemons[host]);
  }

  /** A main address as it may be shown and dialled: its `wss://` endpoint once that is known (#92). */
  private shownAddress(address: string | undefined): string | undefined {
    return pinnedDialAddress(address, !!this.tlsContext?.network, this.tlsEndpoints);
  }

  /** A child address proven reachable from this Host (see `verifiedDialAddress`). */
  private verifiedAddress(host: string): string | undefined {
    return verifiedDialAddress(this.pinnedAddress(host), this.config.knownDaemons[host], !!this.tlsContext?.network);
  }

  /** Where to dial `host` directly: its pin, its record, the configured Root, then an address learned earlier. */
  private dialAddress(host: string, rec: DaemonRecord | undefined): string | undefined {
    const root = host === "root" ? this.rootAddressSetting.address : undefined;
    return this.pinnedAddress(host) || rec?.url || this.shownAddress(root) || this.config.knownDaemons[host] || this.linkTable.urlOf(host);
  }

  /** What another Host actually remembered for `host`, for tests and diagnosis. */
  peerUrlFor(host: string): string | undefined {
    return this.linkTable.urlOf(host);
  }

  /**
   * Reachability check from this machine to another Host (Web "Test"). The direct address is tried
   * first; when it fails but that Host's uplink to this Root is up, the Host is online all the same —
   * the answer says so and names the address that failed (#92), instead of "unreachable" next to a
   * green "online".
   */
  async testHost(host: string): Promise<{ host: string; online: boolean; via?: "direct" | "uplink"; address?: string; latencyMs?: number; version?: string; error?: string; code?: string }> {
    if (host === this.host) return { host, online: true, latencyMs: 0, version: this.version };
    const rec = this.daemons().find((d) => d.host === host);
    const url = this.dialAddress(host, rec);
    const viaUplink = (failure: { error?: string; code?: string }, address?: string) => ({
      host,
      online: true,
      via: "uplink" as const,
      ...(address ? { address } : {}),
      ...(rec?.version ? { version: rec.version } : {}),
      ...failure,
    });
    if (!url) {
      if (await this.uplinkAlive(host)) return viaUplink({ error: "no address to dial it directly" });
      throw rec ? new RpcError("no_address", `no address is known for ${host}\nnext: cafe host address ${host} <host:port>`) : new RpcError("not_found", `no machine '${host}'`);
    }
    const address = url.replace(/^wss?:\/\//, "");
    const started = Date.now();
    try {
      const res = await this.requestAt(url, "/api/health", { signal: AbortSignal.timeout(2500) });
      if (!res.ok) {
        const failure = { error: res.status === 401 ? "unauthorized: the hosts use different tokens" : `HTTP ${res.status}`, code: res.status === 401 ? "UNAUTHORIZED" : `HTTP_${res.status}` };
        return (await this.uplinkAlive(host)) ? viaUplink(failure, address) : { host, online: false, address, ...failure };
      }
      const info = (await res.json()) as { version?: string };
      return { host, online: true, via: "direct", address, latencyMs: Date.now() - started, ...(info.version ? { version: info.version } : {}) };
    } catch (err) {
      const failure = describeFetchError(err, address);
      return (await this.uplinkAlive(host)) ? viaUplink(failure, address) : { host, online: false, address, ...failure };
    }
  }

  /**
   * Root: does `host`'s uplink still answer? A round-trip, not the `children` map: a Host that just
   * stopped is still in the map until its close is processed. Any reply counts, an error reply too.
   */
  private async uplinkAlive(host: string, timeoutMs = 1500): Promise<boolean> {
    const peer = this.children.get(host);
    if (!peer) return false;
    try {
      await peer.request("cafe/ping", {}, timeoutMs);
      return true;
    } catch (err) {
      const code = (err as { code?: string }).code;
      return code !== RpcCodes.closed && code !== RpcCodes.timeout;
    }
  }

  /** Root: ask a known Host to dial back (used by the Web Network page). */
  async reconnectHost(host: string): Promise<{ host: string; online: boolean; latencyMs?: number; version?: string; error?: string; code?: string }> {
    if (!this.isRoot) throw new RpcError("not_root", "only the Root can reconnect another Host");
    if (this.children.has(host)) return this.testHost(host);
    const rec = this.daemons().find((d) => d.host === host);
    const url = this.dialAddress(host, rec);
    if (!url) return this.testHost(host);
    const me = this.mainAddress();
    try {
      await this.requestAt(url, "/api/root", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ root: me }),
        signal: AbortSignal.timeout(2000),
      });
    } catch {
      // testHost below reports the concrete failure.
    }
    await new Promise((r) => setTimeout(r, 300));
    return this.testHost(host);
  }

  /** Translate `name@alias` to `name@host` using Daemon display names and aliases. */
  private normalizeAddress(address: string): string {
    const a = parseAddress(address);
    if (!a?.host) return address;
    const host = resolveHostLabel(a.host, this.daemons());
    if (!host || host === a.host) return address;
    // A child can know a sibling's Agents without a local DaemonRecord for that sibling.
    // Only a candidate alias rewrite needs to check the Registry; stable requests stay fast.
    if (this.registry.hasHost(a.host)) return address;
    return `${a.name}${a.n === undefined ? "" : `#${a.n}`}@${host}`;
  }

  /** Names appear in addresses, so `@` and `#` would make an Agent unreachable. */
  private cleanName(name: string, what: string): string {
    const n = name.trim();
    if (!n) throw new RpcError("bad_request", `${what} must not be empty`);
    if (/[@#]/.test(n)) throw new RpcError("bad_request", `${what} must not contain '@' or '#'`);
    return n;
  }

  /** Preserve network-wide uniqueness for Host name edits. */
  private assertHostNameFree(name: string, exceptHost = this.host): void {
    const conflict = this.daemons().find((d) => d.host !== exceptHost && hostUsesLabel(d, name))?.host
      ?? (name !== exceptHost && this.registry.hasHost(name) ? name : undefined);
    if (conflict) throw new RpcError("conflict", `host name '${name}' is already used by ${conflict}`);
  }

  /** Agent names resolve inside one Host's namespace, so only collisions on the same Host matter. */
  private assertAgentNameFree(name: string, host: string, exceptAgentId?: string): void {
    const n = this.cleanName(name, "agent name");
    const seen = new Map<string, AgentRecord>();
    for (const r of this.registry.all()) seen.set(r.agentId, r);
    for (const r of this.local.values()) seen.set(r.agentId, r);
    for (const r of seen.values()) {
      if (r.host !== host || r.agentId === exceptAgentId) continue;
      if (r.name === n || r.displayName === n || r.aliases.includes(n) || r.legacyAliases.includes(n))
        throw new RpcError("conflict", `agent name '${n}' is already used by ${r.address}`);
    }
  }

  /**
   * r56/#451: an agent's address on a Thread — the registry's, else as the Thread recorded it (a removed
   * member, an answerer gone offline before a follow-up; review I2).
   */
  private addressOn(meta: ThreadMeta, agentId: string): string | undefined {
    return addressOn(meta, (id) => this.registry.get(id)?.address)(agentId);
  }

  private unregister(agentId: string): void {
    if (this.isRoot) this.broadcastDelta(this.registry.remove([agentId]));
    else if (this.rootOnline) this.uplink!.notify(Methods.registryRemove, { agentIds: [agentId] });
    else this.registry.remove([agentId]);
  }

  /**
   * One delta reaches every child Host, encoded once. Round 97 (protocol 3): every peer handles
   * observer and channel-scoped records, so the per-feature publication classes (v4-12 D5, an old
   * Daemon's `eligible()` that would mishandle them) are gone.
   */
  private broadcastDelta(delta: RegistryDelta): void {
    if (!this.children.size) return;
    const json = JSON.stringify(delta);
    for (const child of this.children.values()) child.notify(Methods.registryDelta, delta, json);
  }

  // -------------------------------------------------------------------------
  // Orders (origin side)
  // -------------------------------------------------------------------------

  /**
   * Create an Order. `idempotencyKey` makes a repeated request inside a short
   * window return the first Order/Thread; the key is the caller's (a platform
   * event id for connectors, v4-3 Q4). Without a key nothing is deduplicated.
   */
  async createOrder(
    p: CreateOrderParams,
    peer?: Peer,
    ownerKey?: string,
    caller?: { kind: "human" | "connector"; credential: string },
    localRosterHint?: string,
  ): Promise<CreatedOrder> {
    if (this.recoveringOrders) throw new RpcError("not_ready", "the daemon is recovering Orders; retry shortly");
    const principal = this.resolveCallerPrincipal(peer, ownerKey, caller);
    if ((ownerKey !== undefined || caller !== undefined) && !principal) {
      throw new RpcError("caller_identity_required", "the supplied caller credential is invalid or is not provisioned on this Host");
    }
    const key = p.idempotencyKey;
    if (!key) return this.createOrderInner(p, peer, ownerKey, principal, localRosterHint);
    if (!principal) throw new RpcError("caller_identity_required", "an authenticated caller is required for idempotency");
    const now = Date.now();
    // The Map is already per Daemon/Home. Network enrollment may change hostId in place.
    const scopedKey = JSON.stringify([principal.kind, principal.principalId, key]);
    const requestHash = createHash("sha256").update(canonicalJson(p)).digest("hex");
    const hit = this.idempotentOrders.get(scopedKey);
    if (hit && hit.expiresAt > now) {
      if (hit.requestHash !== requestHash) throw new RpcError("idempotency_conflict", "this idempotency key was already used with a different request");
      if (hit.result) return hit.result;
      if (hit.pending) return hit.pending;
    }
    // Readback and requests refused by the drain fence cannot evict an admitted result.
    // Make space only when an admissible new request needs a slot.
    this.assertOrderAdmission();
    this.pruneIdempotent(now);
    const entry: IdempotentOrder = { at: now, expiresAt: now + IDEMPOTENCY_WINDOW_MS, requestHash };
    this.idempotentOrders.set(scopedKey, entry);
    // Idempotent responses are shared across requests. Never cache a request-local display hint.
    entry.pending = this.createOrderInner(p, peer, ownerKey, principal);
    try {
      const result = await entry.pending;
      entry.result = result;
      entry.pending = undefined;
      return result;
    } catch (err) {
      // A failed create is not a result: let the caller retry with the same key.
      this.idempotentOrders.delete(scopedKey);
      throw err;
    }
  }

  /**
   * Spec 2026-12-24 caller identity §1: the online agent of this machine whose shell runs process `pid`
   * (the nearest registered ancestor). Attribution only. An agent that did not register over loopback may
   * count its PIDs in another namespace.
   */
  async agentOfProcess(pid: number): Promise<{ id: string; address: string } | undefined> {
    const byPid = new Map([...this.local.values()]
      .filter((r) => r.pid !== undefined && this.agents.get(r.agentId)?.meta.loopback)
      .map((r) => [r.pid!, r]));
    if (!byPid.size) return undefined;
    const agent = (await readAncestors(pid)).map((ancestor) => byPid.get(ancestor)).find(Boolean);
    return agent && { id: agent.agentId, address: agent.address };
  }

  private resolveCallerPrincipal(
    peer?: Peer,
    ownerKey?: string,
    caller?: { kind: "human" | "connector"; credential: string },
  ): CallerPrincipal | undefined {
    if (peer?.meta.agentId && this.agents.get(peer.meta.agentId) === peer) {
      return { kind: "agent", principalId: peer.meta.agentId };
    }
    if (caller?.kind === "connector") {
      const parsed = OwnershipKey.safeParse(caller.credential);
      if (!parsed.success) return undefined;
      const digest = ownershipDigest(parsed.data);
      const principalId = this.store.principals.get("connector", digest);
      return principalId ? { kind: "connector", principalId } : undefined;
    }
    const parsed = OwnershipKey.safeParse(caller?.credential ?? ownerKey);
    if (!parsed.success) return undefined;
    const digest = ownershipDigest(parsed.data);
    // Already-admitted keyed retries can still resolve their owner during a drain. A new
    // credential must not acquire a durable principal for an Order we are about to reject.
    if (this.isDraining) {
      const principalId = this.store.principals.get("human", digest);
      if (principalId) return { kind: "human", principalId };
      this.assertOrderAdmission();
    }
    const principalId = this.store.principals.put({ kind: "human", credentialDigest: digest, principalId: `human:${ulid()}` });
    return { kind: "human", principalId };
  }

  private pruneIdempotent(now: number): void {
    for (const [key, entry] of this.idempotentOrders) {
      if (entry.expiresAt <= now) this.idempotentOrders.delete(key);
    }
    // Bounded map: a burst larger than the cap evicts the oldest keys (Map keeps insertion order).
    while (this.idempotentOrders.size >= IDEMPOTENCY_MAX_ENTRIES) {
      const oldest = this.idempotentOrders.keys().next().value;
      if (oldest === undefined) break;
      this.idempotentOrders.delete(oldest);
    }
  }

  private assertOrderAdmission(): void {
    if (this.stopped || this.isDraining) {
      throw new RpcError("daemon_draining", this.handover?.status.state === "committing"
        ? "Cafe is switching to another release and is not accepting new Orders.\nnext: cafe update status; retry after the handover"
        : "Cafe is draining or stopping and is not accepting new Orders.\nnext: cafe daemon status; retry once it accepts Orders again");
    }
  }

  private async createOrderInner(p: CreateOrderParams, peer?: Peer, ownerKey?: string, principal?: CallerPrincipal, localRosterHint?: string): Promise<CreatedOrder> {
    this.assertOrderAdmission();
    if (!p.body.trim()) throw new RpcError("empty_body", "the message is empty\nnext: write the question or the notice, then send it again");
    // #149: `as` is a label, not an identity: `#` and `@` are what make an Agent address
    // (`name#n@host`), so a label can never be shaped like one.
    if (!peer && p.as !== undefined && !isCustomerName(p.as)) throw new RpcError("bad_request", `as: ${CUSTOMER_NAME_RULE}`);
    const from: Party = peer?.meta.party ?? { id: `cli:${ulid()}`, address: `${p.as ?? "cli"}@${this.host}`, host: this.host };
    const agentId = peer?.meta.agentId as string | undefined;
    if (p.escalate && !p.parentOrderId) throw new RpcError("unknown_parent", "escalate: true requires parentOrderId");
    if (p.parentThreadId && !p.parentOrderId) throw new RpcError("bad_request", "parentThreadId requires parentOrderId");
    const parent = p.parentOrderId ? this.findParentOrder(p.parentOrderId, p.parentThreadId) : undefined;
    // Provenance-only parentOrderId keeps its legacy meaning: it may be an ID this Host no longer
    // indexes. A linked child or an escalation must resolve to a real parent.
    if ((p.escalate || p.parentThreadId) && p.parentOrderId && !parent) {
      throw this.missingLinkedParent(p.parentOrderId, p.parentThreadId);
    }
    if (p.parentThreadId && parent!.threadId !== p.parentThreadId) {
      throw new RpcError("unknown_parent", `parent order ${p.parentOrderId} is not in thread ${p.parentThreadId}`);
    }
    if (parent && (p.parentThreadId || p.escalate)) this.assertLinkedParentAvailable(parent, p.parentThreadId);
    if (p.escalate) {
      if (!agentId || this.agents.get(agentId) !== peer || !this.wasDelivered(parent!, agentId, this.host)) {
        throw new RpcError("not_a_target", "escalate: only a registered Barista that received the parent Order may create a sub-Thread");
      }
    }
    const needsHuman = Boolean(p.escalate && !p.to && !p.broadcast && parent?.humanClarifications &&
      isPersonId(parent.from.id) && peer && this.agents.get(from.id) === peer &&
      this.wasDelivered(parent, from.id, this.host, true));
    if (needsHuman && parent!.from.host !== this.host && !this.canPublishClarificationTo(parent!.from.host)) {
      throw new RpcError("parent_unavailable", "the original requester’s Host is offline or does not support human clarifications");
    }
    // Follow-up: continue an existing Thread. An escalation is always a NEW sub-Thread: one open
    // Order per Thread is the invariant that keeps replies/history/cancel unambiguous (v4-11).
    let prior: ThreadMeta | undefined;
    if (!p.escalate && p.threadId) {
      prior = this.metaOf(p.threadId);
      if (!prior) throw this.unknownThread(p.threadId);
      if (prior.clarification) throw new RpcError("clarification_required", "answer the clarification from the original conversation");
      const tc = prior.channel ?? DEFAULT_CHANNEL;
      if (p.channel && p.channel !== tc) throw new RpcError("channel_mismatch", `thread ${prior.threadId} is in channel ${tc}`);
    }
    let effectiveParentOrderId = p.parentOrderId ?? prior?.parentOrderId;
    let effectiveParentThreadId = p.parentThreadId ?? prior?.parentThreadId;
    if (prior?.parentThreadId && prior.parentOrderId) {
      // One child Thread is one piece of work of its parent Thread. A later round of it may be handed
      // out for a later Order there ("try again"); it never moves back or to another Thread.
      const working = !p.parentOrderId && p.taskProvenance?.threadId === prior.parentThreadId && agentId && this.agents.get(agentId) === peer
        ? this.findParentOrder(p.taskProvenance.orderId, p.taskProvenance.threadId) : undefined;
      const named = p.parentOrderId ? parent ?? this.findParentOrder(p.parentOrderId, prior.parentThreadId) : working;
      const current = this.findParentOrder(prior.parentOrderId, prior.parentThreadId);
      const later = named && named.threadId === prior.parentThreadId && (!current || named.turn > current.turn) ? named : undefined;
      if ((p.parentThreadId && p.parentThreadId !== prior.parentThreadId) || (p.parentOrderId && p.parentOrderId !== prior.parentOrderId && !later)) {
        throw new RpcError("conflict", `Thread ${prior.threadId} belongs to Thread ${prior.parentThreadId}, Order ${prior.parentOrderId}; it can only continue there or for a later Order of that Thread\nnext: leave the parent out to continue it, or start a new linked Thread for the other task`);
      }
      effectiveParentOrderId = later && (p.parentOrderId || this.wasDelivered(later, agentId!, this.host)) ? later.orderId : prior.parentOrderId;
      effectiveParentThreadId = prior.parentThreadId;
    } else if (prior && p.parentThreadId) {
      throw new RpcError("conflict", "an existing Thread cannot be linked to a parent retroactively");
    }
    const linkedParent = effectiveParentOrderId
      ? parent?.orderId === effectiveParentOrderId ? parent : this.findParentOrder(effectiveParentOrderId, effectiveParentThreadId)
      : undefined;
    const linkedFollowup = !!(prior?.parentOrderId && prior.parentThreadId);
    const needsResolvedParent = !!effectiveParentThreadId || !!p.escalate || linkedFollowup;
    if (needsResolvedParent && effectiveParentOrderId && !linkedParent) {
      throw this.missingLinkedParent(effectiveParentOrderId, effectiveParentThreadId);
    }
    if (effectiveParentThreadId && !effectiveParentOrderId) throw new RpcError("bad_request", "parentThreadId requires parentOrderId");
    if (effectiveParentThreadId && linkedParent?.threadId !== effectiveParentThreadId) {
      throw new RpcError("unknown_parent", `parent order ${effectiveParentOrderId} is not in thread ${effectiveParentThreadId}`);
    }
    if (linkedFollowup && linkedParent && !p.parentThreadId) this.assertLinkedParentAvailable(linkedParent, effectiveParentThreadId);
    const linkedTask = !!effectiveParentThreadId && !p.escalate;
    // A cancelled parent cannot adopt new delegated work; the cascade already ran. An
    // escalation/clarification is created after its parent Order closes by design, so it is exempt, and
    // so is a person's own follow-up in the child.
    if (linkedTask && linkedParent && (p.parentThreadId || agentId)) {
      const closed = this.closingEvent(linkedParent.threadId, linkedParent.orderId);
      if (closed?.event.type === "order.closed" && closed.event.status === "cancelled") {
        throw new RpcError("conflict", "the parent task is cancelled; linked work cannot be created");
      }
    }
    const parentAgentDelivery = !!(peer && agentId && this.agents.get(agentId) === peer && linkedParent && this.wasDelivered(linkedParent, agentId, this.host));
    // Whoever worked on the child may continue it, for the Order it already belongs to.
    const priorChildOrder = linkedFollowup && effectiveParentOrderId === prior!.parentOrderId ? this.findParentOrder(prior!.orderId, prior!.threadId) : undefined;
    const priorChildDelivery = !!(peer && agentId && this.agents.get(agentId) === peer && priorChildOrder && this.wasDelivered(priorChildOrder, agentId, this.host));
    const ownerLinkedParent = !!linkedParent && this.canLinkAsHuman(linkedParent, peer, principal, ownerKey);
    if (linkedTask && !parentAgentDelivery && !priorChildDelivery && !ownerLinkedParent) {
      throw new RpcError(principal?.kind === "agent" || peer ? "not_a_target" : "not_owner", "linked work requires the parent recipient or its human owner");
    }
    let replacing: Tracking | undefined;
    if (p.replaceQueuedOnly && !p.replaceOrderId) throw new RpcError("bad_request", "replaceQueuedOnly needs replaceOrderId");
    const assertNotStarted = () => {
      if (!p.replaceQueuedOnly || !prior || !hasStarted(this.metaOf(prior.threadId) ?? prior)) return;
      throw new RpcError("order_started", `the request has already started, so it was not changed; ask again when it is answered, or put the new one in its place with \`cafe ask --thread ${prior.threadId} --replace "<question>"\``);
    };
    if (p.replaceOrderId && (!prior || prior.orderId !== p.replaceOrderId)) throw new RpcError("stale_order", `the Order selected for replacement is no longer current\nnext: cafe thread ${p.threadId ?? "<threadId>"}`);
    if (prior) {
      const tracked = this.tracking.get(prior.orderId);
      const open = tracked?.state.status === "open" && tracked.order.threadId === prior.threadId ? tracked : undefined;
      if (p.replaceOrderId && !open) throw new RpcError("stale_order", `the Order selected for replacement is no longer open, so there is nothing to replace\nnext: ask it as a follow-up: cafe ask --thread ${prior.threadId} "<question>"`);
      const openElsewhere = !open && isOpenStatus(prior.status) && !this.closingEvent(prior.threadId, prior.orderId);
      if (p.kind === "notice" && !p.replaceOrderId && (open || openElsewhere)) {
        const state = open ? "is still open" : "may still be open on its originating Host";
        const retry = open && !p.to && !p.broadcast && !p.parentOrderId && !p.attachments?.length && this.canLinkAsHuman(open.order, peer, principal, ownerKey)
          ? this.linkedNoticeRetry(open, from)
          : undefined;
        const next = retry ? `send a separate linked Notice from the same Home with the original requester credential: \`${retry}\`; if you are using another client, send it from a client of the same person (run \`cafe web\` to link a browser) or from the original one`
          : `check \`cafe thread ${prior.threadId} --order ${prior.orderId}\` and retry after it closes`;
        throw new RpcError("thread_busy", `the Notice was not sent because the previous question ${state}; ${next}`);
      }
      if (open && !p.replaceOrderId) {
        throw new RpcError("thread_busy", `the previous question in this thread is still open; wait, run \`cafe cancel ${prior.threadId}\`, or put a new question in its place with \`cafe ask --thread ${prior.threadId} --replace "<question>"\``);
      }
      if (open) {
        const ownsOpen = peer
          ? open.customerPeer === peer || (!!agentId && this.agents.get(agentId) === peer && open.order.from.id === agentId)
          : principal?.kind === "connector"
            ? this.store.getKv<string>(`connector-owner:${open.order.orderId}`) === principal.principalId
            : this.ownsCancellation(open.order, ownerKey);
        if (!ownsOpen || open.order.from.host !== this.host) throw new RpcError("not_order_owner", "only the requester can replace this Order");
        assertNotStarted();
        replacing = open;
      } else if (openElsewhere) {
        throw new RpcError("thread_busy", `the previous Order may still be open on its originating Host; verify or cancel it there before following up`);
      }
    }
    const parentOwnerVerified = ownerLinkedParent || prior?.parentOwnerVerified === true;
    const effectiveParent = linkedParent ?? parent;
    const contextParentThreadId = effectiveParentThreadId ?? (p.escalate ? parent?.threadId : undefined);
    const depth = effectiveParent ? effectiveParent.depth + 1 : 0;
    // #187: the delivery cache is in-process (lost on restart, bounded at 2048). A delivery the
    // journal proves is the same evidence; the fallback text is what that target was shown (its
    // per-target variant when the router split the question, v4-7), never another target's half.
    const parentContext = effectiveParent && effectiveParent.threadId === contextParentThreadId
      ? effectiveParent.from.id === from.id
        ? summarize(effectiveParent.body, 639)
        : this.deliveredParentBodies.get(`${effectiveParent.orderId}:${from.id}`) ??
          (agentId === from.id && this.wasDelivered(effectiveParent, from.id, this.host) ? summarize(this.textShownTo(effectiveParent, from.id), 639) : undefined)
      : undefined;
    // #187: keep the top task of an authorized chain visible at the second hop. Only text the
    // escalating Agent was itself shown travels forward: the parent's rootContext/parentContext, or
    // the parent's own body when this caller *created* that parent Order. The base body is never
    // used for a delegated (non-creator) escalator, because a per-target variant may have been the
    // only text it actually received.
    const rootContext = effectiveParent && p.escalate
      ? effectiveParent.rootContext ?? effectiveParent.parentContext ??
        (effectiveParent.from.id === from.id ? summarize(effectiveParent.body, 639) : parentContext)
      : undefined;
    if (depth > MAX_ORDER_DEPTH) throw new RpcError("too_deep", `order depth ${depth} exceeds ${MAX_ORDER_DEPTH}`);

    const threadId = p.escalate ? ulid() : prior?.threadId ?? ulid();
    // Channel (v4-11). A follow-up and a sub-Thread inherit; an explicit channel on a fresh Order
    // wins; a registered Agent defaults to its home channel (the first one it listed).
    // The Agent that asks, also from its shell (`via`), where only its ID is taken from the claim.
    const askerId = peer?.meta.agentId ?? (p.origin === "agent" ? p.via?.id : undefined);
    const askerRec = askerId ? this.local.get(askerId) ?? this.registry.get(askerId) : undefined;
    const parentChannel = p.escalate && parent ? (this.metas.get(parent.threadId)?.channel ?? this.store.threads.get(parent.threadId)?.channel ?? DEFAULT_CHANNEL) : undefined;
    let channel: string;
    if (p.escalate) {
      channel = parentChannel ?? DEFAULT_CHANNEL;
      if (p.channel && p.channel !== channel) throw new RpcError("channel_mismatch", `an escalation stays in its parent thread's channel (${channel})`);
    } else if (prior) {
      const tc = prior.channel ?? DEFAULT_CHANNEL;
      if (p.channel && p.channel !== tc) throw new RpcError("channel_mismatch", `thread ${prior.threadId} is in channel ${tc}`);
      channel = tc;
    } else if (p.channel) {
      channel = p.channel;
    } else {
      channel = askerRec ? channelsOf(askerRec)[0]! : DEFAULT_CHANNEL;
    }
    // v4-23 (#278): an Order that can reach no one never creates a channel. Checked before the
    // attachments move into the Thread and before anything is written, so a refused typo leaves no
    // channel, Thread or blob behind and the corrected retry still has its upload. A new channel has
    // no member by definition (no registered Agent lists it), so without `to:` nobody can receive it;
    // with `to:` the explicit decision is computed once here and reused below (no second routing).
    let preRouted: RoutingDecision | undefined;
    if (!p.escalate && !prior && !effectiveParentThreadId && p.channel && !this.channelExists(p.channel)) {
      const refuse = (decision: { failure?: string; reason: string }) => {
        const known = new Set(this.channels({ all: true }).map((c) => c.name));
        const close = closeNames(p.channel!, known);
        throw new RpcError(decision.failure ?? "no_channel_members",
          `${decision.reason}; channel #${p.channel} does not exist, so nothing was created${close.length ? ` (did you mean ${close.map((n) => `#${n}`).join(" or ")}?)` : ""}`);
      };
      if (!p.to) refuse({ failure: "no_channel_members", reason: p.broadcast ? "no one to broadcast to" : "no one is in this channel to receive it; address someone by name" });
      const probe = { orderId: "probe", threadId, kind: p.kind, channel: p.channel, from, via: p.via, to: p.to, body: p.body, chain: [], depth, createdAt: Date.now(), turn: 1, history: [] } as unknown as Order;
      preRouted = this.explicitDecision(probe);
      if (!preRouted.targets.length) refuse(preRouted);
    }
    // A replacement changes the words; the files (and the deadline) stay unless it names its own.
    const named = p.attachments ?? replacing?.order.attachments;
    const requested = named?.length ? named : undefined;
    // #397: linked work names its parent's Home when the parent is new to it, so a Root that cannot
    // derive the parent still routes it there. Other follow-ups and ordinary Orders carry nothing.
    const linkParentThreadId = p.escalate ? effectiveParentThreadId ?? parent?.threadId : effectiveParentThreadId;
    const parentHost = prior?.parentOrderId !== effectiveParentOrderId && linkParentThreadId && effectiveParentOrderId ? this.orderCreatorHost(linkParentThreadId, effectiveParentOrderId) : undefined;
    const authenticatedAgent = !!(peer?.meta.agentId && principal?.kind === "agent");
    // #410: the task this Order joins, only through an authenticated link: the linked parent this
    // caller was allowed to delegate from, the parent it escalates from, or (for an independent ask)
    // the Order this registered Agent is working on. A provenance-only parentOrderId never joins.
    const provenance = !effectiveParentThreadId && !p.escalate && p.taskProvenance && agentId && this.agents.get(agentId) === peer
      ? this.findParentOrder(p.taskProvenance.orderId, p.taskProvenance.threadId) : undefined;
    const task = this.affiliate(p.escalate ? parent : effectiveParentThreadId ? linkedParent
      : provenance && provenance.threadId === p.taskProvenance!.threadId &&
        (this.wasDelivered(provenance, agentId!, this.host) || (provenance.from.id === agentId && provenance.from.host === this.host)) ? provenance : undefined);
    this.assertTaskAdmits(task);
    const owner = !peer && principal?.kind === "human" && !p.escalate && p.kind === "order" ? OwnershipKey.safeParse(ownerKey) : undefined;
    const order: Order = {
      orderId: ulid(),
      threadId,
      kind: p.kind,
      channel,
      ...(p.collect ? { collect: p.collect } : {}),
      from,
      ...(owner?.success ? { humanClarifications: true as const } : {}),
      ...(owner?.success && this.isHomePerson(this.ownerPerson(ownerKey)) ? { personSent: true as const } : {}),
      ...(needsHuman ? { needsHuman: true as const } : {}),
      // Agent RPC identity is authoritative; HTTP owner-linked children are attributed to their human owner.
      origin: authenticatedAgent ? "agent" : ownerLinkedParent ? "human" : p.origin ?? "human",
      provenanceVerified: authenticatedAgent,
      via: authenticatedAgent ? { id: peer!.meta.party!.id, address: peer!.meta.party!.address } : p.via,
      to: p.to,
      body: p.body,
      parentOrderId: effectiveParentOrderId,
      ...(parentContext ? { parentContext } : {}),
      ...(rootContext ? { rootContext } : {}),
      ...(parentOwnerVerified ? { parentOwnerVerified: true as const } : {}),
      ...(p.escalate ? { parentThreadId: effectiveParentThreadId ?? parent?.threadId, escalate: true } : effectiveParentThreadId ? { parentThreadId: effectiveParentThreadId } : {}),
      ...(parentHost ? { parentHost } : {}),
      ...(task ? { task } : {}),
      chain: [...(effectiveParent?.chain ?? []), ...(effectiveParent ? [effectiveParent.from.id] : [])],
      depth,
      deadlineMs: p.deadlineMs ?? replacing?.order.deadlineMs,
      createdAt: Date.now(),
      turn: prior ? prior.turns + 1 : 1,
      history: prior ? this.history(prior, replacing?.order.orderId) : [],
    };
    // Check an explicit destination before consuming uploads or staging this Order. A refusal on
    // a new Thread leaves nothing the caller would need to clean up.
    const fresh = !p.escalate && !prior;
    const explicit = preRouted ?? (!replacing && order.to ? this.explicitDecision(order, !prior) : undefined);
    const target = explicit?.targets[0];
    const targetRec = fresh && target && !p.channel ? this.local.get(target) ?? this.registry.get(target) : undefined;
    // Round 198 (#569): a person finds the question where the Agent works. An Agent's own question, and
    // linked work, stay with the asker unless the target is a team's member.
    const personAsks = !peer?.meta.agentId && !askerRec && !effectiveParentThreadId;
    const targetChannel = targetRec && (personAsks ? workChannel(targetRec) : targetRec.teamChannel);
    if (targetChannel) order.channel = targetChannel;
    // A replacement can still be refused after routing, so leave its uploads staged until commit.
    const attachments = requested && (replacing
      ? this.artifacts.inspect(requested, threadId).map(attachmentMetadata)
      : this.artifacts.commit(requested, threadId));
    if (attachments?.length) order.attachments = attachments;
    const stageOwner = () => {
      if (owner?.success) this.store.setKv(`human-owner:${order.orderId}`, ownershipDigest(owner.data));
      const cancellationOwner = !peer ? OwnershipKey.safeParse(ownerKey) : undefined;
      if (cancellationOwner?.success) this.store.setKv(`cancel-owner:${order.orderId}`, ownershipDigest(cancellationOwner.data));
      if (principal?.kind === "connector") this.store.setKv(`connector-owner:${order.orderId}`, principal.principalId);
      this.knownOrders.set(order.orderId, order);
    };
    if (!replacing) stageOwner();
    const routeNew = () => this.route(order, prior, p.broadcast ?? false);
    const recheckParent = () => {
      if (linkedParent && (linkedTask || linkedFollowup)) this.assertLinkedParentAvailable(linkedParent, effectiveParentThreadId);
      if (p.escalate && parent) this.assertLinkedParentAvailable(parent, p.parentThreadId);
    };
    let acceptedReplacement: RoutingDecision | undefined;
    let replacementDeadlineAt: number | undefined;
    const assertReplacementCaller = () => {
      this.assertOrderAdmission();
      // #410: a stop that committed during the routing await wins.
      this.assertTaskAdmits(task);
      if (peer?.isClosed || (agentId && this.agents.get(agentId) !== peer)) {
        throw new RpcError("not_order_owner", "the original requester connection is no longer active");
      }
    };
    if (replacing) {
      acceptedReplacement = await routeNew();
      assertReplacementCaller();
      if (replacing.state.status !== "open" || (this.metaOf(threadId))?.orderId !== replacing.order.orderId) {
        throw new RpcError("stale_order", "the previous Order changed while routing the replacement");
      }
      replacementDeadlineAt = this.routeDeadlines(order, acceptedReplacement).deadlineAt;
      if (!acceptedReplacement.targets.length || Date.now() >= replacementDeadlineAt) {
        throw new RpcError("replacement_unroutable", acceptedReplacement.reason || "no eligible target for the replacement");
      }
    }
    const customerPeer = peer && !peer.meta.party ? peer : undefined;
    const actor: EventActor | undefined = principal ? { kind: principal.kind, principalId: principal.principalId } : undefined;
    let created: OrderAssignmentDelivery["creation"];
    let known: RoutingDecision | undefined;
    let carried: ReturnType<Daemon["carryRoute"]> | undefined;
    const assignments = new Map<string, OrderAssignmentDelivery>();
    if (replacing && acceptedReplacement) {
      const { variants, ...decision } = acceptedReplacement;
      const prepared = decision.targets.map((agentId) => this.prepareAssignment(order, agentId, variants, replacementDeadlineAt!));
      assertReplacementCaller();
      const current = this.tracking.get(replacing.order.orderId);
      const liveTurn = this.metas.get(threadId)?.orderId;
      if (current !== replacing || replacing.state.status !== "open" || (liveTurn && liveTurn !== replacing.order.orderId) ||
          !this.store.threads.isCurrentOrder(threadId, replacing.order.orderId)) {
        throw new RpcError("stale_order", "the previous Order changed during replacement preflight");
      }
      assertNotStarted();
      if (Date.now() >= replacementDeadlineAt!) throw new RpcError("replacement_unroutable", "the replacement expired during preflight");
      for (const { assignment } of prepared) {
        const { targetAgentId, targetHostId, bodyHash } = assignment;
        const recipient = this.registry.get(targetAgentId);
        if (!recipient || this.assignmentTargetHostId(recipient.host) !== targetHostId ||
            assignmentHash(this.forTarget(order, targetAgentId, variants ?? order.variants), targetAgentId, targetHostId) !== bodyHash) {
          throw new RpcError("assignment_unavailable", "replacement assignment target or payload changed during preflight");
        }
      }
      const staged = requested && this.artifacts.inspect(requested, threadId);
      if (staged && canonicalJson(staged.map(attachmentMetadata)) !== canonicalJson(attachments)) {
        throw new RpcError("attachment_unavailable", "replacement attachment changed during preflight");
      }
      // The parent could be deleted while routeNew awaited. Cached authority is not a commit fence.
      recheckParent();
      const predecessors = this.replacementPredecessors(order.threadId, replacing.order.orderId);
      // From here through append there is no await. The legacy staging writes are still not atomic.
      if (staged) this.artifacts.move(staged, threadId);
      stageOwner();
      if (variants) this.store.ownerDelivery.put("variants", order.orderId, order.threadId, variants);
      for (const { assignment, order: payload } of prepared) {
        if (payload !== order) this.store.ownerDelivery.put("assignment", assignment.assignmentId, order.threadId, payload);
      }
      if (peer) this.subscribe(order.threadId, peer);
      const references = prepared.map(({ assignment }) => assignment);
      const replacement = this.emitEvent(order, {
        type: "order.replaced", previousOrderId: replacing.order.orderId, order, decision, assignments: references, deadlineAt: replacementDeadlineAt,
        ...(hasStarted(this.metaOf(threadId)!) ? {} : { unstarted: true as const }),
      }, { actor });
      created = replacement;
      for (const assignment of references) {
        assignments.set(assignment.targetAgentId, { ...this.assignmentProof(assignment, replacement, replacement), predecessors });
      }
    } else {
      // Cross-Home rev.2 §6: a withdrawal that arrived during an earlier await wins, for every linked kind.
      recheckParent();
      if (peer) this.subscribe(order.threadId, peer);
      // v14 L9: a route that needs no router is known now; the creation carries it and the initial
      // assignments (one event instead of created + routed + one assigned per target). Otherwise the
      // creation goes first, so the Thread shows "routing" and can be cancelled while the router works.
      known = needsHuman ? HUMAN_ROUTE : explicit ?? this.routeKnown(order, prior, p.broadcast ?? false);
      carried = known ? this.carryRoute(order, known) : undefined;
      created = this.localEnvelope(order, { type: "order.created", order, ...carried?.fields }, actor);
      for (const assignment of carried?.references ?? []) assignments.set(assignment.targetAgentId, this.assignmentProof(assignment, created, created));
    }
    const t: Tracking = {
      order,
      creation: created,
      assignments,
      customerPeer,
      state: initialOrderState(order, replacementDeadlineAt !== undefined ? { deadlineAt: replacementDeadlineAt } : {}),
      timers: new Map(),
    };
    this.tracking.set(order.orderId, t);
    if (!replacing) {
      // v14 L9 (review #13): tracking exists before the creation is written, so the route it carries
      // and anything a pending event replays on it (an early rejection) reach the Order's state.
      try {
        this.recordEvent(created, {});
      } catch (error) {
        if (this.tracking.get(order.orderId) === t) this.tracking.delete(order.orderId);
        if (!this.recorded(order.threadId, created.eventId)) carried?.discard();
        throw error;
      }
    }

    const decision: RoutingDecision = acceptedReplacement ?? known ?? await this.routeByRouter(order, p.broadcast ?? false);
    const { variants: _variants, ...publicDecision } = decision;
    const decisionForCaller = localRosterHint && principal?.kind === "human" && publicDecision.alternatives?.length
      ? this.preferLocalAlternative(order, publicDecision, !!p.broadcast, localRosterHint)
      : publicDecision;
    const result = { orderId: order.orderId, threadId: order.threadId, ...(linkedTask ? { parentThreadId: effectiveParentThreadId, parentOrderId: effectiveParentOrderId } : {}), decision: decisionForCaller };
    if (t.state.status !== "open") return result;
    const { deadlineAt, hardDeadlineAt } = this.routeDeadlines(order, decision);
    const delayedRoute = !acceptedReplacement && !known
      ? this.carryRoute(order, decision, { assign: Date.now() < deadlineAt, deadlineAt })
      : undefined;
    // The route (with its private per-target variants) is seeded here; the event that goes on the
    // wire carries only the public decision. A replacement, or a creation whose route was known,
    // carries its route itself; only a route the router decided is a separate `order.routed`.
    t.state = {
      ...t.state,
      decision,
      candidates: known ? t.state.candidates : [...decision.candidates],
      // A route the creation carried was folded into the state when it was recorded (with anything
      // replayed on it); keep those target phases.
      targets: known ? t.state.targets : new Map([...decision.targets].map((id) => [id, "pending" as const])),
      hardDeadlineAt,
      deadlineAt,
    };
    t.armedDeadlineAt = undefined;
    if (delayedRoute) {
      const routed = this.emitEvent(order, { type: "order.routed", ...delayedRoute.fields });
      for (const assignment of delayedRoute.references) assignments.set(assignment.targetAgentId, this.assignmentProof(assignment, created, routed));
    }
    if (needsHuman) {
      this.orderInput(t, { kind: "command", command: "finish", status: "done" });
      return result;
    }
    if (decision.targets.length === 0) {
      this.emitEvent(order, { type: "order.failed", reason: decision.noOwner ? decision.reason : decision.failure ?? "no barista available" });
      this.orderInput(t, { kind: "command", command: "finish", status: "failed" });
      return result;
    }
    if (Date.now() >= deadlineAt) {
      this.orderInput(t, { kind: "timer", timer: "deadline" });
      return result;
    }
    // Route time consumes the same idle/hard lifetime as execution and recovery (#181).
    this.armDeadline(t);
    for (const id of decision.targets) this.dispatch(t, id);
    return result;
  }

  /** Hydrate only the publishing turn when serving a missed clarification on its original Host. */
  async catchUpClarification(parentThreadId: string, threadId: string, orderId?: string): Promise<void> {
    if (this.isRoot || !this.rootOnline || this.metaOf(parentThreadId)?.from.host !== this.host) return;
    const link = this.uplink!;
    const ref = { threadId, parentThreadId, orderId };
    const meta = this.metaOf(threadId);
    if (meta?.clarification && this.readClarificationPublication(meta, ref)) return;
    const page = await link.request<{ events?: unknown } | undefined>("thread/linked-detail", { ...ref, clarificationOnly: true }, 2000);
    if (this.uplink !== link || link.isClosed || !Array.isArray(page?.events) || page.events.length > 8) return;
    const incoming: ThreadEnvelope[] = [];
    for (const raw of page.events) {
      // Validate like log ingestion without normalizing away optional or future wire fields.
      if (ThreadEnvelope.safeParse(raw).success) incoming.push(raw as ThreadEnvelope);
    }
    const publication = clarificationPublication(incoming, ref);
    if (!publication) return;
    this.commitCaughtUpClarification(link, parentThreadId, publication);
  }

  private commitCaughtUpClarification(link: Peer, parentThreadId: string, [question, close]: NonNullable<ReturnType<typeof clarificationPublication>>): void {
    const { order } = question.event;
    const { threadId, orderId, parentOrderId, from } = order;
    const route = eventRoute(question.event);
    if (!parentOrderId || order.turn !== 1 || order.clarificationRecipient ||
        route?.decision.targets.length || eventAssignments(question.event).length || !publicRoute(question.event)) return;
    this.store.flushBeforeDurableWrite();
    this.store.ensureLogOpen();
    const committed = this.store.transaction(() => {
      if (this.stopped || this.uplink !== link || link.isClosed || this.store.manuallyDeletedOrder(parentThreadId, parentOrderId)) return;
      const parent = this.store.dependencyCreation(parentThreadId, parentOrderId);
      const parentMeta = this.store.threads.get(parentThreadId);
      if (!parent || !parentMeta || parent.from.host !== this.host) return;
      if (link.hostIdentity && (!question.eventHostId ||
          [question, close].some((env) => env.originHost !== undefined && env.originHost !== question.eventHostId))) return;
      const delivered = this.facts.deliveryEvidence(parentMeta.file, {
        threadId: parentThreadId, orderId: parentOrderId, agentId: from.id, host: from.host,
        ...(link.hostIdentity ? { eventHostId: question.eventHostId } : {}),
      });
      if (delivered?.event.type !== "order.delivered") return;
      if (link.hostIdentity && delivered.event.assignmentId) {
        const assignment = this.store.getOrderAssignment(parentMeta.file, parentOrderId, delivered.event.assignmentId);
        if (!assignment || !isAssignedOrigin(delivered, from.id, assignment)) return;
      }
      const exact = this.store.threads.get(threadId);
      const file = exact?.file ?? this.store.threadFile(threadId, order.createdAt);
      const held = this.store.readClarificationPublicationEvents(file, orderId);
      if (!held || held.length > 1) return;
      const [localQuestion] = held;
      if (localQuestion) {
        if (localQuestion.event.type !== "order.created" || !exact || exact.orderId !== orderId || exact.turns !== 1 ||
            exact.clarification?.orderId !== orderId || exact.parentThreadId !== parentThreadId || exact.parentOrderId !== parentOrderId) return;
        // Dropping a reused origin sequence does not alter the immutable publication.
        const { originSeq: localSeq, ...localEvent } = localQuestion;
        const { originSeq: remoteSeq, ...remoteEvent } = question;
        if ((localSeq !== undefined && remoteSeq !== undefined && localSeq !== remoteSeq) ||
            canonicalJson(localEvent) !== canonicalJson(remoteEvent)) return;
      } else if (exact || this.store.lastSeq(threadId) > 0) return;
      // Stage the projection without touching caches or triggering any effect before COMMIT.
      const missing = (localQuestion ? [close] : [question, close]).map((env) => structuredClone(env));
      if (missing.some((env) => this.seen.has(env.eventId) || this.store.logScan.holds(env.eventId) || this.store.tombstoned(env))) return;
      const draft = exact ?? newThreadMeta(question, file, summarize);
      for (const env of missing) {
        this.foldThreadEvent(draft, env);
        if (this.store.appendEvent(file, env) === undefined) throw new InvariantError("duplicate_publication", "clarification publication was already stored");
      }
      if (!localQuestion) this.persistRemoteArtifacts(question, question.event.order.attachments);
      const metaBytes = this.store.putThread(draft);
      return { missing, draft, metaBytes };
    });
    if (!committed) return;
    const { missing, draft, metaBytes } = committed;
    const pending = this.metaFlush.get(threadId);
    if (pending) clearTimeout(pending);
    this.metaFlush.delete(threadId);
    this.metas.set(threadId, draft);
    this.knownOrders.set(orderId, order);
    this.evictCaches();
    this.stats.events += missing.length;
    this.stats.metaBytes += metaBytes;
    this.stats.metaWrites++;
    const opts = { from: link, skipTrack: true };
    for (const env of missing) this.rememberEvent(env.eventId);
    for (const env of missing) this.afterReceivedCommit(env, () => {
      this.noteHostSeen(env.host, false, Math.min(Date.now(), env.at));
      if (env.event.type === "order.created" && draft.from.host === this.host) {
        for (const attachment of env.event.order.attachments ?? []) this.artifacts.enqueue(attachment, threadId);
      }
      this.publishRecordedEvent(env, draft, opts);
    });
    for (const env of missing) this.afterReceivedCommit(env, () => this.replayAfterRecordedEvent(env, opts));
  }

  /** #397: question IDs whose fetch started recently (a failed or unverifiable one waits a minute). */
  private questionFetches = new Map<string, number>();

  /** #397: fetch, in the background, clarifications the Root holds for a local parent that never arrived here. */
  private fetchMissedQuestions(parentThreadId: string, threadIds: string[]): void {
    const now = Date.now();
    for (const [id, at] of this.questionFetches) if (now - at > 60_000) this.questionFetches.delete(id);
    for (const threadId of threadIds.slice(0, 8)) {
      if (this.questionFetches.has(threadId) || this.questionFetches.size >= 256) continue;
      this.questionFetches.set(threadId, now);
      void this.catchUpClarification(parentThreadId, threadId).catch((error: unknown) => {
        this.log(`clarification ${threadId}: could not fetch a missed question (${error instanceof Error ? error.message : String(error)})`);
      });
    }
  }

  private readClarificationPublication(meta: ThreadMeta, ref: { threadId: string; parentThreadId: string; orderId?: string }) {
    const orderId = meta.clarification?.orderId;
    if (!orderId || (ref.orderId !== undefined && orderId !== ref.orderId)) return;
    return clarificationPublication(this.store.readClarificationPublicationEvents(meta.file, orderId) ?? [], ref);
  }

  /**
   * #208: the member that asked a clarification, on its CURRENT instance. A restart keeps the
   * roster identity (team/channel/member) but gets a new agentId; the person's answer must still
   * reach it. Returns the roster name match if the original agent is gone.
   */
  private liveRequester(from: Party): Party | undefined {
    const rec = this.registry.get(from.id);
    const live = (r: AgentRecord | undefined): boolean => !!r && r.role === "barista" && r.host === from.host && r.status !== "offline" &&
      this.hasOrderRecipientRoute(r.agentId, r.host);
    if (live(rec)) return from;
    // #208: after a restart the old registry record is gone, so fall back to the roster identity
    // recorded on the Thread. Only a roster member has an identity to resume; a plain same-named
    // Agent is a different Agent (§4), so it must not inherit someone else's clarification.
    if (rec?.team && rec.teamChannel && rec.member) return this.rosterSuccessor(rec.host, rec.team, rec.teamChannel, rec.member, live);
    const name = from.address.replace(/#\d+@.*$/, "").replace(/@.*$/, "");
    for (const team of this.liveRosters?.() ?? []) {
      if (team.host !== from.host) continue;
      const member = team.members.find((m) => m.name === name);
      if (!member) continue;
      const successor = this.rosterSuccessor(team.host, team.team, team.channel, name, live);
      if (successor) return successor;
    }
    return undefined;
  }

  private rosterSuccessor(host: string, team: string, channel: string, member: string, live: (r: AgentRecord | undefined) => boolean): Party | undefined {
    const successor = this.registry.all().find((r) => r.host === host && r.team === team && r.teamChannel === channel && (r.member ?? r.name) === member && live(r));
    return successor ? { id: successor.agentId, address: successor.address, host: successor.host } : undefined;
  }

  async answerClarification(parentThreadId: string, threadId: string, input: { clarificationOrderId?: string; text?: string }, ownerKey?: string): Promise<CreatedOrder> {
    const text = input.text?.trim();
    if (!text || text.length > 12_000) throw new RpcError("bad_request", "answer text must be 1–12000 characters");
    const { clarificationOrderId } = input;
    if (!clarificationOrderId) {
      throw new RpcError("not_found", "no matching clarification in this conversation");
    }
    // Do not fetch or materialize remote evidence for an input that could never be answered.
    await this.catchUpClarification(parentThreadId, threadId, clarificationOrderId);
    const meta = this.metaOf(threadId);
    if (!meta?.clarification || meta.clarification.orderId !== clarificationOrderId || meta.parentThreadId !== parentThreadId) {
      throw new RpcError("not_found", "no matching clarification in this conversation");
    }
    const parentOrderId = meta.parentOrderId;
    const notOwner = () => new RpcError("not_owner", "open this conversation on its original Host with the client that asked the question");
    if (parentOrderId && this.store.manuallyDeletedOrder(parentThreadId, parentOrderId)) {
      const formerOwner = this.store.getKv<string>(`human-owner:${parentOrderId}`);
      if (formerOwner && this.ownerMatches(formerOwner, ownerKey)) {
        // The parent delivery is gone. The local owner key and exact durable question can explain
        // the removal, but do not authorize new work or a historical submit replay.
        const question = this.facts.clarificationQuestion(meta.file, clarificationOrderId)?.event;
        if (question?.type === "order.created" && question.order.needsHuman &&
            question.order.threadId === threadId && question.order.orderId === clarificationOrderId &&
            question.order.parentThreadId === parentThreadId && question.order.parentOrderId === parentOrderId) {
          throw new RpcError("clarification_expired", "the parent Order record was removed on this Host; this clarification cannot be answered here");
        }
      }
      throw notOwner();
    }
    const owner = this.clarificationOwner(meta);
    // §4.6: the asker's own person, or the person at this Home (whoever's client started the work).
    if (!owner || !(this.ownerMatches(owner.digest, ownerKey) || this.isHomePerson(this.ownerPerson(ownerKey)))) throw notOwner();
    const { parent } = owner;
    // #410: a question of a stopped task is answered with that, not with "cancelled".
    this.assertTaskAdmits(this.affiliate(parent));
    if (this.parentCancelled(parent)) {
      throw new RpcError("conflict", "the parent task is cancelled; this clarification is no longer answerable");
    }
    const decision = this.clarificationAnswerRoute(meta.from);
    // The committed SQLite event is the acceptance fact, even if the Thread projection lags.
    const committed = this.facts.clarificationAnswer(meta.file);
    if (committed?.event.type === "order.created" || meta.turns > 1) {
      const answer = committed?.event.type === "order.created" ? committed.event.order : undefined;
      if (answer?.body === text) {
        const terminal = this.closingEvent(threadId, answer.orderId);
        // A failed delivery is not an accepted answer. Once the exact requester is reachable,
        // resume that same answer instead of returning its terminal failure forever.
        if (terminal?.event.type === "order.closed" && terminal.event.status === "failed") {
          return this.retryFailedClarification(meta, answer);
        }
        return { orderId: answer.orderId, threadId, decision };
      }
      throw new RpcError("conflict", "this clarification already has an answer");
    }
    if (!this.closingEvent(threadId, meta.clarification.orderId)) throw new RpcError("conflict", "the clarification is still being published; retry shortly");
    this.assertOrderAdmission();
    // #208: a member that restarted has a new agentId but the same roster identity. Resolve the
    // requester by (team, channel, member) and answer its current instance rather than the stale one.
    const requester = this.liveRequester(meta.from);
    if (!requester) {
      // #244: answerability is about reaching the asker, not about the parent Order. The parent is
      // expected to be closed already (an escalation is created after it closes), so a member that
      // is simply offline is the only reason an answer cannot be delivered right now.
      throw new RpcError("requester_offline", "the member who asked is offline; your answer has not been accepted. It can be answered while that member is online.");
    }
    const orderId = ulid();
    const requesterId = requester.id;
    // #244: prefer the delivery the asker actually received. A member that registered without a
    // durable resume proof never gets a `protectedIdentity` delivery, yet it did receive the parent
    // Order; requiring protected evidence would make every such clarification permanently
    // unanswerable. The owner-key gate above is what authorizes the person, so the plain delivery
    // is enough to name the assignment this answer belongs to.
    const parentAssignmentId = this.findDelivery(parent, meta.from.id, meta.from.host, true)?.assignmentId ??
      this.findDelivery(parent, requesterId, meta.from.host, true)?.assignmentId ??
      this.findDelivery(parent, meta.from.id, meta.from.host)?.assignmentId ??
      this.findDelivery(parent, requesterId, meta.from.host)?.assignmentId;
    const recipientHostId = this.assignmentTargetHostId(meta.from.host);
    if (this.tlsContext?.network && (!parentAssignmentId || !recipientHostId)) {
      // #244: the list view and this answer path must apply ONE predicate. A journal written before
      // `order.delivered` carried an `assignmentId` (before 2026-11-28) still proves reachability by
      // the plain delivery itself — the same evidence `clarificationState()` uses. Requiring an
      // assignmentId here made such clarifications permanently unanswerable while the Web kept
      // showing them as answerable; the owner key above is what authorizes the person.
      const reachable = this.wasDelivered(parent, meta.from.id, meta.from.host, true) ||
        this.wasDelivered(parent, requesterId, meta.from.host, true) ||
        this.wasDelivered(parent, meta.from.id, meta.from.host) ||
        this.wasDelivered(parent, requesterId, meta.from.host);
      if (!reachable || !recipientHostId) {
        throw new RpcError("clarification_expired", "this clarification can no longer be delivered to the member that asked; ask the question again in the original conversation");
      }
    }
    const task = this.affiliate(parent);
    this.assertTaskAdmits(task);
    const actor = { kind: "human" as const, principalId: this.store.principals.put({ kind: "human", credentialDigest: owner.digest, principalId: ulid() }) };
    const order: Order = {
      orderId, threadId, kind: "order", from: parent.from, channel: meta.channel, origin: "human", body: text,
      ...(task ? { task } : {}),
      ...(parentAssignmentId && recipientHostId ? { parentOwnerAttestation: {
        attestationId: ulid(), parentOrderId: parent.orderId, parentThreadId, clarificationOrderId,
        recipientAgentId: requesterId, recipientHostId, parentAssignmentId, answerRequestId: orderId,
        answerHash: createHash("sha256").update(text).digest("hex"),
      } } : {}),
// #208/#244: the answer is delivered to the asker's CURRENT instance. Using the stale
      // `meta.from` here made every successor answer fail the delivery guard below.
      clarificationRecipient: requester, parentThreadId, parentOrderId: parent.orderId, parentContext: summarize(parent.body, 639),
      chain: [], depth: parent.depth + 1, createdAt: Date.now(), turn: 2, deadlineMs: this.timing.unicastDeadlineMs,
      history: [{ from: meta.from.address, agentId: meta.from.id, role: "barista", text: compactHistoryText(meta.clarification.question) }],
    };
    // v14 L9: the answer's route is its requester; the creation carries it and the assignment.
    const carried = this.carryRoute(order, decision, { deadlineAt: this.routeDeadlines(order, decision).deadlineAt });
    const created = this.localEnvelope(order, { type: "order.created", order, ...carried.fields }, actor);
    try {
      this.recordEvent(created, {});
    } catch (error) {
      if (!this.recorded(threadId, created.eventId)) carried.discard();
      throw error;
    }
    const tracking: Tracking = {
      order,
      creation: created,
      assignments: new Map(carried.references.map((assignment) => [assignment.targetAgentId, this.assignmentProof(assignment, created, created)])),
      state: initialOrderState(order, { decision, targets: [requesterId], deadlineAt: carried.fields.deadlineAt }),
      timers: new Map(),
    };
    this.tracking.set(order.orderId, tracking);
    this.armDeadline(tracking);
    this.armAck(tracking, requesterId);
    this.dispatch(tracking, requesterId);
    return { orderId: order.orderId, threadId, decision };
  }

  /**
   * #410: the task a new linked Order joins from its authenticated parent, wherever the parent was
   * created (cross-Home design §2): its `task`, or the parent itself when it is an unlinked root on its
   * creator Home. A replicated `task` can only tie work under its creator's own Orders to a task, and
   * only that task's Home can stop it (stop keys carry the Home). A parent that is itself linked but
   * carries no task (an older release) gives none, so a legacy middle never becomes a root.
   */
  private affiliate(parent: Order | undefined): TaskRef | undefined {
    if (!parent) return undefined;
    if (parent.task) return parent.task;
    if (parent.parentThreadId || parent.escalate || parent.needsHuman || parent.clarificationRecipient) return undefined;
    return { threadId: parent.threadId, orderId: parent.orderId, host: parent.from.host };
  }

  /** #410: the one admission rule. New work of a stopped task is refused wherever it would start. */
  private taskAdmits(order: { task?: TaskRef; threadId: string; orderId: string; from: { host: string } }): boolean {
    return !this.taskStops.size || !this.taskStops.has(orderStopKey(order, this.host));
  }

  private assertTaskAdmits(task: TaskRef | undefined): void {
    if (task && this.taskStops.size && this.taskStops.has(stopKey(task, task.host, this.host))) throw new RpcError("task_stopped", "this task was stopped; no new work can start in it");
  }

  /** Resume an already committed answer after a transient dispatch failure; never create a new answer. */
  private retryFailedClarification(meta: ThreadMeta, answer: Order): CreatedOrder {
    this.assertOrderAdmission();
    this.assertTaskAdmits(answer.task);
    const requester = this.liveRequester(answer.clarificationRecipient!);
    if (!requester || requester.id !== answer.clarificationRecipient!.id) {
      throw new RpcError("requester_offline", "the member who asked is offline; the recorded answer can be retried when that member returns");
    }
    const decision = this.clarificationAnswerRoute(requester);
    const creation = this.facts.creation(meta.file, answer.orderId);
    if (!creation) throw new RpcError("not_found", "the recorded clarification answer cannot be read");
    const previous = this.tracking.get(answer.orderId);
    if (previous) this.finishTracking(previous, "failed");
    const assignments = new Map<string, OrderAssignmentDelivery>();
    for (const env of this.store.readOrderEvents(meta.file, answer.orderId)) for (const recorded of eventAssignments(env.event)) {
      const reference = OrderAssignmentReference.safeParse(recorded);
      if (!reference.success) continue;
      const assignment = reference.data;
      assignments.set(assignment.targetAgentId, {
        assignment, ownerHostId: this.hostId, orderCreatedEventId: creation.eventId, assignmentEventId: env.eventId,
        creation: creation as OrderAssignmentDelivery["creation"], assignmentEvent: env as OrderAssignmentDelivery["assignmentEvent"],
      });
    }
    const tracking: Tracking = {
      order: answer, creation: creation as OrderAssignmentDelivery["creation"], assignments,
      state: initialOrderState(answer, { decision, targets: [requester.id], deadlineAt: this.routeDeadlines(answer, decision).deadlineAt }),
      timers: new Map(),
    };
    this.tracking.set(answer.orderId, tracking);
    const reopened = { ...meta, status: "delivering" as const, closedAt: undefined };
    this.metas.set(meta.threadId, reopened);
    this.writeMeta(reopened);
    this.knownOrders.set(answer.orderId, answer);
    this.armAck(tracking, requester.id);
    this.dispatch(tracking, requester.id);
    return { orderId: answer.orderId, threadId: meta.threadId, decision };
  }

  private clarificationAnswerRoute(recipient: Party): RoutingDecision {
    return { targets: [recipient.id], mode: "unicast", reason: "answer to the original clarification requester", router: "explicit", candidates: [] };
  }

  /** Publisher capability is a fact from the live Root link, not from a dialable address. */
  private readonly clarificationHosts = new WeakMap<Peer, Set<string>>();

  private canPublishClarificationTo(host: string): boolean {
    if (this.isRoot) {
      const target = this.daemonRecords.get(host);
      return !!target?.online;
    }
    return this.rootOnline &&
      (host === this.rootHost || this.clarificationHosts.get(this.uplink!)?.has(host) === true);
  }

  /** A candidate route, not proof that a particular Agent is running or accepted an Order. */
  private hasOrderRoute(host: string): boolean {
    return this.rootOnline || host === this.host || this.linkTable.hasUrl(host);
  }

  private hasOrderRecipientRoute(agentId: string, host: string): boolean {
    return host === this.host ? this.agents.has(agentId) : this.hasOrderRoute(host);
  }

  /**
   * The agent waiting for the answer: the sender, or the registered agent whose shell sent it (`via`).
   * Routing never hands a question back to it. Only a routing fact: `via` may be the caller's own claim.
   */
  private askingParty(order: Order): Party {
    const via = order.via?.id ? this.registry.get(order.via.id) : undefined;
    return via ? { id: via.agentId, address: via.address, host: via.host } : order.from;
  }

  private eligible(order: Order, channel: string | null = order.channel ?? DEFAULT_CHANNEL): AgentRecord[] {
    const excluded = new Set([order.from.id, this.askingParty(order).id, ...order.chain]);
    return this.registry
      .all()
      .filter((r) => r.role === "barista" && r.status !== "offline" && !excluded.has(r.agentId))
      .filter((r) => !r.observer && (channel === null || channelsOf(r).includes(channel)))
      .filter((r) => this.inTeamRoster(r))
      .filter((r) => this.hasOrderRoute(r.host));
  }

  /**
   * The `/api/agents` view. Same records as the registry, plus a hint for a roster member that is
   * still running but no longer in the authoritative roster (#140): it can be seen, but it is not a
   * delivery target, and the Web should say so rather than show it as a normal agent.
   */
  agentsView(): Array<AgentRecord & { inRoster?: boolean; currentThread?: string; currentThreads?: string[] }> {
    // #207/#130: the same current-thread projection the Teams page uses, so `cafe agents`, the
    // Agents page and the Teams roster agree instead of only the Teams drawer knowing.
    return this.registry.all().map((r) => {
      const threads = currentThreads(r);
      return {
        ...r,
        ...(r.team && r.teamChannel ? { inRoster: this.inTeamRoster(r) } : {}),
        ...(threads.length ? { currentThreads: threads, currentThread: threads.at(-1)! } : {}),
      };
    });
  }

  /**
   * An authoritative `.cafe` roster owns membership: an agent removed from it must not be a
   * routing target even while its process is still registered (v4-13). A loose team has no roster
   * to enforce, and a non-team agent always passes.
   */
  private inTeamRoster(r: AgentRecord): boolean {
    if (!r.team || !r.teamChannel) return true;
    const rec = this.rosterBook.get(rosterKey({ host: r.host, team: r.team, channel: r.teamChannel }));
    if (!rec) return true;
    if (rec.removed) return false;
    if (!rec.authoritative) return true;
    return rec.members.some((m) => m.name === (r.member ?? r.name));
  }

  /** Earlier turns of a Thread, oldest first, bounded for prompt size. */
  private history(meta: ThreadMeta, replacing?: string): Order["history"] {
    const out: Order["history"] = [];
    // #319 v18 §3.B.2: the rows history can return come from three partial indexes (schema v10).
    // Paging the Thread and decoding every reply cost 30.9 ms on a 5,000-reply Thread, on every
    // follow-up; this is a seek plus a short scan.
    const events = this.store.readHistoryEvents(meta.file, 12, replacing);
    const asked: { entry: Order["history"][number]; orderId: string }[] = [];
    const answered = new Set<string>();
    /** The last entry of each Order: what became of it goes right after. */
    const lastOf = new Map<string, Order["history"][number]>();
    for (const env of events) {
      const ev = env.event;
      if (ev.type === "order.created" || ev.type === "order.replaced") {
        out.push({ from: ev.order.from.address, role: "customer", text: compactHistoryText(ev.order.body) });
        asked.push({ entry: out.at(-1)!, orderId: env.orderId });
        lastOf.set(env.orderId, out.at(-1)!);
      } else {
        const reply = orderReplyView(ev);
        if (!reply?.final) continue;
        answered.add(env.orderId);
        const speaker = this.registry.get(reply.agentId)?.address ?? reply.agentId;
        const text = reply.source === "operator" ? `[operator override for ${speaker} — not the Barista's own words] ${reply.text}` : reply.text;
        out.push({ agentId: reply.agentId, from: speaker, role: "barista", text: compactHistoryText(text) });
        lastOf.set(env.orderId, out.at(-1)!);
      }
    }
    const endings = this.store.readOrderEndings(meta.file, asked.map(({ orderId }) => orderId));
    // A result given as a report is the answer: the reply before it only said that work was handed out.
    for (const { orderId, event } of endings) {
      if (event.type !== "order.reported") continue;
      const entry: Order["history"][number] = event.source === "operator"
        ? { from: "operator", role: "barista", text: compactHistoryText(`[result written by a person] ${event.text}`) }
        : { agentId: event.agentId, from: this.registry.get(event.agentId)?.address ?? event.agentId, role: "barista", text: compactHistoryText(`[result] ${event.text}`) };
      out.splice(out.indexOf(lastOf.get(orderId)!) + 1, 0, entry);
      lastOf.set(orderId, entry);
      answered.add(orderId);
    }
    // Without this a cancelled or failed request reads like one that still waits for its answer.
    for (const { entry, orderId } of asked) {
      if (answered.has(orderId)) continue;
      const close = this.closingEvent(meta.threadId, orderId)?.event;
      if (close?.type !== "order.closed") continue;
      if (close.status === "cancelled") entry.text = `[Cancelled before it was answered. Do not do it unless the new message asks for it.]\n${entry.text}`;
      else if (close.status === "failed") {
        const why = endings.flatMap(({ orderId: id, event }) => id === orderId && ((event.type === "order.declined" && !event.skipped) || event.type === "order.failed")
          ? [`${event.agentId ? `${this.registry.get(event.agentId)?.address ?? event.agentId}: ` : ""}${summarize(event.reason, 300)}${event.type === "order.declined" ? declineStartedNote(event) : ""}`] : []);
        entry.text = `[Ended without an answer${why.length ? `. ${[...new Set(why)].join("; ")}` : ""}]\n${entry.text}`;
      }
    }
    return out.slice(-12);
  }

  /**
   * The parent Order of a sub-Thread (v4-11). `knownOrders` is memory and bounded, so fall back to
   * the parent Thread's JSONL. Returning undefined is a hard `unknown_parent`, never a router guess.
   */
  private findParentOrder(orderId: string, parentThreadId?: string): Order | undefined {
    const known = this.knownOrders.get(orderId);
    if (known) return known;
    if (!parentThreadId) return undefined;
    const meta = this.metaOf(parentThreadId);
    if (!meta) return undefined;
    const found = this.facts.creation(meta.file, orderId);
    return found?.event.type === "order.created" || found?.event.type === "order.replaced" ? found.event.order : undefined;
  }

  private missingLinkedParent(orderId: string, threadId?: string): RpcError {
    const knownThread = threadId && (this.metas.has(threadId) || this.store.threads.get(threadId));
    return new RpcError("unknown_parent", knownThread
      ? `parent Thread ${threadId} exists but its Order ${orderId} could not be read here; run cafe thread ${threadId} --order ${orderId} on the Host that created it`
      : `cannot find parent order ${orderId}${threadId ? ` in thread ${threadId}` : ""}`);
  }

  private assertLinkedParentAvailable(parent: Order, threadHint?: string): void {
    const { threadId, orderId } = parent;
    // Cached payloads can outlive retention. Only this Home can vouch for the lifetime of its own
    // Orders; a retained copy on another Home is neither a local deletion nor a fresh grant.
    if (this.store.manuallyDeletedOrder(threadId, orderId) || this.withdrawn.has(withdrawalKey(parent.from.host, parent)) ||
        (parent.from.host === this.host && this.store.dependencyCreation(threadId, orderId)?.from.host !== this.host)) {
      throw this.missingLinkedParent(orderId, threadHint);
    }
  }

  private async route(order: Order, previousTurn?: ThreadMeta, broadcast = false): Promise<RoutingDecision> {
    return this.routeKnown(order, previousTurn, broadcast) ?? await this.routeByRouter(order, broadcast);
  }

  /**
   * Round 98 (#319 v14 L9): every route that needs no router — escalation, a follow-up, `to:`, a
   * broadcast, a team's front door — decided synchronously, so the creation event can carry it.
   * `undefined` means the router must decide (`routeByRouter`).
   */
  private routeKnown(order: Order, previousTurn?: ThreadMeta, broadcast = false): RoutingDecision | undefined {
    if (order.escalate) return this.routeEscalation(order, broadcast);
    if (previousTurn && !order.to && !broadcast) {
      let actualResponders: Set<string> | undefined;
      const isEligibleNow = (id: string, fromReply: boolean): boolean => {
        const r = this.registry.get(id);
        if (!r || r.role !== "barista" || !this.inTeamRoster(r)) return false;
        // A connected local Barista can still take a follow-up when its reported status is stale.
        // On Root, remote delivery requires the target Host's own live child connection.
        const canDeliver = r.host === this.host
          ? this.agents.has(id)
          : r.status !== "offline" && (this.isRoot ? this.children.get(r.host)?.isClosed === false : this.hasOrderRoute(r.host));
        if (!canDeliver) return false;
        // #121: the previous turn's regular Baristas can include the sender of the follow-up.
        if (!r.observer) return true;
        // #398: the projection also attributes operator overrides to their target. Only an
        // online observer's own final answer qualifies it for an implicit follow-up.
        if (!fromReply || r.status === "offline") return false;
        actualResponders ??= new Set(turnResponders({
          closedAt: previousTurn.closedAt,
          replies: previousTurn.replies.filter((reply) => reply.source !== "operator"),
        }));
        return actualResponders.has(id);
      };
      // v4-13: use final responders before trying the previous targets. If neither is eligible,
      // return a follow-up failure (#72).
      const responders = turnResponders(previousTurn).filter((id) => isEligibleNow(id, true));
      const priorTargets = previousTurn.targetStates?.length ? previousTurn.targetStates.map((s) => s.agentId) : previousTurn.targets;
      const prior = responders.length ? [] : priorTargets.filter((id) => isEligibleNow(id, false));
      const next = responders.length ? responders : prior;
      const scope = teamScope(this.teamView(), order);
      if (next.length > 1 && (scope.team || scope.ambiguous)) {
        const names = next.map((id) => this.registry.get(id)?.address ?? id).join(", ");
        return { targets: [], mode: "unicast", reason: `several agents answered this conversation (${names}); address the follow-up to one of them by name`, router: "followup", candidates: [], failure: "ambiguous_address" };
      }
      if (responders.length) {
        return {
          targets: responders,
          mode: responders.length === 1 ? "unicast" : "multicast",
          reason: `follow-up to ${responders.map((id) => this.registry.get(id)?.address ?? id).join(", ")}, who answered the previous turn`,
          router: "followup",
          candidates: [],
        };
      }
      if (prior.length) {
        return {
          targets: prior,
          mode: prior.length === 1 ? "unicast" : "multicast",
          reason: `follow-up to ${prior.map((id) => this.registry.get(id)?.address ?? id).join(", ")}, the previous turn's targets (no reply yet)`,
          router: "followup",
          candidates: [],
        };
      }
      return {
        targets: [],
        mode: "unicast",
        reason: `nobody who answered ${order.threadId} is online; address someone else by name, or start one of them again`,
        router: "followup",
        candidates: [],
        failure: "responders_offline",
      };
    }
    if (order.to) return this.explicitDecision(order);
    if (broadcast) return this.broadcastDecision(order, this.eligible(order));
    // A fresh message with a team channel goes to the team's front door.
    const channel = order.channel ?? DEFAULT_CHANNEL;
    if (channel !== DEFAULT_CHANNEL) {
      const owners = this.liveRosters().filter((t) => t.channel === channel);
      if (owners.length > 1) {
        return { targets: [], mode: "unicast", reason: `channel #${channel} is used by several teams; address one of them by name`, router: "explicit", candidates: [], failure: "ambiguous_channel" };
      }
      const owner = owners[0];
      if (owner) return frontDoorDecision(owner.team, teamFrontDoor(this.teamView(), owner, this.askingParty(order)));
    }
    return undefined;
  }

  /** The router's decision (the LLM or rules router, or the Root's): the only route that waits. */
  private async routeByRouter(order: Order, broadcast: boolean): Promise<RoutingDecision> {
    const candidates = this.eligible(order);
    if (!candidates.length) return this.channelFailure(order, emptyRouterDecision(), { broadcast });
    await this.routerReady();
    if (this.router.name === "rules" && this.config.router.fallback === "root" && !this.isRoot && this.rootOnline) {
      try {
        return this.channelFailure(order, await this.uplink!.request<RoutingDecision>(Methods.routeDecide, { order, candidates: candidates.map((c) => c.agentId), broadcast }, 60_000));
      } catch (err) {
        this.log(`root route/decide failed: ${(err as Error).message}`);
      }
    }
    return this.channelFailure(order, await this.router.decide({ order, candidates, hints: this.hints.hintsFor(candidates) }));
  }

  private broadcastDecision(order: Order, candidates: AgentRecord[]): RoutingDecision {
    const { team, ambiguous } = teamScope(this.teamView(), order);
    const targets = (team ? candidates.filter((r) => isTeamMember(r, team)) : candidates).map((r) => r.agentId);
    const channel = order.channel ?? DEFAULT_CHANNEL;
    const decision = broadcastDecision(targets, { ambiguousChannel: !!ambiguous, channel, team });
    return this.channelFailure(order, decision, { broadcast: true });
  }

  private channelFailure(order: Order, decision: RoutingDecision, emptyPool?: { broadcast: boolean }): RoutingDecision {
    const channel = order.channel ?? DEFAULT_CHANNEL;
    if (!decision.noOwner && (decision.targets.length || decision.failure)) return decision;
    const freshScope = order.turn === 1 && !order.parentOrderId && !order.parentThreadId;
    const alternatives = emptyPool && freshScope ? this.alternativeChannels(order, channel, emptyPool.broadcast) : [];
    return channelFailure(decision, channel, DEFAULT_CHANNEL, this.channelMembersElsewhere(channel), alternatives);
  }

  private alternativeChannels(order: Order, channel: string, broadcast: boolean, preferred?: string): string[] {
    const byChannel = new Map<string, AgentRecord[]>();
    for (const candidate of this.eligible(order, null)) {
      for (const name of channelsOf(candidate)) {
        if (name === channel) continue;
        const members = byChannel.get(name) ?? [];
        members.push(candidate);
        byChannel.set(name, members);
      }
    }
    if (!byChannel.size) return [];

    const view = this.teamView();
    const hiddenMarks = this.store.getKv<Record<string, number>>("hiddenChannels") ?? {};
    // Match the channel list: a team's channel or new content overrides a hide mark.
    const markedHidden = (name: string) => Object.hasOwn(hiddenMarks, name) && !view.rosters.some((r) => r.channel === name);
    const contentActivity = [...byChannel.keys()].some(markedHidden)
      ? new Map(this.store.threads.channelStats().map((s) => [s.channel, s.contentActivityAt]))
      : undefined;

    return [...byChannel].filter(([name, members]) => {
      if (markedHidden(name) && (contentActivity?.get(name) ?? 0) <= hiddenMarks[name]!) return false;
      if (broadcast) {
        const { team, ambiguous } = teamScope(view, { ...order, channel: name });
        return !ambiguous && (!team || members.some((r) => isTeamMember(r, team)));
      }
      if (name === DEFAULT_CHANNEL) return true;
      // The retry will go through the channel's front door when a team owns it.
      const owners = view.rosters.filter((r) => r.channel === name);
      if (!owners.length) return true;
      if (owners.length !== 1) return false;
      const [target] = teamFrontDoor(view, owners[0]!, this.askingParty(order)).ids;
      return members.some((r) => r.agentId === target);
    }).map(([name]) => name).sort((a, b) => Number(b === preferred) - Number(a === preferred) || a.localeCompare(b));
  }

  /** Only the immediate HTTP response is personalized, never the journal or the route itself. */
  private preferLocalAlternative(order: Order, decision: RoutingDecision, broadcast: boolean, hint: string): RoutingDecision {
    const view = this.teamView();
    const owners = this.rosterOwners();
    const own = view.rosters.find((team) => {
      if (team.host !== this.host || !team.authoritative) return false;
      const dir = owners[rosterKey(team)];
      return dir !== undefined && rosterSuggestionKey(dir, team.team, team.channel) === hint;
    });
    if (!own || !teamFrontDoor(view, own, this.askingParty(order)).ids.length) return decision;
    const channel = order.channel ?? DEFAULT_CHANNEL;
    const ordered = this.alternativeChannels(order, channel, broadcast, own.channel);
    return ordered[0] === own.channel ? withChannelAlternatives(decision, channel, ordered) : decision;
  }

  /** Any online barista outside `channel`? The scope names "no_channel_members" when one exists. */
  private channelMembersElsewhere(channel: string): boolean {
    return this.registry.all().some((r) => r.role === "barista" && r.status !== "offline" && !r.observer && !channelsOf(r).includes(channel));
  }

  /**
   * An escalation is a sub-Thread that never consults the router: explicit target, else the channel
   * when broadcast was asked for, else the parent Order's sender. Parent offline is a visible
   * failure — never a broadcast to unrelated agents (v4-11, the #72 dogfooding bug).
   */
  private routeEscalation(order: Order, broadcast: boolean): RoutingDecision {
    if (order.to) return this.explicitDecision(order);
    if (broadcast) return this.broadcastDecision(order, this.eligible(order));
    const parent = order.parentOrderId ? this.findParentOrder(order.parentOrderId, order.parentThreadId) : undefined;
    const rec = parent ? this.registry.get(parent.from.id) : undefined;
    return escalationDecision({ hasTo: false, parentOrderId: order.parentOrderId, parent, parentRecord: rec });
  }

  /**
   * Explicit addressing is the escape hatch (v4-11): any online barista, any channel, observers
   * included, and the chain is bypassed. Without it a sub-agent could never name its parent.
   */
  private senderRoster(order: Order): TeamRecord | undefined {
    const sender = this.local.get(order.from.id);
    const peer = this.agents.get(order.from.id);
    if (!sender?.team || !sender.teamChannel || sender.role !== "barista" || !peer || peer.isClosed) return;
    const roster = this.rosterBook.get(rosterKey({ host: sender.host, team: sender.team, channel: sender.teamChannel }));
    if (!roster?.authoritative) return;
    if (!roster.removed && isTeamMember(sender, roster, true)) peer.meta.rosterMember = true;
    return peer.meta.rosterMember ? roster : undefined;
  }

  private explicitDecision(order: Order, refuseUnresolved = false): RoutingDecision {
    const parsed = order.to ? parseAddress(this.normalizeAddress(order.to)) : undefined;
    const roster = parsed && !parsed.host && parsed.n === undefined ? this.senderRoster(order) : undefined;
    // Round 164: an agent on another Host is visible only through the Root; with the Root unreachable,
    // say that instead of "nobody online" (which sends the person to start an agent here).
    // Only where a Root is expected (the Web's hub link rule): a standalone Home has no Root to blame.
    const hubDown = this.expectsRoot() && !this.rootOnline;
    const viaOfflineHub = (code: string) => code === "no_online_barista" && !!parsed?.host && parsed.host !== this.host && hubDown;
    const failure = (code: NonNullable<RoutingDecision["failure"]>, reason: string, refuse = false): RoutingDecision => {
      if (refuseUnresolved && refuse) throw new RpcError(code, reason);
      if (viaOfflineHub(code)) return { targets: [], mode: "unicast", reason: `${reason}: ${parsed!.host} is reached through the Root, which this machine cannot reach now`, router: "explicit", candidates: [], failure: code, hubOffline: true };
      return { targets: [], mode: "unicast", reason, router: "explicit", candidates: [], failure: code };
    };
    const routed = (ids: string[], reason: string): RoutingDecision => ({ targets: ids, mode: "unicast", reason, router: "explicit", candidates: [] });
    // Round 166: a name nobody online carries is not always a typo. With the Root unreachable the
    // other machines' agents are invisible; with nobody online at all, a stopped agent is likelier.
    // A near-miss of a known name is a typo whatever else is down, so it is checked first.
    const unknownTarget = (names: string[]): RoutingDecision => {
      const decision = (failure: "unknown_team" | "no_online_barista", reason: string, hubOffline = false): RoutingDecision =>
        ({ targets: [], mode: "unicast", reason, router: "explicit", candidates: [], failure, ...(hubOffline ? { hubOffline: true as const } : {}) });
      const likely = didYouMean(parsed!.name, names);
      if (likely) return decision("unknown_team", `nobody named ${order.to} is on the network${likely}`);
      if ((!parsed?.host || parsed.host !== this.host) && hubDown) {
        return decision("unknown_team", `no agent named ${order.to} on this machine, and the agents on other machines are known through the Root, which this machine cannot reach now`, true);
      }
      if (!this.registry.all().some((r) => r.role === "barista" && r.status !== "offline")) {
        return decision("no_online_barista", `no agent is online, so nobody can take ${order.to}`);
      }
      return decision("unknown_team", `nobody named ${order.to} is on the network`);
    };
    if (!roster) {
      const ids = this.explicitTargets(order);
      if (ids.length === 1) return routed(ids, `explicit address ${order.to}`);
      if (ids.length > 1) {
        const addresses = ids.map((id) => this.registry.get(id)!).sort((a, b) => a.address < b.address ? -1 : a.address > b.address ? 1 : 0);
        const choices = addresses.filter((r, i) => addresses[i - 1]?.address !== r.address && addresses[i + 1]?.address !== r.address)
          .slice(0, 8).map((r) => r.team ? `${r.address} (${r.team})` : r.address);
        const where = new Set(addresses.map((r) => r.host)).size === 1 ? "on the same Host" : "across Hosts";
        const next = choices.length ? `choose a full address: ${choices.join(", ")}` : "no unique instance address is available";
        return failure("ambiguous_address", `explicit address ${order.to} matches ${ids.length} agents ${where}; ${next}`, true);
      }
      if (parsed?.n !== undefined) return failure("no_online_barista", `no online barista at ${order.to}`);
    }
    if (parsed) {
      // #319 v17 §3.F: one roster/registry snapshot for this decision. `teamView()` clones every
      // roster and reads the registry; this block used to rebuild it up to seven times per route.
      const view = roster ? undefined : this.teamView();
      if (view) {
        const team = resolveTeamTarget(view, parsed.name, parsed.host, this.askingParty(order));
        if (team.failure !== "unknown_team") return frontDoorDecision(order.to!, team);
      }
      // #275: a person is never a duty. The asker up the parent chain is the strongest evidence and
      // wins over anything; a name that merely looks like a person (`cli`, a Customer record) is
      // checked after roster members and duties, and a name that is both is refused as ambiguous.
      const backToPerson = order.parentThreadId
        ? ` Report back in the original Thread instead: cafe_reply with reportThreadId ${order.parentThreadId}${order.parentOrderId ? ` and reportOrderId ${order.parentOrderId}` : ""} (or \`cafe report ${order.parentThreadId} '<result>'${order.parentOrderId ? ` --order ${order.parentOrderId}` : ""}\`).`
        : " Answer in the Thread the person asked in: cafe_reply with reportThreadId/reportOrderId (or `cafe report <threadId> '<result>' --order <orderId>`).";
      const personFailure = (why: string): RoutingDecision => ({ targets: [], mode: "unicast", reason: `${order.to} is a person (${why}), not an Agent; a person cannot receive an Order.${backToPerson}`, router: "explicit", candidates: [], failure: "recipient_is_person" });
      if (this.parentAsker(order, parsed)) return personFailure("the asker of the parent task");
      const routeDuty = (ids: string[], person: string | undefined, reason: string) => person
        ? failure("recipient_is_person", `${order.to} is both a duty (${ids.map((id) => this.registry.get(id)?.address ?? id).join(", ")}) and a person's name (${person}); address the member by name, or to answer the person:${backToPerson}`)
        : routed(ids, reason);
      const askerHint = (): RoutingDecision | undefined => {
        const asker = this.personAskerThread(order, parsed);
        if (!asker) return undefined;
        const where = !asker.mine
          ? "Answer in the Thread where they asked you."
          : asker.open
            ? `Their Order in Thread ${asker.threadId} is still open with you: your final reply there reaches them.`
            : `Report back in Thread ${asker.threadId}: cafe_reply with reportThreadId ${asker.threadId} and reportOrderId ${asker.orderId} (or \`cafe report ${asker.threadId} '<result>' --order ${asker.orderId}\`).`;
        return failure("recipient_is_person", `${order.to} is a person, not an Agent; a person cannot receive an Order. ${where}`);
      };
      if (roster) {
        const sender = this.local.get(order.from.id)!;
        if (roster.removed || !isTeamMember(sender, roster, true)) {
          return failure("not_in_roster", `you are no longer in team ${roster.team}; use a full address to contact another team`, true);
        }
        const { member, known, candidates } = rosterRecipient(roster, parsed.name, this.local.values());
        const person = member ? undefined : this.personRecipient(order, parsed);
        if (known) {
          const deliverable = candidates.filter((record) => record.agentId !== order.from.id && this.currentLocalRoute(record));
          if (deliverable.length === 1) {
            const ids = [deliverable[0]!.agentId];
            return member ? routed(ids, `member ${parsed.name} in team ${roster.team}`) : routeDuty(ids, person, `duty ${parsed.name} in team ${roster.team}`);
          }
          if (person) return personFailure(person);
          if (deliverable.length > 1) {
            const addresses = deliverable.map((record) => record.address).sort().slice(0, 8).join(", ");
            return failure(member ? "ambiguous_address" : "ambiguous_duty", `choose a full address in team ${roster.team}: ${addresses}`, true);
          }
          if (candidates.some((candidate) => candidate.agentId === order.from.id)) {
            return failure("self_delivery", `address another member of team ${roster.team}`, true);
          }
          return failure("no_online_barista", `${member ? "team member" : "duty"} ${parsed.name} in team ${roster.team} is not available`, true);
        }
        if (parsed.name === roster.team) {
          return frontDoorDecision(order.to!, teamFrontDoor(this.teamView(), roster, order.from));
        }
        const names = roster.members.flatMap((entry) => [entry.name, ...(entry.duty ? [entry.duty] : [])]);
        return (person ? personFailure(person) : askerHint()) ?? failure("unknown_duty", `no member or duty named ${parsed.name} in team ${roster.team}${didYouMean(parsed.name, names)}; use a full address to contact another team`, true);
      }
      if (!view) return failure("unknown_team", `nobody named ${order.to} is on the network`);
      const person = this.personRecipient(order, parsed);
      const scope = teamScope(view, order).team;
      if (scope && (!parsed.host || parsed.host === scope.host) && scope.members.some((member) => member.name === parsed.name)) {
        return { targets: [], mode: "unicast", reason: `team member ${parsed.name} is not online`, router: "explicit", candidates: [], failure: "no_online_barista" };
      }
      // #205/#192: an offline roster member is still a real member, observers included — explicit
      // addressing already reaches an online observer, so an offline one is offline, not unknown.
      const rosterMember = view.rosters.find((t) =>
        (!parsed.host || parsed.host === t.host) && t.members.some((m) => m.name === parsed.name));
      if (rosterMember) {
        return { targets: [], mode: "unicast", reason: `team member ${parsed.name} is not online`, router: "explicit", candidates: [], failure: "no_online_barista" };
      }
      const duty = resolveDuty(view, order, this.askingParty(order), parsed.name, parsed.host);
      if (duty.ids.length) return routeDuty(duty.ids, person, `duty ${parsed.name}`);
      if (person) return personFailure(person);
      // #117: `unknown_duty` (a roster exists but nobody holds this duty) must reach the caller;
      // only a name that is not a member, team or duty is `unknown_team`.
      // r48: a name that is no member, team or duty anywhere is not a "duty"; say "unknown target".
      if (duty.failure === "unknown_team") return askerHint() ?? unknownTarget(recipientNames(view, order));
      if (duty.failure) {
        const names = duty.choices?.length ? `: ${duty.choices.join(", ")}; choose a recipient explicitly` : "";
        // #192: say why nobody answered, so "duty developer" alone is not mistaken for "unknown target".
        const why = duty.failure === "self_delivery" ? ": only the asker holds it; address someone else"
          : duty.failure === "no_online_barista" ? `: nobody holding ${parsed.name} is online`
          : duty.failure === "not_in_roster" ? `: ${parsed.name} is held by an Agent outside this roster (${this.registry.all()
              .filter((r) => r.role === "barista" && r.status !== "offline" && (r.duty ?? "").trim().toLowerCase() === parsed.name.trim().toLowerCase())
              .map((r) => r.address).join(", ")}); add it to the roster or address that Agent by name`
          // r48: a misspelled duty names the likely one ("duty revewer (did you mean reviewer?)").
          : duty.failure === "unknown_duty" ? didYouMean(parsed.name, recipientNames(view, order))
          : "";
        // r48: a name no member or duty of the team carries is not "a duty"; say where it was looked for.
        if (duty.failure === "unknown_duty") {
          const hint = askerHint();
          if (hint) return hint;
          const scope = teamScope(view, order).team;
          return { targets: [], mode: "unicast", reason: `no member or duty named ${parsed.name}${scope ? ` in team ${scope.team}` : ""}${why}`, router: "explicit", candidates: [], failure: duty.failure };
        }
        return { targets: [], mode: "unicast", reason: `duty ${parsed.name}${names}${why}`, router: "explicit", candidates: [], failure: duty.failure };
      }
      // Neither an agent, a team, nor a duty: keep the v4-11 diagnostic, plus a likely name (r48).
      return askerHint() ?? unknownTarget(recipientNames(view, order));
    }
    return failure("no_online_barista", `no online barista at ${order.to}`);
  }

  /**
   * #275: does `to:` name a person rather than an Agent? Returns why (for the message), or undefined.
   * A Customer record (online or not), or a built-in person label (`cli` — the default
   * `cafe ask --as` — and `web`). Weaker than `parentAsker`; checked after roster and duty lookups.
   */
  private personRecipient(order: Order, parsed: { name: string; host?: string }): string | undefined {
    const ids = this.registry.resolve(this.normalizeAddress(order.to!));
    if (ids.some((id) => this.registry.get(id)?.role === "customer")) return "a Customer";
    if (PERSON_LABELS.has(parsed.name.toLowerCase())) return `the default name of a person using ${parsed.name.toLowerCase() === "web" ? "the Web" : "the CLI"}`;
    return undefined;
  }

  /**
   * v4-23: the newest Thread a person labelled `parsed.name` asked — first among the Threads the
   * sender took part in (where it can answer), then among recent Threads. Same person test as
   * `parentAsker`. Only called on a path that already failed, so the store scan costs nothing on a
   * delivery.
   */
  private personAskerThread(order: Order, parsed: { name: string; host?: string }): { threadId: string; orderId: string; mine: boolean; open: boolean } | undefined {
    const askedBy = (meta: ThreadMeta): boolean => {
      const asker = parseAddress(meta.from.address);
      const rec = this.registry.get(meta.from.id);
      const isPerson = rec ? rec.role === "customer" : isPersonId(meta.from.id);
      return !!asker && isPerson && asker.name === parsed.name && (!parsed.host || parsed.host === asker.host);
    };
    // The index knows the Agent by name; only what this very session answered or declined takes its report.
    const senderTookPart = (meta: ThreadMeta): boolean => [...meta.replies, ...meta.declines].some((x) => x.agentId === order.from.id);
    const mine = this.store.threads.list(200, { agent: agentKey(order.from.address) }).find((meta) => senderTookPart(meta) && askedBy(meta));
    if (mine) return { threadId: mine.threadId, orderId: mine.orderId, mine: true, open: this.tracking.get(mine.orderId)?.state.status === "open" };
    // Not one the sender took part in: say only that it is a person; never hand out another
    // person's Thread (a report there would fail `not_a_target` anyway).
    const any = this.store.threads.list(300).find(askedBy);
    return any ? { threadId: any.threadId, orderId: any.orderId, mine: false, open: false } : undefined;
  }

  /** #275: `to:` names the person who asked somewhere up this Order's parent chain. */
  private parentAsker(order: Order, parsed: { name: string; host?: string }): boolean {
    let threadId = order.parentThreadId;
    let parentId = order.parentOrderId;
    for (let hops = 0; threadId && parentId && hops <= MAX_ORDER_DEPTH; hops++) {
      const parent = this.findParentOrder(parentId, threadId);
      if (!parent || parent.threadId !== threadId) break;
      const asker = parseAddress(parent.from.address);
      const rec = this.registry.get(parent.from.id);
      const isPerson = rec ? rec.role === "customer" : isPersonId(parent.from.id);
      if (isPerson && asker && asker.name === parsed.name && (!parsed.host || parsed.host === asker.host)) return true;
      threadId = parent.parentThreadId;
      parentId = parent.parentOrderId;
    }
    return false;
  }

  private currentLocalRoute(record: AgentRecord): boolean {
    const local = this.local.get(record.agentId);
    const registered = this.registry.get(record.agentId);
    return !!local && !!registered && this.agents.get(record.agentId)?.isClosed === false &&
      local.role === "barista" && local.status !== "offline" &&
      registered.team === local.team && registered.teamChannel === local.teamChannel && registered.member === local.member;
  }

  private linkedNoticeRetry({ order, state }: Tracking, from: Party): string | undefined {
    if (order.from.host !== this.host || order.depth >= MAX_ORDER_DEPTH || state.decision?.mode !== "unicast" || state.targets.size !== 1) return;
    const [id, phase] = state.targets.entries().next().value!;
    if (phase !== "acked") return;
    const record = this.registry.get(id);
    if (!record || record.host !== this.host) return;
    const parsed = parseAddress(record.address);
    if (parsed?.host !== this.host || parsed.n === undefined || formatAddress(parsed.name, parsed.n, parsed.host) !== record.address) return;
    const targets = this.explicitTargets({ to: record.address, from });
    if (targets.length !== 1 || targets[0] !== id || !this.wasDelivered(order, id, record.host)) return;
    const channel = order.channel ?? DEFAULT_CHANNEL;
    // Local IDs and canonical addresses fit these shell-safe literals. Never echo the rejected body.
    if (![order.orderId, order.threadId, channel, record.address].every((value) => /^[A-Za-z0-9_.#@-]+$/.test(value))) return;
    return `cafe ask --notice --parent='${order.orderId}' --parent-thread='${order.threadId}' --channel='${channel}' --to='${record.address}' -- '<notice text>'`;
  }

  private explicitTargets(order: Pick<Order, "from" | "to">): string[] {
    if (!order.to) return [];
    return this.registry
      .resolve(this.normalizeAddress(order.to), this.local)
      .filter((id) => id !== order.from.id)
      .filter((id) => {
        const r = this.registry.get(id);
        if (!r || r.role !== "barista" || r.status === "offline" || !this.inTeamRoster(r)) return false;
        return r.host !== this.host || this.currentLocalRoute(r);
      });
  }

  private assignmentTargetHostId(host: string): string | undefined {
    if (!this.tlsContext?.network) return host;
    if (host === this.host) return this.hostId;
    if (host === this.rootHost) return this.rootHostId;
    const binding = this.isRoot
      ? this.store.hosts.getHostIdentityByHost(host)
      : [...this.rootBindings.values()].find((candidate) => candidate.host === host);
    return binding?.state === "enrolled" ? binding.hostId : undefined;
  }

  /** #187: the body this target was delivered — its per-target variant if one was recorded. */
  private textShownTo(order: Order, agentId: string): string {
    const variants = order.variants ?? this.store.ownerDelivery.get<Record<string, string>>("variants", order.orderId, order.threadId);
    return variants?.[agentId] ?? order.body;
  }

  /** Whether this Host holds the event (its Thread may not exist yet). */
  private recorded(threadId: string, eventId: string): boolean {
    const file = this.metaOf(threadId)?.file;
    return !!file && !!this.store.findEventById(file, eventId);
  }

  /** #181: the default unicast window is idle-based; an explicit deadlineMs is absolute; the hard cap bounds both. */
  private routeDeadlines(order: Order, decision: RoutingDecision): { deadlineAt: number; hardDeadlineAt?: number } {
    return routeDeadlines(order, decision, this.orders.context().timing);
  }

  /**
   * Round 98 (#319 v14 L9): the route and initial assignments one event carries. Private parts (the
   * per-target variants, a per-target payload) go to `ownerDelivery` first, as the replacement path
   * does; the event carries the public decision and references. A target without a Host binding gets
   * no assignment here; `dispatch` then fails it as it always has.
   */
  private carryRoute(order: Order, decision: RoutingDecision, opts: { assign?: boolean; deadlineAt?: number } = {}): { fields: { decision: RoutingDecision; deadlineAt: number; assignments?: OrderAssignmentReference[] }; references: OrderAssignmentReference[]; discard(): void } {
    const { variants, ...publicDecision } = decision;
    const deadlineAt = opts.deadlineAt ?? this.routeDeadlines(order, decision).deadlineAt;
    const assign = opts.assign ?? true;
    if (variants) this.store.ownerDelivery.put("variants", order.orderId, order.threadId, variants);
    const references: OrderAssignmentReference[] = [];
    for (const agentId of assign ? decision.targets : []) {
      const recipient = this.registry.get(agentId);
      if (!recipient || !this.assignmentTargetHostId(recipient.host)) continue;
      const { assignment, order: payload } = this.prepareAssignment(order, agentId, variants, deadlineAt);
      if (payload !== order) this.store.ownerDelivery.put("assignment", assignment.assignmentId, order.threadId, payload);
      references.push(assignment);
    }
    // Review (Round 98 #2): if the event that carries this route fails to commit, its private records
    // would never be read; `discard` drops them.
    const discard = () => {
      if (variants) this.store.ownerDelivery.remove("variants", order.orderId, order.threadId);
      for (const { assignmentId } of references) this.store.ownerDelivery.remove("assignment", assignmentId, order.threadId);
    };
    return {
      fields: { decision: publicDecision, deadlineAt, ...(references.length ? { assignments: references } : {}) },
      references, discard,
    };
  }

  private prepareAssignment(order: Order, agentId: string, variants: Record<string, string> | undefined, deadlineAt: number): { assignment: OrderAssignmentReference; order: Order } {
    const recipient = this.registry.get(agentId);
    const targetHostId = recipient && this.assignmentTargetHostId(recipient.host);
    if (!targetHostId || !recipient) throw new RpcError("assignment_unavailable", "no Host binding for the assignment target");
    const targetOrder = this.forTarget(order, agentId, variants ?? order.variants);
    const assignment = {
      assignmentId: ulid(), targetAgentId: agentId, targetHostId,
      bodyHash: assignmentHash(targetOrder, agentId, targetHostId),
      deadlineAt,
    };
    return { assignment, order: targetOrder };
  }

  private replacementPredecessors(threadId: string, previousOrderId: string): NonNullable<OrderAssignmentDelivery["predecessors"]> {
    const meta = this.metaOf(threadId);
    if (!meta) throw new RpcError(RpcCodes.assignmentPending, "replacement lineage is unavailable");
    const lineage: NonNullable<OrderAssignmentDelivery["predecessors"]> = [];
    let orderId = previousOrderId;
    while (lineage.length < 64) {
      const previous = this.facts.creation(meta.file, orderId);
      if (!previous) break;
      const { event } = previous;
      if (event.type !== "order.created" && event.type !== "order.replaced") break;
      lineage.push({ ...previous, event });
      if (event.type === "order.created") return lineage.reverse();
      orderId = event.previousOrderId;
    }
    throw new RpcError(RpcCodes.assignmentPending, "replacement lineage is incomplete or too long");
  }

  private assignmentProof(assignment: OrderAssignmentReference, creation: OrderAssignmentDelivery["creation"], assignmentEvent: OrderAssignmentDelivery["assignmentEvent"]): OrderAssignmentDelivery {
    return { assignment, ownerHostId: creation.eventHostId ?? this.hostId, creation, assignmentEvent,
      orderCreatedEventId: creation.eventId, assignmentEventId: assignmentEvent.eventId };
  }

  private dispatch(t: Tracking, agentId: string): void {
    // #410: recovery or a retry never hands a stopped task's Order to an Agent.
    if (!this.taskAdmits(t.order)) return;
    if (this.stopped) return;
    if (t.state.status !== "open") return;
    this.orderInput(t, { kind: "command", command: "dispatch-start", agentId });
    if (t.state.status !== "open") return;
    const rec = this.registry.get(agentId);
    if (!rec) return this.orderInput(t, { kind: "command", command: "fail-target", agentId, reason: "unknown agent", emit: true });
    const delivery = t.assignments.get(agentId);
    if (delivery) {
      // Round 97 (#319 v13 §3.7): a payload equal to the Order is not stored; rebuild it and let the
      // body hash decide (a mismatch fails the target, it never misdelivers).
      const order = this.store.ownerDelivery.get<Order>("assignment", delivery.assignment.assignmentId, t.order.threadId) ?? t.order;
      if (assignmentHash(order, agentId, delivery.assignment.targetHostId) !== delivery.assignment.bodyHash) {
        return this.orderInput(t, { kind: "command", command: "fail-target", agentId, reason: "canonical assignment payload is unavailable", emit: true });
      }
      if (t.order.kind === "order") this.orderInput(t, { kind: "command", command: "dispatch-verified", agentId });
      this.deliver(order, agentId, delivery);
      return;
    }
    // Round 102 (spec R6): a journaled assignment recovery could not use is not replaced by a second one.
    if (t.skippedAssignments?.has(agentId)) return this.orderInput(t, { kind: "command", command: "fail-target", agentId, reason: "canonical assignment payload is unavailable", emit: true });
    const targetHostId = this.assignmentTargetHostId(rec.host);
    if (!targetHostId) return this.orderInput(t, { kind: "command", command: "fail-target", agentId, reason: "no authenticated Host binding for assignment target", emit: true });
    this.commitAssignment(t, this.prepareOwnerAssignment(t, agentId, targetHostId));
  }

  private prepareOwnerAssignment(t: Tracking, agentId: string, targetHostId: string): OwnerAssignmentChange {
    const order = this.forTarget(t.order, agentId, t.state.decision?.variants ?? t.order.variants);
    return { order, creationEventId: t.creation.eventId, assignment: {
      assignmentId: ulid(), targetAgentId: agentId, targetHostId,
      bodyHash: assignmentHash(order, agentId, targetHostId),
      ...(t.state.deadlineAt ? { deadlineAt: t.state.deadlineAt } : {}),
    } };
  }

  private pendingAssignmentTarget(t: Tracking, agentId: string): boolean {
    return !this.stopped && this.tracking.get(t.order.orderId) === t && t.state.status === "open" && t.state.targets.get(agentId) === "pending";
  }

  private commitAssignment(t: Tracking, { order, assignment, creationEventId }: OwnerAssignmentChange): void {
    const agentId = assignment.targetAgentId;
    if (!this.pendingAssignmentTarget(t, agentId) || t.assignments.has(agentId)) return;
    if (t.creation.eventId !== creationEventId || t.order.from.host !== this.host) return;
    const live = this.metas.get(order.threadId);
    if ((live && live.orderId !== order.orderId) || !this.store.threads.isCurrentOrder(order.threadId, order.orderId)) return;
    if (t.state.deadlineAt !== undefined && Date.now() >= t.state.deadlineAt) {
      this.orderInput(t, { kind: "timer", timer: "deadline" });
      return;
    }
    const rec = this.registry.get(agentId);
    if (!rec || this.assignmentTargetHostId(rec.host) !== assignment.targetHostId) {
      return this.orderInput(t, { kind: "command", command: "fail-target", agentId, reason: "assignment target changed before commit", emit: true });
    }

    const env = this.localEnvelope(t.order, { type: "order.assigned", assignment });
    const witness: AssignmentAppendWitness = { state: "unwritten" };
    const proof = this.assignmentProof(assignment, t.creation, env);
    // #319 v16 §3.1 (rev.4 M2 #5): before the unit's first write (the variant below), not just
    // before the event: opening the epoch may commit the group, which must not split this operation.
    this.store.ensureLogOpen();
    try {
      // Round 97 (#319 v13 §3.7): only a per-target variant (a split body, a filtered history) is a
      // private record; the plain Order is rebuilt from its creation event.
      if (order !== t.order) this.store.ownerDelivery.put("assignment", assignment.assignmentId, order.threadId, order);
      const written = this.writeRecordedEvent(env, {}, witness);
      if (!("env" in written) || written.kind !== "stored") return;
      t.assignments.set(agentId, proof);
      this.consumeRecordedEvent(written, {});
    } catch (error) {
      // A throw from `writeRecordedEvent` before the transaction committed leaves nothing durable;
      // after it (a metadata write failed) the event is there and must not be redelivered.
      if (witness.state === "appended") {
        this.rememberEvent(env.eventId);
        t.assignments.set(agentId, proof);
      }
      throw error;
    }
    // Publication can synchronously consume an already staged rejection or close the Order.
    if (!this.pendingAssignmentTarget(t, agentId) || t.assignments.get(agentId) !== proof) return;
    if (t.order.kind === "order") this.orderInput(t, { kind: "command", command: "dispatch-verified", agentId });
    this.deliver(order, agentId, proof);
  }

  /**
   * The Order one target receives. A multicast that the router split into sub-questions (v4-7 #39)
   * sends only that target's own text and never carries the other halves: `variants` is stripped so
   * a Barista's prompt cannot leak another target's question. The recorded Order keeps `body`.
   */
  private forTarget(order: Order, agentId: string, variants: Record<string, string> | undefined): Order {
    if (!variants) return order;
    const { variants: _drop, ...rest } = order;
    return { ...rest, body: variants[agentId] ?? order.body };
  }

  /** Send an Order towards an Agent: via the Root when it is online (ADR-0001), else locally or directly (ADR-0004). */
  private deliver(order: Order, agentId: string, proof?: OrderAssignmentDelivery): void {
    const rec = this.registry.get(agentId);
    if (!rec) return;
    const assignment = proof ?? this.tracking.get(order.orderId)?.assignments.get(agentId);
    if (!assignment) return this.relayFailure(order, agentId, "canonical assignment is missing");
    if (assignment.assignment.targetAgentId !== agentId || assignment.assignment.targetHostId !== this.assignmentTargetHostId(rec.host)) {
      return this.relayFailure(order, agentId, "canonical assignment target changed");
    }
    const targetOrder = order;
    if (targetOrder.clarificationRecipient && (rec.host !== targetOrder.clarificationRecipient.host || agentId !== targetOrder.clarificationRecipient.id)) {
      return this.relayFailure(targetOrder, agentId, "clarification requester unavailable");
    }
    if (this.isRoot) {
      if (rec.host === this.host) return this.deliverLocal(targetOrder, agentId, assignment);
      const child = this.children.get(rec.host);
      if (!child) return this.relayFailure(targetOrder, agentId, `daemon ${rec.host} offline`);
      // #319 v18 §3.F: the child already receives the creation and assignment rows through the log;
      // the relay names them instead of carrying a second copy.
      this.queueRelayRef(child, this.relayRefItem(targetOrder, agentId, assignment));
      return;
    }
    if (this.rootOnline) {
      // Same on the uplink: the Root ships this Host's log; the relay only names the proof.
      this.queueRelayRef(this.uplink!, this.relayRefItem(targetOrder, agentId, assignment));
      return;
    }
    if (rec.host === this.host) return this.deliverLocal(targetOrder, agentId, assignment);
    if (this.linkTable.hasUrl(rec.host)) return void this.deliverDirect(targetOrder, agentId, rec.host, assignment);
    this.relayFailure(targetOrder, agentId, "root_unreachable");
  }

  // -------------------------------------------------------------------------
  // Direct links (Root offline only, ADR-0004)
  // -------------------------------------------------------------------------

  private async deliverDirect(order: Order, agentId: string, host: string, assignment: OrderAssignmentDelivery): Promise<void> {
    try {
      const link = await this.link(host);
      this.linkTable.join(order.threadId, link);
      link.notify(Methods.orderRelay, { order, agentId, assignment });
    } catch (err) {
      this.log(`direct link to ${host} failed: ${(err as Error).message}`);
      this.relayFailure(order, agentId, "root_unreachable");
    }
  }

  /** An open outgoing link to `host`, connecting on demand. */
  private link(host: string): Promise<Peer> {
    const cur = this.linkTable.get(host);
    if (cur && !cur.peer.isClosed) {
      cur.lastUsed = Date.now();
      return Promise.resolve(cur.peer);
    }
    const pending = this.linkTable.pending(host);
    if (pending) return pending;
    const stored = this.linkTable.urlOf(host);
    if (!stored) return Promise.reject(new Error(`no address for ${host}`));
    const attempt = this.resolveDaemonUrl(stored).then((url) => new Promise<Peer>((resolve, reject) => {
      let certificate: X509Certificate | undefined;
      const ws = new WebSocket(`${url}/ws`, this.linkOptions(host, (cert) => { certificate = cert; }));
      this.watchLink(ws);
      const peer = new Peer(batchedFrames(ws));
      peer.gate = this.outboundGate;
      peer.meta.kind = "peer";
      peer.meta.host = host;
      const timer = setTimeout(() => {
        ws.terminate();
        reject(new Error("connect timeout"));
      }, this.timing.linkConnectTimeoutMs);
      ws.on("message", (data) => void peer.receive(data.toString()));
      ws.on("error", () => {});
      ws.on("close", () => {
        clearTimeout(timer);
        this.dropHostCertificate(peer);
        peer.closed();
        this.linkTable.drop(peer);
        this.linkTable.deleteIf(host, peer);
        reject(new Error("connection closed"));
      });
      ws.on("open", async () => {
        try {
          const hello = await peer.request(Methods.initialize, { ...this.hostLinkHello(), protocolVersion: PROTOCOL_VERSION, cafeVersion: this.version, kind: "peer", token: this.config.token, host: this.host, url: this.url() });
          // Round 97: the answering side refuses another protocol already; checking its answer too
          // keeps a link from opening to a Host that does not (defence in depth, both modes).
          if (hello?.protocolVersion !== PROTOCOL_VERSION) throw new RpcError("protocol_mismatch", this.mismatchMessage({ ...hello, kind: "peer" }));
          if (this.tlsContext?.network) {
            if (!certificate) throw new RpcError("host_auth_required", "direct link has no verified certificate");
            const id = this.verifyHostHello(hello, certificate);
            const binding = this.trustBinding(id);
            if (binding?.state !== "enrolled" || binding.host !== host || hello.host !== host || binding.keyFingerprint !== keyFingerprintOf(certificate.toString())) {
              throw new RpcError("bad_identity", "direct Host binding changed before admission");
            }
            this.bindHostCertificate(peer, certificate, id);
          }
          this.bindLink(peer);
          clearTimeout(timer);
          this.linkTable.set(host, { peer, ws, lastUsed: Date.now() });
          this.log(`direct link to ${host} open`);
          resolve(peer);
        } catch (err) {
          clearTimeout(timer);
          ws.close();
          reject(err as Error);
        }
      });
    }));
    return this.linkTable.track(host, attempt);
  }

  /**
   * The compatibility `order/relay` method of a Host link (v10 C2: the Root side, the uplink and a
   * direct link each had a copy). The proof check is common; `accept` is the
   * role's own identity check (the Root checks the sending child owns the Order, a child that the
   * assignment targets it, a direct link both) and `deliver` its target.
   */
  private bindOrderRelay(
    peer: Peer,
    accept: (proof: OrderAssignmentDelivery, order: Order) => void,
    deliver: (order: Order, agentId: string, proof: OrderAssignmentDelivery) => void,
  ): void {
    peer.on(Methods.assignmentStatus, (p) => this.answerAssignmentStatus(peer, p));
    peer.on(Methods.orderRelay, async (x: { order: Order; agentId: string; assignment?: unknown }) => {
      const proof = verifyRelayProof(x.order, x.agentId, x.assignment);
      accept(proof, x.order);
      await this.recordRelayProof(proof, peer);
      deliver(x.order, x.agentId, proof);
    });
  }

  /**
   * #319 v18 §3.F (protocol 7): one target per entry, naming the creation/assignment rows instead of
   * copying them. The per-target `body` is carried only when `forTarget` changed it (a multicast
   * variant): the one part of the delivery the log cannot reconstruct.
   */
  private relayRefItem(order: Order, agentId: string, proof: OrderAssignmentDelivery): RelayRefItem {
    // Compare against what the receiver will rebuild: the creation's own Order. `forTarget` returns a
    // new object even when it changed nothing (a variants map exists), so identity is the wrong test.
    const created = proof.creation.event;
    const canonical = created.type === "order.created" || created.type === "order.replaced" ? created.order : undefined;
    const bodyChanged = !canonical || order.body !== canonical.body;
    return {
      threadId: order.threadId,
      orderId: order.orderId,
      agentId,
      assignmentId: proof.assignment.assignmentId,
      targetHostId: proof.assignment.targetHostId,
      ...(proof.assignment.deadlineAt !== undefined ? { deadlineAt: proof.assignment.deadlineAt } : {}),
      orderCreatedEventId: proof.orderCreatedEventId,
      assignmentEventId: proof.assignmentEventId,
      ownerHostId: proof.ownerHostId,
      ...(bodyChanged ? { body: order.body } : {}),
    };
  }

  /** Queue one relay-ref item for its Host; one frame per Host per microtask. */
  private queueRelayRef(peer: Peer, item: RelayRefItem): void {
    const items = this.relayRefQueue.get(peer) ?? [];
    items.push(item);
    this.relayRefQueue.set(peer, items);
    if (this.relayRefFlushQueued) return;
    this.relayRefFlushQueued = true;
    queueMicrotask(() => {
      this.relayRefFlushQueued = false;
      for (const [target, queued] of this.relayRefQueue) {
        if (target.isClosed || !queued.length) continue;
        // `notify` writes now. `notifyBatched` was tried to keep log frames ahead of this one, but the
        // batch is held by the commit gate and the frame stalled (e2e/relay-ref timed out). The
        // receiver's `pending_relays` wait covers the overtake instead — measured as the common path,
        // not an edge case.
        target.notify(Methods.orderRelayRef, { items: queued });
      }
      this.relayRefQueue.clear();
    });
  }

  /**
   * The `order/relay-ref` method of a Root-mediated link (protocol 7). An item whose creation or
   * assignment row has not applied yet waits in `pending_relays`; the event that completes the proof
   * replays it (`replayPendingRelays`). A deterministic mismatch drops the item with a log line — the
   * ack lease turns it into a visible target failure.
   */
  private bindOrderRelayRef(
    peer: Peer,
    accept: (proof: OrderAssignmentDelivery, order: Order) => void,
    deliver: (order: Order, agentId: string, proof: OrderAssignmentDelivery) => void,
  ): void {
    peer.on(Methods.orderRelayRef, (raw: unknown) => {
      const parsed = RelayRefFrame.safeParse(raw);
      if (!parsed.success) throw new RpcError("bad_request", "invalid relay-ref frame");
      for (const item of parsed.data.items) {
        try {
          const resolved = this.resolveRelayRef(item);
          if (!resolved) {
            if (!this.store.pendingRelays.stage(item, peer.hostIdentity?.hostId)) this.log(`relay-ref for ${item.assignmentId} dropped: pending_relays is full`);
            continue;
          }
          accept(resolved.proof, resolved.order);
          deliver(resolved.order, item.agentId, resolved.proof);
        } catch (error) {
          this.log(`relay-ref ${item.assignmentId} not delivered: ${(error as Error).message}`);
        }
      }
      return {};
    });
  }

  private bindRootMediatedRelay(
    peer: Peer,
    accept: (proof: OrderAssignmentDelivery, order: Order, frame: "relay" | "relay-ref") => void,
    deliver: (order: Order, agentId: string, proof: OrderAssignmentDelivery) => void,
  ): void {
    this.bindOrderRelay(peer, (proof, order) => accept(proof, order, "relay"), deliver);
    this.bindOrderRelayRef(peer, (proof, order) => accept(proof, order, "relay-ref"), deliver);
  }

  /**
   * Rebuild a relayed delivery from the local log. Undefined means "not here yet" (staged); a throw
   * means the local rows contradict the frame. `canonical` strips `variants` exactly as `forTarget`
   * does, so the body hash recomputes to what the owner signed.
   */
  private resolveRelayRef(item: RelayRefItem): { order: Order; proof: OrderAssignmentDelivery } | undefined {
    const meta = this.metaOf(item.threadId);
    if (!meta) return undefined;
    const creation = this.store.findEventById(meta.file, item.orderCreatedEventId);
    const assignmentEvent = this.store.findEventById(meta.file, item.assignmentEventId);
    if (!creation || !assignmentEvent) return undefined;
    const ce = creation.event;
    if ((ce.type !== "order.created" && ce.type !== "order.replaced") ||
        ce.order.orderId !== item.orderId || ce.order.threadId !== item.threadId) {
      throw new RpcError("bad_assignment", "relay-ref creation does not name this Order");
    }
    const found = eventAssignments(assignmentEvent.event).find((a) => a.assignmentId === item.assignmentId);
    if (!found || typeof (found as { bodyHash?: unknown }).bodyHash !== "string") {
      throw new RpcError("bad_assignment", "relay-ref assignment has no canonical body hash");
    }
    const reference = found as OrderAssignmentReference;
    const { variants: _drop, ...canonical } = ce.order;
    const order: Order = {
      ...canonical,
      ...(item.body !== undefined ? { body: item.body } : {}),
    };
    let predecessors: OrderAssignmentDelivery["predecessors"];
    if (ce.type === "order.replaced") {
      const lineage: NonNullable<OrderAssignmentDelivery["predecessors"]> = [];
      let previousId: string | undefined = ce.previousOrderId;
      while (previousId && lineage.length < 64) {
        const prior = this.facts.creation(meta.file, previousId);
        if (!prior || (prior.event.type !== "order.created" && prior.event.type !== "order.replaced")) return undefined;
        lineage.push(prior as NonNullable<OrderAssignmentDelivery["predecessors"]>[number]);
        previousId = prior.event.type === "order.replaced" ? prior.event.previousOrderId : undefined;
      }
      predecessors = lineage.reverse();
    }
    const proof: OrderAssignmentDelivery = {
      assignment: reference,
      ownerHostId: item.ownerHostId,
      orderCreatedEventId: creation.eventId,
      assignmentEventId: assignmentEvent.eventId,
      ...(predecessors?.length ? { predecessors } : {}),
      creation: creation as OrderAssignmentDelivery["creation"],
      assignmentEvent: assignmentEvent as OrderAssignmentDelivery["assignmentEvent"],
    };
    verifyRelayProof(order, item.agentId, proof);
    return { order, proof };
  }

  /**
   * #319 v18 §3.F: after a stored event commits, deliver any relayed target whose proof it completed.
   * Called from `consumeRecordedEvent`, which runs after the commit. A target whose proof is still
   * missing stays staged; a deterministic mismatch is dropped and logged.
   */
  private replayPendingRelays(threadId: string, orderId: string): void {
    if (this.store.pendingRelays.isEmpty()) return;
    for (const pending of this.store.pendingRelays.takeFor(threadId, orderId)) {
      try {
        const resolved = this.resolveRelayRef(pending);
        if (!resolved) continue;
        // Keep the link's owner check across the wait: on the Root, only the Order's owning Host
        // may relay it. A child receives its frames from the Root (not the owner), and the Root's
        // uplink is authenticated; verifyRelayProof still checks the owner against the stored creation.
        if (this.isRoot && pending.senderHostId && resolved.proof.ownerHostId !== pending.senderHostId) {
          this.store.pendingRelays.remove(pending.assignmentId);
          this.log(`pending relay ${pending.assignmentId} dropped: sender is not the owner`);
          continue;
        }
        this.store.pendingRelays.remove(pending.assignmentId);
        const ours = pending.targetHostId === this.assignmentTargetHostId(this.host);
        if (ours) {
          this.deliverLocal(resolved.order, pending.agentId, resolved.proof);
        } else if (this.isRoot) {
          // The Root holds the proof now; re-dispatch to the child that owns the target.
          this.deliver(resolved.order, pending.agentId, resolved.proof);
        } else {
          this.log(`pending relay ${pending.assignmentId} names another Host (${pending.targetHostId})`);
        }
      } catch (error) {
        this.store.pendingRelays.remove(pending.assignmentId);
        this.log(`pending relay ${pending.assignmentId} dropped: ${(error as Error).message}`);
      }
    }
  }

  /**
   * #319 v18 §3.D: the roster/agent push handlers both Host-link roles bind (team roster upsert and
   * removal, digests and roster updates addressed to an Agent). They were five near-copies across the
   * Root's child links and a child's uplink; the only differences are whether the Root stamps its
   * child's host on the record and answers with the revision, and which Host a removal defaults to.
   */
  private bindRosterRelay(peer: Peer, relayHost: string, rootSide: boolean): void {
    peer.on(Methods.teamUpsert, (x: { team: TeamRecord }) => {
      if (!rootSide) {
        this.storeTeam(x.team, peer);
        return {};
      }
      this.storeTeam({ ...x.team, host: relayHost }, peer);
      // Round 98 (review #3): answer with the revision the Root now holds; a child counts its roster
      // as published only when that is at least the one it sent.
      return { revision: this.rosterBook.get(rosterKey({ ...x.team, host: relayHost }))?.revision };
    });
    peer.on(Methods.teamRemove, (x: { team?: unknown; host?: unknown }) => {
      if (typeof x?.team !== "string" || !x.team) throw new RpcError("bad_request", "team is required");
      if (rootSide) {
        if (typeof x.host === "string" && x.host && x.host !== relayHost) throw new RpcError("bad_identity", "a Host can remove only its own team rosters");
        this.removeTeam(x.team, relayHost, peer);
      } else {
        this.removeTeam(x.team, typeof x.host === "string" && x.host ? x.host : relayHost, peer);
      }
      return {};
    });
    peer.on(Methods.channelDigest, (x: { agentId?: string; digest: ChannelDigest }) => {
      if (x.agentId) this.notifyAgent(x.agentId, Methods.channelDigest, { digest: x.digest });
      return {};
    });
    peer.on(Methods.teamRoster, (x: { agentId?: string; update: TeamRosterUpdate }) => {
      if (x.agentId) this.notifyAgent(x.agentId, Methods.teamRoster, { update: x.update });
      return {};
    });
  }

  /** Handlers shared by both ends of a direct link. */
  private bindLink(peer: Peer): void {
    this.bindHostFacts(peer, "direct");
    this.bindOrderRelay(peer, (proof, order) => {
      if (proof.assignment.targetHostId !== this.assignmentTargetHostId(this.host) ||
          (peer.hostIdentity && (proof.ownerHostId !== peer.hostIdentity.hostId || order.from.host !== peer.meta.host))) {
        throw new RpcError("bad_assignment", "direct relay does not match the sending and receiving Hosts");
      }
    }, (order, agentId, proof) => {
      this.linkTable.join(order.threadId, peer);
      this.deliverLocal(order, agentId, proof);
    });
    this.onHostEvents(peer, (env) => {
      this.linkTable.touch(peer);
      this.applyReceived(env, { from: peer }, peer.meta.host as string | undefined);
    });
  }

  /**
   * Round 98 (#319 v14 §3.C′): the live-only events a link carries, batched into `thread/events` and
   * applied in order. #319 v16 §3.2, §4.10: stored events travel the log; on a Root↔child link this
   * frame holds heartbeats only, on a direct link the best-effort live push. Neither moves a position,
   * so an event that fails to apply here is dropped (the log brings a stored one).
   */
  private onHostEvents(peer: Peer, apply: (env: ThreadEnvelope) => void): void {
    peer.on(Methods.threadEvents, (x: { events?: ThreadEnvelope[] }) => {
      for (const env of Array.isArray(x?.events) ? x.events : []) {
        try {
          apply(env);
        } catch (err) {
          this.log(`live event ${env?.eventId ?? "?"} from ${peer.meta.host ?? "a Host"} not applied: ${(err as Error).message}`);
        }
      }
    });
  }

  /**
   * #319 v16 §4.3, §4.4: the log-shipping methods of a child↔Root link, on both ends. `log/page` is
   * answered synchronously (`handleSync`); a link not attached yet (a plaintext child still reading
   * the Root's hello) holds an early request until it is.
   */
  private bindLog(peer: Peer): void {
    peer.handleSync(Methods.logPage, (params, _peer, reply) => this.logSender.handlePage(peer, params, reply));
    peer.handleSync(Methods.logPrior, (params, _peer, reply) => this.logSender.handlePrior(peer, params, reply));
    peer.on(Methods.logAppend, (frame) => this.logReceiver.handleAppend(peer, frame));
  }

  /**
   * Root: a child link carries this Root's log to the child (`fromRoot`) and the child's log here
   * (`fromChildTls` by its hostId, `fromChildPlain` by its name; §4.1).
   */
  private attachChildLog(host: string, peer: Peer): void {
    if (this.stopped || peer.isClosed || this.children.get(host) !== peer) return;
    const hostId = peer.hostIdentity?.hostId;
    this.logSender.attach(peer, "fromRoot", [host, hostId ?? host]);
    this.logReceiver.attach(peer, hostId ?? host, hostId ? "fromChildTls" : "fromChildPlain");
  }

  /** Child: the uplink carries this Host's log to the Root and the Root's log here (`fromRoot`). */
  private attachUplinkLog(peer: Peer, rootHost: string): void {
    const rootId = peer.hostIdentity?.hostId;
    this.logSender.attach(peer, rootId ? "fromChildTls" : "fromChildPlain", [rootHost, rootId ?? rootHost]);
    this.logReceiver.attach(peer, rootId ?? rootHost, "fromRoot");
  }

  private closedHistoryScan?: ClosedHistoryScan;
  private closedHistoryPrefix?: { threadId: string; page: ClosedHistoryPage; orders?: ReturnType<typeof indexClosedHistory> };
  private closedHistoryTimer?: ReturnType<typeof setTimeout>;
  private closedHistoryRunning = false;

  private scheduleClosedHistory(peer: Peer, delay = 0): void {
    if (this.stopped || this.isRoot || this.uplink !== peer || peer.isClosed || !this.rootHostId ||
        peer.hostIdentity?.hostId !== this.rootHostId || this.closedHistoryRunning || this.closedHistoryTimer) return;
    const link = this.logReceiver.link(peer);
    const record = link?.record;
    if (link?.state !== "live" || !record?.logId) return;
    if (this.closedHistoryScan?.rootId === this.rootHostId && this.closedHistoryScan.logId === record.logId && this.closedHistoryScan.done) return;
    this.closedHistoryTimer = setTimeout(() => {
      this.closedHistoryTimer = undefined;
      if (this.stopped || this.uplink !== peer || peer.isClosed) {
        if (this.uplink) this.scheduleClosedHistory(this.uplink);
        return;
      }
      this.closedHistoryRunning = true;
      let nextDelay = 0;
      void this.repairClosedHistoryPage(peer).then((complete) => {
        if (!complete) nextDelay = RETRY_MS;
      }).catch((error) => {
        this.log(`closed Order history repair will retry: ${String((error as Error).message ?? error).slice(0, 200)}`);
        nextDelay = RETRY_MS;
      }).finally(() => {
        this.closedHistoryRunning = false;
        if (this.uplink) this.scheduleClosedHistory(this.uplink, nextDelay);
      });
    }, delay);
    this.closedHistoryTimer.unref?.();
  }

  private localClosedOrder(threadId: string, orderId: string): ClosedOrderFacts | undefined {
    if (this.store.tombstoneAt(threadId) !== undefined || this.store.repairMarked(threadId) ||
        this.tracking.get(orderId)?.state.status === "open") return;
    const meta = this.store.threads.get(threadId);
    if (!meta) return;
    const facts = closedOrderFacts(this.store.logScan.closedOrderRows(threadId, orderId), threadId, orderId);
    if (!facts || facts.close.event.type !== "order.closed" || this.store.threadHosts.isSelf(facts.creation.host) ||
        this.store.threadHosts.isSelf(facts.creation.originHost ?? facts.creation.host) ||
        (meta.orderId === orderId && (meta.status !== facts.close.event.status || meta.closedAt !== facts.close.at)) ||
        this.store.logScan.hasReplacement(threadId, orderId)) return;
    return facts;
  }

  private async repairClosedHistoryPage(peer: Peer): Promise<boolean> {
    const rootId = peer.hostIdentity?.hostId;
    const link = this.logReceiver.link(peer);
    const logId = link?.record.logId;
    if (!rootId || !link || !logId) return false;
    const current = () => !this.stopped && this.uplink === peer && !peer.isClosed && this.rootHostId === rootId &&
      this.logReceiver.link(peer) === link && link.record.logId === logId;
    if (!current()) return false;
    const saved = this.closedHistoryScan;
    const scan: ClosedHistoryScan = saved?.rootId === rootId && saved.logId === logId ? { ...saved, recent: [...saved.recent] } : {
      rootId, logId, end: this.store.logScan.historyEnd(), after: { threadId: "", seq: 0 }, done: false, unverified: 0, recent: [],
    };
    if (scan.done) return true;
    const page = scan.end ? this.store.logScan.historyCandidates(scan.after, scan.end, HISTORY_SCAN_PAGE) : [];
    const start = scan.after;
    try {
      for (const candidate of page) {
        const { threadId, orderId, seq } = candidate;
        if (!current()) return false;
        if (candidate.legacyCreation && this.localClosedOrder(threadId, orderId)) {
          let prefix = this.closedHistoryPrefix;
          if (prefix?.threadId !== threadId || !prefix.page.current()) {
            this.closedHistoryPrefix = undefined;
            const history = await this.logReceiver.readClosedHistory(peer, threadId);
            if (!current() || !history?.current()) return false;
            prefix = { threadId, page: history, orders: history.entries && indexClosedHistory(history.entries) };
            this.closedHistoryPrefix = prefix;
          }
          this.applyClosedHistory(peer, prefix, threadId, orderId, scan);
        }
        scan.after = { threadId, seq };
      }
      scan.done = page.length < HISTORY_SCAN_PAGE;
      if (scan.done) this.closedHistoryPrefix = undefined;
      return true;
    } finally {
      // Checkpoint the completed prefix even if a later Thread's request needs retrying.
      if (!this.stopped && (scan.done || scan.after !== start)) {
        this.store.setKv(CLOSED_HISTORY_SCAN, scan);
        this.closedHistoryScan = scan;
      }
    }
  }

  private applyClosedHistory(peer: Peer, prefix: NonNullable<Daemon["closedHistoryPrefix"]>, threadId: string, orderId: string, scan: ClosedHistoryScan): void {
    const { page, orders } = prefix;
    const current = () => !this.stopped && this.uplink === peer && peer.hostIdentity?.hostId === this.rootHostId && page.current();
    if (!current()) return;
    const facts = this.localClosedOrder(threadId, orderId);
    if (!facts) return;
    const entries = orders?.get(orderId) ?? [];
    const result = orders ? historicalRoute(entries, facts) : { problem: page.problem };
    let problem = result.problem;
    if (result.route) {
      this.store.ensureLogOpen();
      const appended = this.store.group(() => {
        if (!current()) return false;
        const held = this.localClosedOrder(threadId, orderId);
        if (!held) return false;
        const { route } = historicalRoute(entries, held);
        if (!route || this.store.threadHosts.isSelf(route.originHost ?? route.host) || this.store.logScan.holds(route.eventId)) return false;
        const meta = this.store.threads.get(threadId)!;
        if (this.appendEvent(meta.file, route) === undefined) return false;
        this.receivedRefusals.resolve(route.eventId);
        return true;
      });
      if (appended) return;
      problem = "local event ID or closed Order changed during repair";
    }
    if (!problem || !current() || !this.localClosedOrder(threadId, orderId)) return;
    const witness = result.refused;
    if (witness && !this.store.logScan.holds(witness.eventId) &&
        this.receivedRefusals.note(witness, CLOSED_HISTORY, problem, peer.meta.host as string | undefined, "fromRoot")) return;
    scan.unverified++;
    pushBounded(scan.recent, { threadId, orderId, closeEventId: facts.close.eventId, reason: problem }, 5);
    this.log(`closed history for Thread ${threadId}, Order ${orderId}: ${problem}`);
  }

  private detachLog(peer: Peer): void {
    this.logSender?.detach(peer);
    this.logReceiver?.detach(peer);
  }

  private learnPeers(list: { host: string; url: string; online?: boolean }[]): void {
    // v4-20: keep the Root's online view, so a child can tell an offline owner from a Customer-only
    // Host (no Agents) that is online. A Host going offline in the list is the moment it was last seen.
    for (const d of list) {
      if (d.host === this.host || typeof d.online !== "boolean") continue;
      const was = this.rootDaemonsOnline.get(d.host);
      this.rootDaemonsOnline.set(d.host, d.online);
      if (d.online || was) this.noteHostSeen(d.host, was === true && !d.online);
    }
    this.linkTable.learnUrls(list, this.host);
    // Round 102: a learned direct link may be the route a parked target on another Host waits for.
    if (this.awaitingRoute.size && this.remoteRoutesFresh) this.scheduleWake(undefined);
  }

  /** Project a durable receipt; only the existing log sender can deliver a child's report. */
  private saveResultReport(report: ThreadEnvelope, reported: boolean): ReportReceipt {
    if (reported && this.recordEvent(report).kind !== "stored") {
      throw new RpcError("report_not_saved", "the report was not saved on this machine");
    }
    const { threadId, orderId, eventId, host, eventHostId, originHost } = report;
    // A temporary TLS identity doesn't stamp the network Host ID. The TLS sender only ships its
    // current origin; an already-recorded report from a retired local origin stays local as well.
    const eligible = this.config.security.mode === "plaintext" ||
      (host === this.host && eventHostId === this.hostId && (originHost ?? eventHostId) === this.hostId);
    return { threadId, orderId, eventId, reported, sync: this.expectsRoot() && eligible ? "pending" : "local" };
  }

  private deliverLocal(order: Order, agentId: string, assignment: OrderAssignmentDelivery): void {
    if (order.clarificationRecipient && (agentId !== order.clarificationRecipient.id || this.host !== order.clarificationRecipient.host || !this.store.getKv<string>(`agent-proof:${agentId}`))) {
      return this.relayFailure(order, agentId, "clarification requester unavailable", assignment);
    }
    const peer = this.agents.get(agentId);
    if (!peer) {
      // The issuing Host retries a pending answer to this exact identity until its deadline.
      if (order.clarificationRecipient) return;
      return this.relayFailure(order, agentId, "agent not connected", assignment);
    }
    // Round 102 (spec R5): a hand-off repeated after the owner restarted (its copy of our `order.delivered`
    // had not arrived yet) must not start the work twice. A durable client dedupes by assignment itself;
    // a clarification answer is re-sent on purpose (the client re-acks it).
    if (!order.clarificationRecipient && this.local.get(agentId)?.durableAssignments !== true) {
      const file = this.metaOf(order.threadId)?.file;
      if (file && this.facts.deliveryEvidence(file, { orderId: order.orderId, threadId: order.threadId, agentId, assignmentId: assignment.assignment.assignmentId })) return;
    }
    this.noteOrder(agentId, order, "held");
    const foreign = (order.attachments ?? []).some((a) => a.host && a.host !== this.host);
    if (!foreign) return this.notifyLocal(order, agentId, peer, assignment);
    // The origin may be another Host: fetch the blobs before the Barista starts.
    const t = this.tracking.get(order.orderId);
    if (t) this.clearTimer(t, agentId);
    void this.pullAndDeliver(order, agentId, peer, assignment);
  }

  private async pullAndDeliver(order: Order, agentId: string, peer: Peer, assignment: OrderAssignmentDelivery): Promise<void> {
    try {
      await this.artifacts.pullAll(order);
    } catch (err) {
      this.log(`attachment pull failed for ${order.orderId}: ${(err as Error).message}`);
      this.relayFailure(order, agentId, `attachment_unavailable: ${(err as Error).message}`, assignment);
      return;
    }
    // The pull is async: the peer may have disconnected or the Order closed meanwhile. Recording
    // `order.delivered` for a peer that never received it would grant a later connection its authority.
    if (!this.canDeliverLocal(order, agentId, peer, assignment.assignment.deadlineAt)) {
      // Round 102 (spec R6b): the hand-off never reached the Agent. On the owner Host the target waits
      // for its route again instead of sitting "sent" with no lease until the deadline.
      const t = this.tracking.get(order.orderId);
      if (t && t.order.from.host === this.host && t.state.status === "open" && t.state.targets.get(agentId) === "pending") {
        this.orderInput(t, { kind: "command", command: "unsent", agentId });
        this.park(t, agentId);
        // The Agent may already be back on a new connection; its registration's wake came too early.
        this.scheduleWake(agentId);
      }
      return;
    }
    try {
      this.notifyLocal(order, agentId, peer, assignment);
      const tracking = this.tracking.get(order.orderId);
      if (tracking && order.kind === "order") this.orderInput(tracking, { kind: "command", command: "dispatch-verified", agentId });
    } catch (err) {
      this.log(`could not deliver ${order.orderId} after downloading attachments: ${(err as Error).message}`);
    }
  }

  private canDeliverLocal(order: Order, agentId: string, peer: Peer, deadlineAt?: number): boolean {
    if (peer.isClosed || this.agents.get(agentId) !== peer) return false;
    const hardDeadline = deadlineAt ?? (order.deadlineMs === undefined ? undefined : order.createdAt + order.deadlineMs);
    if (hardDeadline !== undefined && Date.now() >= hardDeadline) return false;
    const tracking = this.tracking.get(order.orderId);
    return tracking ? tracking.state.status === "open" : !this.closingEvent(order.threadId, order.orderId);
  }

  private notifyLocal(order: Order, agentId: string, peer: Peer, assignment: OrderAssignmentDelivery): void {
    if (!this.canDeliverLocal(order, agentId, peer, assignment.assignment.deadlineAt)) return;
    const durable = this.local.get(agentId)?.durableAssignments === true;
    if (this.tlsContext?.network || durable) {
      const reference = assignment.assignment;
      const existing = this.store.getRecipientAssignment(reference.assignmentId);
      this.store.putRecipientAssignment({
        ...reference,
        orderId: order.orderId,
        threadId: order.threadId,
        body: order.body,
        history: order.history,
        receivedAt: existing?.receivedAt ?? Date.now(),
      });
    }
    peer.notify(Methods.orderDeliver, { order, assignmentId: assignment.assignment.assignmentId, attachmentPaths: this.artifacts.pathsFor(order) });
    this.deliveredParentBodies.set(`${order.orderId}:${agentId}`, summarize(assignment.creation.event.order.body, 639));
    if (this.deliveredParentBodies.size > 2048) this.deliveredParentBodies.delete(this.deliveredParentBodies.keys().next().value!);
    if (!durable) this.recordAgentDelivery(order, agentId, assignment.assignment.assignmentId);
  }

  private recordAgentDelivery(order: Order, agentId: string, assignmentId: string): void {
    this.emitEvent(order, { type: "order.delivered", agentId, assignmentId, ...(this.store.getKv<string>(`agent-proof:${agentId}`) ? { protectedIdentity: true } : {}) });
  }

  private relayFailure(order: Order, agentId: string, reason: string, proof?: OrderAssignmentDelivery): void {
    if (!this.tlsContext?.network || order.from.host === this.host) {
      this.emitEvent(order, { type: "order.failed", agentId, reason });
    } else if (proof?.assignment.targetHostId === this.hostId && proof.assignment.targetAgentId === agentId) {
      // Existing relay peers already process order.failed. The assignment binds
      // this recipient transition to its exact target on upgraded peers.
      this.emitEvent(order, { type: "order.failed", agentId, assignmentId: proof.assignment.assignmentId, reason });
    } else {
      this.log(`relay failed for ${order.orderId}: ${reason}`);
    }
  }

  /**
   * Phase 3 (#319): the one live entry point. The reducer owns every transition; the shell only
   * executes its effects and reconciles the deadline/grace timers.
   */
  private orderInput(t: Tracking, input: OrderInput): void {
    this.orders.input(t, input);
  }

  private orderContext(): OrderContext {
    return this.orders.context();
  }

  /** The assignment id for one target of the Order currently being reduced. */
  private trackingOfAssignment(agentId: string): string | undefined {
    // reduceOrder runs synchronously inside orderInput with the state it mutates; the caller sets
    // `activeTracking` for the duration of the call.
    return this.activeTracking?.assignments.get(agentId)?.assignment.assignmentId;
  }

  private runOrderEffects(t: Tracking, effects: readonly OrderEffect[]): void {
    this.orders.runEffects(t, effects);
  }

  /** The single terminal exit: state is already terminal, this does the I/O and the cleanup once. */
  private closeOrder(t: Tracking, status: "done" | "failed" | "cancelled"): void {
    if (t.closeMinted) return;
    t.closeMinted = true;
    this.finishTracking(t, status);
    this.recordClose(t, status);
  }

  /** The state is terminal and nobody closes this Order again, so a close that cannot be written is retried here. */
  private recordClose(t: Tracking, status: "done" | "failed" | "cancelled", retryMs = 1_000): void {
    // v4-22 rev.3: a front door that delegated closes its Order while the work runs; say so on the
    // close itself, so the asker is not invited to chase a result that will come as a report.
    const linkedOpen = status === "done"
      ? this.views.localTaskChildren(t.order.threadId, t.order.orderId, 1_000).filter((c) => !c.clarification &&
        isOpenStatus(c.status)).length
      : 0;
    try {
      this.emitEvent(t.order, { type: "order.closed", status, ...(linkedOpen > 0 ? { linkedOpen } : {}) });
    } catch (error) {
      if (this.closingEvent(t.order.threadId, t.order.orderId)) throw error; // it was written; something after it failed
      this.log(`cannot record the close of ${t.order.orderId}, trying again: ${(error as Error).message}`);
      setTimeout(() => { if (!this.stopped) this.recordClose(t, status, Math.min(retryMs * 2, 60_000)); }, retryMs).unref?.();
      return;
    }
    this.noteChildClosed(t, status);
  }

  // The timers themselves live in `orders/shell.ts` (Round 89, #319 v6 P1.5). These thin wrappers
  // exist because the daemon's order paths and `stop()`/`recover()` call them; there is one owner.

  private armDeadline(t: Tracking): void {
    this.orders.armDeadline(t);
  }

  private armAck(t: Tracking, agentId: string): void {
    this.orders.armAck(t, agentId);
  }

  private clearTimer(t: Tracking, agentId: string): void {
    this.orders.clearTimer(t, agentId);
  }

  private armFromState(t: Tracking): void {
    this.orders.armFromState(t);
  }

  /** A clarification answer whose ack lease ran out: hand it off again now, or when its route appears. */
  private retryClarificationAck(t: Tracking, agentId: string): void {
    this.park(t, agentId);
    this.wakeEntry(t, agentId);
  }

  // -------------------------------------------------------------------------
  // Round 102 (#319): targets waiting for a route (docs/superpowers/specs/2026-12-09-cafe-recovery-delivery-design.md)
  // -------------------------------------------------------------------------

  /** Pending targets never handed off, by Agent ID. Woken by the registry and by fresh remote routes; no timers. */
  private awaitingRoute = new Map<string, Set<Tracking>>();
  /**
   * Whether remote records can be trusted as routes. A Root's are always live (it has no cache); a
   * child's become trustworthy with the Root's snapshot, or once it knows there is no Root to wait for.
   */
  private remoteRoutesFresh = false;
  private wakeScheduled = new Set<string>();

  private park(t: Tracking, agentId: string): void {
    if (t.order.from.host !== this.host) return;
    let set = this.awaitingRoute.get(agentId);
    if (!set) this.awaitingRoute.set(agentId, (set = new Set()));
    set.add(t);
  }

  private unpark(t: Tracking): void {
    for (const agentId of t.state.targets.keys()) {
      const set = this.awaitingRoute.get(agentId);
      if (set?.delete(t) && set.size === 0) this.awaitingRoute.delete(agentId);
    }
  }

  /** The route a parked target needs: a reachable record, and for another Host, a registry view that is not a stale cache. */
  private routeReady(agentId: string): boolean {
    const rec = this.registry.get(agentId);
    if (!rec || rec.status === "offline") return false;
    if (rec.host !== this.host && !this.remoteRoutesFresh) return false;
    return this.hasOrderRecipientRoute(agentId, rec.host);
  }

  /**
   * After the current call stack: a wake caused by a registration must not reach the Agent before the
   * registration's own answer (a fresh durable client only queues an Order once it knows its record).
   */
  private scheduleWake(agentId: string | undefined): void {
    const key = agentId ?? "*";
    if (this.wakeScheduled.has(key)) return;
    this.wakeScheduled.add(key);
    setImmediate(() => {
      this.wakeScheduled.delete(key);
      if (this.stopped || this.recoveringOrders) return;
      if (agentId === undefined) for (const id of [...this.awaitingRoute.keys()]) this.wake(id);
      else this.wake(agentId);
    });
  }

  private wake(agentId: string): void {
    const set = this.awaitingRoute.get(agentId);
    if (!set) return;
    for (const t of [...set]) this.wakeEntry(t, agentId);
  }

  /** Hand one parked target off if it is still waiting and its route is there; drop it if it no longer waits. */
  private wakeEntry(t: Tracking, agentId: string): void {
    const set = this.awaitingRoute.get(agentId);
    const waiting = !this.stopped && this.tracking.get(t.order.orderId) === t && t.state.status === "open" &&
      t.state.targets.get(agentId) === "pending" && !t.state.sent.has(agentId);
    if (!waiting) {
      if (set?.delete(t) && set.size === 0) this.awaitingRoute.delete(agentId);
      return;
    }
    if (!this.routeReady(agentId)) return;
    if (set?.delete(t) && set.size === 0) this.awaitingRoute.delete(agentId);
    let failed = false;
    try {
      this.dispatch(t, agentId);
    } catch (err) {
      failed = true;
      this.log(`delivery of ${t.order.orderId} to ${agentId} failed: ${(err as Error).message}`);
    }
    // A hand-off that neither reached a route nor settled the target (a throw, or a commit that returned
    // early) waits again. A throw also gets one retry after a lease, since no event may come to wake it.
    if (this.tracking.get(t.order.orderId) === t && t.state.status === "open" && t.state.targets.get(agentId) === "pending" && !t.state.sent.has(agentId)) {
      this.park(t, agentId);
      if (failed) setTimeout(() => this.scheduleWake(agentId), this.timing.ackTimeoutMs).unref?.();
    }
  }

  /** The remote half of the registry became trustworthy: wake every parked target. */
  private markRemoteRoutesFresh(): void {
    if (this.remoteRoutesFresh) return;
    this.remoteRoutesFresh = true;
    if (this.awaitingRoute.size) this.scheduleWake(undefined);
  }

  private finishTracking(t: Tracking, status: "done" | "failed" | "cancelled"): void {
    t.state.status = status;
    this.orders.clearAll(t);
    this.unpark(t);
    setTimeout(() => {
      // A failed clarification answer can be retried under the same Order ID.
      if (this.tracking.get(t.order.orderId) === t) this.tracking.delete(t.order.orderId);
    }, 60_000).unref?.();
  }

  /**
   * #194: when a linked child Thread closes and this Host also holds its parent Thread, append one
   * `subthread.closed` to the parent so the person's Thread shows the child's conclusion. It is a
   * system event, never a reply or a report, and it is only written where the parent is owned — a
   * child on another Host is covered by the projection, not by writing to a Thread we do not own.
   */
  private noteChildClosed(t: Tracking, status: "done" | "failed" | "cancelled"): void {
    const { parentThreadId, parentOrderId } = t.order;
    if (!parentThreadId || !parentOrderId) return;
    // A clarification closes itself `done` the moment it is asked (it becomes a turn once the
    // person answers). That is not a finished child; the answer turn carries the real outcome.
    if (t.order.needsHuman) return;
    const own = this.metas.get(t.order.threadId);
    // A person who continued the child reads its answer there; the parent's report is not about it.
    if (own && askedInChild(own)) return;
    const parent = this.metaOf(parentThreadId);
    if (!parent || parent.from.host !== this.host) return;
    const parentOrder = this.findParentOrder(parentOrderId, parentThreadId);
    if (parentOrder?.orderId !== parentOrderId || parentOrder.threadId !== parentThreadId || parentOrder.from.host !== this.host) return;
    // Deduplicate: a replay or a recovery must not append the event twice.
    if (this.facts.childClosed(parent.file, t.order.threadId, t.order.orderId)) return;
    // #274: the meta copy is already clipped to 600, so "was it truncated" can only be told from the
    // journal's whole reply (the same source as #123's full answers).
    const lastReply = own ? this.fullLatestReply(own)?.reply : undefined;
    this.recordEvent({
      eventId: ulid(), threadId: parentThreadId, orderId: parentOrderId, host: this.host, at: Date.now(),
      ...(this.tlsContext?.network ? { eventHostId: this.hostId } : {}),
      event: {
        type: "subthread.closed",
        childThreadId: t.order.threadId,
        ...(t.order.orderId ? { childOrderId: t.order.orderId } : {}),
        status,
        summary: summarize(own?.summary ?? t.order.body),
        ...(lastReply ? { lastReply: { agentId: lastReply.agentId, ...(lastReply.address ? { address: lastReply.address } : {}), text: lastReply.text.slice(0, SUBTHREAD_REPLY_CHARS), ...(lastReply.text.length > SUBTHREAD_REPLY_CHARS ? { truncated: true as const, length: lastReply.text.length } : {}) } } : {}),
      },
    });
  }

  async cancel(threadId: string, orderId: string, auth: { peer?: Peer; ownerKey?: string; connectorKey?: string; operatorKey?: string; loopback?: boolean }): Promise<CancelResult> {
    if (typeof threadId !== "string" || !threadId || typeof orderId !== "string" || !orderId) {
      throw new RpcError("bad_request", "threadId and orderId are required to cancel an Order");
    }
    const current = this.metaOf(threadId);
    const advise = (scope: Parameters<typeof observeCancelLinkedWork>[2]) => {
      // This is only legacy CLI/operator advice. Neither an anonymous old connection nor the
      // credential of a different turn on this Thread can disclose the old root's descendants.
      if (auth.peer || auth.connectorKey !== undefined) return;
      const operator = auth.operatorKey !== undefined && auth.loopback && this.verifyOperatorCredential(auth.operatorKey);
      if (!operator && (auth.operatorKey !== undefined || !OwnershipKey.safeParse(auth.ownerKey).success)) return;
      try {
        return observeCancelLinkedWork(this.store, threadId, scope, (root) =>
          root.from.host === this.host && (!!operator || this.controls(root, auth.ownerKey)));
      } catch {
        this.log("could not observe linked work for cancellation advice");
      }
    };
    const stale = () => {
      const message = "that Order is no longer open on this Host";
      const linkedWork = current && advise({ orderId });
      return linkedWork ? new StaleOrderWithLinkedWork(message, linkedWork) : new RpcError("stale_order", message);
    };
    if (current?.orderId !== orderId) throw stale();
    const tracked = this.tracking.get(orderId);
    const t = tracked?.order.threadId === threadId && tracked.order.orderId === orderId && tracked.state.status === "open" ? tracked : undefined;
    if (!t || t.order.from.host !== this.host) {
      // #154: locate a copy by the current Order owner, not the Thread's original sender.
      // Clarification questions and their answers can have different owners on the same Thread.
      if (isOpenStatus(current.status)) {
        let owner = t?.order.from.host ?? current.orderHost;
        if (!owner) {
          const retained = this.store.legacyOrderOwner(threadId, orderId);
          if (retained !== null) owner = retained ?? (current.turns === 1 ? current.from.host : undefined);
        }
        if (owner && owner !== this.host) {
          const answer = current.clarification && current.clarification.orderId !== orderId;
          const action = `cafe cancel ${threadId} --order ${orderId}${answer ? " --operator" : ""}`;
          throw new RpcError("owned_elsewhere", `this copy shows an open Order owned by Host ${owner}; cancel it there (\`${action}\` on ${owner}). If ${owner} is gone for good, this copy stays open until that Host reports back.`);
        }
      }
      throw stale();
    }
    const peer = auth.peer;
    const agentId = peer?.meta.agentId as string | undefined;
    const registeredCreator = agentId && this.agents.get(agentId) === peer && t.order.from.id === agentId;
    let actor: ThreadEnvelope["actor"];
    let actorCredential: { kind: "human" | "operator"; credentialDigest: string } | undefined;
    let cancelledBy: string | undefined;
    if (registeredCreator) {
      actor = { kind: "agent", principalId: agentId };
    } else if (peer && t.customerPeer === peer) {
      // Anonymous protocol customers can cancel only from their original connection.
    } else if (auth.operatorKey !== undefined) {
      if (!auth.loopback || !this.verifyOperatorCredential(auth.operatorKey)) throw new RpcError("unauthorized", "cancellation requires the local operator credential on the Order's Host");
      actorCredential = { kind: "operator", credentialDigest: this.operatorKeyDigest };
    } else if (auth.connectorKey !== undefined) {
      const principal = this.resolveCallerPrincipal(undefined, undefined, { kind: "connector", credential: auth.connectorKey });
      if (!principal || this.store.getKv<string>(`connector-owner:${t.order.orderId}`) !== principal.principalId) {
        throw new RpcError("not_order_owner", "the installed connector does not own this Order");
      }
      actor = { kind: "connector", principalId: principal.principalId };
    } else if (!auth.peer && this.controls(t.order, auth.ownerKey)) {
      actorCredential = { kind: "human", credentialDigest: ownershipDigest(auth.ownerKey!) };
      if (!this.ownsCancellation(t.order, auth.ownerKey)) cancelledBy = this.personLabel;
    } else {
      throw new RpcError("not_order_owner", "only the requester, the person at this Home (the CLI or a browser linked with `cafe web`) or a local operator can cancel this Order");
    }
    if (t.order.clarificationRecipient && this.facts.close(current.file, orderId)) {
      // The legacy retry reuses its failed Order ID. The old close would block the new terminal
      // event, so transitioning the live tracker here would give an unverified success receipt.
      throw new RpcError("cancellation_unverified", "this retried clarification answer has an earlier closure; its cancellation could not be recorded, and the answer may still run");
    }
    if (actorCredential) actor = { kind: actorCredential.kind, principalId: this.store.principals.put({ ...actorCredential, principalId: ulid() }) };
    // Capture the same local connection so a reconnect's initial idle status cannot confirm recovery.
    const observed = new Map<string, Peer>();
    const waiting = [...t.state.targets.keys()].flatMap((id): CancelWaiting[] => {
      const local = this.local.get(id);
      const rec = local ?? this.registry.get(id);
      const prompt = rec?.waitingFor;
      if (!rec || rec.status === "offline" || !prompt) return [];
      const abortable = isAbortableOrderPrompt(prompt, t.order.threadId, t.order.orderId);
      const session = this.agents.get(id);
      if (abortable && local?.status === "busy" && session && !session.isClosed) observed.set(id, session);
      return [{ address: rec.address, since: prompt.since, ...(prompt.title ? { title: prompt.title } : {}),
        ...(abortable ? { omitTerminalActionHint: true } : {}) }];
    });
    this.emitEvent(t.order, { type: "order.cancelled", by: cancelledBy ?? (actor?.kind === "operator" ? "operator" : t.order.from.address) }, { actor });
    this.orderInput(t, { kind: "command", command: "cancel" });
    const cascade = this.cascadeCancel(t.order.threadId, t.order.orderId, actor);
    const recovered = observed.size ? await this.observeCancelRecovery(observed) : [];
    const linkedWork = t.order.turn > 1 ? advise({ beforeTurn: t.order.turn }) : undefined;
    return {
      ...(linkedWork ? { linkedWork } : {}),
      ...(waiting.length ? { waiting } : {}),
      ...(recovered.length ? { recovered } : {}),
      ...(cascade.cascaded.length ? { cascaded: cascade.cascaded } : {}),
      ...(cascade.notInThisDaemon.length ? { notInThisDaemon: cascade.notInThisDaemon } : {}),
      ...(cascade.partial ? { partial: true } : {}),
    };
  }

  /**
   * #410: the root Order a stop of `orderId` acts on — one resolution for `stopTask` and the Web's
   * `viewer.stop` (spec 2026-12-19 one person §4.3). `root` is absent when the task began on another
   * Host (`rootRef` names it); `named` is absent when the Order is unknown here.
   */
  private stopRoot(threadId: string, orderId: string): { named: Order; rootRef: TaskRef; root?: Order } | undefined {
    const named = this.findParentOrder(orderId, threadId);
    if (!named || named.threadId !== threadId) return undefined;
    const rootRef = named.task ?? { threadId: named.threadId, orderId: named.orderId, host: named.from.host };
    const root = rootRef.orderId === named.orderId ? named : this.findParentOrder(rootRef.orderId, rootRef.threadId);
    return root && root.from.host === this.host && rootRef.host === this.host ? { named, rootRef, root } : { named, rootRef };
  }

  /**
   * Spec 2026-12-19 one person §4.3: what this owner credential may do on a conversation, by the
   * predicates `cancel` and `stopTask` authorize with, so the Web never offers a refused action.
   */
  viewerOf(meta: ThreadMeta, ownerKey: string): ViewerFacts {
    const current = meta.orderId ? this.findParentOrder(meta.orderId, meta.threadId) : undefined;
    const cancel = !!current && current.from.host === this.host && this.controls(current, ownerKey);
    const replace = !!current && current.from.host === this.host && this.ownsCancellation(current, ownerKey);
    const resolved = meta.orderId ? this.stopRoot(meta.threadId, meta.orderId) : undefined;
    // The task began on another Host: say where it can be stopped.
    if (resolved && !resolved.root) return { cancel, replace, stop: false, stopHost: resolved.rootRef.host };
    return { cancel, replace, stop: !!resolved?.root && this.controls(resolved.root, ownerKey) };
  }

  /** Spec 2026-12-19 one person §4.2: live pair codes, by digest; in memory (a restart means `cafe web` again). */
  private readonly pairCodes = new Map<string, { person: string; expiresAt: number }>();

  /**
   * §4.2: a one-use code that links a browser to the person holding `ownerKey`. The route requires
   * the local operator credential too, so only the person at this Home mints one.
   */
  mintPairCode(ownerKey: string | undefined, now = Date.now()): { code: string; expiresAt: number } {
    const person = this.ownerPerson(ownerKey);
    if (!person) throw new RpcError("caller_identity_required", "send the CLI owner credential to link a browser");
    // §4.6 (review I1): one person per Home by construction — only this Home's CLI key links devices.
    if (!this.isHomePerson(person)) throw new RpcError("not_owner", "link browsers with this Home's CLI owner key (run `cafe web` here)");
    for (const [digest, entry] of this.pairCodes) if (entry.expiresAt <= now) this.pairCodes.delete(digest);
    while (this.pairCodes.size >= PAIR_CODES_MAX) this.pairCodes.delete(this.pairCodes.keys().next().value!);
    const code = base32(randomBytes(16));
    const expiresAt = now + PAIR_CODE_TTL_MS;
    this.pairCodes.set(ownershipDigest(code), { person, expiresAt });
    return { code, expiresAt };
  }

  /** §4.2: link the browser holding `ownerKey` to the person who minted `code` (one use). */
  redeemPairCode(code: string, ownerKey: string | undefined, now = Date.now()): { linked: true } {
    const key = OwnershipKey.safeParse(ownerKey);
    if (!key.success) throw new RpcError("caller_identity_required", "send this browser's owner credential to link it");
    const digest = ownershipDigest(code.trim().toUpperCase());
    const entry = this.pairCodes.get(digest);
    if (!entry || entry.expiresAt <= now) {
      if (entry) this.pairCodes.delete(digest);
      throw new RpcError("pair_code_invalid", "this link has expired or was already used; run `cafe web` again");
    }
    const device = ownershipDigest(key.data);
    // §4.6 (review I1): a link to someone who is no longer the person here (another key, or a CLI key
    // since replaced) is stale; the Home's own code, confirmed by a click, replaces it.
    const current = this.store.ownerLinks.linked(device) ? this.store.ownerLinks.person(device) : undefined;
    if (current && current !== entry.person && !this.isHomePerson(current) && this.isHomePerson(entry.person)) this.store.ownerLinks.unlink(device);
    const outcome = this.store.ownerLinks.link(device, entry.person, now);
    if (outcome === "conflict") {
      throw new RpcError("conflict", "this browser is already linked to someone else here, or others are linked to it; unlink it in Settings first");
    }
    this.pairCodes.delete(digest);
    this.log(`linked a browser to this Home's person (${outcome})`);
    return { linked: true };
  }

  /** §4.2: unlink the browser holding `ownerKey`. */
  unlinkDevice(ownerKey: string | undefined): { linked: false } {
    const key = OwnershipKey.safeParse(ownerKey);
    if (!key.success) throw new RpcError("caller_identity_required", "send this browser's owner credential to unlink it");
    if (this.store.ownerLinks.unlink(ownershipDigest(key.data))) this.log("unlinked a browser from this Home's person");
    return { linked: false };
  }

  /** §4.2: unlink every device of the person holding `ownerKey` (a lost phone). */
  unlinkAllDevices(ownerKey: string | undefined): { removed: number } {
    const person = this.ownerPerson(ownerKey);
    if (!person) throw new RpcError("caller_identity_required", "send the CLI owner credential");
    const removed = this.store.ownerLinks.unlinkAll(person);
    // A link still sitting in a chat or on the lost device must not work after this either.
    for (const [digest, entry] of this.pairCodes) if (entry.person === person) this.pairCodes.delete(digest);
    if (removed) this.log(`unlinked ${removed} device(s) from this Home's person`);
    return { removed };
  }

  /**
   * §4.2: whether the browser holding `ownerKey` is linked to the person at this Home (§4.6). A link
   * to some other key (or to a CLI key since replaced) reads as not linked, so the Web offers linking.
   */
  ownerStatus(ownerKey: string | undefined): { linked: boolean } {
    const key = OwnershipKey.safeParse(ownerKey);
    if (!key.success) throw new RpcError("caller_identity_required", "send this browser's owner credential");
    const digest = ownershipDigest(key.data);
    return { linked: this.store.ownerLinks.linked(digest) && this.isHomePerson(this.store.ownerLinks.person(digest)) };
  }

  /** §4.3: the children on this page whose question this owner credential can answer now. */
  answerableChildren(children: ThreadMeta[], ownerKey: string): string[] {
    const person = this.ownerPerson(ownerKey);
    if (!person) return [];
    return children.filter((child) => child.clarification && this.answerableQuestion(child, person)).map((child) => child.threadId);
  }

  /**
   * #410: stop a whole task. The stop row (and, the first time, the writer floor) commits before any
   * effect; effects are re-run from the row after a restart. Accepted from the root's requester
   * credential, the registered Agent that created the root, its Connector, or the local operator.
   * Idempotent: a repeated stop returns the recorded one.
   */
  async stopTask(threadId: string, orderId: string, auth: { peer?: Peer; ownerKey?: string; connectorKey?: string; operatorKey?: string; loopback?: boolean }): Promise<TaskStopView> {
    if (typeof threadId !== "string" || !threadId || typeof orderId !== "string" || !orderId) {
      throw new RpcError("bad_request", "threadId and orderId are required to stop a task");
    }
    const resolved = this.stopRoot(threadId, orderId);
    if (!resolved) throw new RpcError("not_found", "no such Order on this Host");
    const { rootRef, root } = resolved;
    if (!root) throw new RpcError("owned_elsewhere", `this task was started on Host ${rootRef.host}; stop it there`);
    const peer = auth.peer;
    const agentId = peer?.meta.agentId as string | undefined;
    let requestedBy: string;
    let actor: NonNullable<ThreadEnvelope["actor"]>;
    if (agentId && this.agents.get(agentId) === peer && root.from.id === agentId) {
      requestedBy = agentId;
      actor = { kind: "agent", principalId: agentId };
    } else if (auth.operatorKey !== undefined) {
      if (!auth.loopback || !this.verifyOperatorCredential(auth.operatorKey)) throw new RpcError("unauthorized", "stopping a task requires the local operator credential on its Host");
      requestedBy = "operator";
      actor = { kind: "operator", principalId: this.store.principals.put({ kind: "operator", credentialDigest: this.operatorKeyDigest, principalId: ulid() }) };
    } else if (auth.connectorKey !== undefined) {
      const principal = this.resolveCallerPrincipal(undefined, undefined, { kind: "connector", credential: auth.connectorKey });
      if (!principal || this.store.getKv<string>(`connector-owner:${root.orderId}`) !== principal.principalId) {
        throw new RpcError("not_order_owner", "the installed connector does not own this task");
      }
      requestedBy = `connector:${principal.principalId}`;
      actor = { kind: "connector", principalId: principal.principalId };
    } else if (!peer && this.controls(root, auth.ownerKey)) {
      requestedBy = this.ownsCancellation(root, auth.ownerKey) ? root.from.id : "person";
      actor = { kind: "human", principalId: this.store.principals.put({ kind: "human", credentialDigest: ownershipDigest(auth.ownerKey!), principalId: ulid() }) };
    } else {
      throw new RpcError("not_order_owner", "only the requester, the person at this Home (the CLI or a browser linked with `cafe web`) or a local operator can stop this task");
    }
    const key = taskKey(rootRef);
    const record = this.store.recordTaskStop(key, {
      // #410: a stop is identified by its task (one per task, the first wins), so a repeated stop
      // reads back the first one. The operation ID is chosen here, never by the caller, and only
      // travels with `task/stop-forward` because protocol-7 Homes require the field.
      threadId: root.threadId, orderId: root.orderId, requestedAt: Date.now(), requestedBy, operationId: ulid(),
    });
    this.taskStops.set(key, record);
    if (!record.applied) {
      this.applyTaskStop(record, actor);
      this.store.markTaskStopApplied(key);
    }
    this.taskControl.prime(record);
    this.forwardStop(this.taskStops.get(key) ?? record);
    return this.taskStopView(record);
  }

  /**
   * #410: cancel every open Order of a stopped task this Home owns, and its linked children (the
   * cascade also reaches legacy children without a task). Safe to repeat: only open Orders change.
   */
  private applyTaskStop(record: TaskStopRecord, actor: ThreadEnvelope["actor"]): void {
    const key = recordKey(record, this.host);
    // Workers are told who stopped the task: the person (or Agent) who started it.
    // §4.6: or the person at this Home, when they stopped someone else's task.
    const by = record.requestedBy === "person" ? this.personLabel : this.findParentOrder(record.orderId, record.threadId)?.from.address ?? "the task's requester";
    for (const t of [...this.tracking.values()]) {
      if (t.state.status !== "open" || t.order.from.host !== this.host) continue;
      if (orderStopKey(t.order, this.host) !== key) continue;
      this.emitEvent(t.order, { type: "order.cancelled", by, reason: "task_stopped" }, { actor });
      this.orderInput(t, { kind: "command", command: "cancel" });
      this.cascadeCancel(t.order.threadId, t.order.orderId, actor);
    }
    this.cascadeCancel(record.threadId, record.orderId, actor);
    for (const { peer, grantIds } of this.taskControl.holders(key)) {
      peer.notify(Methods.taskStopped, { threadId: record.threadId, orderId: record.orderId, grantIds });
    }
  }

  /**
   * #410: the stop of the task this Order belongs to, if any. Views pass the Thread's projected task
   * (no lookup per row); `resolve` reads the Order for an exact request.
   */
  taskStopOf(threadId: string, orderId: string, task?: TaskRef, resolve = false): TaskStopView | undefined {
    if (!this.taskStops.size) return undefined;
    const order = !task && resolve ? this.findParentOrder(orderId, threadId) : undefined;
    const key = task ? stopKey(task, task.host, this.host) : order ? orderStopKey(order, this.host) : taskKey({ threadId, orderId });
    const record = this.taskStops.get(key);
    return record ? this.taskStopView(record) : undefined;
  }

  /** Every open Thread row, in keyset pages (stop priming only). */
  private *openThreads(): Generator<ThreadMeta> {
    let cursor: { createdAt: number; threadId: string } | undefined;
    for (;;) {
      const page = this.store.threads.openPage(1000, cursor);
      yield* page;
      if (page.length < 1000) return;
      cursor = page.at(-1);
    }
  }

  private taskStopView(record: TaskStopRecord): TaskStopView {
    return this.taskControl.view(record);
  }

  // -------------------------------------------------------------------------
  // Cross-Home stop and withdrawal (#410 remainder, #401 remote; spec rev.2)
  // -------------------------------------------------------------------------

  /** A Host-to-Host fact: through the Root while linked to it, otherwise a direct link on demand. */
  private async forwardFact(host: string, method: string, params: Record<string, unknown>): Promise<unknown> {
    if (this.isRoot) {
      const child = this.children.get(host);
      if (child && !child.isClosed) return child.request(method, params, 5000);
    } else if (this.rootOnline && this.uplink && !this.uplink.isClosed) {
      return this.uplink.request(method, { ...params, to: host }, 5000);
    }
    return (await this.link(host)).request(method, params, 5000);
  }

  /**
   * Accept forwarded facts on a Host link. Only certificate-bound Hosts: a plaintext Host name is
   * self-declared. The origin is the sending Host on a direct or child link, and what the Root says
   * on the uplink (the Root is the trust anchor there, as for assignment status). The Root relays a
   * fact meant for another child and stamps the sender as its origin.
   */
  private bindHostFacts(peer: Peer, role: "child" | "uplink" | "direct"): void {
    const handle = (method: string, apply: (origin: string, p: Record<string, unknown>) => unknown) => {
      peer.on(method, (raw: unknown) => {
        const p = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
        const sender = peer.meta.host as string | undefined;
        if (!peer.hostIdentity || !sender) throw new RpcError("unauthorized", "forwarded facts are accepted only over an enrolled Host link");
        if (role === "uplink") return apply(typeof p.origin === "string" && p.origin ? p.origin : sender, p);
        const to = typeof p.to === "string" ? p.to : undefined;
        if (role === "child" && to && to !== this.host) {
          const target = this.children.get(to);
          if (!target || target.isClosed) throw new RpcError("host_offline", `Host ${to} is not connected to the Root`);
          const { to: _to, origin: _origin, ...rest } = p;
          return target.request(method, { ...rest, origin: sender }, 4000);
        }
        return apply(sender, p);
      });
    };
    handle(Methods.taskStopForward, (origin, p) => this.receiveTaskStop(origin, p));
    handle(Methods.orderWithdrawn, (origin, p) => this.receiveWithdrawal(origin, p));
  }

  /** Another Home stopped a task it owns: stop its work here and report this Home's part. */
  private receiveTaskStop(origin: string, p: Record<string, unknown>): TaskStopReport {
    const parsed = z.object({ task: TaskRef, requestedAt: z.number(), operationId: z.string().min(1).max(200) }).safeParse(p);
    if (!parsed.success) throw invalidInput(parsed.error.issues);
    const { task, requestedAt, operationId } = parsed.data;
    if (task.host !== origin || origin === this.host) throw new RpcError("not_task_owner", "only the Home that started a task can stop it");
    const key = stopKey(task, origin, this.host);
    const draft: TaskStopRecord = { threadId: task.threadId, orderId: task.orderId, requestedAt, requestedBy: `host:${origin}`, operationId, host: origin };
    if (!this.taskStops.has(key)) {
      // A Home that holds nothing of the task (named by a report, or the Root on the way) answers
      // without a durable row: no writer floor, and its admission keeps its empty fast path.
      const state = this.taskControl.prime(draft);
      if (!state.open.size && !state.remote.size && !state.involved.size && !this.findParentOrder(task.orderId, task.threadId) &&
          !this.store.threads.listByParent(task.threadId, 1).length) {
        this.taskControl.forget(draft);
        return { state: "stopped", reasons: [], hosts: [] };
      }
    }
    let record = this.store.recordTaskStop(key, draft);
    this.taskStops.set(key, record);
    if (!record.applied) {
      this.applyTaskStop(record, undefined);
      this.store.markTaskStopApplied(key);
      this.taskStops.set(key, record = { ...record, applied: true });
      this.taskControl.prime(record);
    }
    return this.taskControl.report(record);
  }

  /** The Home that created these Orders deleted them: no new linked work under them here. */
  private receiveWithdrawal(origin: string, p: Record<string, unknown>): Record<string, never> {
    const parsed = z.object({ threadId: z.string().min(1), orderIds: z.array(z.string().min(1)).min(1).max(WITHDRAWAL_CHUNK) }).safeParse(p);
    if (!parsed.success) throw invalidInput(parsed.error.issues);
    if (origin === this.host) throw new RpcError("bad_request", "a Home does not withdraw Orders to itself");
    const at = Date.now();
    const fresh = parsed.data.orderIds.map((orderId) => withdrawalKey(origin, { threadId: parsed.data.threadId, orderId })).filter((key) => !this.withdrawn.has(key));
    this.store.recordWithdrawn(fresh.map((key) => ({ key, record: { host: origin, at } })));
    for (const key of fresh) this.withdrawn.add(key);
    return {};
  }

  /** Forwards travel only between enrolled Homes; a plaintext network keeps "not confirmed" (rev.2 §6). */
  private get forwardsEnabled(): boolean {
    return !!this.tlsContext?.network;
  }

  /**
   * Forward a stop of this Home's task to every other involved Home until each has given a final
   * answer: Stopped, or "not confirmed" (an Agent there cannot confirm). A Home that refuses forwards
   * (no enrolment), a forgotten Home, and anything still unanswered a day after the
   * stop also end the retries; the status keeps saying what is unconfirmed. `settled` (durable) means
   * forwarding is finished — a task with no other Home involved settles at once.
   */
  private forwardStop(record: TaskStopRecord): void {
    if (record.host || record.settled || !this.forwardsEnabled) return;
    const key = recordKey(record, this.host);
    const settle = (current: TaskStopRecord, confirmed: Set<string>, settled: boolean): boolean => {
      const change = { confirmed: [...confirmed].sort(), ...(settled ? { settled: true as const } : {}) };
      if (settled || JSON.stringify(change.confirmed) !== JSON.stringify(current.confirmed ?? [])) {
        this.store.updateTaskStop(key, change);
        this.taskStops.set(key, { ...current, ...change });
      }
      return settled;
    };
    if (!this.taskControl.involvedHosts(record).size) {
      settle(record, new Set(record.confirmed), true);
      return;
    }
    const answered = new Set<string>();
    this.forwards.add(`stop:${key}`, async () => {
      const current = this.taskStops.get(key) ?? record;
      const confirmed = new Set(current.confirmed);
      const task = { threadId: current.threadId, orderId: current.orderId, host: this.host };
      const expired = Date.now() - current.requestedAt > FORWARD_LIFETIME_MS;
      const sent = new Set<string>();
      // A report can name further Homes (transitive discovery); a few rounds reach them at once.
      for (let round = 0; round < 4 && !expired; round++) {
        const pending = [...this.taskControl.involvedHosts(current)].filter((h) => !confirmed.has(h) && !answered.has(h) && !sent.has(h) && !this.forgotten.has(h));
        if (!pending.length) break;
        await Promise.all(pending.map(async (host) => {
          sent.add(host);
          try {
            const report = TaskStopReport.safeParse(await this.forwardFact(host, Methods.taskStopForward, { task, requestedAt: current.requestedAt, operationId: current.operationId }));
            if (!report.success) { answered.add(host); return; }
            this.taskControl.reported(current, host, report.data);
            if (report.data.state === "stopped") confirmed.add(host);
            else if (report.data.state === "unconfirmed") answered.add(host);
          } catch (error) {
            if (refusesForwards(error)) answered.add(host);
            this.log(`task stop not delivered to ${host}: ${(error as Error).message}`);
          }
        }));
      }
      const settled = expired || [...this.taskControl.involvedHosts(current)].every((h) => confirmed.has(h) || answered.has(h) || this.forgotten.has(h));
      return settle(current, confirmed, settled);
    });
  }

  /**
   * #401: inside the deleting transaction, queue the deletion of this Home's Orders in the Thread for
   * every other Home that may hold a copy: the Hosts that wrote its events, the Hosts of the Agents it
   * was delivered to, and the Root.
   */
  private queueWithdrawal(meta: ThreadMeta): void {
    if (!this.forwardsEnabled) return;
    const orderIds = new Set<string>();
    const hosts = new Set<string>();
    for (const env of this.store.readEvents(meta.file)) {
      if (env.host) hosts.add(env.host);
      const ev = env.event;
      if ((ev.type === "order.created" || ev.type === "order.replaced") && ev.order.from.host === this.host) orderIds.add(ev.order.orderId);
      if (ev.type === "order.delivered") {
        const host = this.registry.get(ev.agentId)?.host;
        if (host) hosts.add(host);
      }
    }
    if (!this.isRoot && this.rootHost) hosts.add(this.rootHost);
    hosts.delete(this.host);
    if (!orderIds.size || !hosts.size) return;
    this.store.queueWithdrawal({ threadId: meta.threadId, orderIds: [...orderIds], hosts: [...hosts].sort(), queuedAt: Date.now() });
  }

  /**
   * Deliver one queued withdrawal, in chunks. A Host that refuses forwards (no enrolment) is dropped from the row: retrying cannot change its answer.
   */
  private sendWithdrawal(threadId: string): void {
    if (!this.store.withdrawalEntry(threadId)) return;
    this.forwards.add(`withdraw:${threadId}`, async () => {
      const entry = this.store.withdrawalEntry(threadId);
      if (!entry) return true;
      const expired = Date.now() - entry.queuedAt > FORWARD_LIFETIME_MS;
      await Promise.all(entry.hosts.map(async (host) => {
        if (expired || this.forgotten.has(host)) return this.store.withdrawalDelivered(threadId, host);
        try {
          for (let i = 0; i < entry.orderIds.length; i += WITHDRAWAL_CHUNK) {
            await this.forwardFact(host, Methods.orderWithdrawn, { threadId, orderIds: entry.orderIds.slice(i, i + WITHDRAWAL_CHUNK) });
          }
          this.store.withdrawalDelivered(threadId, host);
        } catch (error) {
          if (refusesForwards(error)) this.store.withdrawalDelivered(threadId, host);
          this.log(`withdrawal of Thread ${threadId} not delivered to ${host}: ${(error as Error).message}`);
        }
      }));
      return !this.store.withdrawalEntry(threadId);
    });
  }

  /** A forgotten Host no longer waits for withdrawals: it is no longer part of the network. */
  private forgetWithdrawalHost(host: string): void {
    for (const entry of this.store.withdrawalOutbox()) if (entry.hosts.includes(host)) this.store.withdrawalDelivered(entry.threadId, host);
  }

  /**
   * Resume forwarding what an earlier run did not finish, once a route exists: on the Root after
   * recovery, on a child at its first Root connection (each later link-up only kicks the retries).
   */
  private forwardsResumed = false;
  private resumeForwards(): void {
    if (this.forwardsResumed || !this.forwardsEnabled) return;
    this.forwardsResumed = true;
    for (const record of this.taskStops.values()) this.forwardStop(record);
    for (const entry of this.store.withdrawalOutbox()) this.sendWithdrawal(entry.threadId);
  }

  private async observeCancelRecovery(sessions: Map<string, Peer>): Promise<string[]> {
    const recovered: string[] = [];
    const deadline = performance.now() + 1_500;
    while (sessions.size && !this.stopped) {
      for (const [id, peer] of sessions) {
        if (peer.isClosed || this.agents.get(id) !== peer) {
          sessions.delete(id);
          continue;
        }
        const current = this.local.get(id);
        if (current?.status === "idle" && !current.waitingFor) {
          recovered.push(current.address);
          sessions.delete(id);
        }
      }
      const remaining = deadline - performance.now();
      if (!sessions.size || remaining <= 0) break;
      await delay(Math.min(50, remaining));
    }
    return recovered;
  }

  /**
   * Cancel the current open Order of every linked child Thread (#139). Children owned by another
   * Host are reported, never impersonated: the local journal has no proof that this owner may
   * cancel them. Terminal child Threads are still walked so an open grandchild is not orphaned.
   */
  private cascadeCancel(parentThreadId: string, parentOrderId: string, actor: ThreadEnvelope["actor"]): {
    cascaded: Array<{ threadId: string; orderId: string }>;
    notInThisDaemon: Array<{ threadId: string; orderId: string; host: string }>;
    partial: boolean;
  } {
    const cascaded: Array<{ threadId: string; orderId: string }> = [];
    const notInThisDaemon: Array<{ threadId: string; orderId: string; host: string }> = [];
    const seen = new Set<string>();
    const queue: Array<{ threadId: string; orderId: string; depth: number }> = [];
    const enqueue = (threadId: string, orderId: string, depth: number) => {
      const key = `${threadId}:${orderId}`;
      if (seen.has(key)) return;
      seen.add(key);
      queue.push({ threadId, orderId, depth });
    };
    enqueue(parentThreadId, parentOrderId, 0);
    let partial = false;
    while (queue.length) {
      const item = queue.shift()!;
      if (item.depth > 64) {
        partial = true;
        continue;
      }
      const children = this.store.threads.listByParent(item.threadId, 10_000);
      if (children.length >= 10_000) partial = true;
      for (const child of children) {
        // Below the cancelled Order a child Thread is one piece of work: a grandchild that an earlier
        // round of it left running belongs to the same task.
        if (item.depth === 0 && child.parentOrderId !== item.orderId) continue;
        const open = [...this.tracking.values()].find((candidate) => candidate.state.status === "open" && candidate.order.threadId === child.threadId);
        if (open && open.state.status === "open") {
          if (open.order.from.host === this.host) {
            this.emitEvent(open.order, { type: "order.cancelled", by: open.order.from.address, reason: "parent_cancelled" }, { actor });
            this.orderInput(open, { kind: "command", command: "cancel" });
            cascaded.push({ threadId: child.threadId, orderId: open.order.orderId });
          } else {
            notInThisDaemon.push({ threadId: child.threadId, orderId: open.order.orderId, host: open.order.from.host });
          }
        }
        enqueue(child.threadId, open?.order.orderId ?? child.orderId, item.depth + 1);
      }
    }
    return { cascaded, notInThisDaemon, partial };
  }

  /**
   * Controlled-update drain (#27): refuse new Orders and wait for the Orders
   * this daemon originated to finish. Whatever is still open after `timeoutMs`
   * is returned as retryable, never silently dropped. The daemon stays drained
   * until it restarts.
   */
  async drain(timeoutMs = 30_000): Promise<DrainResult> {
    this.manualDraining = true;
    return this.waitForDrain(timeoutMs);
  }

  private async waitForDrain(timeoutMs: number, expiresAt = Infinity, signal?: AbortSignal): Promise<DrainResult> {
    const start = performance.now();
    const deadline = Math.min(start + timeoutMs, expiresAt);
    const open = () => [...this.tracking.values()].filter((t) => t.state.status === "open");
    for (let remaining = deadline - start; remaining > 0 && open().length; remaining = deadline - performance.now()) {
      await delay(Math.min(200, Math.ceil(remaining)), undefined, { signal });
      signal?.throwIfAborted();
    }
    if (performance.now() >= expiresAt) throw new RpcError("conflict", "the update grant expired before the final drain snapshot");
    const still = open();
    return { waitedMs: Math.floor(performance.now() - start), openThreads: still.length, retryable: [...new Set(still.map((t) => t.order.threadId))] };
  }

  /** Tracks only the local legacy pass, not re-delivery readiness or projection catch-up. */
  get orderRecovery(): "recovering" | "complete" {
    return this.recoveringOrders ? "recovering" : "complete";
  }

  finishOrderRecovery(): void {
    this.recoveringOrders = false;
    // Round 102 (#319): recovery only collected the targets it never sent; hand them off now, after the
    // staged events were replayed. Remote ones wait for a fresh registry view (`remoteRoutesFresh`).
    if (this.awaitingRoute.size) this.scheduleWake(undefined);
  }

  get isDraining(): boolean {
    return this.manualDraining || !!this.handover?.committing;
  }

  /**
   * Round 172 (#27 A2, spec §3.5): a quiet moment for a same-protocol update: no Order this daemon owns
   * is open, and no agent on this machine is busy (it may be working for another Home's Order).
   */
  quiet(): boolean {
    for (const t of this.tracking.values()) if (t.state.status === "open") return false;
    for (const rec of this.local.values()) if (rec.status === "busy") return false;
    return true;
  }

  /** #419: the one answer for a Thread this Home does not hold: its ID, and whether it was deleted here. */
  unknownThread(threadId: string): RpcError {
    const deletedAt = this.store.tombstoneAt(threadId);
    return new RpcError("not_found", deletedAt !== undefined ? `Thread ${threadId} was deleted here (${new Date(deletedAt).toISOString()})` : `no Thread ${threadId} here (unknown ID, or not on this Host)`);
  }

  /** Record an operator override on an open Order, clearly distinguished from an authenticated Barista reply. */
  replyAs(threadId: string, p: { orderId: string; agent: string; text: string; final?: boolean; attachments?: Attachment[] }): { threadId: string; orderId: string; eventId: string; targetAgentId: string; final: boolean; attachments?: Array<{ name: string; size: number }> } {
    const meta = this.metaOf(threadId);
    if (!meta) throw this.unknownThread(threadId);
    const orderId = p.orderId;
    const t = this.tracking.get(orderId);
    if (!t || meta.orderId !== orderId || t.state.status !== "open" || t.order.threadId !== threadId || t.order.from.host !== this.host) {
      throw new RpcError("not_open", `order ${orderId} is not open on this daemon`);
    }
    const ids = this.registry.resolve(this.normalizeAddress(p.agent)).filter((id) => t.state.targets.has(id));
    if (ids.length !== 1) throw new RpcError("bad_request", `${p.agent} must identify one target of this Order`);
    const targetId = ids[0]!;
    if (t.state.targets.get(targetId) === "done") throw new RpcError("target_already_final", "the target already has a terminal result");
    if (p.final === false && t.state.targets.get(targetId) === "failed") throw new RpcError("target_already_final", "a failed target cannot receive an interim update");
    // A blank final answer would close the Order with nothing in it.
    if (!p.text.trim() && !p.attachments?.length) throw new RpcError("empty_body", "the reply is empty\nnext: give the answer as text, or attach a file");
    const attachments = p.attachments?.length ? this.artifacts.commit(p.attachments, threadId) : undefined;
    const actor = { kind: "operator" as const, principalId: this.store.principals.put({ kind: "operator", credentialDigest: this.operatorKeyDigest, principalId: ulid() }) };
    const final = p.final ?? true;
    const saved = this.emitEvent(t.order, {
      type: "order.overridden",
      targetAgentId: targetId,
      text: p.text,
      final,
      ...(attachments?.length ? { attachments } : {}),
    }, { actor });
    return {
      threadId, orderId, eventId: saved.eventId, targetAgentId: targetId, final,
      ...(attachments?.length ? { attachments: attachments.map(({ name, size }) => ({ name, size })) } : {}),
    };
  }

  // -------------------------------------------------------------------------
  // Events: record locally, update metadata, fan out.
  // -------------------------------------------------------------------------

  private localEnvelope<E extends ThreadEventBody>(order: Order, event: E, actor?: ThreadEnvelope["actor"]): ThreadEnvelope & { event: E } {
    return {
      eventId: ulid(), threadId: order.threadId, orderId: order.orderId, host: this.host, at: Date.now(), event,
      ...(this.tlsContext?.network ? { eventHostId: this.hostId } : {}),
      ...(actor ? { actor } : {}),
    };
  }

  private emitEvent<E extends ThreadEventBody>(order: Order, event: E, opts: { skipTrack?: boolean; actor?: ThreadEnvelope["actor"] } = {}): ThreadEnvelope & { event: E } {
    const env = this.localEnvelope(order, event, opts.actor);
    this.recordEvent(env, opts);
    return env;
  }

  /** Event ids already recorded by this process (the fast idempotence check in `recordEvent`). */
  private seen = new Set<string>();
  /** When this daemon process started (ms); the *SinceStart metrics count from here. */
  readonly startedAt = Date.now();
  /** #154: open Threads replicated from another Host that this Daemon cannot resume (owned remotely). */
  recoverySkippedMirrors = 0;
  /** #154: `recover()`'s return value, kept so /api/health can show it without re-running recovery. */
  recoveredOpenOrders = 0;
  private stats = { events: 0, metaWrites: 0, metaBytes: 0, snapshotMs: 0, };
  /** Cache size below which `evictCaches` does not retry after a pass that could not shrink it. */
  private metaEvictFloor = 0;
  private loopLagMs = 0;
  /** Live SSE/WebSocket clients, maintained by the server (#70). */
  readonly streamCounts = { sse: 0, ws: 0 };
  private lagTimer?: ReturnType<typeof setInterval>;
  private leafTimer?: ReturnType<typeof setInterval>;
  private enrolTimer?: ReturnType<typeof setTimeout>;
  private enrolling = false;
  private enrolDelay = 0;

  /**
   * Reissue the leaf while running, once it is inside the renewal window (v4-6 §5 B). Called on a
   * timer and safe to call repeatedly: the renewal path is idempotent when the leaf is still fresh
   * only if the caller guards; here we always ask the issuer, and `ensureLeaf`-style freshness is
   * checked by the caller before invoking `renew`.
   */
  startLeafRenewalCheck(needsRenewal: () => boolean): void {
    clearInterval(this.leafTimer);
    let lastError: string | undefined;
    this.leafTimer = setInterval(() => {
      if (!this.tlsContext?.renew || !needsRenewal()) return;
      void this.tlsContext
        .renew()
        .then(() => {
          lastError = undefined;
          this.log(`tls: leaf renewed (names: ${this.desiredSans().join(", ")})`);
        })
        .catch((err) => {
          // A child whose Root is unreachable retries every tick; say so once, not every few minutes.
          const why = (err as Error).message;
          if (why !== lastError) this.log(`tls: leaf renewal failed (retrying): ${why}`);
          lastError = why;
        });
    }, this.timing.leafCheckIntervalMs);
    this.leafTimer.unref?.();
  }

  /**
   * Retry CA enrolment while this Host is waiting to join the TLS network (v4-6 §3.3, §10.3): the Root
   * may have been offline at boot, or not reachable yet. Backs off from `enrolRetryBaseMs` to
   * `enrolRetryMaxMs` — a Root coming up should be noticed in seconds, not on the 6-hour leaf tick.
   * Until it succeeds the Host does not dial its Root (no plaintext fallback).
   */
  startEnrolmentRetry(): void {
    clearTimeout(this.enrolTimer);
    this.enrolDelay = this.timing.enrolRetryBaseMs;
    void this.attemptEnrolment();
  }

  private async attemptEnrolment(): Promise<void> {
    const intent = this.rootAddressSetting;
    const tls = this.tlsContext;
    if (this.enrolling || this.stopped || this.routerChangesStopped || !tls?.enrol || tls.network || !intent.address) return;
    this.enrolling = true;
    try {
      await tls.enrol();
      if (this.stopped || this.routerChangesStopped || intent !== this.rootAddressSetting) return;
      this.tlsWaiting = undefined;
      this.waitingLogged = false;
      this.log(`tls: joined the network (ca ${tls.caFingerprint})`);
      this.emitDaemons();
    } catch (error) {
      if (this.stopped || this.routerChangesStopped || intent !== this.rootAddressSetting) return;
      const reason = (error as Error).message;
      if (reason !== this.tlsWaiting) this.log(`tls: waiting to join the network: ${reason}`);
      this.tlsWaiting = reason;
      this.enrolTimer = setTimeout(() => void this.attemptEnrolment(), this.enrolDelay);
      this.enrolTimer.unref?.();
      this.enrolDelay = Math.min(this.timing.enrolRetryMaxMs, this.enrolDelay * 2);
    } finally {
      this.enrolling = false;
      // Coalesce repeated edits: the newest address starts at the next I/O boundary, never after
      // a previous address's backoff, and we do not accumulate requests to superseded addresses.
      if (intent !== this.rootAddressSetting) void this.attemptEnrolment();
    }
  }

  /**
   * Append to the Thread's JSONL, keeping the byte counters for /api/health.
   *
   * Round 86: the replication origin comes from the envelope itself — `eventHostId` on a TLS network
   * (an immutable Host id, set by whoever emitted the event) or `host` on plaintext (the emitter's
   * display name, for both local and relayed rows). `Store` derives it; passing `this.hostId` here
   * would relabel a relayed event as ours and collide with the sender's own numbering.
   *
   * Returns the seq the append was given, or undefined for a same-payload replay of a known event.
   */
  private appendEvent(file: string, env: ThreadEnvelope): number | undefined {
    const seq = this.store.appendEvent(file, env);
    this.stats.events++;
    return seq;
  }

  /** The Thread's seq range an append covered: a replay covers nothing, so both ends are the last seq. */

  /** Outbound I/O held while a group commit is open (#319 group commit); released in order after it. */
  private outbox: Array<() => void> = [];
  readonly outboundGate: OutboundGate = {
    held: () => this.store.inGroup,
    defer: (send) => { this.outbox.push(send); },
  };

  private releaseOutbox(): void {
    const held = this.outbox;
    this.outbox = [];
    for (const send of held) {
      try {
        send();
      } catch (error) {
        this.log(`outbound send failed: ${(error as Error).message}`);
      }
    }
  }


  /** Write Thread metadata, keeping the write counters for /api/health. */
  private writeMeta(meta: ThreadMeta): void {
    this.stats.metaBytes += this.store.putThread(meta);
    this.stats.metaWrites++;
  }

  /** Sample event-loop delay so a busy daemon is visible without a profiler. */
  private startLagSampler(): void {
    this.lagTimer = setInterval(() => {
      const started = performance.now();
      setImmediate(() => {
        this.loopLagMs = performance.now() - started;
      });
    }, 500);
    this.lagTimer.unref?.();
  }

  /** Round 90 (#319 v7 A1): the cheap half of the counters. `eventAuthority` is the expensive
   * whole-table half and lives on `eventAuthorityMetrics()` / GET /api/metrics instead, so a 100 ms
   * liveness poll never pays for it. */
  metrics(): {
    threads: number;
    events: number;
    appendBytes: number;
    metaWrites: number;
    metaBytes: number;
    snapshotMs: number;
    eventLoopLagMs: number;
    cachedThreads: number;
    cachedOrders: number;
    indexedEvents: number;
    hintMs: number;
    hintRows: number;
    threadListeners: number;
    subscribedThreads: number;
    sseClients: number;
    wsClients: number;
    eventsSinceStart: number;
    appendBytesSinceStart: number;
    metaWritesSinceStart: number;
    metaBytesSinceStart: number;
    threadsTotal: number;
    indexedEventsTotal: number;
    lastSnapshotMs: number;
    lastSearchMs: number;
  } {
    const threads = this.store.threads.count();
    const indexed = this.store.search.countIndexed();
    return {
      // Scoped names (#86): *SinceStart reset when the daemon restarts (see startedAt in /api/health),
      // *Total are what the database holds, last* time the most recent operation. The unscoped
      // names below are the same values, kept for one release for existing readers.
      eventsSinceStart: this.stats.events,
      // Round 93: the export is an after-commit action, so the Store counts its bytes.
      appendBytesSinceStart: this.store.exportedBytes,
      metaWritesSinceStart: this.stats.metaWrites,
      metaBytesSinceStart: this.stats.metaBytes,
      threadsTotal: threads,
      indexedEventsTotal: indexed,
      lastSnapshotMs: this.stats.snapshotMs,
      lastSearchMs: this.retention.lastSearchMs(),
      threads,
      ...this.stats,
      appendBytes: this.store.exportedBytes,
      eventLoopLagMs: this.loopLagMs,
      cachedThreads: this.metas.size,
      cachedOrders: this.knownOrders.size,
      indexedEvents: indexed,
      hintMs: Math.round(this.hints.cost().ms * 100) / 100,
      hintRows: this.hints.cost().rows,
      threadListeners: this.listenerCount("thread"),
      subscribedThreads: this.subscribers.size,
      sseClients: this.streamCounts.sse,
      wsClients: this.streamCounts.ws,
    };
  }

  /** Round 90 (#319 v7 A1/A2): the event authority's size and replication state, for GET /api/metrics.
   * Kept out of `metrics()` because it answers whole-table questions. */
  eventAuthorityMetrics(): ReturnType<Store["eventsMetrics"]> {
    return this.store.eventsMetrics();
  }

  /**
   * #319 v18 §3.A: COMMIT latency, memory, disk and the staged-event backlog. The backlog is one
   * aggregate over the staged table, so this belongs on the on-demand route like the event totals —
   * `/api/health` keeps the cheap half (`opsSummary()`).
   */
  opsMetrics(): ReturnType<OpsMetrics["snapshot"]> & {
    backlog: ReturnType<Store["pending"]["backlog"]>;
    relayBacklog: ReturnType<Store["pendingRelays"]["backlog"]>;
  } {
    return { ...this.ops.snapshot(), backlog: this.store.pending.backlog(), relayBacklog: this.store.pendingRelays.backlog() };
  }

  /** The cheap ops half `/api/health` can answer on a liveness poll: the last disk sample, memory, backlog count. */
  opsSummary(): {
    commit: ReturnType<OpsMetrics["commit"]["snapshot"]>;
    memory: ReturnType<OpsMetrics["memory"]>;
    disk: ReturnType<OpsMetrics["diskSample"]>;
    backlog: ReturnType<Store["pending"]["backlog"]>;
  } {
    return { commit: this.ops.commit.snapshot(), memory: this.ops.memory(), disk: this.ops.diskSample(), backlog: this.store.pending.backlog() };
  }

  /** Pending metadata writes, coalesced so a burst of events does not rewrite a growing row each time. */
  private metaFlush = new Map<string, ReturnType<typeof setTimeout>>();
  private scheduleMeta(meta: ThreadMeta): void {
    if (this.metaFlush.has(meta.threadId)) return;
    const timer = setTimeout(() => {
      this.metaFlush.delete(meta.threadId);
      const latest = this.metas.get(meta.threadId);
      if (latest) this.writeMeta(latest);
    }, 150);
    timer.unref?.();
    this.metaFlush.set(meta.threadId, timer);
  }

  private flushMetas(): void {
    const pending = [...this.metaFlush];
    this.metaFlush.clear();
    for (const [, timer] of pending) clearTimeout(timer);
    for (const [threadId] of pending) {
      const meta = this.metas.get(threadId);
      if (meta) this.writeMeta(meta);
    }
  }

  /**
   * A Thread's metadata: the cache, else the row (v10: 44 call sites spelled this out). A row read
   * here is not put into the cache — `updateMeta` decides what stays cached.
   */
  metaOf(threadId: string): ThreadMeta | undefined {
    return this.metas.get(threadId) ?? this.store.threads.get(threadId);
  }

  /**
   * Keep the in-memory caches bounded on a long-running Daemon (#31). Closed Threads are
   * re-read from SQLite on demand, so evicting them costs one row read, not correctness.
   */
  private evictCaches(): void {
    const metaMax = META_CACHE_MAX();
    // Round 88 (#319 v6 P0): this runs on every event, so it must be O(evicted), not O(cache).
    // The old body sorted every cached meta as soon as the cache was over the bound — which is the
    // steady state on a busy home — making each heartbeat pay M log M. Hysteresis (evict at 1.25×
    // down to 0.5×) makes the expensive pass rare and amortised.
    const high = Math.floor(metaMax * 1.25);
    // v10 A4: when a pass could not bring the cache under the bound (every cached Thread open, or
    // waiting for a flush), the next pass waits until the cache grows another quarter; without this
    // every event re-filtered the whole cache. Shrinking back under the bound resets it.
    if (this.metas.size <= high) this.metaEvictFloor = 0;
    if (metaMax > 0 && this.metas.size > Math.max(high, this.metaEvictFloor)) {
      const victims = [...this.metas.values()]
        .filter((m) => m.status === "done" || m.status === "failed" || m.status === "cancelled")
        .sort((a, b) => (a.lastActivityAt ?? 0) - (b.lastActivityAt ?? 0))
        .slice(0, Math.max(0, this.metas.size - Math.floor(metaMax / 2)));
      for (const m of victims) {
        if (this.metaFlush.has(m.threadId)) continue;
        this.metas.delete(m.threadId);
      }
      if (this.metas.size > high) this.metaEvictFloor = Math.floor(this.metas.size * 1.25);
    }
    const ordersMax = KNOWN_ORDERS_MAX();
    if (ordersMax > 0 && this.knownOrders.size > ordersMax) {
      // Map preserves insertion order: drop the oldest half.
      const drop = this.knownOrders.size - ordersMax / 2;
      let i = 0;
      for (const id of this.knownOrders.keys()) {
        if (i++ >= drop) break;
        this.knownOrders.delete(id);
      }
    }
  }

  private rememberEvent(eventId: string): void {
    this.seen.add(eventId);
    if (this.seen.size > 50_000) this.seen = new Set([...this.seen].slice(-25_000));
  }

  private missingClarificationEvidence(env: ThreadEnvelope, answer: Order): MissingEventAuthority | undefined {
    const proof = answer.parentOwnerAttestation;
    const recipient = answer.clarificationRecipient;
    if (!proof?.parentAssignmentId || !recipient || env.actor?.kind !== "human" || proof.answerRequestId !== env.orderId ||
        proof.parentOrderId !== answer.parentOrderId || proof.parentThreadId !== answer.parentThreadId ||
        proof.recipientAgentId !== recipient.id || proof.answerHash !== createHash("sha256").update(answer.body).digest("hex")) {
      throw new RpcError("bad_identity", "clarification answer does not match the owner attestation");
    }
    const parentMeta = this.metaOf(proof.parentThreadId);
    const parent = parentMeta && this.facts.creation(parentMeta.file, proof.parentOrderId);
    if (!parent || (parent.event.type !== "order.created" && parent.event.type !== "order.replaced")) {
      return { kind: "order", id: proof.parentOrderId };
    }
    if (parent.eventHostId !== env.eventHostId || parent.host !== env.host || parent.actor?.kind !== "human" ||
        parent.actor.principalId !== env.actor.principalId || parent.event.order.from.id !== answer.from.id) {
      throw new RpcError("bad_identity", "clarification answer must come from the original human owner Host");
    }
    const questionMeta = this.metaOf(env.threadId);
    const question = questionMeta && this.facts.clarificationQuestion(questionMeta.file, proof.clarificationOrderId);
    if (!question || question.event.type !== "order.created") return { kind: "order", id: proof.clarificationOrderId };
    if (question.event.order.from.id !== recipient.id || question.host !== recipient.host || question.eventHostId !== proof.recipientHostId ||
        question.event.order.parentOrderId !== proof.parentOrderId || question.event.order.parentThreadId !== proof.parentThreadId) {
      throw new RpcError("bad_identity", "clarification requester and parent do not match the attestation");
    }
    // #244: accept either the protected delivery or the plain one when the journal predates
    // `protectedIdentity`. The attestation above already proves the answer belongs to this parent
    // and this requester, so the delivery only has to corroborate the exact assignment.
    const delivered = this.findDelivery(parent.event.order, recipient.id, recipient.host, true) ??
      this.findDelivery(parent.event.order, recipient.id, recipient.host);
    if (!delivered) return { kind: "delivery", id: proof.parentAssignmentId };
    if (delivered.assignmentId !== proof.parentAssignmentId) throw new RpcError("bad_assignment", "clarification parent assignment does not match");
  }

  /**
   * `attested` (#376 §3.1): the Root relays this as its own history and it carries no `eventHostId`.
   * Its provenance (owner, assignment) is not re-derived here; every shape check still runs.
   */
  private missingOwnerEvidence(env: ThreadEnvelope, attested = false): MissingEventAuthority | undefined {
    const { event } = env;
    const meta = this.metaOf(env.threadId);
    const canonicalCreation = (orderId: string) => meta && this.facts.creation(meta.file, orderId);
    if (event.type === "order.created" || event.type === "order.replaced") {
      if (event.order.orderId !== env.orderId || event.order.threadId !== env.threadId || event.order.from.host !== env.host) {
        throw new RpcError("bad_identity", "Order creation does not match its owning Host and Thread");
      }
      const previous = canonicalCreation(env.orderId);
      // An attested creation of a held Order was judged by `sameCreation` before this point.
      if (previous && !attested && canonicalJson(previous) !== canonicalJson(env)) {
        throw new RpcError("bad_identity", "Order creation conflicts with the journal");
      }
      // v14 L9: a creation that carries its route commits only the public decision and references.
      if (event.type === "order.created" && !publicRoute(event)) {
        throw new RpcError("bad_assignment", "Order creation must commit a public route and public assignment references");
      }
      if (event.type === "order.created") {
        if (env.eventHostId && event.order.clarificationRecipient) return this.missingClarificationEvidence(env, event.order);
        if (meta && meta.from.host !== env.host) throw new RpcError("bad_identity", "only the Thread owner Host may start another Order");
        return;
      }
      if (event.previousOrderId === env.orderId || !publicRoute(event)) {
        throw new RpcError("bad_assignment", "replacement must commit public assignment references for a new Order");
      }
    }
    if (event.type === "order.closed" && !["done", "failed", "cancelled"].includes(event.status)) {
      throw new RpcError("bad_request", "Order closure must use a terminal status");
    }
    if (event.type === "order.routed" && !publicRoute(event)) {
      throw new RpcError("bad_assignment", "shared route cannot contain private routing variants or assignment payloads");
    }
    const ownerSkip = event.type === "order.declined" && event.skipped;
    const deferred = event.type === "order.replied" && event.resultPending === true;
    if (deferred && !event.final) throw new RpcError("bad_request", "a pending declaration requires a final reply");
    if (!ownerSkip && !deferred && event.type !== "order.routed" && event.type !== "order.cancelled" && event.type !== "order.closed" &&
        event.type !== "order.failed" && event.type !== "order.assigned" && event.type !== "order.replaced" &&
        event.type !== "order.overridden" && event.type !== "order.final-accepted") return;
    const orderId = event.type === "order.replaced" ? event.previousOrderId : env.orderId;
    const creation = canonicalCreation(orderId);
    // The Root's log comes in its row order: an attested transition without its creation means the
    // creation itself was refused. Staged, it would lose the exemption (the pending table does not
    // remember the link), so it is refused by name.
    if (!creation && attested) throw new RpcError("bad_identity", "no creation of this Order here (its creation was refused or is missing)");
    if (!creation) return { kind: "order", id: orderId };
    if (!attested && !isRecordedOwner(env, creation)) {
      // Older Host Auth peers use order.failed for a recipient-side dispatch
      // failure. Accept it only for an exact, public assignment to that Host.
      if (creation.eventHostId && meta && event.type === "order.failed" && event.agentId && env.eventHostId) {
        const refs = this.store.readOrderEvents(meta.file, orderId).flatMap(({ event: entry, eventHostId, host }) => {
          if (eventHostId !== creation.eventHostId || host !== creation.host) return [];
          return eventAssignments(entry);
        });
        const matches = new Set(refs.filter((assignment) => !("body" in assignment) &&
          assignment.targetAgentId === event.agentId && assignment.targetHostId === env.eventHostId &&
          (!event.assignmentId || assignment.assignmentId === event.assignmentId)).map(({ assignmentId }) => assignmentId));
        if (matches.size === 1) return;
        if (!matches.size && event.assignmentId && !this.store.getOrderAssignment(meta.file, orderId, event.assignmentId)) {
          return { kind: "assignment", id: event.assignmentId };
        }
      }
      throw new RpcError("bad_identity", "only the recorded Order owner Host may emit this transition");
    }
    if (event.type === "order.assigned" && !isPublicReference(event.assignment)) {
      throw new RpcError("bad_assignment", "the shared assignment event requires a public reference");
    }
    if (event.type === "order.overridden" && env.actor?.kind !== "operator") {
      throw new RpcError("bad_identity", "operator override requires an operator actor");
    }
  }

  private missingAssignmentEvidence(env: ThreadEnvelope, attested = false): MissingEventAuthority | undefined {
    const missingOwner = this.missingOwnerEvidence(env, attested);
    if (missingOwner) return missingOwner;
    const event = env.event;
    if (event.type === "order.final-accepted") {
      const meta = this.metaOf(env.threadId);
      const source = meta && this.store.findEventById(meta.file, event.replyEventId);
      if (!source) return { kind: "reply", id: event.replyEventId };
      if (!matchesAcceptedReply(env, source)) {
        throw new RpcError("bad_assignment", "owner decision does not match its source reply");
      }
      return this.missingAssignmentEvidence(source, attested && !source.eventHostId);
    }
    if (event.type === "order.declined" && event.skipped) return;
    if (event.type === "subthread.closed") {
      // System event, written only by the Daemon that owns the parent Thread (#194). #376 §3.3: from a
      // peer it is accepted only from the recorded owner of the Order it is written under, so a linked
      // Host still cannot append "finished" text to a Thread it does not own.
      if (attested) return;
      const meta = this.metaOf(env.threadId);
      const creation = meta && this.facts.creation(meta.file, env.orderId);
      if (!creation) return { kind: "order", id: env.orderId };
      if (!isRecordedOwner(env, creation)) throw new RpcError("bad_identity", "subthread.closed is written by the parent Thread's own Host");
      return;
    }
    if (event.type === "order.reported" && event.source === "operator") {
      // A human owner or the local operator wrote this on the Order-owning Host (#197). It is not an
      // Agent reply, so it carries no assignment; the host-ownership check above already ran.
      if (env.actor?.kind !== "operator" && env.actor?.kind !== "human") {
        throw new RpcError("bad_identity", "an operator report requires an operator or human actor");
      }
      return;
    }
    if (event.type !== "order.acked" && event.type !== "order.started" && event.type !== "order.heartbeat" && event.type !== "order.replied" &&
        event.type !== "order.declined" && event.type !== "order.reported" && event.type !== "order.delivered" &&
        event.type !== "order.dispatch-failed") return;
    if (!event.agentId) throw new RpcError("bad_identity", "Agent event requires a nonempty Agent ID");
    // #376 §3.1: the Root already accepted this legacy Agent event; it has no assignment to look up.
    if (attested) return;
    const meta = this.metaOf(env.threadId);
    let assignmentId = event.assignmentId;
    if (!assignmentId) {
      // An earlier build published reports without an assignment ID. Recover their authority
      // from the original delivery instead of relying on whether the Agent is still registered.
      const delivery = event.type === "order.reported" && meta && env.eventHostId &&
        this.facts.deliveryEvidence(meta.file, {
          orderId: env.orderId, threadId: env.threadId, host: env.host, eventHostId: env.eventHostId,
          agentId: event.agentId, requireAssignmentId: true,
        });
      if (!delivery || delivery.event.type !== "order.delivered" || !delivery.event.assignmentId) {
        throw new RpcError("bad_identity", "Agent event requires a recorded assignment from its Host");
      }
      assignmentId = delivery.event.assignmentId;
    }
    if (!meta) return { kind: "order", id: env.orderId };
    const assignment = this.store.getOrderAssignment(meta.file, env.orderId, assignmentId);
    if (!assignment) return { kind: "assignment", id: assignmentId };
    if (!isAssignedOrigin(env, event.agentId, assignment)) {
      throw new RpcError("bad_assignment", "event does not match its assigned Agent and Host");
    }
    if (event.type === "order.delivered" || event.type === "order.dispatch-failed") return;
    if (env.actor?.kind !== "agent" || env.actor.principalId !== event.agentId) {
      throw new RpcError("bad_assignment", "event actor does not match the assigned Agent");
    }
    const delivered = this.facts.deliveryEvidence(meta.file, {
      orderId: env.orderId, threadId: env.threadId, host: env.host, eventHostId: env.eventHostId,
      assignmentId, agentId: event.agentId,
    });
    if (!delivered) return { kind: "delivery", id: assignmentId };
  }

  private replayAssignmentEvents(threadId: string, opts: { skipTrack?: boolean; from?: Peer } = {}): void {
    let progress: boolean;
    do {
      progress = false;
      const pending = this.store.pending.list(threadId).sort((a, b) => a.at - b.at ||
        Number(a.event.type === "order.closed") - Number(b.event.type === "order.closed"));
      for (const env of pending) {
        try {
          const missing = this.missingAssignmentEvidence(env);
          if (missing) {
            this.store.stagePendingEvent(env, missing);
            continue;
          }
        } catch (err) {
          if (!(err instanceof RpcError)) throw err;
          this.log(`discarded pending event ${env.eventId}: ${err.message}`);
          this.store.pending.remove(env.eventId);
          continue;
        }
        const meta = this.metaOf(threadId);
        if (!meta || !this.store.findEventById(meta.file, env.eventId)) {
          // The sender was authenticated when the envelope entered the pending journal.
          this.recordEvent(env, { skipTrack: opts.skipTrack && !this.tracking.has(env.orderId), replaying: true });
        }
        this.store.pending.remove(env.eventId);
        progress = true;
      }
    } while (progress);
  }

  /** Entry point for every event, local or relayed. Idempotent on eventId. */
  recordEvent(env: ThreadEnvelope, opts: RecordEventOptions = {}): RecordOutcome {
    const result = this.writeRecordedEvent(env, opts);
    if (!("env" in result)) return result;
    if (!opts.received) this.consumeRecordedEvent(result, opts);
    else this.afterReceivedCommit(env, () => this.consumeRecordedEvent(result, opts));
    return { kind: result.kind === "stored" ? "stored" : "consumed" };
  }

  /** A failure after commit cannot turn an already committed receive into a rejected write. */
  private afterReceivedCommit(env: ThreadEnvelope, effect: () => void): void {
    try {
      effect();
    } catch (error) {
      this.replicationStats.afterCommitFailed++;
      const problem = error instanceof Error ? error.message : typeof error === "string" ? error : "non-Error thrown";
      this.log(`event ${env.eventId} is stored; what follows its commit failed: ${problem}`);
    }
  }

  /**
   * #319 v16 §3.4: apply one event received over a Host link or a pull and classify the result. A
   * deterministic refusal (a failed validation, a storage conflict) is an outcome, counted per code;
   * only a failure a later attempt may get past (storage, a stop, a wiring invariant, an
   * unclassified error, a full pending table toward the Root) throws.
   */
  private applyReceived(env: ThreadEnvelope, opts: RecordEventOptions, peerName?: string): RecordOutcome {
    // #319 v16 §4.2: the row this event becomes remembers the link it came over (`via`).
    const receiving = this.store.receiving;
    if (opts.from && typeof env?.eventId === "string") this.store.receiving = { eventId: env.eventId, via: opts.from };
    try {
      const outcome = this.recordEvent(env, { ...opts, received: true });
      if (outcome.kind === "rejected" && outcome.code !== "tombstoned") {
        this.countSkipped(outcome.code);
        const message = outcome.code === CLOSED_HISTORY ? "Root route omitted from a closed Order; exact history evidence is required" : outcome.code;
        this.receivedRefusals.note(env, outcome.code, message, peerName, opts.log?.mode);
      } else if (outcome.kind === "rejected") {
        // A deleted Thread's event is not missing history.
        this.countSkipped(outcome.code);
        this.receivedRefusals.resolve(env.eventId);
      } else if (outcome.kind === "stored" || outcome.kind === "consumed") {
        this.receivedRefusals.resolve(env.eventId, outcome.kind === "consumed");
      }
      return outcome;
    } catch (error) {
      const failure = classifyRecordFailure(error, this.isRoot);
      if (failure.kind === "rejected") {
        this.countSkipped(failure.code);
        this.receivedRefusals.note(env, failure.code, (error as Error).message, peerName, opts.log?.mode);
        this.log(`event ${env?.eventId ?? "?"} from ${peerName ?? "a Host"} rejected (${failure.code}): ${(error as Error).message}`);
        return failure;
      }
      if (failure.reason === "pending_full") this.replicationStats.pendingFull++;
      const key = peerName ?? "?";
      this.replicationStats.stalled.set(key, (this.replicationStats.stalled.get(key) ?? 0) + 1);
      throw error;
    } finally {
      this.store.receiving = receiving;
    }
  }

  /**
   * §4.5: the orphan judgment of a log entry (rev.9 CRIT-A order: after the tombstone and the horizon).
   * Only on `fromRoot`/`fromChildPlain`, never for repair history: a non-creation in a Thread this Host
   * does not have, or one with a repair mark that this connection has not finished itself (m-a).
   */
  private isLogOrphan(env: ThreadEnvelope, log: ApplyContext | undefined): boolean {
    if (!log || log.history || log.mode === "fromChildTls") return false;
    const type = env.event?.type;
    if (type === "order.created" || type === "order.replaced") return false;
    if (!this.metaOf(env.threadId)) return true;
    return this.store.repairMarked(env.threadId) && !log.repaired?.has(env.threadId);
  }

  /** §4.5: `isLogOrphan` for an entry not applied yet — the checks before it say it would get that far. */
  private wouldOrphan(env: ThreadEnvelope, log: ApplyContext): boolean {
    if (this.seen.has(env.eventId) || this.store.logScan.holds(env.eventId)) return false;
    if (!this.historyPassesTombstone(env, log) && this.store.tombstoned(env)) return false;
    if (this.orphanExpired(env)) return false;
    return this.isLogOrphan(env, log);
  }

  /** §3.5 (rev.7 I3), §4.5: whether a log entry is history its receiver's tombstone does not judge.
   * #319 v17 §3.A: never for a person's delete — a repair's `log/prior` must not bring an unwanted
   * Order back, so every row of a listed Order is judged (and refused) there too. */
  private historyPassesTombstone(env: ThreadEnvelope, log: ApplyContext | undefined): boolean {
    if (this.store.tombstoneReason(env.threadId) === "manual") return false;
    if (!log) return false;
    if (log.history) return true;
    if (log.joinAt === undefined) return false;
    const deletedAt = this.store.tombstoneAt(env.threadId);
    return deletedAt !== undefined && log.joinAt > deletedAt;
  }

  private orphanExpired(env: ThreadEnvelope): boolean {
    const days = this.config.retention.days;
    if (!days || env.event?.type === "order.created" || env.event?.type === "order.replaced") return false;
    return env.at < Date.now() - days * 24 * 3600_000 && !this.metaOf(env.threadId);
  }

  /** Round 169: the events this Host refused from other Hosts, kept until they are stored after all. */
  private readonly receivedRefusals: ReplicationRefusals;

  private countSkipped(code: string): void {
    this.replicationStats.skipped.set(code, (this.replicationStats.skipped.get(code) ?? 0) + 1);
  }

  /**
   * #319 v16 §3.4, §4.9: replication in `/api/health` — the outcome counters and the per-link log
   * state: outbound (mode, state, what the peer confirmed, `behind` as a rowid estimate), inbound for
   * every `log_received` record, offline peers too (`lastOnlineAt`: this run's link, else when this
   * Host last saw the peer), and the repair marks.
   */
  replicationHealth() {
    return {
      skipped: Object.fromEntries(this.replicationStats.skipped),
      stalled: Object.fromEntries(this.replicationStats.stalled),
      pendingFull: this.replicationStats.pendingFull,
      pendingExpired: this.replicationStats.pendingExpired,
      orphanUnresolved: this.replicationStats.orphanUnresolved,
      repairExpired: this.replicationStats.repairExpired,
      // §4.9 (rev.7 I4): per-link log state replaces per-(Thread, origin) lag.
      links: {
        outbound: this.logSender?.health() ?? [],
        inbound: (this.logReceiver?.health() ?? []).map((link) => (link.state !== "offline" || link.lastOnlineAt !== undefined ? link : { ...link, ...this.peerLastSeen(link.peer) })),
        repairMarks: this.store.repairCount,
      },
      originSeqReused: this.store.originSeqReused,
      afterCommitFailed: this.replicationStats.afterCommitFailed,
      refusals: this.receivedRefusals.summary(),
      ...(this.closedHistoryScan?.unverified ? { closedHistory: { count: this.closedHistoryScan.unverified, recent: this.closedHistoryScan.recent } } : {}),
    };
  }

  /** §4.9: when this Host last saw a log peer (its key is a hostId on TLS, a name on plaintext). */
  private peerLastSeen(peer: string): { lastOnlineAt?: number } {
    const at = this.mirrors.seenAt(this.store.hosts.getHostIdentity(peer)?.host ?? peer);
    return at === undefined ? {} : { lastOnlineAt: at };
  }

  private writeRecordedEvent(env: ThreadEnvelope, opts: RecordEventOptions, witness?: AssignmentAppendWitness): WrittenEvent | RecordOutcome {
    // #319 v16 §4.6 (rev.7 M1): the order of the checks is safeParse → stopped → seen → holds →
    // identity → tombstone → horizon → orphan → noteHostSeen → evidence. An event this Host holds
    // already is consumed before its source is judged: a TLS bootstrap brings back rows the Root holds
    // under an identity that differs from the link's (N42), which are not `bad_identity`.
    if (opts.from?.hostIdentity && !ThreadEnvelope.safeParse(env).success) {
      throw new RpcError("bad_request", "invalid authenticated thread event");
    }
    // §3.4 (rev.2): a stop is not a skip for a link — the event was not applied and must come again.
    if (this.stopped) {
      if (opts.received) throw new Stopped();
      return { kind: "consumed" };
    }
    // `seen` holds only events stored here or already held (N9), so a hit is done. Not for a log entry:
    // the receiver's batched `holds` already passed it, and `seen` still names the events of a Thread
    // deleted since — the very rows an orphan repair or own-origin recovery brings back.
    if (!opts.log && this.seen.has(env.eventId)) return { kind: "consumed" };
    // §3.4 (rev.2 I6, N22): a received event this Host holds already (after a restart `seen` is
    // empty) is consumed by one key read — no write, no metadata update, no publication.
    if (opts.received && this.store.logScan.holds(env.eventId)) {
      this.rememberEvent(env.eventId);
      return { kind: "consumed" };
    }
    if (opts.from?.hostIdentity && (this.isRoot || opts.from.meta.kind === "peer")) {
      if (env.eventHostId !== opts.from.hostIdentity.hostId || env.host !== opts.from.meta.host) {
        throw new RpcError("bad_identity", "event source differs from the authenticated Host");
      }
    }
    // §3.5 (rev.3 I1): a tombstone refuses what its deletion covered (written by then, within its
    // snapshot) before it can be staged, written or rebuild the Thread; anything later is stored.
    // rev.7 I3: a join's history is judged only when the join is not later than the deletion (a
    // re-join after it gets the history); an orphan repair's history is not judged (rev.8, §4.5).
    if (!this.historyPassesTombstone(env, opts.log) && this.store.tombstoned(env)) return { kind: "rejected", code: "tombstoned" };
    // §3.5: with retention on, an event older than the horizon for a Thread unknown here is refused,
    // never staged (a creation is exempt: a long-lived Thread joined late must still be built).
    if (this.orphanExpired(env)) return { kind: "rejected", code: "orphan_expired" };
    // §4.5 (rev.8, rev.9 CRIT-A/CRIT-B): on `fromRoot` and `fromChildPlain` a log entry whose Thread is
    // absent here (or under repair) is an orphan — before `noteHostSeen` and the evidence checks, which
    // would stage it or refuse it and let the position pass it. Nothing is written or remembered.
    if (this.isLogOrphan(env, opts.log)) return { kind: "orphan" };
    // v4-20: any event a Host emitted is news from it — but a replayed old event is not fresh news,
    // so the time is the earlier of now and the event's own time (throttled, never moves back).
    this.noteHostSeen(env.host, false, Math.min(Date.now(), env.at));
    let event = env.event;
    if (event.type === "order.replied" && event.final && event.assignmentId && env.eventHostId && env.actor?.kind === "agent" && !event.awaitingOwner) {
      event = { ...event, awaitingOwner: true };
      env = { ...env, event };
    }
    // #376 §3.1: the authenticated Root's log attests its legacy history.
    const attested = !this.isRoot && opts.log?.mode === "fromRoot" && !env.eventHostId &&
      !!this.rootHostId && opts.from?.hostIdentity?.hostId === this.rootHostId;
    if (opts.from?.hostIdentity) {
      if (attested && (event.type === "order.created" || event.type === "order.replaced")) {
        const meta = this.metaOf(env.threadId);
        const held = meta && this.facts.creation(meta.file, env.orderId);
        if (held) {
          // §3.2: one creation per Order. Never a second row: the newest creation would become this one.
          if (sameCreation(held, env)) { this.rememberEvent(env.eventId); return { kind: "consumed" }; }
          throw new StorageConflict("event_conflict", `another creation of Order ${env.orderId} is held here (${held.eventId})`);
        }
      }
      const missing = this.missingAssignmentEvidence(env, attested);
      if (missing) {
        if (event.type === "order.heartbeat") return { kind: "consumed" };
        this.store.stagePendingEvent(env, missing);
        return { kind: "staged" };
      }
    }
    if (event.type === "order.replied" && event.final && this.hasFinalOverride(env.threadId, env.orderId, event.agentId)) {
      env = { ...env, event: { ...event, auditOnly: true } };
    }
    const closed = this.closingEvent(env.threadId, env.orderId);
    const authenticatedReplay = !!opts.from?.hostIdentity || opts.replaying === true;
    if (closed && !allowsEventAfterClose(env, closed, authenticatedReplay)) {
      if (opts.received && attested && event.type === "order.routed" && !eventAssignments(event).length) {
        return { kind: "rejected", code: CLOSED_HISTORY };
      }
      return { kind: "consumed" };
    }
    const tracking = this.tracking.get(env.orderId);
    const targetAlreadyFailed = !opts.skipTrack && tracking?.state.status === "open" && "agentId" in event &&
      typeof event.agentId === "string" && tracking.state.targets.get(event.agentId) === "failed";
    const disposition = prepareEventDisposition(event, targetAlreadyFailed);
    if (disposition === "skip") return { kind: "consumed" };
    const rememberAfterAppend = event.type === "order.created" || event.type === "order.assigned" || event.type === "order.replaced" || event.type === "order.routed";

    let replacementAppended = false;
    if (event.type === "order.replaced") {
      if (event.order.threadId !== env.threadId || event.order.orderId !== env.orderId || event.previousOrderId === env.orderId) {
        throw new RpcError("bad_request", "replacement must name the previous and new Orders on one Thread");
      }
      const prior = this.metaOf(env.threadId);
      const file = prior?.file ?? this.store.threadFile(env.threadId, event.order.createdAt);
      // #319 v16 §3.1: the log epoch opens before the unit that inserts the event (and only for an
      // event that is inserted: a held, refused or live-only one opens nothing).
      this.store.ensureLogOpen();
      // Appended before `finishTracking` below, which may append the previous Order's own events.
      this.appendEvent(file, env);
      replacementAppended = true;
      const previous = this.tracking.get(event.previousOrderId);
      if (previous) this.finishTracking(previous, "cancelled");
    }
    // v14 L9, Round 195: the Thread is folded before the write. An event that is not written must leave no
    // trace in the cached Thread (a retry would read "already answered"/"busy"/"started").
    const cachedBefore = disposition === "live-only" ? undefined : this.metas.get(env.threadId);
    const restoreMeta = cachedBefore && structuredClone(cachedBefore);
    // #319 v17 §3.B: the row stores a reference to its answer; every view, the Thread metadata and the
    // live push read the hydrated event. `raw` is what the log keeps.
    const raw = env;
    env = this.store.hydrate(env);
    const beforeReport = env.event.type === "order.reported" ? this.metaOf(env.threadId) : undefined;
    const resolvesPending = beforeReport?.orderId === env.orderId && beforeReport.resultPending === true;
    const commitsPending = orderReplyView(env.event)?.resultPending === true;
    let meta = this.updateMeta(env);
    if (!meta && disposition !== "live-only") {
      // #319 v16 §3.4 (rev.2 M9): no Thread for it here yet, so nothing can write it — an orphan
      // (a reply that arrived before its creation). It is never remembered as seen, so a later
      // delivery after the creation lands. An authenticated (TLS) one waits for its Order in
      // `pending_events` (ADR-0009); a plaintext one is refused, to come again in causal order.
      // §4.5: an orphan repair's history that still has no Thread (its sender lacks the creation) is
      // refused, never staged: nothing would ever bring the Order it waits for.
      if (opts.from?.hostIdentity && !opts.log?.history) {
        this.store.stagePendingEvent(env, { kind: "order", id: env.orderId });
        return { kind: "staged" };
      }
      return { kind: "rejected", code: "orphan" };
    }
    // `seen` holds stored (or held) events only; a live-only heartbeat is remembered so an echo of
    // it is not published twice. Creations, routes and assignments are remembered after their append.
    if (!rememberAfterAppend) this.rememberEvent(env.eventId);
    // Round 97 (#319 v13 §3.2): nothing durable to do for a live-only event — no transaction at all
    // (each heartbeat used to open an empty BEGIN IMMEDIATE/COMMIT).
    if (disposition === "live-only") return { kind: "live-only", env, meta, tracking };
    // Round 93 (events/journal core §3.4): everything durable below is one transaction — one commit
    // per recorded event instead of ~4. The export reaches the file after COMMIT (Store.afterCommit)
    // and publication follows in `consumeRecordedEvent`, so a subscriber never sees an uncommitted
    // event. `order.replaced` appends in its own unit first, because `finishTracking` above publishes
    // nested events: each published event's savepoint must already be released, or a later rollback
    // here would leave frames for rows that no longer exist. Its durable part below joins the group.
    const durable = () => {
      // `cafe search` (#34) is a catch-up projection of `events` now (Round 93, write-amplification
      // spec): the Store indexes committed events in batches and before every search read.
      // Attachments live on their origin Host. Elsewhere they are metadata only,
      // but the row is needed so the local Web/CLI can proxy the download.
      const carried = env.event.type === "order.created" || env.event.type === "order.replaced"
        ? env.event.order.attachments : orderReplyView(env.event)?.attachments;
      this.persistRemoteArtifacts(env, carried);
      // The Customer's own daemon pulls reply/order blobs in the background, so a
      // download still works after the origin Host goes offline again.
      if (meta?.from.host === this.host) for (const a of carried ?? []) this.artifacts.enqueue(a, env.threadId);
      if (!meta) return;
      // Heartbeats renew leases and remain visible live. Recovery only needs durable acks.
      if (disposition === "persist") {
        if (!replacementAppended) this.appendEvent(meta.file, raw);
        // Round 96 (#319 v12 A1): decided on a failed close from `events`, cleared when the row
        // leaves that failed Order; any other event costs nothing here.
        try {
          const next = nextFollowupOutcome(this.store, meta, env, (agentId) => this.addressOn(meta!, agentId));
          if (next) {
            meta = next;
            this.metas.set(meta.threadId, meta);
          }
        } catch (err) {
          this.log(`follow-up outcome update failed: ${(err as Error).message}`);
        }
      }
      // Persist an explicit pending transition in the same transaction as its reply or report.
      if (commitsPending || resolvesPending || env.event.type === "order.created" || env.event.type === "order.closed" || env.event.type === "order.replaced") {
        const pending = this.metaFlush.get(meta.threadId);
        if (pending) clearTimeout(pending);
        this.metaFlush.delete(meta.threadId);
        this.writeMeta(meta);
      } else {
        this.scheduleMeta(meta);
      }
    };
    try {
      this.store.ensureLogOpen();
      this.store.group(durable);
    } catch (error) {
      // Review C1: nothing may claim the event landed unless it committed. The id remembered before
      // the transaction is forgotten again, so a retry is not dropped as a duplicate; the witness is
      // set only below, after COMMIT. A throw after the replacement's own commit is told apart by
      // the authority, as before.
      if (!rememberAfterAppend) this.seen.delete(env.eventId);
      const landed = !!meta && !!this.store.findEventById(meta.file, env.eventId);
      if (witness && landed) witness.state = "appended";
      if (!landed) {
        if (cachedBefore) {
          // In place: a caller may still hold this Thread.
          for (const key of Object.keys(cachedBefore)) delete cachedBefore[key as keyof ThreadMeta];
          this.metas.set(env.threadId, Object.assign(cachedBefore, restoreMeta));
          this.scheduleMeta(cachedBefore); // the failed unit may have dropped a pending flush of what came before
        } else this.metas.delete(env.threadId);
      }
      throw error;
    }
    // A Thread that exists and an event to persist: the unit appended it (or threw above).
    if (witness) witness.state = "appended";
    if (rememberAfterAppend) this.rememberEvent(env.eventId);
    return { kind: "stored", env, meta: meta!, tracking };
  }

  private persistRemoteArtifacts(env: ThreadEnvelope, attachments: Order["attachments"]): void {
    for (const a of attachments ?? []) {
      if (!a.host || a.host === this.host || this.store.artifacts.get(a.id)) continue;
      this.store.artifacts.put({ id: a.id, threadId: env.threadId, host: a.host, name: a.name, mime: a.mime, size: a.size, sha256: a.sha256, createdAt: env.at });
    }
  }

  private consumeRecordedEvent({ env, meta, tracking }: WrittenEvent, opts: RecordEventOptions): void {
    // Round 93 (review): publication must follow the commit; a nested publish inside an open
    // transaction is a programming error, not a state to tolerate.
    // Round 93 group commit: inside the group, publication runs but its bytes wait at the gate.
    if (this.store.inTransaction && !this.store.inGroup) throw new InvariantError("publication_in_transaction", `publication inside an open transaction: ${env.eventId}`);
    this.publishRecordedEvent(env, meta, opts);
    const event = env.event;
    if (event.type === "order.replied") this.acceptAgentFinal(env);
    this.replayAfterRecordedEvent(env, opts);
  }

  private replayAfterRecordedEvent(env: ThreadEnvelope, opts: RecordEventOptions): void {
    const { event } = env;
    if (!opts.replaying && (event.type === "order.created" || event.type === "order.replaced" || event.type === "order.routed" || event.type === "order.assigned" || event.type === "order.delivered" || event.type === "order.replied")) {
      // An event waits for an event, an Order or an assignment; a creation or route may carry several assignments (v14 L9).
      const ids = [env.eventId, env.orderId, ...eventAssignments(event).map((a) => a.assignmentId), ...(event.type === "order.delivered" && event.assignmentId ? [event.assignmentId] : [])];
      const threads = new Set([env.threadId, ...this.store.pending.dependentThreads(ids)]);
      for (const threadId of threads) this.replayAssignmentEvents(threadId, opts);
    }
    // #319 v18 §3.F (protocol 7): a relayed target that waited for this event's row can go now.
    this.replayPendingRelays(env.threadId, env.orderId);
  }

  /** Publish after journal/projection handling (or immediately for a live-only heartbeat). */
  private publishRecordedEvent(env: ThreadEnvelope, meta: ThreadMeta | undefined, opts: { skipTrack?: boolean; from?: Peer }): void {
    // Fan out first: tracking may synchronously emit follow-up events (e.g. order.closed).
    const parent = meta && this.linkedParent(meta);
    const own = this.subscribers.get(env.threadId);
    const parentSubs = parent?.from.host === this.host ? this.subscribers.get(parent.threadId) : undefined;
    // #319 v9: encode the envelope once for every receiver below (subscribers, children, uplink,
    // direct links and SSE streams via `envelopeJson`); it used to be encoded once per receiver.
    const wire = publishedJson(env);
    if (own?.size || parentSubs?.size) {
      // A snapshot: a notify may (un)subscribe synchronously. v10 A4: none is built with no subscriber.
      const subscribers = new Set(own);
      for (const s of parentSubs ?? []) subscribers.add(s);
      for (const s of subscribers) if (s !== opts.from) s.notify(Methods.threadEvent, env, wire);
    }
    // #244: a live push carries the same derived clarification state as a list view, or the card
    // would flicker back to "in progress" until the next snapshot. #319: derive once per publication
    // — the derivation reads the journal, and every connected tab used to pay that read again.
    // With zero tabs the loop was free; keep it free (no derivation, no mirror-mark cleanup).
    const uiMeta = this.uis.size && meta ? this.threadView(meta, "live") : undefined;
    if (this.uis.size) {
      const uiWire = `{"env":${wire}${uiMeta ? `,"meta":${JSON.stringify(uiMeta)}` : ""}}`;
      for (const ui of this.uis) ui.notify(Methods.threadEvent, { env, ...(uiMeta ? { meta: uiMeta } : {}) }, uiWire);
    }
    // #319 v16 §3.2: stored events reach other Hosts only through the log (framed by the commit hook);
    // `thread/events` on a Host link carries live-only events (heartbeats) alone.
    if (env.event.type !== "order.heartbeat") { /* the log carries it */ }
    else if (this.isRoot) this.heartbeatToChildren(env, wire, opts.from);
    else if (this.rootOnline && opts.from !== this.uplink && (!this.uplink!.hostIdentity || env.eventHostId === this.hostId)) this.uplink!.notifyBatched(Methods.threadEvents, wire);
    for (const l of this.linkTable.peersOf(env.threadId) ?? []) {
      if (l === opts.from || l.isClosed || (l.hostIdentity && env.eventHostId !== this.hostId)) continue;
      this.linkTable.touch(l);
      l.notifyBatched(Methods.threadEvents, wire);
    }
    this.emit("thread", env, meta);
    if (env.event.type === "order.cancelled") this.notifyCancelled(env);
    if (env.event.type === "order.replaced") {
      const previousId = env.event.previousOrderId;
      this.notifyCancelled({ ...env, orderId: previousId, event: { type: "order.cancelled", by: "replaced" } });
      for (const id of meta?.targets ?? []) this.clearActiveOrder(id, env.threadId, previousId);
    }
    if (env.event.type === "order.failed" && env.event.agentId) this.clearActiveOrder(env.event.agentId, env.threadId, env.orderId);
    if (env.event.type === "order.closed") for (const id of meta?.targets ?? []) this.clearActiveOrder(id, env.threadId, env.orderId);
    if (env.event.type === "order.overridden" && env.event.final) {
      this.clearActiveOrder(env.event.targetAgentId, env.threadId, env.orderId);
      this.agents.get(env.event.targetAgentId)?.notify(Methods.orderCancelled, { orderId: env.orderId, threadId: env.threadId, by: "operator" });
    }
    if (env.event.type === "order.final-accepted") this.recordOutcome(env, env.event.agentId, "answered");
    else if (env.event.type === "order.replied" && env.event.final && orderReplyView(env.event) && env.event.source !== "operator") this.recordOutcome(env, env.event.agentId, "answered");
    else if (env.event.type === "order.declined" && !env.event.skipped) this.recordOutcome(env, env.event.agentId, "declined", env.event.unavailable);
    else if (env.event.type === "order.failed" && env.event.agentId) this.recordOutcome(env, env.event.agentId, "failed");
    if (!opts.skipTrack) {
      const tracked = this.tracking.get(env.orderId);
      if (tracked) this.orderInput(tracked, { kind: "event", env });
    }
  }

  /**
   * #319 v17 §3.B (protocol 6): the owner accepts an agent's authenticated final; the answer stays in
   * its own reply row and this event names it. #332 (Round 170): one rule, open or closed — a final
   * from a target that holds the Order's assignment is the target's answer, the first one accepted.
   * After a close (grace, deadline, cancel, replacement) it is accepted and shown as late, the same
   * as plaintext operation always did. An operator override already marked the reply `auditOnly`.
   *
   * It runs from `consumeRecordedEvent` synchronously after the reply's write, so both rows commit in
   * the same group; recovery runs it again for open Orders.
   */
  private acceptAgentFinal(env: ThreadEnvelope): void {
    const reply = env.event;
    if (reply.type !== "order.replied" || !reply.final || !reply.awaitingOwner || reply.auditOnly || !reply.assignmentId) return;
    const order = this.tracking.get(env.orderId)?.order ?? this.findParentOrder(env.orderId, env.threadId);
    if (!order || order.threadId !== env.threadId || order.from.host !== this.host) return;
    const meta = this.metaOf(env.threadId);
    if (!meta || this.facts.accepted(meta.file, env.orderId, reply.agentId) || this.missingAssignmentEvidence(env)) return;
    this.emitEvent(order, { type: "order.final-accepted", agentId: reply.agentId, assignmentId: reply.assignmentId, replyEventId: env.eventId });
  }

  /** `noTopic`: count the outcome but do not tie it to the Order's keywords (operational declines). */
  private recordOutcome(env: ThreadEnvelope, agentId: string, kind: "answered" | "declined" | "failed", noTopic?: boolean): void {
    const rec = this.registry.get(agentId) ?? this.local.get(agentId);
    const order = this.knownOrders.get(env.orderId);
    this.store.agents.recordOutcome(agentId, kind, env.at, env.threadId, {
      identity: rec ? identityOf(rec) : undefined,
      ...(env.event.type === "order.final-accepted" ? { resultId: env.event.replyEventId } : {}),
      tokens: order && !noTopic ? orderKeywords(order.body) : undefined,
    });
    this.hints.invalidate();
  }

  // -------------------------------------------------------------------------
  // Routing hints (docs/specs/v2-1-routing-hints.md)
  // -------------------------------------------------------------------------

  /** Recent routing mix, fan-out and response timings from Thread metadata (no JSONL scan). */
  routingStats(limit = 200) {
    const n = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 1000) : 200;
    return computeRoutingStats(this.store.threads.list(n));
  }

  private clearActiveOrder(agentId: string, threadId: string, orderId: string): void {
    const rec = this.local.get(agentId);
    if (!rec) return;
    // #130: drop exactly this Order; the Agent may hold others.
    const remaining = rec.activeOrders?.filter((a) => a.orderId !== orderId);
    if (!remaining || remaining.length === rec.activeOrders!.length) return;
    const { activeOrders: _, ...rest } = rec;
    const next = remaining.length ? { ...rest, activeOrders: remaining } : rest;
    this.local.set(agentId, next);
    this.publishAgents([next]);
  }

  /** An Order this Agent holds: just delivered (`held`), begun, or put back in its queue. The one started last is last. */
  private noteOrder(agentId: string, { threadId, orderId }: { threadId: string; orderId: string }, now: "held" | "started" | "waits"): void {
    const rec = this.local.get(agentId);
    if (!rec) return;
    const known = rec.activeOrders?.find((a) => a.orderId === orderId);
    if (known && (now === "held" || !!known.started === (now === "started"))) return;
    const others = (rec.activeOrders ?? []).filter((a) => a !== known);
    const next = { ...rec, activeOrders: [...others, { threadId, orderId, ...(now === "started" ? { started: true as const } : {}) }] };
    this.local.set(agentId, next);
    this.publishAgents([next]);
  }

  /** What the open Threads say this Agent holds, any owner; a started one comes last. */
  private heldOrders(agentId: string): NonNullable<AgentRecord["activeOrders"]> {
    const held: Array<{ threadId: string; orderId: string; startedAt?: number }> = [];
    for (const { threadId, orderId, targetStates } of this.openThreads()) {
      const target = targetStates?.find((t) => t.agentId === agentId);
      if (target?.state === "acked" && !this.mirrors.markFor(threadId, orderId)) held.push({ threadId, orderId, startedAt: target.startedAt });
    }
    return held.sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0))
      .map(({ threadId, orderId, startedAt }) => ({ threadId, orderId, ...(startedAt !== undefined ? { started: true as const } : {}) }));
  }

  /** Tell local Agents that were sent this Order that it was cancelled. Every Host in the Thread sees the event. */
  private notifyCancelled(env: ThreadEnvelope): void {
    if (env.event.type !== "order.cancelled") return;
    const meta = this.metas.get(env.threadId);
    for (const id of meta?.targets ?? []) {
      this.clearActiveOrder(id, env.threadId, env.orderId);
      this.agents.get(id)?.notify(Methods.orderCancelled, { orderId: env.orderId, threadId: env.threadId, by: env.event.by });
    }
  }

  /** An exact delivery, from the Order log rather than the Thread's cumulative targets. */
  private hasFinalOverride(threadId: string, orderId: string, agentId: string): boolean {
    const meta = this.metaOf(threadId);
    return !!meta && !!this.facts.overridden(meta.file, orderId, agentId);
  }

  private findDelivery(order: Order, agentId: string, host: string, protectedIdentity = false) {
    const meta = this.metaOf(order.threadId);
    const found = meta && this.facts.delivery(meta.file, order.orderId, agentId, host, protectedIdentity);
    if (found?.event.type === "order.delivered") return found.event;
  }

  private wasDelivered(order: Order, agentId: string, host: string, protectedIdentity = false): boolean {
    return !!this.findDelivery(order, agentId, host, protectedIdentity);
  }

  private ownsCancellation(order: Order, ownerKey?: string): boolean {
    return this.ownerMatches(this.store.orderOwnerDigest(order.orderId), ownerKey);
  }

  /**
   * Spec 2026-12-19 one person rev.3 §4.6: who may cancel or stop an Order — its requester, or the
   * person at this Home (the CLI key or a device linked to it) for work that began here. Replace,
   * answer, reports and the inbox stay with the requester (`ownerMatches`).
   */
  private controls(order: Order, ownerKey?: string): boolean {
    if (this.ownsCancellation(order, ownerKey)) return true;
    return order.from.host === this.host && this.isHomePerson(this.ownerPerson(ownerKey));
  }

  /** §4.6: this person is the one at this Home: its CLI key, or a device linked to that key. */
  private isHomePerson(person: string | undefined): boolean {
    const home = person && this.#homePerson.digest();
    return !!home && this.store.ownerLinks.person(home) === person;
  }

  /** §4.6: the label the cancelled work is told it was stopped by, when the person (not its requester) did it. */
  private get personLabel(): string { return `the person at ${this.host}`; }

  /**
   * Spec 2026-12-19 one person §4.1: the one owner rule. A stored owner digest and the caller's owner
   * key match when they are the same person on this Home: the same credential, or a device linked
   * to it (`cafe web`). Every "is this yours" decision goes through here or `ownerPerson`.
   */
  private ownerMatches(stored: string | undefined, ownerKey?: string): boolean {
    const caller = this.ownerPerson(ownerKey);
    return !!stored && !!caller && this.store.ownerLinks.person(stored) === caller;
  }

  /** The person an owner key acts as, or undefined when it is not a valid key. */
  private ownerPerson(ownerKey?: string): string | undefined {
    const parsed = OwnershipKey.safeParse(ownerKey);
    return parsed.success ? this.store.ownerLinks.person(ownershipDigest(parsed.data)) : undefined;
  }

  private canLinkAsHuman(order: Order, peer: Peer | undefined, principal: CallerPrincipal | undefined, ownerKey?: string): boolean {
    return !peer && principal?.kind === "human" && this.ownsHumanOrder(order, ownerKey);
  }

  /** `human-owner` is written only for an Order sent with that owner key, also when an agent's shell sent it. */
  private ownsHumanOrder(order: Order, ownerKey?: string): boolean {
    if (!isPersonId(order.from.id)) return false;
    return this.ownerMatches(this.store.getKv<string>(`human-owner:${order.orderId}`), ownerKey);
  }

  private parentLinks = new Map<string, Order>();

  /**
   * #397: who may answer this clarification: the human Order on this Host it asks about, and that
   * Order's owner credential digest. One rule for `cafe answer` (authorization) and `cafe inbox`
   * (selection), so the inbox never lists a question its reader would be refused.
   * #244: the owner credential is the authorization; delivery is only the link back to the asker.
   * A delivery written before `protectedIdentity` existed (2026-11-28) carries the same proof of
   * reachability, so either form is accepted.
   */
  private clarificationOwner(meta: ThreadMeta, only?: string): { parent: Order; digest: string } | undefined {
    const parent = this.linkedParent(meta);
    if (parent?.from.host !== this.host) return undefined;
    const digest = this.store.getKv<string>(`human-owner:${parent.orderId}`);
    // `only` (a person): someone else's question costs no journal read (the inbox scans every unanswered one).
    // §4.6: the person at this Home may answer every local question.
    if (!digest || (only !== undefined && this.store.ownerLinks.person(digest) !== only && !this.isHomePerson(only))) return undefined;
    const delivered = this.wasDelivered(parent, meta.from.id, meta.from.host, true) || this.wasDelivered(parent, meta.from.id, meta.from.host);
    return delivered ? { parent, digest } : undefined;
  }

  /**
   * #397: a clarification someone here can answer now (`digest`: that person). The checks
   * `answerClarification` makes, as one predicate, so a list never offers a question its reader is
   * refused: a local human parent with an owner, the asker reached, the task not stopped, and the
   * question still awaiting (not answered, expired, or under a deleted or cancelled parent).
   */
  private answerableQuestion(meta: ThreadMeta, person?: string): boolean {
    const owner = this.clarificationOwner(meta, person);
    if (!owner) return false;
    const task = this.affiliate(owner.parent);
    if (task && this.taskStops.size && this.taskStops.has(stopKey(task, task.host, this.host))) return false;
    return this.clarificationState(meta).state === "awaiting";
  }

  private linkedParent(meta: ThreadMeta): Order | undefined {
    if (!meta.parentOrderId || !meta.parentThreadId) return undefined;
    const cached = this.parentLinks.get(meta.threadId);
    if (cached?.threadId === meta.parentThreadId && cached.orderId === meta.parentOrderId) return cached;
    const parent = this.findParentOrder(meta.parentOrderId, meta.parentThreadId);
    if (parent?.threadId !== meta.parentThreadId) return undefined;
    // The link holds when the first author or, after a later round, its author was allowed to make it.
    const round = meta.turns > 1 ? this.findParentOrder(meta.orderId, meta.threadId) : undefined;
    const linkedBy = (by: { from: Party; origin?: "human" | "agent"; parentOwnerVerified?: boolean }) =>
      (by.parentOwnerVerified === true && by.origin === "human" && isPersonId(by.from.id) && isPersonId(parent.from.id)) || this.wasDelivered(parent, by.from.id, by.from.host);
    if (!linkedBy(meta) && !(round && linkedBy(round))) return undefined;
    if (this.parentLinks.size >= 2048) this.parentLinks.delete(this.parentLinks.keys().next().value!);
    this.parentLinks.set(meta.threadId, parent);
    return parent;
  }

  /**
   * #319 v16 §3.2 (rev.7 M4): Root — a heartbeat goes to the children the Thread's `thread_hosts` names
   * (the cache; one table read on a miss), the same relevance the log uses, so no child gets a Thread's
   * heartbeats without its rows. Best effort: a heartbeat lost is harmless. Keys resolve to child links
   * (a name, or a hostId for a TLS child) and the links are de-duplicated.
   */
  private heartbeatToChildren(env: ThreadEnvelope, wire: string, from?: Peer): void {
    const peers = new Set<Peer>();
    for (const key of this.store.threadHosts.hostsOf(env.threadId)) {
      if (key === this.host || key === this.hostId) continue;
      const child = this.children.get(key) ?? this.childByHostId.get(key);
      if (child && child !== from && !child.isClosed) peers.add(child);
    }
    for (const child of peers) child.notifyBatched(Methods.threadEvents, wire);
  }

  /**
   * #319 v16 §3.3 (I6): the Host of a Thread's parent Order (its creation's `eventHostId ?? host`), or
   * undefined for a top-level Thread. Remembered once found; a parent not held yet is asked again.
   */
  private parentOrderHost(threadId: string, env?: ThreadEnvelope): string | undefined {
    // A creation names its own parent: this runs before the row has it, and a later round can have another.
    const created = env?.event.type === "order.created" || env?.event.type === "order.replaced" ? env.event.order : undefined;
    const link = created?.parentThreadId ? created : this.metaOf(threadId);
    if (!link?.parentThreadId || !link.parentOrderId) return this.declaredParentHost(env);
    const known = this.parentHosts.get(link.parentOrderId);
    if (known) return known;
    const host = this.orderCreatorHost(link.parentThreadId, link.parentOrderId);
    if (!host) return this.declaredParentHost(env);
    if (this.parentHosts.size >= 4096) this.parentHosts.delete(this.parentHosts.keys().next().value!);
    this.parentHosts.set(link.parentOrderId, host);
    return host;
  }

  /** The Home that created an Order: its creation's `eventHostId ?? host`, if this Host holds it. */
  private orderCreatorHost(threadId: string, orderId: string): string | undefined {
    const meta = this.metaOf(threadId);
    const creation = meta && this.facts.creation(meta.file, orderId);
    return creation ? creation.eventHostId ?? creation.host : undefined;
  }

  /**
   * #397: the parent's Home as the creating Host declared it, used only when this Root cannot derive
   * it (the parent has not arrived yet, or was pruned here) and only for a Host this Root knows.
   */
  private declaredParentHost(env: ThreadEnvelope | undefined): string | undefined {
    const declared = env?.event.type === "order.created" || env?.event.type === "order.replaced" ? env.event.order.parentHost : undefined;
    if (!declared) return undefined;
    return this.daemonRecords.has(declared) || this.store.hosts.getHostIdentity(declared)?.state === "enrolled" ? declared : undefined;
  }

  private async recordRelayProof(proof: OrderAssignmentDelivery, from: Peer): Promise<void> {
    const { creation, assignmentEvent, assignment } = proof;
    const status = await from.request<{ active: boolean }>(Methods.assignmentStatus, {
      threadId: creation.threadId,
      orderId: creation.orderId,
      assignmentId: assignment.assignmentId,
      targetHostId: assignment.targetHostId,
      deadlineAt: assignment.deadlineAt,
    }, 1500);
    if (status.active !== true) throw new RpcError("stale_order", "the Order owner no longer authorizes this assignment for delivery");
    const meta = this.metaOf(creation.threadId);
    if (this.closingEvent(creation.threadId, creation.orderId)) {
      throw new RpcError("stale_order", "the relayed Order has already closed");
    }
    const priorCreation = meta && this.facts.creation(meta.file, creation.orderId);
    if (priorCreation && priorCreation.eventId !== creation.eventId) {
      throw new RpcError("bad_assignment", "relay creation does not match the recorded Order");
    }
    const pending = new Map<string, ThreadEnvelope>();
    for (const event of [...(proof.predecessors ?? []), creation, assignmentEvent]) {
      const existing = meta && this.store.findEventById(meta.file, event.eventId);
      if (existing) {
        if (canonicalJson(existing) !== canonicalJson(event)) throw new RpcError("bad_assignment", "relay proof conflicts with the journal");
      } else {
        pending.set(event.eventId, event);
      }
    }
    for (const event of pending.values()) {
      if (this.closingEvent(creation.threadId, creation.orderId)) {
        throw new RpcError("stale_order", "the relayed Order closed while its proof was being recorded");
      }
      this.recordEvent(event, { from, skipTrack: true });
      const current = this.metaOf(event.threadId);
      if (!current || !this.store.findEventById(current.file, event.eventId)) {
        throw new RpcError(RpcCodes.assignmentPending, "the owner creation and assignment must be journaled before relay");
      }
    }
    if (this.closingEvent(creation.threadId, creation.orderId)) {
      throw new RpcError("stale_order", "the relayed Order closed while its proof was being recorded");
    }
  }

  private noteLiveActivity(threadId: string, at: number): void {
    this.liveActivity.delete(threadId);
    this.liveActivity.set(threadId, at);
    if (this.liveActivity.size > 10_000) this.liveActivity.delete(this.liveActivity.keys().next().value!);
  }

  private updateMeta(env: ThreadEnvelope): ThreadMeta | undefined {
    const ev = env.event;
    // Round 97 (#319 v13 §3.2): a heartbeat renews a lease; it is not state. It moves only the live
    // activity time views merge in, never the stored row — moving `meta.lastActivityAt` scheduled a
    // whole-row UPDATE (plus two indexes and channel stats) every 30 s on every copy of a working
    // Thread, more pages than the rest of a long Order.
    if (prepareEventDisposition(ev, false) === "live-only") {
      this.noteLiveActivity(env.threadId, env.at);
      return this.metaOf(env.threadId);
    }
    if (ev.type === "order.closed") this.taskControl.closed(env.threadId, env.orderId);
    let meta = this.metaOf(env.threadId);
    if (!meta) {
      if (ev.type !== "order.created" && ev.type !== "order.replaced") return undefined;
      meta = newThreadMeta(env, this.store.threadFile(env.threadId, ev.order.createdAt), summarize);
    }
    this.metas.set(env.threadId, meta);
    this.evictCaches();
    if (ev.type === "order.created" || ev.type === "order.replaced") this.knownOrders.set(ev.order.orderId, ev.order);
    this.foldThreadEvent(meta, env);
    return meta;
  }

  private foldThreadEvent(meta: ThreadMeta, env: ThreadEnvelope): void {
    // Late or replayed events never move activity back. Only content changes advance the digest.
    meta.lastActivityAt = Math.max(meta.lastActivityAt ?? 0, env.at);
    if (isContentActivity(env.event)) meta.contentActivityAt = Math.max(meta.contentActivityAt ?? 0, env.at);
    applyThreadState(meta, env, (id) => this.registry.get(id)?.address, summarize);
  }

  // -------------------------------------------------------------------------
  // Recovery after a restart
  // -------------------------------------------------------------------------

  /** Repair committed local cancellations before any client can reconnect or create a new turn. */
  repairInterruptedCancellations(): void {
    let cursor: { createdAt: number; threadId: string } | undefined;
    while (true) {
      const page = this.store.threads.openPage(1000, cursor);
      if (!page.length) return;
      for (const meta of page) {
        const { threadId, orderId } = meta;
        const events = this.store.readOrderEvents(meta.file, orderId).filter((env) =>
          env.threadId === threadId && env.host === this.host && (env.eventHostId === undefined || env.eventHostId === this.hostId));
        // The normal recovery path owns a committed replacement of this indexed Order.
        if (events.some(({ event }) => event.type === "order.replaced" && event.previousOrderId === orderId)) continue;
        if (!events.some((env) => env.orderId === orderId && env.event.type === "order.cancelled")) continue;
        const created = events.find((env) => env.orderId === orderId &&
          (env.event.type === "order.created" || env.event.type === "order.replaced"))?.event;
        if (created?.type !== "order.created" && created?.type !== "order.replaced") continue;
        const order = created.order;
        if (order.threadId !== threadId || order.orderId !== orderId || order.from.host !== this.host) continue;
        const close = events.findLast((env) => env.orderId === orderId && env.event.type === "order.closed");
        if (close) {
          const repaired = this.updateMeta(close);
          if (repaired) this.writeMeta(repaired);
        } else {
          this.emitEvent(order, { type: "order.closed", status: "cancelled" });
          // The general writer can skip a close when the journal already has one. A conflicting
          // record is not owner evidence and must not let this Order re-enter delivery tracking.
          const persisted = this.store.threads.get(threadId);
          if (persisted?.orderId !== orderId || persisted.status !== "cancelled") {
            throw new Error(`could not repair interrupted cancellation for Order ${orderId}: the exact cancelled close was not persisted`);
          }
        }
      }
      const last = page.at(-1)!;
      cursor = { createdAt: last.createdAt, threadId: last.threadId };
    }
  }

  /**
   * Re-arm delivery tracking for Orders that originated here and were still open
   * when the Daemon stopped. Baristas resume their agentId on reconnect, so acks,
   * heartbeats and replies keep flowing; if they do not, the usual ack/heartbeat
   * timeouts fail the Order.
   */
  recover(): number {
    // #410: stopped tasks are known before any recovered Order can dispatch.
    for (const [key, record] of Object.entries(this.store.taskStops())) this.taskStops.set(key, record);
    for (const key of Object.keys(this.store.withdrawnOrders())) this.withdrawn.add(key);
    // A crash after appending answer acceptance can leave a closed publication in SQLite.
    // Repair the index from the journal so normal Order recovery can resume the original ID.
    for (const meta of this.store.loadPendingQuestions()) {
      const answer = this.facts.clarificationAnswer(meta.file, this.host);
      if (!answer) continue;
      const events = this.store.readOrderEvents(meta.file, answer.orderId);
      for (const env of events) this.updateMeta(env);
      const restored = this.metas.get(meta.threadId);
      if (restored) this.writeMeta(restored);
    }
    let n = 0;
    let cursor: { createdAt: number; threadId: string } | undefined;
    while (true) {
      const page = this.store.threads.openPage(1000, cursor);
      if (!page.length) break;
      for (const listed of page) {
        let meta = listed;
        if (meta.status === "done" || meta.status === "failed" || meta.status === "cancelled") continue;
      // The latest Order only, read from the end of the Thread (#31).
      let events = this.store.readOrderEvents(meta.file, meta.orderId);
      const replacement = events.findLast((env) => env.event.type === "order.replaced" && env.event.previousOrderId === meta.orderId);
      if (replacement?.event.type === "order.replaced") {
        events = this.store.readOrderEvents(meta.file, replacement.orderId);
        for (const env of events) this.updateMeta(env);
        meta = this.metas.get(meta.threadId) ?? meta;
        this.writeMeta(meta);
        if (meta.closedAt !== undefined) continue;
      }
      const createdEnv = events.find((e) => e.orderId === meta.orderId && (e.event.type === "order.created" || e.event.type === "order.replaced"));
      const created = createdEnv?.event;
      if (!createdEnv || !created || (created.type !== "order.created" && created.type !== "order.replaced")) continue;
      const order = created.order;
      // #154: this Host does not own the source Order (a replicated mirror). It cannot resume or
      // cancel it; count it so the number is visible instead of looking like "nothing to recover".
      if (order.from.host !== this.host) {
        // A copy a person set aside here is not "skipped work" (v4-20).
        if (!this.mirrors.markFor(meta.threadId, meta.orderId)) this.recoverySkippedMirrors++;
        continue;
      }
      this.metas.set(meta.threadId, meta);
      this.knownOrders.set(order.orderId, order);
      for (const e of events) this.seen.add(e.eventId);
      const assignments = new Map<string, OrderAssignmentDelivery>();
      const skippedAssignments = new Set<string>();
      for (const env of events) {
        const ownCreation = !("order" in env.event) || (env.event.order.orderId === order.orderId && env.event.order.threadId === order.threadId);
        const recorded = env.orderId === order.orderId && ownCreation ? eventAssignments(env.event) : [];
        for (const assignment of recorded) {
          const reference = OrderAssignmentReference.safeParse(assignment);
          if (!reference.success || "body" in assignment || env.host !== this.host || (this.tlsContext?.network && env.eventHostId !== this.hostId)) {
            if (typeof assignment.targetAgentId === "string") skippedAssignments.add(assignment.targetAgentId);
            continue;
          }
          assignments.set(assignment.targetAgentId, {
            assignment: reference.data,
            ownerHostId: env.eventHostId ?? this.hostId,
            orderCreatedEventId: createdEnv.eventId,
            assignmentEventId: env.eventId,
            creation: { ...createdEnv, event: created },
            ...(created.type === "order.replaced" ? { predecessors: this.replacementPredecessors(order.threadId, created.previousOrderId) } : {}),
            assignmentEvent: env.event.type === "order.assigned"
              ? { ...env, event: { type: "order.assigned", assignment: reference.data } }
              : { ...env, event: env.event as Extract<ThreadEventBody, { type: "order.created" | "order.routed" | "order.replaced" }> },
          });
        }
      }
      // The route: carried by the creation (a replacement, or v14 L9 a route known at creation), else
      // the routed event; a clarification answer's route is implied by its recipient.
      const routed = eventRoute(created) ?? events.map((e) => e.event.type === "order.routed" ? eventRoute(e.event) : undefined).find(Boolean) ??
        (order.clarificationRecipient ? { decision: this.clarificationAnswerRoute(order.clarificationRecipient) } : undefined);
      const routedDeadlineAt = routed?.deadlineAt;
      const variants = this.store.ownerDelivery.get<Record<string, string>>("variants", order.orderId, order.threadId);
      const decision = routed ? (variants ? { ...routed.decision, variants } : routed.decision) : undefined;
      // The journal is folded through the same reducer the live path uses. The initial state carries
      // the route (from the routed event, or a replacement's own decision) so the fold only replays
      // per-target facts; `finalizeReplay` mints the termini the journal cannot contain.
      const t: Tracking = {
        order,
        creation: { ...createdEnv, event: created },
        assignments,
        ...(skippedAssignments.size ? { skippedAssignments: new Set([...skippedAssignments].filter((id) => !assignments.has(id))) } : {}),
        state: initialOrderState(order, {
          ...(decision ? { decision, targets: [...decision.targets, ...assignments.keys()] } : {}),
          ...(routedDeadlineAt ?? [...assignments.values()].find(({ assignment }) => assignment.deadlineAt !== undefined)?.assignment.deadlineAt
            ? { deadlineAt: routedDeadlineAt ?? [...assignments.values()].find(({ assignment }) => assignment.deadlineAt !== undefined)!.assignment.deadlineAt! }
            : {}),
        }),
        timers: new Map(),
      };
      this.tracking.set(order.orderId, t);
      n++;
      // A fold, not `orderInput`: historical effects must not run (no dispatches, no emits). The
      // only effects a replay executes are the terminal ones `finalizeReplay` mints below.
      {
        const previous = this.activeTracking;
        this.activeTracking = t;
        try {
          for (const env of events) t.state = reduceOrder(t.state, { kind: "event", env }, this.orderContext()).state;
          t.state = reduceOrder(t.state, { kind: "resume" }, this.orderContext()).state;
        } finally {
          this.activeTracking = previous;
        }
      }
      const replay = finalizeReplay(t.state, this.orderContext());
      t.state = replay.state;
      // Fold-time emits are historical: the journal already holds them. Only the terminal states
      // finalizeReplay had to mint are executed.
      this.runOrderEffects(t, replay.effects.filter((effect) => effect.kind === "emit" || effect.kind === "close" || effect.kind === "clear"));
      for (const env of events) {
        if (env.event.type === "order.replied" && env.event.awaitingOwner) this.acceptAgentFinal(env);
        if (env.event.type === "order.final-accepted") this.recordOutcome(env, env.event.agentId, "answered");
      }
      this.armFromState(t);
      }
      const last = page.at(-1)!;
      cursor = { createdAt: last.createdAt, threadId: last.threadId };
    }
    const pendingThreads = new Set(this.store.pending.list().map(({ threadId }) => threadId));
    for (const threadId of pendingThreads) {
      try {
        this.replayAssignmentEvents(threadId);
      } catch (err) {
        this.log(`pending assignment recovery failed for ${threadId}: ${(err as Error).message}`);
      }
    }
    if (n) this.log(`recovered ${n} open order(s)`);
    // #410: a stop committed before a crash may not have finished its effects; finish those. Every
    // other stop needs only one pass over the recovered open Orders.
    for (const [key, record] of this.taskStops) {
      if (record.applied) continue;
      this.applyTaskStop(record, undefined);
      this.store.markTaskStopApplied(key);
    }
    for (const t of [...this.tracking.values()]) {
      if (t.state.status !== "open" || t.order.from.host !== this.host) continue;
      const record = this.taskStops.get(orderStopKey(t.order, this.host));
      if (!record) continue;
      this.emitEvent(t.order, { type: "order.cancelled", by: "the task's requester", reason: "task_stopped" });
      this.orderInput(t, { kind: "command", command: "cancel" });
    }
    // Called on its own (not from startup, which wakes in `finishOrderRecovery`): hand off what it parked.
    if (!this.recoveringOrders && this.awaitingRoute.size) this.scheduleWake(undefined);
    if (this.isRoot) this.resumeForwards();
    if (this.recoverySkippedMirrors) this.log(`skipped ${this.recoverySkippedMirrors} open order(s) owned by another Host (mirrors cannot be resumed or cancelled here)`);
    this.recoveredOpenOrders = n;
    return n;
  }

  // -------------------------------------------------------------------------
  // Root side
  // -------------------------------------------------------------------------

  private onChildDaemon(peer: Peer, p: InitializeParams) {
    if (!this.isRoot) throw new RpcError("not_root", "this daemon is not the root");
    const host = p.host!;
    const prev = this.children.get(host);
    if (prev && prev !== peer) prev.close();
    this.children.set(host, peer);
    if (peer.hostIdentity) this.childByHostId.set(peer.hostIdentity.hostId, peer);
    this.forgotten.delete(host);
    peer.meta.host = host;
    const now = Date.now();
    const override = this.config.hostNames[host];
    const displayName = override?.displayName ?? p.displayName ?? host;
    const aliases = [...new Set([...(p.aliases ?? []), ...(override?.aliases ?? [])])];
    const legacyAliases = [...new Set([...(p.legacyAliases ?? []), ...(override?.legacyAliases ?? [])])];
    this.daemonRecords.set(host, { host, hostId: peer.hostIdentity?.hostId ?? host, displayName, aliases, legacyAliases, url: p.url ?? "", isRoot: false, online: true, connectedAt: now, lastSeenAt: now, version: p.cafeVersion });
    this.noteHostSeen(host, true);
    if (p.cafeVersion && p.cafeVersion !== this.version) this.log(`daemon ${host} runs cafe ${p.cafeVersion}; this root runs ${this.version}`);
    if (p.url) this.reportedUrls.set(host, p.url);
    if (p.url) {
      const url = p.url;
      void this.rememberChildUrl(host, url).catch(async (error) => {
        // Learning is optional. A short config edit on the hub must not crash the uplink owner.
        if (error instanceof RpcError && error.code === "config_busy") {
          await new Promise((resolve) => setTimeout(resolve, 100));
          if (this.children.get(host) === peer && !this.stopped) await this.rememberChildUrl(host, url);
        } else throw error;
      }).catch((error) => this.log(`could not save learned address for ${host}: ${(error as Error).message}`));
    }
    peer.on(Methods.hostIdentity, (x: { displayName?: string; aliases?: string[]; removeAliases?: string[]; legacyAliases?: string[] }) => {
      const rec = this.daemonRecords.get(host);
      if (rec) {
        if (x.displayName) rec.displayName = x.displayName;
        if (x.removeAliases?.length) rec.aliases = rec.aliases.filter((a) => !x.removeAliases!.includes(a));
        if (x.aliases) rec.aliases = [...new Set([...rec.aliases, ...x.aliases])];
        if (x.legacyAliases) rec.legacyAliases = [...new Set([...(rec.legacyAliases ?? []), ...x.legacyAliases])];
        this.emitDaemons();
      }
      return {};
    });
    peer.on(Methods.registryUpsert, (x: { records: AgentRecord[] }) => {
      this.broadcastDelta(this.registry.upsert(x.records.map((r) => ({ ...r, host }))));
    });
    this.bindRosterRelay(peer, host, true);
    peer.on(Methods.registryRemove, (x: { agentIds: string[] }) => {
      const own = x.agentIds.filter((id) => this.registry.get(id)?.host === host);
      this.broadcastDelta(this.registry.remove(own));
    });
    peer.on(Methods.registrySync, (x: { records: AgentRecord[] }) => {
      // Child reports its full local set after (re)connecting: replace that host's entries.
      const stale = this.registry.all().filter((r) => r.host === host && !x.records.some((n) => n.agentId === r.agentId)).map((r) => r.agentId);
      if (stale.length) this.broadcastDelta(this.registry.remove(stale));
      if (x.records.length) this.broadcastDelta(this.registry.upsert(x.records.map((r) => ({ ...r, host }))));
      return {};
    });
    this.bindHostFacts(peer, "child");
    // A child came (back): retry what it may have missed.
    this.forwards.kick();
    // The Root re-dispatches; only the authenticated owner may send the Order here.
    this.bindRootMediatedRelay(peer, (proof, order, frame) => {
      const sender = peer.hostIdentity?.hostId;
      if (peer.hostIdentity && (proof.ownerHostId !== sender || order.from.host !== host || proof.creation.eventHostId !== sender)) {
        throw new RpcError("bad_assignment", `${frame} owner does not match the authenticated Host`);
      }
    }, (order, agentId, proof) => this.deliver(order, agentId, proof));
    this.onHostEvents(peer, (env) => this.applyReceived(env, { from: peer }, peer.meta.host as string | undefined));
    this.bindLog(peer);
    peer.on("agent/kick", (x: { agentId: string }) => this.kick(x.agentId));
    peer.on("thread/children", (p: { threadId: string; limit: number; beforeId?: string }) => {
      if (typeof p.threadId !== "string") throw new RpcError("bad_request", "threadId is required");
      const beforeId = typeof p.beforeId === "string" && /^[a-zA-Z0-9_.-]{1,128}$/.test(p.beforeId) ? p.beforeId : undefined;
      if (beforeId !== undefined && this.store.threads.childCreatedAt(p.threadId, beforeId) === undefined) throw unknownChildCursor(p.threadId, beforeId);
      return this.localChildren(p.threadId, Math.max(1, Math.min(201, Number(p.limit) || 200)), beforeId)
        .filter((child) => this.linkedParent(child)?.from.host === host);
    });
    peer.on(Methods.threadTaskStatuses, async (p: { parents?: unknown }) => {
      if (!Array.isArray(p.parents) || p.parents.length > 200) throw new RpcError("bad_request", "parents must be an array of at most 200 parent references");
      // #397: one pass over the unanswered questions (a small set), grouped by their exact parent.
      const questions = new Map<string, string[]>();
      for (const id of this.store.pendingQuestionIds()) {
        const question = this.metaOf(id);
        if (!question?.clarification || question.turns !== 1 || !question.parentThreadId || !question.parentOrderId) continue;
        const key = `${question.parentThreadId}\u0000${question.parentOrderId}`;
        const ids = questions.get(key) ?? [];
        if (ids.length < 16) ids.push(id);
        questions.set(key, ids);
      }
      return Promise.all(p.parents.map(async (raw) => {
        if (!raw || typeof raw !== "object" || typeof (raw as any).threadId !== "string" || typeof (raw as any).orderId !== "string") {
          throw new RpcError("bad_request", "each parent reference requires threadId and orderId");
        }
        const { threadId, orderId } = raw as { threadId: string; orderId: string };
        const meta = this.taskOrderMeta(threadId, orderId);
        if (!meta || meta.from.host !== host) {
          return { threadId, orderId, taskStatus: "unknown" as const, childrenPartial: true };
        }
        const projected = await this.projectTaskMeta(meta, false);
        const questionIds = questions.get(`${threadId}\u0000${orderId}`);
        return {
          threadId,
          orderId,
          ...(questionIds ? { questionIds } : {}),
          ...(projected.taskStatus ? { taskStatus: projected.taskStatus } : {}),
          ...(projected.pendingChildren !== undefined ? { pendingChildren: projected.pendingChildren } : {}),
          childrenPartial: projected.childrenPartial ?? projected.pendingChildren === undefined,
          ...(projected.reportedOrderId ? { reportedOrderId: projected.reportedOrderId } : {}),
        };
      }));
    });
    peer.on("thread/reports", (p: { threadId: string; orderId?: string }) => {
      if (typeof p.threadId !== "string") return [];
      const meta = p.orderId ? this.taskOrderMeta(p.threadId, p.orderId) : this.metaOf(p.threadId);
      if (!meta || meta.from.host !== host) return [];
      const events = p.orderId ? this.store.readOrderEvents(meta.file, p.orderId) : this.store.readEventsTail(meta.file, 200);
      return events.filter((env) => env.event.type === "order.reported");
    });
    peer.on("thread/linked-detail", (p: { threadId: string; parentThreadId?: string; orderId?: string; limit?: number; before?: string; clarificationOnly?: boolean; verifyCursor?: boolean }) => {
      if (typeof p.threadId !== "string") throw new RpcError("bad_request", "threadId is required");
      const meta = this.metaOf(p.threadId);
      if (!meta || this.linkedParent(meta)?.from.host !== host) return undefined;
      if (p.clarificationOnly) {
        if (!p.parentThreadId || meta.parentThreadId !== p.parentThreadId) return undefined;
        const events = this.readClarificationPublication(meta, { threadId: p.threadId, parentThreadId: p.parentThreadId, orderId: p.orderId });
        return events && { events };
      }
      const detail = this.thread(p.threadId, { limit: Math.min(200, Math.max(1, Number(p.limit) || 100)), before: p.before });
      if (!detail || p.verifyCursor === true) return detail;
      const { cursorStatus: _cursorStatus, ...legacy } = detail;
      return legacy;
    });
    peer.on(Methods.routeDecide, async (x: { order: Order; candidates: string[]; broadcast?: boolean }) => {
      const cands = x.candidates.map((id) => this.registry.get(id)).filter((r): r is AgentRecord => !!r);
      await this.routerReady();
      return this.router.decide({ order: x.order, candidates: cands, hints: this.hints.hintsFor(cands), broadcast: x.broadcast });
    });
    this.log(`daemon ${host} connected (${p.url})`);
    const publish = () => {
      if (this.stopped || this.children.get(host) !== peer) return;
      this.emitDaemons();
      peer.notify(Methods.registrySnapshot, { version: this.registry.version, records: this.registry.all() });
      for (const team of this.rosterBook.values()) peer.notify(Methods.teamUpsert, { team });
      this.hints.push(peer);
    };
    if (peer.hostIdentity) {
      peer.on(Methods.hostReady, () => {
        if (peer.meta.hostReady) return {};
        peer.meta.hostReady = true;
        // #319 v16 §4.4: TLS logs flow once the link is usable (after `host/ready`).
        this.attachChildLog(host, peer);
        // Updates and the fresh snapshot use the same ordered channel.
        peer.notify(Methods.hostBindings, this.store.hosts.listHostIdentities());
        publish();
        return {};
      });
    } else {
      setImmediate(publish);
      // #319 v16 §4.4: plaintext logs flow once the hello is done (the child queues an early page).
      this.attachChildLog(host, peer);
    }
    return {
      protocolVersion: PROTOCOL_VERSION, cafeVersion: this.version, ...this.hostLinkHello(), host: this.host,
      displayName: this.displayName, aliases: this.hostAliases, isRoot: true, registryVersion: this.registry.version,
      ...(peer.hostIdentity ? { hostBindings: this.store.hosts.listHostIdentities() } : {}),
    };
  }

  /**
   * Root: remember a child's dial-back address only after a short probe. A child
   * in Docker/NAT often reports a container-internal IP that is unreachable from
   * the Root; writing it would poison `knownDaemons` and announceRoot forever.
   */
  private async rememberChildUrl(host: string, url: string): Promise<{ verified: boolean; error?: string; code?: string }> {
    const probeStarted = Date.now();
    if (this.config.knownDaemons[host] === url) return { verified: true };
    try {
      // Remember the address in the form it is dialled: a pin on a TLS network becomes `wss://` (#92).
      url = await this.resolveDaemonUrl(url);
      if (this.config.knownDaemons[host] === url) return { verified: true };
      const res = await this.requestAt(url, "/api/health", { signal: AbortSignal.timeout(2000) });
      if (!res.ok) {
        const error = res.status === 401 ? "unauthorized: the hosts use different tokens" : `HTTP ${res.status}`;
        this.log(`not saving ${host} address ${url}: ${error}`);
        return { verified: false, error, code: res.status === 401 ? "UNAUTHORIZED" : `HTTP_${res.status}` };
      }
    } catch (err) {
      const why = describeFetchError(err, url.replace(/^wss?:\/\//, ""));
      this.log(`not saving ${host} address ${url}: not reachable from the Root (${why.error}); set advertise on ${host} if the Root must dial back`);
      return { verified: false, ...why };
    }
    if (this.config.knownDaemons[host] === url) return { verified: true };
    // Forgotten while this probe was in flight (v4-8): writing it back would resurrect the Host.
    if ((this.forgotten.get(host) ?? -1) >= probeStarted) return { verified: false, error: "forgotten while the address was being checked" };
    patchConfig(this.store.home, [[["knownDaemons", host], url]]);
    this.config.knownDaemons[host] = url;
    this.log(`known daemon ${host} -> ${url}`);
    // Children only learn verified addresses (#75); now that this one is verified, share it.
    this.emitDaemons();
    return { verified: true };
  }

  /**
   * Root: after moving to a new address, tell every known Daemon where it is now. Only a move: a
   * restart at the same address announced too, and every child rewrote the `root` its `cafe connect`
   * wrote (the TLS address) to this plain-port spelling of the same Root (walkthrough P3-11, Round 173).
   * A Home with no record yet records its address without announcing.
   */
  async announceRoot(): Promise<void> {
    if (!this.isRoot) return;
    const me = this.mainAddress();
    const last = this.store.getKv<string>("rootAnnouncedAddress");
    this.store.setKv("rootAnnouncedAddress", me);
    if (last === undefined || last === me) return;
    const targets = Object.entries(this.config.knownDaemons).filter(([host]) => !this.children.has(host));
    // Probe in parallel: one dead Daemon must not delay the others.
    const worker = async () => {
      for (let next = targets.shift(); next; next = targets.shift()) {
        const [host, url] = next;
        try {
          const res = await this.requestAt(url, "/api/root", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ root: me }),
            signal: AbortSignal.timeout(1500),
          });
          this.log(`announced root to ${host}: ${res.status}`);
        } catch (err) {
          this.log(`announce to ${host} failed: ${(err as Error).message}`);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(8, targets.length) }, worker));
  }

  // -------------------------------------------------------------------------
  // Child side: uplink to the Root
  // -------------------------------------------------------------------------

  connectRoot(): void {
    if (this.isRoot || this.stopped || this.routerChangesStopped || this.rootOnline) return;
    clearTimeout(this.reconnectTimer);
    // Round 102: no Root to wait for — the registry this Host has is the only one it will get.
    const candidates = this.rootCandidates();
    if (!candidates.length) {
      // Only rediscover a known Root; a malformed explicit hint does not authorize a new hub.
      if (this.rootConfigError && (this.rootHost || this.rootHostId) && this.config.discovery &&
          process.env.CAFE_DISCOVERY !== "0" && this.rootAddresses.discoveryAvailable) {
        this.discoverRootOnce();
        this.scheduleReconnect();
      }
      return this.markRemoteRoutesFresh();
    }
    // Fail-closed (v4-6 §10.3, #79): a TLS Host that has not enrolled the network CA does not dial its
    // Root at all — a plaintext uplink is exactly the downgrade TLS exists to prevent. The enrolment
    // retry reconnects once it succeeds.
    if (this.tlsContext && !this.tlsContext.network) {
      if (!this.waitingLogged) this.log(`tls: not connecting to root ${this.config.root} until this Host joins the TLS network (${this.tlsWaiting ?? "enrolling"})`);
      this.waitingLogged = true;
      this.markRemoteRoutesFresh();
      return;
    }
    const gen = ++this.dialGen;
    void this.dialRoot(this.rootAddresses.pick(candidates, candidates[0]!), gen);
  }

  private rootHint: Readonly<{ raw?: string; address?: string }> = {};

  /** Identifies one configured intent, independently of the last good uplink or learned addresses. */
  get rootAddressSetting(): Readonly<{ raw?: string; address?: string }> {
    const raw = this.config.root;
    if (raw !== this.rootHint.raw) this.rootHint = { raw, address: raw ? parseSavedRootAddress(raw) : undefined };
    return this.rootHint;
  }

  get rootConfigError(): string | undefined {
    const { raw, address } = this.rootAddressSetting;
    return !this.isRoot && raw && !address ? ROOT_ADDRESS_REQUIREMENT : undefined;
  }

  /** Where this Host may look for its Root: the configured address, the last one that worked, learned ones. */
  rootCandidates(): string[] {
    return this.rootAddresses.candidates(this.rootAddressSetting.address);
  }

  /** A dial failed or a working address dropped: try the next candidate, and rediscover now and then. */
  private rootFailed(): void {
    // Round 102: only direct links remain; the cached registry is what this Host will route by.
    this.markRemoteRoutesFresh();
    if (this.rootAddresses.failed(this.rootCandidates().length)) this.discoverRootOnce();
  }

  /** The address the current uplink uses (undefined while offline). */
  get rootConnected(): string | undefined {
    return this.rootConnectedAddr;
  }

  /** When this child last heard anything from its Root (pong or any frame). */
  get rootLastSeen(): number | undefined {
    return this.rootLastSeenAt;
  }

  /** Ping a Daemon link; two missed pongs kill the socket locally so the close path runs (#99). */
  private linkWatchers = new Set<() => void>();
  private watchLink(ws: WebSocket, onAlive?: () => void): void {
    this.watchSocket(ws, this.timing.linkPingMs, 2, onAlive);
  }

  private watchSocket(ws: WebSocket, intervalMs: number, misses: number, onAlive?: () => void): LivenessWatch {
    const watch = watchLiveness(ws, { intervalMs, misses, onDead: () => ws.terminate(), ...(onAlive ? { onAlive } : {}) });
    this.linkWatchers.add(watch.stop);
    ws.once("close", () => this.linkWatchers.delete(watch.stop));
    return watch;
  }

  /** Root: the addresses it tells its children about (the same set `cafe root show` prints). */
  private rootAddressesForPeers(): string[] {
    const all = joinAddresses({ advertise: this.config.advertise, port: this.config.port, lan: localAddresses() }).addresses;
    // `joinAddresses` falls back to 127.0.0.1 on a machine with no LAN address; a remote child cannot
    // use that, and adopting it as a candidate would only burn retries.
    const reachable = all.filter((a) => !/^127\.|^localhost:|^\[::1\]:/.test(a));
    return reachable.length ? reachable : all;
  }

  /** Try mDNS again while every known Root address is failing (v4-10); rate-limited, respects config. */
  private discoverRootOnce(): void {
    if (this.stopped || this.rootOnline || !this.config.discovery || process.env.CAFE_DISCOVERY === "0") return;
    if (!this.rootAddresses.mayDiscover(Date.now())) return;
    void discoverRoots(2000)
      .then((roots) => {
        if (this.stopped || this.rootOnline) return;
        const addrs = roots.filter((r) => r.host !== this.host).map((r) => r.addr);
        if (!addrs.length) return;
        this.log(`discovery: root candidates ${addrs.join(", ")}`);
        this.rootAddresses.remember(addrs);
        this.reconnectDelay = 0;
        this.connectRoot();
      })
      .catch(() => {});
  }

  private dialGen = 0;
  private dialTarget?: string;
  private waitingLogged = false;
  /** The address the current uplink was dialled at: `config.root` may have moved since (v4-10). */
  private rootConnectedAddr?: string;
  private rootLastSeenAt?: number;
  /** Round 92 (#319 v9 S6a): learned/last Root addresses, reconnect rotation, rediscovery backoff. */
  readonly rootAddresses: RootAddresses;

  private async dialRoot(target: string, gen: number): Promise<void> {
    this.dialTarget = target;
    let url: string;
    try {
      // `root:` is the Root's main address; on a TLS network this finds its TLS endpoint (v4-6 §10.3).
      url = await this.resolveDaemonUrl(target);
    } catch (err) {
      if (gen !== this.dialGen || this.stopped) return;
      this.log(`cannot reach root ${target}: ${(err as Error).message}`);
      this.rootFailed();
      this.scheduleReconnect();
      return;
    }
    // A newer dial (setRoot, a reconnect) superseded this one while we were resolving. Compare against
    // the target this dial was started for, not `config.root`: rotation dials learned addresses (#104).
    if (gen !== this.dialGen || this.stopped || this.dialTarget !== target) return;
    let ws: WebSocket;
    let certificate: X509Certificate | undefined;
    try {
      ws = new WebSocket(`${url}/ws`, this.linkOptions(undefined, (cert) => { certificate = cert; }));
    } catch (err) {
      // A persisted bad address must not crash the daemon on every boot (#76): say so and keep
      // retrying at the normal backoff, so `cafe root set` can still repair it later.
      this.log(`cannot dial root '${target}': ${(err as Error).message}; fix it with \`cafe root set <host:port>\``);
      this.rootFailed();
      this.scheduleReconnect();
      return;
    }
    this.uplinkSocket = ws;
    // A half-open uplink never fires `close`; the pong watcher is what notices (#99).
    this.watchLink(ws, () => (this.rootLastSeenAt = Date.now()));
    const peer = new Peer(batchedFrames(ws));
    peer.gate = this.outboundGate;
    let registrySynced = false;
    ws.on("open", async () => {
      try {
        const hello = await peer.request<{ host: string; displayName?: string; aliases?: string[]; cafeVersion?: string; protocolVersion?: number; hostAuthVersion?: number; hostId?: string; rootHostId?: string; hostBindings?: unknown; isRoot?: boolean }>(Methods.initialize, {
          ...this.hostLinkHello(),
          protocolVersion: PROTOCOL_VERSION,
          cafeVersion: this.version,
          kind: "daemon",
          token: this.config.token,
          host: this.host,
          displayName: this.displayName,
          aliases: this.hostAliases,
          url: this.url(),
          registryVersion: this.registry.version,
        });
        // Round 97: in both modes (TLS checked it in `verifyHostHello` only).
        if (hello.protocolVersion !== PROTOCOL_VERSION) throw new RpcError("protocol_mismatch", this.mismatchMessage({ ...hello, kind: "daemon" }));
        // A rotated candidate may answer from a different Root (same token, a sibling network, a
        // spoofed discovery answer). Only an address the person set is trusted to change the Root.
        const knownRoot = this.rootHost ?? this.store.getKv<string>("rootHost");
        if (target !== this.rootAddressSetting.address && knownRoot && hello.host !== knownRoot) {
          throw new Error(`this address answers as root '${hello.host}', but the Root was '${knownRoot}'; refusing it (run \`cafe root set <host:port>\` if the Root really moved)`);
        }
        if (this.tlsContext?.network) {
          if (!certificate || !hello.isRoot) throw new RpcError("host_auth_required", "uplink requires an authenticated Root");
          const id = this.verifyHostHello(hello, certificate);
          if (!Array.isArray(hello.hostBindings) || !hello.hostBindings.some((item) => {
            const binding = HostIdentity.safeParse(item);
            return binding.success && binding.data.hostId === id && binding.data.host === hello.host &&
              binding.data.state === "enrolled" && binding.data.keyFingerprint === keyFingerprintOf(certificate!.toString());
          })) throw new RpcError("bad_identity", "Root certificate does not match its advertised binding");
          this.installRootBindings(hello.hostBindings);
          this.bindHostCertificate(peer, certificate, id);
          peer.meta.kind = "daemon";
          peer.meta.host = hello.host;
          bindUplink();
          await peer.request(Methods.hostReady, {}, this.timing.linkConnectTimeoutMs);
          if (peer.isClosed || this.uplinkSocket !== ws) throw new RpcError(RpcCodes.closed, "Root link was superseded during initialization");
        }
        this.uplink = peer;
        this.attachUplinkLog(peer, hello.host);
        this.bindAgentMethods(peer); // the Root may relay agent/rename down this connection
        this.rootHost = hello.host;        this.rootVersion = hello.cafeVersion;
        this.rootDisplayName = hello.displayName;
        this.store.setKv("rootHost", hello.host);
        this.rootConnectedAddr = target;
        this.rootLastSeenAt = Date.now();
        if (this.rootAddresses.last !== target) this.log(`root reachable at ${target}`);
        this.rootAddresses.rememberReachable(target);
        this.setRootRefusal(undefined);
        this.setRootOnline(true);
        this.onHostLinked?.();
        // Round 172 (#27 A2): a completed handshake is when a child checks its hub's release.
        void this.follow?.check("handshake");
        await peer.request(Methods.registrySync, { records: [...this.local.values()] });
        if (this.uplinkSocket !== ws || peer.isClosed) return;
        registrySynced = true;
        this.reconnectDelay = 0;
        // The Root is back: resume (first time) or retry forwards that were waiting for a route.
        this.resumeForwards();
        this.forwards.kick();
        // Only a completed handshake earns the first reconnect attempt at this address.
        this.rootAddresses.connected(target);
        // A roster learned while the Root was offline was stored but never published. The Root
        // replays its own records on connect; send this Host's rosters the other way too (v4-11 review).
        for (const team of this.rosterBook.values()) if (team.host === this.host) this.publishToRoot(team, peer);
        this.log(`connected to root ${target}`);
      } catch (err) {
        const message = (err as Error).message;
        const code = err instanceof RpcError && err.code !== RpcCodes.timeout && err.code !== RpcCodes.closed ? err.code : undefined;
        if (code) {
          // A refusal repeats on every retry: log it once per reason, keep it for status and doctor.
          const next = refusalNext(code, this.host, !!this.tlsContext?.network);
          this.setRootRefusal({ code, message, at: Date.now(), ...(next ? { next } : {}) });
          // Round 172 (#27 A2): refused for its protocol, a child follows its hub's release.
          if (code === "protocol_mismatch") void this.follow?.check("refused");
        } else {
          this.log(`root handshake failed: ${message}`);
        }
        ws.close();
      }
    });
    const bindUplink = () => this.bindUplinkHandlers(peer, ws);
    if (!this.tlsContext?.network) bindUplink();
    // A superseded uplink (`setRoot`, a newer dial) dispatches nothing: `ws` still delivers frames
    // during the close handshake, and a Host that left a Root must not apply that Root's late events.
    ws.on("message", (data) => {
      if (this.uplinkSocket === ws) void peer.receive(data.toString());
      else peer.closed();
    });
    ws.on("error", () => {});
    ws.on("close", () => {
      this.dropHostCertificate(peer);
      peer.closed();
      this.detachLog(peer);
      if (this.uplinkSocket !== ws) return;
      const wasLive = registrySynced && this.uplink === peer;
      this.uplinkLost(peer, "root connection lost");
      if (wasLive) {
        this.markRemoteRoutesFresh();
        this.rootAddresses.dropped();
      } else {
        this.rootFailed();
      }
      this.scheduleReconnect();
    });
  }

  private bindUplinkHandlers(peer: Peer, ws: WebSocket): void {
    peer.on(Methods.hostBindings, (bindings: unknown) => {
      if (peer.hostIdentity?.hostId === this.rootHostId && this.uplinkSocket === ws) this.installRootBindings(bindings);
    });
    peer.on(Methods.registrySnapshot, (x: { version: number; records: AgentRecord[] }) => {
      const remote = x.records.filter((r) => r.host !== this.host);
      this.markRemoteRoutesFresh();
      this.registry.applySnapshot(x.version, [...remote, ...this.local.values()]);
    });
    this.bindRosterRelay(peer, this.host, false);
    peer.on(Methods.daemonsChanged, (list: DaemonRecord[]) => {
      if (this.uplinkSocket !== ws) return;
      // TLS sends this before replying to host/ready. Associate it with this Peer
      // now, but only consult the snapshot through the active uplink.
      this.clarificationHosts.set(peer, new Set(list.filter((d) => d.online).map((d) => d.host)));
      this.learnPeers(list);
    });
    peer.on(Methods.rootMoved, (x: { addresses?: string[] }) => this.rootAddresses.remember(x?.addresses ?? []));
    peer.on(Methods.hostForgotten, (x: { host: string }) => this.onHostForgotten(x));
    let nameEdit = Promise.resolve();
    peer.on(Methods.hostIdentity, (x: { displayName?: string; aliases?: string[]; removeAliases?: string[]; legacyAliases?: string[] }) => {
      const apply = () => {
        if (this.uplinkSocket !== ws || this.stopped) return;
        const aliases = [...new Set([...this.hostAliases.filter((a) => !x.removeAliases?.includes(a)), ...(x.aliases ?? [])])];
        const legacyAliases = [...new Set([...this.hostLegacyAliases, ...(x.legacyAliases ?? [])])];
        patchConfig(this.store.home, [
          ...(x.displayName ? [[["displayName"], x.displayName]] as const : []),
          [["aliases"], aliases], [["legacyAliases"], legacyAliases],
        ]);
        if (x.displayName) this.displayName = this.config.displayName = x.displayName;
        this.hostAliases = this.config.aliases = aliases;
        this.hostLegacyAliases = this.config.legacyAliases = legacyAliases;
        const self = this.daemonRecords.get(this.host);
        if (self) {
          self.displayName = this.displayName;
          self.aliases = this.hostAliases;
          self.legacyAliases = this.hostLegacyAliases;
        }
        this.emitDaemons();
      };
      // Preserve notification order if one must wait for a short local config edit.
      nameEdit = nameEdit.then(async () => {
        for (let attempt = 0; ; attempt++) {
          try { apply(); return; }
          catch (error) {
            if (!(error instanceof RpcError) || error.code !== "config_busy" || attempt === 5) throw error;
            await new Promise((resolve) => setTimeout(resolve, 50 * (attempt + 1)));
          }
        }
      }).catch((error) => this.log(`could not save Host names from the hub: ${(error as Error).message}`));
      return {};
    });
    peer.on(Methods.hintsUpdate, (x: { hints: Record<string, RoutingHint> }) => {
      this.hints.setRootHints(x.hints);
    });
    peer.on(Methods.registryDelta, (raw) => {
      const d = RegistryDelta.parse(raw);
      if (!this.registry.applyDelta(d)) {
        // Gap: re-request a full snapshot by reconnecting.
        ws.close();
      }
    });
    this.bindHostFacts(peer, "uplink");
    this.bindRootMediatedRelay(peer, (proof, _order, frame) => {
      if (proof.assignment.targetHostId !== this.assignmentTargetHostId(this.host)) {
        throw new RpcError("bad_assignment", `${frame} targets a different Host`);
      }
    }, (order, agentId, proof) => this.deliverLocal(order, agentId, proof));
    this.onHostEvents(peer, (env) => this.applyReceived(env, { from: peer }, peer.meta.host as string | undefined));
    this.bindLog(peer);
    peer.on("agent/kick", (x: { agentId: string }) => this.agents.get(x.agentId)?.close());
  }

  private setRootOnline(online: boolean): void {
    // Review (Round 98 #3): an acknowledgement is the Root's, on this connection; a later Root (or the
    // same one after a restore) is published to again on connect, and only its answer counts.
    if (!online) this.rosterAcked.clear();
    const url = this.shownAddress(this.rootConnectedAddr ?? this.rootAddressSetting.address) ?? "";
    const rec: DaemonRecord = this.daemonRecords.get("__root__") ?? { host: this.rootHost ?? "root", hostId: this.rootHost, aliases: [], legacyAliases: [], url, isRoot: true, online, lastSeenAt: Date.now() };
    rec.online = online;
    if (this.rootHost) rec.host = this.rootHost;
    if (this.rootDisplayName) rec.displayName = this.rootDisplayName;
    if (online) rec.version = this.rootVersion;
    // Show where the uplink actually is, not only what the file says: after a move they differ (#104).
    rec.url = url;
    rec.lastSeenAt = Date.now();
    if (online) rec.connectedAt = Date.now();
    else this.rootConnectedAddr = undefined;
    // v4-13 digest handover: the Root publishes while connected. When a child takes over, start
    // from now instead of replaying activity the Root already summarized (#109).
    // `!this.stopped`: this runs from the uplink's close handler, which can fire after stop() closed
    // the Store (review I4).
    if (online) this.digests.rootRegained();
    else if (!this.isRoot && !this.stopped) this.digests.rootLost();
    this.daemonRecords.set("__root__", rec);
    if (!online) {
      // Remote agents become unreachable unless their Daemon can be reached directly (ADR-0004).
      const remote = this.registry.all().filter((r) => r.host !== this.host && r.status !== "offline" && !this.linkTable.hasUrl(r.host));
      if (remote.length) this.registry.upsert(remote.map(({ waitingFor: _w, ...r }) => ({ ...r, status: "offline" as const })));
    }
    this.emitDaemons();
  }

  private scheduleReconnect(): void {
    if (this.stopped) return;
    this.reconnectDelay = Math.min(this.timing.reconnectMaxMs, this.reconnectDelay ? this.reconnectDelay * 2 : this.timing.reconnectMinMs);
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => this.connectRoot(), this.reconnectDelay);
  }

  /** Configuration or a previously verified uplink; discovery candidates alone aren't evidence. */
  expectsRoot(): boolean {
    return !this.isRoot && !!(this.config.root || this.rootAddresses.last || this.rootHostId);
  }

  assertSettingsWritable(): void {
    if (this.stopped || this.routerChangesStopped || this.isDraining) {
      throw new RpcError("daemon_draining", "this daemon is draining or stopping; no setting was saved");
    }
    if (this.recoveringOrders) throw new RpcError("not_ready", "this daemon is recovering Orders; retry shortly");
  }

  /** Commit only the address, then let the existing link flow adopt it without waiting for the network. */
  setRoot(addr: string, opts: { alreadySaved?: boolean } = {}): string {
    this.assertSettingsWritable();
    if (this.isRoot) throw new RpcError("is_root", "this daemon is the root");
    const alreadyExpected = this.expectsRoot();
    const clean = opts.alreadySaved ? assertRootAddress(addr) : saveRootAddress(this.store.home, addr);
    this.config.root = clean;
    this.rootHint = { raw: clean, address: clean };
    clearTimeout(this.reconnectTimer);
    ++this.dialGen;
    this.reconnectDelay = 0;
    this.rootAddresses.resetRotation();
    const old = this.uplinkSocket;
    const oldPeer = this.uplink;
    this.uplinkSocket = undefined;
    try {
      if (!alreadyExpected) for (const ui of this.uis) ui.notify(Methods.rootExpected, {});
      // The old hub's refusal says nothing about the new one; the new hub answers for itself.
      this.setRootRefusal(undefined);
      old?.close();
      // The old socket's close handler returns early once superseded. Run its disconnect flow here.
      if (oldPeer) {
        this.dropHostCertificate(oldPeer);
        oldPeer.closed();
      }
      this.uplinkLost(oldPeer, `left root ${this.rootConnectedAddr ?? "(previous)"} for ${clean}`);
      if (this.tlsContext?.enrol && !this.tlsContext.network) this.startEnrolmentRetry();
      else this.connectRoot();
    } catch (error) {
      // The save and adoption already happened. Do not report a pre-commit refusal.
      this.log(`could not start the Root reconnection: ${(error as Error).message}`);
      this.scheduleReconnect();
    }
    return clean;
  }

  /**
   * The current uplink is gone (closed, or replaced by `setRoot`): forget it and its routing hints,
   * and if it was the online Root run the offline flow — Root record offline, remote agents without
   * a direct route offline, digest take-over (v4-13).
   */
  private uplinkLost(peer: Peer | undefined, why: string): void {
    if (peer) this.detachLog(peer);
    const wasOnline = peer !== undefined && this.uplink === peer;
    this.uplink = undefined;
    this.hints.setRootHints(undefined);
    if (wasOnline) {
      this.setRootOnline(false);
      this.log(why);
    }
  }

  // -------------------------------------------------------------------------
  // Retention and search (docs/specs/v2-5-retention-search.md)
  // -------------------------------------------------------------------------

  /** Both report writers consult the same committed facts before appending. No await in between. */
  private existingResultReport(order: Order, file: string, text: string, author: { agentId: string } | { source: "operator" }): ThreadEnvelope | undefined {
    // Work handed out after the last report needs its own, also in the same words.
    const last = this.facts.lastReport(file, order.orderId);
    if (last && this.views.localTaskChildren(order.threadId, order.orderId).some((child) => handedOutAfter(child, last.at))) return undefined;
    if (!this.store.orderWasDeferred(file, order.orderId)) return this.facts.reportExists(file, order.orderId, text, author);
    if (order.from.host !== this.host) throw new RpcError("not_owner", "report the deferred result on the Order's Host");
    const first = this.facts.firstReport(file, order.orderId);
    if (!first || (first.event.type === "order.reported" && first.event.text === text)) return first;
    // A predecessor could have committed several reports. Preserve retries of those facts.
    const duplicate = this.facts.reportExists(file, order.orderId, text);
    if (duplicate?.event.type === "order.reported" && duplicate.event.text === text) return duplicate;
    if (duplicate) {
      // Legacy aliases are the rare collision case; the hash is not exact text evidence.
      const exact = this.store.readOrderEvents(file, order.orderId).find(({ event }) => event.type === "order.reported" && event.text === text);
      if (exact) return exact;
    }
    throw new RpcError("report_conflict", "a different result is already recorded for this Order; use a follow-up to correct it");
  }

  /**
   * A human owner (or the local operator) writes the final result back to a closed human Order (#197).
   * This is the CLI/MCP/HTTP counterpart of the extension's `cafe_reply(reportThreadId, reportOrderId)`.
   * It records `order.reported { source: "operator" }`, attributed to the owner, never impersonating a
   * Barista, and needs no agent assignment.
   */
  async reportAsOwner(threadId: string, orderId: string, text: string, auth: { ownerKey?: string; operator?: boolean; asMember?: string }): Promise<ReportReceipt> {
    if (typeof threadId !== "string" || !threadId || typeof orderId !== "string" || !orderId) throw new RpcError("bad_request", "threadId and orderId are required");
    if (typeof text !== "string" || !text.trim() || text.length > 12_000) throw new RpcError("bad_request", "report text (up to 12000 characters) is required");
    const order = this.findParentOrder(orderId, threadId);
    if (!order || order.threadId !== threadId) throw new RpcError("not_found", `no Order ${orderId} in thread ${threadId}`);
    if (!isPersonId(order.from.id)) throw new RpcError("not_owner", "only a human Order can receive a result report");
    const humanOwner = auth.ownerKey !== undefined && this.ownsHumanOrder(order, auth.ownerKey);
    if (!humanOwner && (!auth.operator || order.from.host !== this.host)) throw new RpcError("not_owner", "this question was asked from another Cafe home or browser\nnext: report from there, or on the Order's Host with `cafe report --as <member>`");
    if (!this.closingEvent(threadId, orderId)) throw new RpcError("order_open", "reply to the open Order instead");
    const meta = this.metaOf(threadId)!;
    const duplicate = this.existingResultReport(order, meta.file, text, { source: "operator" });
    if (duplicate) return this.saveResultReport(duplicate, false);
    // --as labels a new operator report; a retry does not depend on that member remaining in the registry.
    let targetAgentId: string | undefined;
    if (auth.asMember) {
      const rec = this.registry.all().find((r) => r.address === auth.asMember || r.agentId === auth.asMember || r.name === auth.asMember);
      if (!rec) throw new RpcError("unknown_target", `no registered Barista matches ${auth.asMember}`);
      targetAgentId = rec.agentId;
    }
    const actor: EventActor = humanOwner ? { kind: "human", principalId: "owner" } : { kind: "operator", principalId: "operator" };
    const report: ThreadEnvelope = {
      eventId: ulid(), threadId, orderId, host: this.host, at: Date.now(),
      ...(this.tlsContext?.network ? { eventHostId: this.hostId } : {}),
      actor,
      event: { type: "order.reported", agentId: targetAgentId ?? "operator", source: "operator", text },
    };
    return this.saveResultReport(report, true);
  }

  /** Delete exactly one finished Thread and everything derived from it (#166). Refuses an open
   * Thread (cancel it first) and a Thread this Host did not create, so a stray id cannot remove
   * another Host's history. */
  deleteThread(threadId: string): { threadId: string; bytes: number } {
    // Judge the committed state and do not acknowledge a deletion whose marker is still queued.
    this.store.flushBeforeDurableWrite();
    const meta = this.metaOf(threadId);
    if (!meta) throw this.unknownThread(threadId);
    // v4-20: a copy a person set aside may be deleted here, on a Root or a child.
    const setAside = this.mirrors.mirrorOf(meta)?.state === "set_aside";
    // A set-aside copy skips only the status check; an Order this Host still tracks is never deleted.
    if (this.tracking.get(meta.orderId)?.state.status === "open" || (!setAside && isOpenStatus(meta.status))) {
      throw new RpcError("order_open", "cancel the open Order before deleting the Thread");
    }
    if (!setAside && meta.from.host !== this.host && !this.isRoot) throw new RpcError("not_owner", "delete the Thread on the Host that created it");
    // #401 cross-Home: only the creator's own delete is a fact other Homes act on; a mirror's is local.
    const withdraw = !setAside && meta.from.host === this.host;
    const beforeDelete = setAside ? undefined : () => {
      const observation = observeDeleteDependencies(this.store, meta, (question) => this.clarificationState(question).state === "awaiting");
      if (observation.kind === "incomplete") {
        throw new RpcError("dependency_unverified", "some linked work could not be verified here; the Thread was kept");
      }
      if (observation.kind === "dependent") {
        const { threadId: child, orderId, kind } = observation.witness;
        const question = kind === "clarification" ? this.store.threads.get(child) : undefined;
        const state = kind === "clarification"
          ? `is a question waiting for your answer${question?.parentThreadId ? ` (answer it with \`cafe answer ${question.parentThreadId} ${child} '<answer>'\`, then delete)` : ""}`
          : "is still active";
        throw new RpcError("thread_has_dependents", `Thread ${child}, Order ${orderId} ${state}; the Thread was kept`);
      }
      if (withdraw) this.queueWithdrawal(meta);
    };
    // #319 v17 §3.A: a person's delete is final — its Orders' late rows are refused, never repaired back.
    const bytes = this.removeThreads([meta], "manual", beforeDelete);
    if (withdraw) this.sendWithdrawal(threadId);
    return { threadId, bytes };
  }

  /**
   * Remove these Threads everywhere this Host keeps them: rows and journals, external session
   * mappings, attachment rows and blobs, the search index, the meta cache and mirror marks.
   * One sequence for the by-id delete and the prune.
   */
  private removeThreads(selection: ThreadMeta[] | (() => ThreadMeta[]), reason: "manual" | "retention" = "retention", beforeDelete?: () => void): number {
    let metas: ThreadMeta[] = [];
    const bytes = this.store.deleteThreads(() => (metas = typeof selection === "function" ? selection() : selection), reason, beforeDelete);
    if (!metas.length) return bytes;
    const ids = metas.map((m) => m.threadId);
    this.store.agents.deleteSessions(ids);
    for (const id of ids) {
      this.metas.delete(id);
      this.store.artifacts.deleteForThread(id);
      this.store.search.unindexThread(id);
      rmSync(join(this.store.home, "artifacts", id), { recursive: true, force: true });
    }
    this.mirrors.dropMarks(ids);
    this.receivedRefusals.resolveThreads(ids);
    return bytes;
  }

  /**
   * Finished threads and outcome stats older than `days`. `dryRun` (the default
   * for callers) only reports what would go; nothing is deleted without it off.
   */
  prune(days: number, dryRun: boolean): { dryRun: boolean; cutoff: number; threads: number; bytes: number; agentEvents: number; oldest?: number } {
    const cutoff = Date.now() - days * 24 * 3600_000;
    const select = () => {
      const active = [...this.tracking.values()].filter((t) => t.state.status === "open").map((t) => t.order);
      const open = new Set(active.map((order) => order.threadId));
      return retainDependencyThreads(this.store, this.store.threads.stale(cutoff).filter((m) => !open.has(m.threadId)), active);
    };
    const oldestOf = (rows: ThreadMeta[]) => rows.reduce<number | undefined>((o, m) => (o === undefined || m.createdAt < o ? m.createdAt : o), undefined);
    // The pending-question inventory changes at COMMIT. Preview and sweep must observe the same
    // source of truth; this commits already queued events, but preview writes no pruning state.
    this.store.flushBeforeDurableWrite();
    if (dryRun) {
      const stale = select();
      let bytes = 0;
      for (const m of stale) {
        try {
          bytes += statSync(m.file).size;
        } catch {
          // file already gone
        }
      }
      return { dryRun, cutoff, threads: stale.length, bytes, agentEvents: this.store.agents.countEventsBefore(cutoff), oldest: oldestOf(stale) };
    }
    let stale: ThreadMeta[] = [];
    const bytes = this.removeThreads(() => (stale = select()));
    const agentEvents = this.store.agents.deleteEventsBefore(cutoff);
    if (agentEvents > 0) this.hints.invalidate();
    this.log(`pruned ${stale.length} thread(s), ${agentEvents} stat row(s) older than ${days} day(s)`);
    return { dryRun, cutoff, threads: stale.length, bytes, agentEvents, oldest: oldestOf(stale) };
  }

  // -------------------------------------------------------------------------
  // Introspection
  // -------------------------------------------------------------------------

  daemons(): DaemonRecord[] {
    // Drop refusals nobody repeated for a day, and the records they alone created (#93).
    if (this.refusedPlaintext.size) this.refusals(Date.now(), false);
    // The listening port is only known after the server starts.
    const self = this.daemonRecords.get(this.host);
    if (self) {
      self.url = this.url();
      self.displayName = this.displayName;
      self.aliases = this.hostAliases;
    }
    // A hand-set address wins over what the Host reports about itself (#75): a child behind Docker
    // only knows an address nobody else can reach. It only wins once the Root has proven it reachable
    // though — an unverified pin must not hide the address an online Host is reachable at (#103).
    for (const [host, addr] of Object.entries(this.config.pinnedDaemons)) {
      const rec = this.daemonRecords.get(host);
      if (!rec || !addr) continue;
      const pin = this.pinnedAddress(host)!;
      if (rec.online && this.verifiedAddress(host) !== pin) continue;
      rec.url = pin;
    }
    return [...this.daemonRecords.values()];
  }

  /**
   * What people see (the API, the Web): on a TLS Root, the machines a certificate admits are marked,
   * since removing one of them revokes it. Routing keeps `daemons()`, which reads no bindings.
   */
  daemonsForPeople(list = this.daemons()): DaemonRecord[] {
    // A late address report during shutdown still emits; the store may be closed by then.
    if (!this.isRoot || !this.tlsContext?.network || this.stopped) return list;
    const enrolled = new Set(this.store.hosts.listHostIdentities().filter((b) => b.state === "enrolled").map((b) => b.host));
    return enrolled.size ? list.map((d) => (enrolled.has(d.host) && d.host !== this.host ? { ...d, enrolled: true } : d)) : list;
  }

  /** Hub: keep the machine list for the next start. */
  private saveMachines(): void {
    if (!this.isRoot || this.stopped) return;
    const saved = savedMachines([...this.daemonRecords.values()].filter((d) => d.host !== this.host && !this.refusedPlaintext.get(d.host)?.ownRecord));
    const json = JSON.stringify(saved);
    if (json === this.machinesWritten) return;
    this.store.setKv("machines", saved);
    this.machinesWritten = json;
  }

  private emitDaemons(): void {
    this.saveMachines();
    const list = this.daemons();
    const shown = this.daemonsForPeople(list);
    this.emit("daemons", shown);
    for (const ui of this.uis) ui.notify(Methods.daemonsChanged, shown);
    // Children keep every Daemon's address so they can go direct while the Root is offline (ADR-0004).
    // Only addresses proven reachable from the Root are shared: a child behind Docker reports an
    // address nobody else can use, and broadcasting it broke every direct link once the Root was down (#75).
    if (this.isRoot) {
      const verified = list.map((d) => (d.host === this.host ? d : { ...d, url: this.verifiedAddress(d.host) ?? "" }));
      const rootAddresses = this.rootAddressesForPeers();
      // v10 A4: encoded once for every child (as `broadcastDelta` does), not once per child.
      const verifiedJson = JSON.stringify(verified);
      const movedParams = { addresses: rootAddresses };
      const movedJson = JSON.stringify(movedParams);
      for (const child of this.children.values()) {
        child.notify(Methods.daemonsChanged, verified, verifiedJson);
        child.notify(Methods.rootMoved, movedParams, movedJson);
      }
    }
  }

  /** What the running process is actually using (for `cafe config diff`); never includes the token. */
  runtimeConfig() {
    // Report the CA fingerprint actually in force, so a fingerprint enrolled automatically at
    // startup does not show as a pending change (the file still lags until the next save).
    const { security } = this.config;
    const running = {
      ...this.config,
      mode: this.isRoot ? "root" : "daemon",
      host: this.host,
      security: { ...security, tls: { ...security.tls, caFingerprint: this.tlsContext?.caFingerprint ?? security.tls.caFingerprint } },
    };
    // Listed one by one: the config also holds the network token, which no reader of this gets.
    const { mode, host, displayName, port, advertise, root, router, retention, attachments, discovery } = running;
    return {
      mode, host, displayName, port, advertise, root, router, retention, attachments, discovery, security: running.security,
      // Saved-but-not-applied values, so the CLI and Web can say "restart required"
      // without reading config.yml themselves.
      pending: diffConfig(loadConfig(this.store.home), running),
    };
  }

  /** Machine-level checks for the Web Settings page; the CLI doctor adds extension/skill checks. */
  doctor(webStale = false, webBuildBehind = false): { ok: boolean; checks: Check[] } {
    // Round 89 (#319 v6 P1.4): the view lives in health.ts and is pure. Everything this method
    // does that writes is here, before the snapshot: `daemons()` refreshes this Host's record,
    // `openCopies()` may drop a set-aside mark, and `refusals()` forgets an aged-out refusal with
    // the record it alone created. Those are the lazy-cleanup contract, not read-side effects to
    // move away.
    const known = this.daemons();
    const waiting = this.openCopies().filter((c) => c.mirror?.state === "waiting").map((c) => ({ owner: c.owner, since: c.mirror!.since }));
    let artifacts: DoctorSnapshot["artifacts"];
    try {
      const orphans = this.artifacts.orphans();
      artifacts = { missing: this.artifacts.missingBlobs(), orphanFiles: orphans.files.length, orphanBytes: orphans.bytes };
    } catch (err) {
      this.log(`artifact reconcile failed: ${(err as Error).message}`);
    }
    const refused = this.refusals();
    const legacyHosts = this.isRoot && this.tlsContext
      ? [...this.daemonRecords.keys()].filter((host) => host !== this.host && !this.store.hosts.getHostIdentityByHost(host))
      : undefined;
    const hostAuth = !this.isRoot && this.config.root && this.tlsContext?.network && !this.rootOnline && !this.rootRefusal
      ? { level: "warn" as const, detail: "Root is offline. Direct links can use cached Host bindings until the peer certificate expires.", next: "restore the Root connection to refresh Host bindings and revocations" }
      : undefined;
    let logBytes: number | undefined;
    try {
      const logPath = join(this.store.home, "daemon.log");
      if (existsSync(logPath)) logBytes = statSync(logPath).size;
    } catch {
      // no log yet
    }
    const now = Date.now();
    const offline = known.filter((d) => d.host !== this.host && !d.online).map((d) => {
      const refused = this.protocolRefusalOf(d.host, now);
      return { displayName: d.displayName, host: d.host, ...(refused ? { refused } : {}) };
    });
    const pending = this.runtimeConfig().pending;
    const modelChange = pending.find((value) => value.key === "router.model");
    const snapshot: DoctorSnapshot = {
      host: this.host,
      isRoot: this.isRoot,
      knownMachines: known.length,
      router: { configured: modelChange ? modelChange.file as string | undefined : this.config.router.model, loading: this.routerStartup !== undefined, runningName: this.router.name, runningModel: this.routerModel, lastError: this.lastRouterError },
      rootOnline: this.rootOnline,
      ...(this.rootRefusal && !this.isRoot ? { rootRefusal: this.rootRefusal } : {}),
      rootExpected: this.expectsRoot(),
      configuredRoot: this.rootAddressSetting.address,
      rootConnected: this.rootConnected,
      rootConfigError: this.rootConfigError,
      pending,
      unknownConfig: unknownConfigKeys(this.store.home),
      webStale,
      webBuildBehind,
      waitingCopies: waiting,
      artifacts,
      tls: this.tlsSnapshot(),
      legacyHosts,
      hostAuth,
      refusals: refused,
      failedBaristas: (this.supervisor?.list() ?? []).filter((w) => w.state === "failed").map((w) => ({ dir: w.dir, slot: w.slot, agent: w.agent, lastError: w.lastError, log: w.log })),
      runtimeChanges: this.supervisor?.runtimeChanges(),
      logBytes,
      offlineMachines: offline,
      refusedForgetMs: this.timing.refusedForgetMs,
      now: Date.now(),
    };
    const checks = machineChecks(snapshot);
    const joinAddress = this.joinAddressProblem();
    if (joinAddress) checks.push({ name: "join-address", level: "warn", ...joinAddress });
    return { ok: !checks.some((c) => c.level === "fail"), checks };
  }

  /** The read-only TLS facts `health.tlsCheck` needs; the leaf parse stays here (no new parsing path). */
  private tlsSnapshot(): TlsSnapshot {
    const st = this.tlsStatus();
    const base: TlsSnapshot = { mode: st.mode, port: st.port, network: st.network, waiting: st.waiting, caFingerprint: st.caFingerprint, needsEnrollment: this.tlsNeedsEnrollment, leafCheckIntervalMs: this.timing.leafCheckIntervalMs };
    if (st.mode !== "tls" || !st.network) return base;
    try {
      const leaf = new X509Certificate(this.tlsContext!.current().cert);
      return { ...base, leaf: { validTo: leaf.validTo, missingSans: missingSans(this.tlsContext!.current().cert, this.desiredSans()) } };
    } catch (err) {
      return { ...base, tlsReadError: (err as Error).message };
    }
  }

  private localChildren(threadId: string, limit: number, beforeId?: string): ThreadMeta[] {
    return this.views.localChildren(threadId, limit, beforeId);
  }

  /**
   * #134: children page with an explicit `(createdAt, threadId)` cursor so same-millisecond
   * children are not skipped across a page boundary, and `nextCursor` lets a client reach past the
   * first page instead of reading `partial: true` with no next step.
   */
  async childView(threadId: string, limit: number, beforeId?: string): Promise<{ children: ThreadMeta[]; partial: boolean; nextCursor?: string }> {
    const pageLimit = Math.max(1, Math.min(limit, 200));
    // #414: a cursor this Home cannot place is an error, never a restart at the first page. A child
    // Home may hold only part of the children; then the Root, which holds them all, decides.
    const known = beforeId === undefined || this.store.threads.childCreatedAt(threadId, beforeId) !== undefined;
    const askRoot = !this.isRoot && this.rootOnline && this.metaOf(threadId)?.from.host === this.host;
    if (!known && !askRoot) throw unknownChildCursor(threadId, beforeId!);
    const localPage = known ? this.localChildren(threadId, pageLimit + 1, beforeId) : [];
    const localPartial = localPage.length > pageLimit;
    const local = localPage.slice(0, pageLimit);
    // `all` is the probe page (limit + 1) so `hasMore` is truthful; only `pageLimit` rows go out.
    const pageOf = (all: ThreadMeta[], partial: boolean) => ({
      children: all.slice(0, pageLimit),
      partial: partial || all.length > pageLimit,
      ...(all.length > pageLimit ? { nextCursor: all[pageLimit - 1]!.threadId } : {}),
    });
    // A Root holds every child; so does a machine that uses no hub (Round 165: a standalone's view
    // was called partial, which the Web shows as "in progress, task status incomplete" for good).
    if (this.isRoot || !this.expectsRoot()) return pageOf(localPage, localPartial);
    const parent = this.metaOf(threadId);
    const partialPage = () => ({ children: local, partial: true, ...(local.length ? { nextCursor: local[local.length - 1]!.threadId } : {}) });
    if (parent?.from.host !== this.host || !this.rootOnline) return partialPage();
    try {
      const remote = await this.requestRootView<ThreadMeta[]>("thread/children", { threadId, limit: pageLimit + 1, ...(beforeId ? { beforeId } : {}) }, 2000);
      if (!remote) {
        if (!known) throw unknownChildCursor(threadId, beforeId!);
        return partialPage();
      }
      const byId = new Map(localPage.map((child) => [child.threadId, child]));
      for (const child of remote) {
        const known = byId.get(child.threadId);
        if (child.from.host === this.host && known) continue;
        // The Root may not have this Home's manual deletion. Merge the local exact
        // tombstone without discarding a committed answer reported by either side.
        const question = child.clarification;
        if (question && clarificationProgress(child) !== "accepted" && this.clarificationParentDeleted(child)) {
          const acceptedHere = known?.clarification?.orderId === question.orderId && clarificationProgress(known) === "accepted";
          const state = acceptedHere ? { state: "accepted", expiredReason: undefined } as const
            : { state: "expired", expiredReason: "parent_deleted" } as const;
          byId.set(child.threadId, { ...child, clarification: { ...question, ...state } });
        } else byId.set(child.threadId, child);
      }
      const all = [...byId.values()].sort((a, b) => b.createdAt - a.createdAt || (a.threadId < b.threadId ? 1 : -1));
      return pageOf(all, localPartial || all.length > pageLimit);
    } catch (err) {
      if (!known) throw err instanceof RpcError ? err : unknownChildCursor(threadId, beforeId!);
      return partialPage();
    }
  }

  /** Whether the selected Order was created in this Thread, including earlier turns. */
  hasOrder(threadId: string, orderId: string): boolean {
    return this.findParentOrder(orderId, threadId)?.threadId === threadId;
  }

  private taskOrderMeta(threadId: string, orderId: string): ThreadMeta | undefined {
    const meta = this.metaOf(threadId);
    if (!meta || meta.orderId === orderId) return meta;
    const order = this.findParentOrder(orderId, threadId);
    const closed = this.closingEvent(threadId, orderId)?.event;
    if (order?.threadId !== threadId || closed?.type !== "order.closed") return undefined;
    // #237: `meta.finalReplyAt` describes the latest turn; this projection is about an exact
    // (possibly earlier) Order, so read that Order's own markers from the journal. Round 82: one
    // reverse pass instead of two, over one snapshot of the file.
    const markers = this.store.readOrderResultMarkers(meta.file, orderId);
    return {
      ...meta,
      orderId,
      from: order.from,
      origin: order.origin,
      status: closed.status,
      reportedOrderId: markers.reported ? orderId : undefined,
      reportedAt: markers.reportedAt,
      ...(markers.finalReplyAt !== undefined ? { finalReplyAt: markers.finalReplyAt } : { finalReplyAt: undefined }),
      // Round 120 (#304): an explicit "no result yet" stays true until a report arrives.
      ...(markers.resultPending && !markers.reported ? { resultPending: true as const } : { resultPending: undefined }),
      closedChildren: markers.closedChildren,
      finalReplyChildren: markers.finalReplyChildren,
    };
  }

  currentOrderId(threadId: string): string | undefined {
    return this.metaOf(threadId)?.orderId;
  }

  /** Waiters read reports after the terminal Order stream has ended. Declines stay off HTTP (observer-read pins it). */
  async orderResult(threadId: string, orderId: string) {
    return (await this.readOrderResult(threadId, orderId))?.result;
  }

  /** WS readers bind the entire result to the caller's already-authorized journal. */
  private async readOrderResult(threadId: string, orderId: string, authorized?: ThreadMeta, childVisible?: (child: ThreadMeta) => boolean) {
    const authorizedFile = authorized?.file;
    let meta = this.taskOrderMeta(threadId, orderId);
    if (!meta || (authorizedFile !== undefined && meta.file !== authorizedFile)) return undefined;
    if (!this.isRoot && this.rootOnline && meta.from.host === this.host && isPersonId(meta.from.id)) {
      await this.catchUpReports(meta, orderId);
      meta = this.taskOrderMeta(threadId, orderId) ?? meta;
      if (authorizedFile !== undefined && meta.file !== authorizedFile) return undefined;
    }
    // `--order` / `/result?orderId=` describe that Order only; the Thread-scoped projection is for
    // list/detail of the latest turn.
    const events = this.store.readOrderEvents(meta.file, orderId);
    return projectOrderResult({
      threadId, orderId, meta, events, ...(authorized ? { authorized } : {}),
      children: () => this.views.localTaskChildren(threadId, orderId),
      ...(childVisible ? { childVisible } : {}),
      replyAddress: (agentId) => this.addressOn(meta, agentId),
      declineAddress: (agentId, authorized) => { const address = this.addressOn(authorized, agentId); return address ? { address } : {}; },
    });
  }

  async projectTaskMeta(meta: ThreadMeta, includeRemote = true, clip: ThreadViewClip = "list"): Promise<ThreadMeta> {
    const [projected] = await this.projectTaskMetas([meta], clip);
    if (!includeRemote) return projected;
    const display = await this.childView(meta.threadId, 200);
    return display.partial ? { ...projected, childrenPartial: true } : projected;
  }

  /**
   * #397 (spec 2026-12-19 inbox): what the person holding `ownerKey` must act on, then what they
   * started. Questions come from the in-memory unanswered set (small by design) filtered by the same
   * predicate `cafe answer` authorizes with; Threads by the owner walk. A question that has not
   * reached this Home yet is fetched by the parent's projection (the Root's `questionIds`).
   */
  async inbox(ownerKey: string | undefined, opts: { limit?: number; cursor?: ThreadCursor; asName?: string } = {}): Promise<InboxView> {
    const person = this.ownerPerson(ownerKey);
    if (!person) throw new RpcError("caller_identity_required", "send this client's owner credential to read its inbox");
    // `asName` narrows by the customer name shown to others (display only; ownership decides).
    const page = this.store.threads.ownedBy(this.store.ownerLinks.digestsOf(person), opts.limit ?? 50, opts.cursor, undefined, opts.asName);
    const named = (t: ThreadMeta) => !opts.asName || t.from.address.startsWith(`${opts.asName}@`);
    const threads = await this.projectTaskMetas(page.threads);
    const more = page.next ? { nextCursor: `${page.next.createdAt}:${page.next.threadId}` } : {};
    const base = { threads, hasMore: !!page.next, ...more, ...(page.partial ? { partial: true as const } : {}) };
    // Questions block work, so they lead the first page and are not paged.
    if (opts.cursor) return { questions: [], ...base };
    const asked: Array<{ parent: ThreadMeta; question: ThreadMeta }> = [];
    for (const id of this.store.pendingQuestionIds()) {
      const question = this.metaOf(id);
      if (!question?.parentThreadId || !this.answerableQuestion(question, person)) continue;
      const parent = this.metaOf(question.parentThreadId);
      if (parent && named(parent)) asked.push({ parent, question });
    }
    asked.sort((a, b) => b.question.createdAt - a.question.createdAt || (a.question.threadId < b.question.threadId ? 1 : -1));
    const shown = asked.slice(0, INBOX_QUESTIONS);
    const [parents, questions] = await Promise.all([this.projectTaskMetas(shown.map((q) => q.parent)), this.projectTaskMetas(shown.map((q) => q.question))]);
    return {
      questions: shown.map((_, i) => ({ parent: parents[i]!, question: questions[i]! })),
      ...(asked.length > shown.length ? { questionsOmitted: asked.length - shown.length } : {}),
      ...base,
    };
  }

  async projectTaskMetas(metas: ThreadMeta[], clip: ThreadViewClip = "list"): Promise<ThreadMeta[]> {
    return this.views.projectTaskMetas(metas, clip);
  }

  private rootTaskStatuses(parents: TaskParent[]): Promise<TaskStatusRow[] | undefined> {
    return this.requestRootView<TaskStatusRow[]>(Methods.threadTaskStatuses, { parents }, 3000);
  }

  /** Read-only RPCs may fall back to the caller's local view when the Root cannot answer. */
  private async requestRootView<T>(method: string, params: object, timeoutMs: number): Promise<T | undefined> {
    if (!this.rootOnline || !this.uplink) return undefined;
    try {
      return await this.uplink.request<T>(method, params, timeoutMs);
    } catch {
      return undefined;
    }
  }

  /**
   * #176: an Order whose target is a team's front door (the roster's orchestrator), whether it got
   * there through the team route or by the orchestrator's name. Roster evidence first; the routing
   * reason is only the fallback for a target the registry no longer knows.
   */
  private isFrontDoorOrder(meta: ThreadMeta): boolean {
    for (const id of meta.targets ?? []) {
      const rec = this.registry.get(id);
      if (!rec?.team || !rec.teamChannel) continue;
      const roster = this.rosterBook.get(rosterKey({ host: rec.host, team: rec.team, channel: rec.teamChannel }));
      const member = roster?.members.find((m) => m.name === (rec.member ?? rec.name));
      if (member ? isOrchestratorDuty(member.duty) : isOrchestratorDuty(rec.duty)) return true;
    }
    return (meta.reason ?? "").includes("front door");
  }

  /**
   * #244: whether a clarification can still be answered right now. Derived on every read so a
   * member that comes back makes an `expired` clarification `awaiting` again without a repair job.
   * Only the Host that holds the Thread can judge this (it owns the registry for local members and
   * the roster evidence for remote ones), and a read on another Host does not fabricate a verdict.
   */
  private clarificationState(meta: ThreadMeta): { state: "awaiting" | "accepted" | "expired"; expiredReason?: NonNullable<ThreadMeta["clarification"]>["expiredReason"] } {
    if (!meta.clarification) return { state: "awaiting" };
    if (meta.turns > 1) return { state: "accepted" };
    if (this.answeredClarification(meta)) return { state: "accepted" };
    if (this.clarificationParentDeleted(meta)) return { state: "expired", expiredReason: "parent_deleted" };
    // The verdict is only ours to make where the asker's registry/roster evidence lives. A Host
    // that does not hold the parent Thread merely has a replica of the child and cannot judge it;
    // the Host that holds the parent can (that is also the only Host where a person may answer).
    const parent = this.linkedParent(meta);
    if (parent?.from.host !== this.host && !this.isRoot) return { state: "awaiting" };
    // #294: the same predicate `answerClarification()` refuses with: a cancelled parent makes the
    // question permanently unanswerable, so no view may still offer `cafe answer` for it.
    if (parent && this.parentCancelled(parent)) return { state: "expired", expiredReason: "parent_cancelled" };
    return this.liveRequester(meta.from) ? { state: "awaiting" } : { state: "expired", expiredReason: "asker_offline" };
  }

  private clarificationParentDeleted(meta: ThreadMeta): boolean {
    return !!meta.parentThreadId && !!meta.parentOrderId && this.store.manuallyDeletedOrder(meta.parentThreadId, meta.parentOrderId);
  }

  /** #294: the parent Order of a clarification was cancelled (its answer can no longer be used). */
  private parentCancelled(parent: { threadId: string; orderId: string }): boolean {
    const close = this.closingEvent(parent.threadId, parent.orderId);
    return close?.event.type === "order.closed" && close.event.status === "cancelled";
  }

  /** An answer Order is journaled for this clarification (the durable acceptance record). */
  private answeredClarification(meta: ThreadMeta): boolean {
    return !!this.facts.clarificationAnswer(meta.file);
  }

  // ---- v4-20: copies of another Host's open Order (#154 step 2) --------------------------------
  // The rules live in mirrors.ts (Round 88); this class only supplies the facts they cannot read.
  /** Child: the Root's view of which Hosts are online (from `daemons/changed`). */
  private rootDaemonsOnline = new Map<string, boolean>();

  /** Is the owner online? A child without its Root cannot know (`unknown` never makes a copy wait). */
  ownerState(host: string): "online" | "offline" | "unknown" {
    if (host === this.host) return "online";
    if (this.isRoot) return this.daemonRecords.get(host)?.online ? "online" : "offline";
    if (!this.rootOnline) return "unknown";
    if (host === this.rootHost) return "online";
    return this.rootDaemonsOnline.get(host) ? "online" : "offline";
  }

  private noteHostSeen(host: string | undefined, force = false, at = Date.now()): void {
    if (this.stopped) return;
    this.mirrors.noteSeen(host, force, at);
  }

  mirrorOf(meta: ThreadMeta): ThreadMeta["mirror"] {
    return this.mirrors.mirrorOf(meta);
  }

  private openCopies(): Array<{ meta: ThreadMeta; owner: string; mirror: ThreadMeta["mirror"] }> {
    return this.mirrors.openCopies((id) => this.metas.get(id));
  }

  /**
   * v4-20: set this Host's copy of another Host's open Order aside. Local, reversible, and never an
   * event: the owner is not told, nothing is closed, and the owner coming back makes it live again.
   */
  abandonCopy(threadId: string, by = "local"): { threadId: string; owner: string; at: number } {
    return this.mirrors.abandonCopy(threadId, by, (id) => this.metaOf(id), (code, message) => new RpcError(code, message));
  }

  /** v4-20 bulk form: every waiting copy owned by `host`; a dry run unless `yes`. */
  abandonCopies(host: string, yes: boolean): { host: string; threads: string[]; applied: boolean } {
    return this.mirrors.abandonCopies(host, yes, (id) => this.metas.get(id), (id) => this.metaOf(id), (code, message) => new RpcError(code, message));
  }

  threadView(meta: ThreadMeta, clip: ThreadViewClip): ThreadMeta {
    return this.views.threadView(meta, clip);
  }

  snapshot(channel?: string) {
    const started = performance.now();
    const result = {
      host: this.host,
      displayName: this.displayName,
      aliases: this.hostAliases,
      isRoot: this.isRoot,
      rootOnline: this.rootOnline,
      ...(this.rootRefusal && !this.isRoot ? { rootRefusal: this.rootRefusal } : {}),
      router: this.router.name,
      ...(this.routerModel ? { routerModel: this.routerModel } : {}),
      ...(this.lastRouterError ? { routerError: this.lastRouterError } : {}),
      registryVersion: this.registry.version,
      agents: this.registry.all(),
      daemons: this.daemonsForPeople(),
      // The stored rows. `snapshotView()` projects them once; projecting here too was a second
      // clarification/mirror derivation per row that the projection immediately redid (#319 v9 B1).
      threads: this.store.threads.list(200, { channel }),
    };
    this.stats.snapshotMs = performance.now() - started;
    return result;
  }

  /** `GET /api/snapshot`: the header plus the 200 newest Threads as list views with task status. */
  async snapshotView(channel?: string): Promise<SnapshotView> {
    const started = performance.now();
    const snap = this.snapshot(channel);
    const rootExpected = this.expectsRoot();
    const threads = await this.projectTaskMetas(snap.threads, "list");
    this.stats.snapshotMs = performance.now() - started;
    return { ...snap, rootExpected, threads };
  }

  private async catchUpReports(meta: ThreadMeta, orderId?: string): Promise<void> {
    const link = this.uplink!;
    try {
      const reports = await link.request<ThreadEnvelope[]>("thread/reports", { threadId: meta.threadId, orderId }, 2000);
      for (const env of reports) {
        if (env.threadId !== meta.threadId || (orderId && env.orderId !== orderId) || env.event.type !== "order.reported") continue;
        if (!this.store.findEventById(meta.file, env.eventId)) this.recordEvent(env, { from: link, skipTrack: true });
      }
    } catch {
      // Local reports remain readable while Root is unavailable.
    }
  }

  async linkedThreadDetail(threadId: string, opts: { limit?: number; before?: string; heartbeats?: boolean }) {
    const local = this.thread(threadId, opts);
    if (this.isRoot || !this.rootOnline) return local;
    if (!local || (local.meta.parentThreadId && local.meta.from.host !== this.host)) {
      const remote = await this.requestRootView<ThreadDetailRead>("thread/linked-detail", {
        threadId, ...opts, ...(opts.before ? { verifyCursor: true } : {}),
      }, 2000);
      if (!remote || !opts.before) return remote ?? local;
      // A newer Root may be behind this Host. An older Root's empty page proves neither a miss
      // nor a valid first-event cursor. Never discard a cursor that resolved locally for either.
      if (remote.cursorStatus === "found" || (remote.cursorStatus === undefined && remote.events.length > 0)) return remote;
      if (local?.cursorStatus === "found") return local;
      return remote.cursorStatus === "missing" ? remote : { ...remote, cursorStatus: "unverified" as const };
    }
    if (local.meta.from.host === this.host && local.meta.from.id && isPersonId(local.meta.from.id)) {
      await this.catchUpReports(local.meta);
      return this.thread(threadId, opts);
    }
    return local;
  }

  thread(threadId: string, opts: ThreadPageOptions = {}): ThreadDetailRead | undefined {
    return this.views.thread(threadId, opts);
  }

  /**
   * The `order.closed` event of one Order, read straight from the Thread's JSONL. A follower needs it
   * even when the turn is older than the bounded tail page that `thread()` returns — otherwise an SSE
   * stream for an old turn replays filler and never ends (#31). Every terminal path closes, so this
   * one event ends the wait.
   *
   * Reads from the end until the close, so the live path still avoids it: an Order still tracked here is open.
   */
  closingEvent(threadId: string, orderId: string): ThreadEnvelope | undefined {
    const live = this.tracking.get(orderId);
    if (live && live.state.status === "open") return undefined;
    const meta = this.metaOf(threadId);
    return meta && this.store.readOrderClose(meta.file, orderId);
  }

  /** Disconnect an Agent (web UI "kick"). Remote Agents are kicked via the Root. */
  kick(agentId: string): void {
    const local = this.agents.get(agentId);
    if (local) return local.close();
    const rec = this.registry.get(agentId);
    if (!rec) throw new RpcError("not_found", `unknown agent ${agentId}`);
    if (this.isRoot) this.children.get(rec.host)?.notify("agent/kick", { agentId });
    else if (this.rootOnline) this.uplink!.notify("agent/kick", { agentId });
    else throw new RpcError("root_unreachable", "root offline");
  }

  private clearBackgroundTimers(): void {
    clearTimeout(this.reconnectTimer);
    // Optional: a constructor that threw may not have created the service yet (review I3).
    this.hints?.stop();
    this.linkTable?.stop();
    this.retention?.stop();
    clearInterval(this.stagingTimer);
    clearTimeout(this.closedHistoryTimer);
    this.digests?.stop();
    clearInterval(this.lagTimer);
    clearInterval(this.leafTimer);
    clearTimeout(this.enrolTimer);
  }

  /**
   * Round 96 (#319 v12 A5): the registry cache has one reader — a child Host's start, which shows
   * the Root's Agents from it until the Root resyncs the registry. The Root never writes it, and a
   * child folds the changes (every Order start and finish changes an Agent's `activeOrders`) into
   * one snapshot every REGISTRY_CACHE_MS and at stop. Version and records are written together, so
   * the cache is always a consistent, possibly older, snapshot; older only means a larger resync.
   */
  private registryCacheTimer?: ReturnType<typeof setTimeout>;
  private scheduleRegistryCache(): void {
    if (this.isRoot || this.registryCacheTimer) return;
    this.registryCacheTimer = setTimeout(() => this.flushRegistryCache(), REGISTRY_CACHE_MS);
    this.registryCacheTimer.unref?.();
  }
  private flushRegistryCache(): void {
    clearTimeout(this.registryCacheTimer);
    this.registryCacheTimer = undefined;
    try {
      this.store.saveRegistry(this.registry.version, this.registry.all());
    } catch (err) {
      this.log(`registry cache write failed: ${(err as Error).message}`);
    }
  }

  stop(): void {
    try {
      // Their connections close after the store does, so this is the last chance to note when they were seen.
      for (const host of this.children.keys()) Object.assign(this.daemonRecords.get(host) ?? {}, { lastSeenAt: Date.now() });
      this.saveMachines();
    } catch (err) {
      this.log(`machine list not written at stop: ${(err as Error).message}`);
    }
    this.stopped = true;
    this.forwards.close();
    for (const claim of this.terminalClaims.values()) clearTimeout(claim.timer);
    for (const stop of this.linkWatchers) stop();
    this.linkWatchers.clear();
    this.registry.removeAllListeners();
    this.removeAllListeners();
    this.clearBackgroundTimers();
    // Round 89 (#319 v6 P1.5): one owner clears every Order timer, including the armed markers.
    for (const t of this.tracking.values()) this.orders.clearAll(t);
    // A failed recovery may have been caused by a persistent write error. Do not let a second
    // write failure retain the connection or leave scheduled Order work behind.
    try {
      try {
        this.logReceiver?.stop();
      } catch (err) {
        this.log(`log positions not written at stop: ${(err as Error).message}`);
      }
      this.flushMetas();
      if (this.registryCacheTimer) this.flushRegistryCache();
      this.artifacts.stop();
    } finally {
      this.linkTable.closeAll();
      this.uplinkSocket?.close();
      for (const p of this.agents.values()) p.close();
      for (const p of this.children.values()) p.close();
      this.store.close();
    }
  }
}

