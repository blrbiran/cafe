import { EventEmitter } from "node:events";
import { Agent as HttpsAgent } from "node:https";
import { createHash, randomBytes, randomUUID, timingSafeEqual, X509Certificate } from "node:crypto";
import { chmodSync, closeSync, createReadStream, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, rmdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { dirname, join, resolve } from "node:path";
import { ulid } from "ulid";
import WebSocket from "ws";
import { pushBounded } from "./bounded.ts";
import { watchLiveness, type LivenessWatch } from "./liveness.ts";
import { discoverRoots } from "./discovery.ts";
import { checkServerIdentity, type PeerCertificate } from "node:tls";
import { tlsAddressOf } from "./tls/bootstrap.ts";
import { hostIdFromCertificate, keyFingerprintOf, keyFingerprintOfPublicKey, localAddresses, missingSans, sanCovers, sanList, verifyHostRenewal } from "./tls/certs.ts";
import { routingStats as computeRoutingStats } from "./routing-stats.ts";
import { readProcessGroup } from "./proc/processStart.ts";
import { canonicalPathOrMissing, readPathGrants, revokeMemberPath, validateMemberPath, type PathGrant } from "./team-paths.ts";
import { rosterDrift } from "./team-drift.ts";
import { memberLaunchHash } from "@cafe/protocol/cafe-file";
import { hintsFromSummary } from "./hints.ts";
import {
  ACK_TIMEOUT_MS,
  AgentIdentity,
  BROADCAST_DEADLINE_MS,
  CreateOrderParams,
  DEFAULT_CHANNEL,
  CURRENT_FEATURES,
  RESERVED_ASSIGNMENT_FEATURES,
  RESERVED_DELIVERY_FEATURES,
  HEARTBEAT_INTERVAL_MS,
  HEARTBEAT_MISSES,
  InitializeParams,
  DEFAULT_THREAD_PAGE,
  MAX_ORDER_DEPTH,
  Methods,
  PROTOCOL_VERSION,
  RegistryDelta,
  channelsOf,
  compactHistoryText,
  formatAddress,
  isOrchestratorDuty,
  memberAccess,
  type AccessMember,
  ChannelName,
  parseAddress,
  orderReplyView,
  projectTaskStatus,
  projectThreadTaskStatus,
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
  type Party,
  type RoutingDecision,
  type RoutingHint,
  ThreadEnvelope,
  type ThreadEventBody,
  recordedAddresses,
  MAX_EARLIER_ADDRESSES,
  type ThreadMeta,
  TeamRecord,
  type TeamSpec,
  type ChannelDigest,
  type TeamContext,
  type TeamRosterEntry,
  type TeamRosterUpdate,
  TeamLaunchSpec,
  TeamRosterAckRequest,
  type TeamRosterAckResult,
  TeamRosterStateRequest,
  type TeamRosterStateResult,
  renderTeamPlaybook,
  SUBTHREAD_REPLY_CHARS,
  canonicalJson,
} from "@cafe/protocol";
import { closeNames, didYouMean } from "./suggest.ts";
import { Peer, RpcError } from "@cafe/protocol/peer";
import { type CafeConfig, diffConfig, loadConfig, saveConfig } from "./config.ts";
import { HINT_WINDOW_MS, computeHints, identityOf, orderKeywords } from "./hints.ts";
import { Registry } from "./registry.ts";
import { LlmRouter, RulesRouter, piComplete, type Router } from "./router.ts";
import { Store, type HostInviteRecord, type MissingEventAuthority, type StoredArtifact } from "./store.ts";
import { allowsEventAfterClose, prepareEventDisposition } from "./event-preparation.ts";
import { projectFollowupEvent, recoverFollowupBatch } from "./followup-outcome.ts";
import { summarize } from "./summary.ts";
import { describeFetchError } from "./net-errors.ts";

/** A roster is unique per (host, team, channel): two same-named teams on one Host may differ by channel (v4-13, #108). */
/** #275: names a person uses by default (`cafe ask --as` defaults to `cli`; the Web posts as `web`). */
const PERSON_LABELS = new Set(["cli", "web"]);
const rosterKey = (t: { host: string; team: string; channel: string }): string => `${t.host}/${t.team}/${t.channel}`;
const OwnershipKey = AgentIdentity.shape.resumeAgentId.unwrap().regex(/^[0-9a-f]{64}$/);
const ownershipDigest = (key: string): string => createHash("sha256").update(key).digest("hex");

function attachmentMetadata({ id, name, mime, size, sha256, host }: StoredArtifact): Attachment {
  return { id, name, mime, size, sha256, host };
}

function assignmentHash(order: Order, targetAgentId: string, targetHostId: string): string {
  // Hash the JSON wire shape so omitted optional properties match on reload and at the recipient.
  const wire = JSON.parse(JSON.stringify({ order, targetAgentId, targetHostId }));
  return createHash("sha256").update(canonicalJson(wire)).digest("hex");
}

function loadOperatorDigest(home: string, store: Store, log?: (message: string) => void): string {
  const file = join(home, "operator.key");
  const priorDigest = store.getKv<string>("operator-key-digest");
  if (!existsSync(file)) {
    if (priorDigest) throw new Error(`operator key is missing from ${file}; restore it from backup before starting Cafe, or run \`cafe operator reset --yes\` to abandon this Host's operator authority`);
    try {
      writeFileSync(file, randomBytes(32).toString("hex"), { flag: "wx", mode: 0o600 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  const key = readFileSync(file, "utf8");
  if (!/^[0-9a-f]{64}$/.test(key)) throw new Error(`invalid Cafe operator key at ${file}; restore it from backup or run \`cafe operator reset --yes\``);
  // A loose permission bit is a recoverable fault: tighten it and keep running rather than
  // refusing to start (#216).
  if ((statSync(file).mode & 0o077) !== 0) {
    chmodSync(file, 0o600);
    log?.(`tightened ${file} permissions to 0600`);
  }
  const digest = ownershipDigest(key);
  if (priorDigest && priorDigest !== digest) throw new Error(`Cafe operator key does not match its stored digest; restore it from backup or run \`cafe operator reset --yes\` to abandon this Host's operator authority`);
  if (!priorDigest) store.setKv("operator-key-digest", digest);
  return digest;
}

/** Generate a fresh operator key, verifying the caller against the current one unless reset is explicit. */
function writeOperatorKey(home: string, store: Store, log: (message: string) => void, opts: { currentKey?: string; reset?: boolean }): string {
  let digest = "";
  try { digest = loadOperatorDigest(home, store, log); }
  catch (error) {
    if (!opts.reset) throw error;
    log(`resetting the operator key: ${(error as Error).message}`);
  }
  if (!opts.reset && ownershipDigest(opts.currentKey ?? "") !== digest) {
    throw new RpcError("unauthorized", "operator key rotation requires the current local operator credential");
  }
  const file = join(home, "operator.key");
  const key = randomBytes(32).toString("hex");
  const staged = `${file}.${Date.now()}.tmp`;
  try {
    writeFileSync(staged, key, { mode: 0o600, flag: "wx" });
    renameSync(staged, file);
  } catch (error) {
    try { unlinkSync(staged); } catch { /* the staged copy may already be gone */ }
    throw error;
  }
  const next = ownershipDigest(key);
  store.setKv("operator-key-digest", next);
  log(`rotated ${file}`);
  return next;
}

export interface DaemonOptions {
  config: CafeConfig;
  home: string;
  /** cafe release, exchanged in `initialize` (default "dev"). */
  version?: string;
  /** Override the router (tests inject a fake LLM). */
  router?: Router;
  /** Build the LLM router for a configured model (tests inject a fake). */
  routerFactory?: (model: string) => Promise<Router>;
  /** Enable reserved strict relay capabilities only in isolated acceptance fixtures. */
  assignmentRelayFixture?: boolean;
  /** Enable the reserved Root roster CAS API in isolated acceptance tests. */
  rosterAckFixture?: boolean;
  /** K1b D: isolated request-adjudication records and the read-only lookup. */
  requestLookupFixture?: boolean;
  /** K1b C: isolated durable assignment-delivery obligations and receipts. */
  deliveryFixture?: boolean;
  /** Override the timing constants (tests). */
  timing?: Partial<Timing>;
  /** A managed startup has not yet run the local legacy Order recovery pass. */
  recoveringOrders?: boolean;
  /** Explicit test-fixture override; production config cannot enable the reserved CAS capability. */
  testTeamRosterAckFeature?: boolean;
  log?: (msg: string) => void;
}

interface RosterCasDesired {
  roster: TeamRecord;
  contentHash: string;
  tombstones: TeamRecord[];
}

interface RosterCasAcknowledged extends RosterCasDesired {
  revision: number;
}

interface TeamRosterCasState {
  rosterRootId: string;
  rosterDir: string;
  status: "publish_pending" | "acknowledged" | "revision_conflict";
  acknowledged?: RosterCasAcknowledged;
  desired: RosterCasDesired;
  pending?: TeamRosterAckRequest;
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

/** Re-discovery of an orphaned child: start often, back off, and give up after a few minutes (#104). */
const DISCOVERY_MIN_MS = 30_000;
const DISCOVERY_MAX_MS = 5 * 60_000;
const DISCOVERY_MAX_TRIES = 6;

/** Recompute hints at least this often even without new outcomes, so time decay shows. */
const HINTS_MAX_AGE_MS = 3600_000;

/** Live delivery state of one Order on its origin Daemon. */
interface Tracking {
  order: Order;
  creation: OrderAssignmentDelivery["creation"];
  /** Durable, target-specific assignment records, reused for every transport retry. */
  assignments: Map<string, OrderAssignmentDelivery>;
  /** A damaged/unreadable append cannot authorize a fresh assignment to this target. */
  uncertainAssignments?: Set<string>;
  /** Anonymous protocol customers own their Orders for the lifetime of their connection. */
  customerPeer?: Peer;
  status: "open" | "done" | "failed" | "cancelled";
  /** Any final reply received for this Order. */
  replied: boolean;
  decision?: RoutingDecision;
  /** per-target state */
  targets: Map<string, "pending" | "acked" | "done" | "failed">;
  candidates: string[];
  timers: Map<string, ReturnType<typeof setTimeout>>;
  deadlineAt?: number;
  deadline?: ReturnType<typeof setTimeout>;
  /** #181: last ack/heartbeat/reply; the idle deadline is measured from here, not from creation. */
  lastProgressAt?: number;
  /** #181: the absolute upper bound, never extended by progress. */
  hardDeadlineAt?: number;
  /** Multicast/broadcast: after the first final answer, when to skip silent targets. */
  grace?: ReturnType<typeof setTimeout>;
}

interface OwnerAssignmentChange {
  order: Order;
  creationEventId: string;
  assignment: OrderAssignmentReference;
}

type RecordEventOptions = { skipTrack?: boolean; from?: Peer; replaying?: boolean };
type AssignmentAppendWitness = { state: ReturnType<Store["confirmAssignmentAppend"]> };
type WrittenEvent = {
  kind: "appended" | "live-only" | "unlogged";
  env: ThreadEnvelope;
  meta: ThreadMeta | undefined;
  tracking: Tracking | undefined;
};

/** Metadata keeps only recent reply/decline summaries; the JSONL log has the full history. */
const MAX_META_REPLIES = 50;
const MAX_META_DECLINES = 50;
/** Attachments of every turn, listed on the Thread (deduplicated by id). */
const MAX_META_ATTACHMENTS = 50;
/** Backfill reads a little before the outage began, for clock skew between Hosts (#31). */
const BACKFILL_SKEW_MS = 10 * 60_000;

/**
 * #261: events that change what an observer can see. `order.heartbeat` (and any other lease-only
 * event) is deliberately absent: it renews liveness, not content, so it must not re-enter a digest.
 */
const CONTENT_ACTIVITY_EVENTS = new Set<string>([
  "order.created",
  "order.replaced",
  "order.delivered",
  "order.acked",
  "order.replied",
  "order.overridden",
  "order.final-accepted",
  "order.declined",
  "order.failed",
  "order.reported",
  "order.cancelled",
  "order.closed",
  "subthread.closed",
  "order.routed",
]);
/** Events per threadBackfill request, so a long outage is not one huge frame. */
const BACKFILL_BATCH = 500;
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

type CreatedOrder = { orderId: string; threadId: string; decision: RoutingDecision };

/** K1b D: Thread/Order IDs frozen before the first append so a lost response can be adjudicated. */
type ReservedRequestIds = { threadId: string; orderId: string };
type CallerPrincipal = { kind: "human" | "connector" | "agent"; principalId: string };

/** K1b D: the answer to a read-only request lookup. Nothing here creates an Order. */
export type RequestLookupResult =
  | { state: "responded"; response: unknown }
  | { state: "committed"; threadId: string; orderId: string }
  | { state: "unwritten"; threadId?: string; orderId?: string }
  | { state: "unresolved" }
  | { state: "not_found" };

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

/**
 * One Daemon per Host. With `config.mode === "root"` it is also the Root Daemon:
 * it owns the authoritative Registry and relays every Order (ADR-0001, ADR-0002).
 */
/** v4-24: a headless member's effective access on its roster entry (none for a terminal). */
function effectiveAccessEntry(member: AccessMember, roster: readonly AccessMember[]): { access?: "read-only" | "write" } {
  const { access } = memberAccess(member, roster);
  return access === "host-managed" ? {} : { access };
}

/** v4-26: a digest reply preview: replies longer than this keep their head and tail. */
const DIGEST_PREVIEW_CHARS = 400;
/** v4-26 (#289): first 120 + last 280 chars, so a failure at the end of a long reply is visible. */
export function digestPreview(text: string): string {
  if (text.length <= DIGEST_PREVIEW_CHARS) return text;
  const head = text.slice(0, 120).replace(/[\uD800-\uDBFF]$/, "");
  const tail = text.slice(-280).replace(/^[\uDC00-\uDFFF]/, "");
  return `${head} … ${tail}`;
}

/** #292: how much of a result report the Thread row keeps (the journal has all of it). */
const REPORT_META_CHARS = 4000;

/** r55 (#292): the stored result report answers the Thread's current Order, not an earlier turn. */
function currentFinalReport(meta: ThreadMeta): boolean {
  return !!meta.finalReport && meta.finalReport.orderId === meta.orderId;
}

export class Daemon extends EventEmitter<DaemonEvents> {
  readonly config: CafeConfig;
  readonly store: Store;
  private operatorKeyDigest: string;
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
     * Root only: issue a leaf for a child Host (has the CA key). Absent on a child, which asks the
     * Root for one over TLS with its token (`POST /api/tls/leaf`). `publicKey` (SPKI PEM) makes a
     * reissue keep the caller's key, so a peer's pin on that Host still matches.
     */
    issue?(sans: string[], publicKey?: string): Promise<{ cert: string; key: string }>;
    issueHost?(sans: string[], hostId: string, publicKey: string): Promise<{ cert: string; key: string }>;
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
  /** Orders originated here. */
  private tracking = new Map<string, Tracking>();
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
  /** v4-11 team rosters by `<host>/<team>`; the Root is authoritative and children replicate. */
  private teamRecords = new Map<string, TeamRecord>();
  /** Channels already reported as used by more than one team (one log line per channel). */
  private teamConflicts = new Set<string>();
  /** Tombstoned rosters already explained in the log (one line per roster, not per reconnect). */
  private teamRemovedLogged = new Set<string>();
  /** When a child takes over digests after losing the Root, new channels start from here (v4-13). */
  private digestTakeoverAt?: number;
  /** Rosters survive a daemon restart; the Root replays them on reconnect. */
  private teamsFile: string;
  private loadedTeamRecords = false;
  /** Child-side durable CAS cursor and exact in-flight request, keyed by stable rosterRootId. */
  private teamRosterCasStates: Record<string, TeamRosterCasState> = {};
  private rosterCasSending = new Set<string>();
  private readonly testTeamRosterAckFeature: boolean;

  /** Root side: connected child Daemons by host. */
  private children = new Map<string, Peer>();
  private daemonRecords = new Map<string, DaemonRecord>();
  /** Child side: uplink to the Root. */
  private uplink?: Peer;
  private uplinkSocket?: WebSocket;
  private reconnectDelay = 0;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private stopped = false;
  /** Set by `drain` for a controlled update: new Orders are refused until restart. */
  private draining = false;
  private recoveringOrders: boolean;
  private rootHost?: string;
  /** cafe release of the Root, from the last handshake. */
  private rootVersion?: string;
  private rootDisplayName?: string;
  /** Features the connected Root advertises (v4-12); absent/empty = an older Root. */
  private rootFeatures: string[] = [];
  /** Reserved assignment relay protocol is available only to explicit fixture instances. */
  private readonly assignmentRelayFixture: boolean;
  private readonly requestLookupFixture: boolean;
  private readonly deliveryFixture: boolean;
  private readonly rosterAckFixture: boolean;
  /** One log line while a roster cannot be published to an old Root (v4-12 D8). */
  private teamLocalLogged = false;

  /** Routing hints computed from this Daemon's own outcomes (agent_events). */
  private localHints: Record<string, RoutingHint> = {};
  private localHintsAt = 0;
  private hintsDirty = true;
  /** Child side: the network-wide hints last pushed by the Root. */
  private rootHints?: Record<string, RoutingHint>;
  private pushedHints = "";
  private hintsTimer?: ReturnType<typeof setInterval>;

  // Direct links between Daemons, used only while the Root is offline (ADR-0004).
  /** host → ws URL of other Daemons, learned from the Root and kept across restarts. */
  private peerUrls = new Map<string, string>();
  /** Outgoing direct links by host. */
  private links = new Map<string, { peer: Peer; ws: WebSocket; lastUsed: number }>();
  private linking = new Map<string, Promise<Peer>>();
  /** Direct links taking part in each Thread (both directions). */
  private threadLinks = new Map<string, Set<Peer>>();
  /** Threads that went direct while the Root was offline; sent to the Root when it is back. */
  /** Threads the Root missed while it was offline → when that began (ms; 0 = the whole Thread). */
  private backfill = new Map<string, number>();
  private linkSweep?: ReturnType<typeof setInterval>;
  private pruneTimer?: ReturnType<typeof setTimeout>;
  private pruneInterval?: ReturnType<typeof setInterval>;
  /** Reply/Order attachments whose origin was unreachable: retry until pulled (v4-1 phase 2). */
  private pendingPulls = new Map<string, { a: Attachment; threadId: string; attempts?: number }>();
  private pullTimer?: ReturnType<typeof setInterval>;
  private stagingTimer?: ReturnType<typeof setInterval>;
  private digestTimer?: ReturnType<typeof setInterval>;
  private digestSeq = 0;
  /** channel → last digest timestamp. Persisted: a restarted daemon must not re-emit stored activity. */
  private digestSince = new Map<string, number>();
  /** #132: the last Thread a channel's digest covered at `digestSince` (the cursor's tie-breaker). */
  private digestSinceThread = new Map<string, string>();
  /** v4-25: the waiting set last sent per channel, so a steady dialog is not re-sent every interval. */
  private digestWaitingSig = new Map<string, string>();
  private followupProjectionTimer?: ReturnType<typeof setInterval>;
  private followupProjectionCursor?: { createdAt: number; threadId: string };

  constructor(opts: DaemonOptions) {
    super();
    this.recoveringOrders = opts.recoveringOrders ?? false;
    this.config = opts.config;
    this.version = opts.version ?? "dev";
    this.assignmentRelayFixture = opts.assignmentRelayFixture === true;
    this.rosterAckFixture = opts.rosterAckFixture === true;
    this.isRoot = opts.config.mode === "root";
    this.host = opts.config.host;
    this.displayName = opts.config.displayName ?? opts.config.host;
    this.hostAliases = [...opts.config.aliases];
    this.hostLegacyAliases = [...(opts.config.legacyAliases ?? [])];
    this.requestLookupFixture = opts.requestLookupFixture === true;
    this.deliveryFixture = opts.deliveryFixture === true;
    this.store = new Store(opts.home, { requestRecords: this.requestLookupFixture, deliveryObligations: this.deliveryFixture });
    try {
      this.operatorKeyDigest = loadOperatorDigest(opts.home, this.store, opts.log ?? ((m) => console.error(`[cafe] ${m}`)));
      this.testTeamRosterAckFeature = opts.testTeamRosterAckFeature === true;
      this.teamRosterCasStates = this.store.getKv<Record<string, TeamRosterCasState>>("teamRosterCas") ?? {};
      this.hostId = this.store.getHostIdentityByHost(this.host)?.hostId ?? this.host;
      this.rootHostId = this.isRoot ? this.hostId : this.store.getKv<string>("rootHostId");
      this.rootBindings = new Map((this.store.getKv<HostIdentity[]>("rootHostBindings") ?? []).map((binding) => [binding.hostId, binding]));
      this.teamsFile = join(opts.home, "teams.json");
      try {
        const records: unknown = JSON.parse(readFileSync(this.teamsFile, "utf8"));
        if (!Array.isArray(records)) throw new Error("expected saved team records");
        for (const record of records) {
          const t = TeamRecord.parse(record);
          this.teamRecords.set(rosterKey(t), t);
        }
        this.loadedTeamRecords = true;
      } catch {
        // no saved rosters yet
      }
      // Digest cursors survive a restart; otherwise stored activity would be re-emitted (v4-11 review).
      const savedDigests = this.store.getKv<Record<string, number>>("digestSince");
      if (savedDigests) for (const [channel, ts] of Object.entries(savedDigests)) if (typeof ts === "number") this.digestSince.set(channel, ts);
      const savedTies = this.store.getKv<Record<string, string>>("digestSinceThread");
      if (savedTies) for (const [channel, id] of Object.entries(savedTies)) if (typeof id === "string" && this.digestSince.has(channel)) this.digestSinceThread.set(channel, id);
      // Every SSE stream and Web UI attaches a "thread" listener; the default limit of 10 is far below
      // normal use (one tab per Thread, `cafe tail`, MCP) and the warning was hidden by --no-warnings (#70).
      this.setMaxListeners(0);
      this.startLagSampler();
      this.log = opts.log ?? ((m) => console.error(`[cafe ${this.host}] ${m}`));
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
      this.router = opts.router ?? new RulesRouter();
      this.hasInjectedRouter = opts.router !== undefined;
      this.routerFactory = opts.routerFactory;
      this.registry.on("delta", (d) => {
        this.emit("registry", d);
        this.store.saveRegistry(this.registry.version, this.registry.all());
        for (const ui of this.uis) ui.notify(Methods.registryDelta, d);
      });
      // Replica restored from disk; the Root will resync on connect.
      const cached = this.store.loadRegistry();
      if (!this.isRoot && cached.records.length) this.registry.applySnapshot(cached.version, cached.records.filter((r) => r.host !== this.host));
      this.daemonRecords.set(this.host, { host: this.host, hostId: this.hostId, displayName: this.displayName, aliases: this.hostAliases, legacyAliases: this.hostLegacyAliases, url: this.url(), isRoot: this.isRoot, online: true, connectedAt: Date.now(), lastSeenAt: Date.now(), version: this.version, features: [...this.features()] });
      this.schedulePrune();
      this.schedulePulls();
      this.stagingTimer = setInterval(() => {
        try {
          this.cleanStagedArtifacts();
        } catch (err) {
          this.log(`staging cleanup failed: ${(err as Error).message}`);
        }
      }, 24 * 3600_000);
      this.stagingTimer.unref?.();
      this.digestTimer = setInterval(() => {
        try {
          this.emitDigests();
        } catch (err) {
          this.log(`digest failed: ${(err as Error).message}`);
        }
      }, this.timing.digestIntervalMs);
      this.digestTimer.unref?.();
      this.followupProjectionTimer = setInterval(() => {
        try {
          const batch = recoverFollowupBatch(this.store, { limit: 16, after: this.followupProjectionCursor, addressOf: (agentId) => this.registry.get(agentId)?.address });
          this.followupProjectionCursor = batch.next;
          for (const meta of batch.updated) if (this.metas.has(meta.threadId)) this.metas.set(meta.threadId, meta);
          if (batch.unavailable.length) this.log(`follow-up projection journals unavailable: ${batch.unavailable.join(", ")}`);
        } catch (err) {
          this.log(`follow-up projection failed: ${(err as Error).message}`);
        }
      }, 1000);
      this.followupProjectionTimer.unref?.();
      if (this.isRoot) {
        this.hintsTimer = setInterval(() => {
          try {
            this.pushHints();
          } catch (err) {
            this.log(`hints push failed: ${(err as Error).message}`);
          }
        }, this.timing.hintsIntervalMs);
        this.hintsTimer.unref?.();
      } else {
        for (const [h, u] of Object.entries(this.store.getKv<Record<string, string>>("peerUrls") ?? {})) this.peerUrls.set(h, u);
        // `backfill` (ids) predates `backfillSince`; an id without a start is backfilled whole.
        const since = this.store.getKv<Record<string, number>>("backfillSince") ?? {};
        for (const id of this.store.getKv<string[]>("backfill") ?? []) this.backfill.set(id, since[id] ?? 0);
        // Show the Root's real host name before the first (re)connection.
        this.rootHost = this.store.getKv<string>("rootHost");
        // Where the Root was reachable last time, and where it said it could be reached (v4-10).
        this.rootAddressesLearned = this.store.getKv<string[]>("rootAddresses") ?? [];
        this.lastRootAddr = this.store.getKv<string>("lastRoot") ?? undefined;
        this.linkSweep = setInterval(() => this.sweepLinks(), Math.min(this.timing.linkIdleMs, 60_000));
        this.linkSweep.unref?.();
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
    this.store.putHostIdentity(identity);
    this.hostId = identity.hostId;
    if (this.isRoot) {
      this.rootHostId = identity.hostId;
      this.store.setKv("rootHostId", identity.hostId);
    }
    const record = this.daemonRecords.get(this.host);
    if (record) record.hostId = identity.hostId;
    this.emitDaemons();
  }

  verifyOperatorCredential(candidate: string | undefined): boolean {
    if (!candidate || !/^[0-9a-f]{64}$/.test(candidate)) return false;
    return timingSafeEqual(Buffer.from(ownershipDigest(candidate), "hex"), Buffer.from(this.operatorKeyDigest, "hex"));
  }

  /** Rotate the local operator key in place; `reset` is the explicit recovery when the old key is lost. */
  rotateOperatorKey(opts: { currentKey?: string; reset?: boolean }): { rotated: true } {
    this.operatorKeyDigest = writeOperatorKey(this.store.home, this.store, (m) => this.log(m), opts);
    return { rotated: true };
  }

  createHostInvite(input: { name?: string; replaceHost?: string }): { inviteCode: string; hostId: string; host: string; expiresAt: number } {
    if (!this.isRoot) throw new RpcError("not_root", "Host invitations can only be created on the Root");
    const now = Date.now();
    const expiresAt = now + 30 * 60_000;
    let host: string;
    let hostId: string;
    let replacement: Pick<HostInviteRecord, "expectedHostRevision" | "expectedKeyFingerprint" | "replaceHostSlug"> = {};
    if (input.replaceHost) {
      const current = this.daemonRecords.get(input.replaceHost);
      const identity = this.store.getHostIdentityByHost(input.replaceHost);
      if (!current && !identity) throw new RpcError("not_found", `unknown Host '${input.replaceHost}'`);
      if (current?.online) throw new RpcError("host_online", `Host '${input.replaceHost}' must be offline before re-enrollment`);
      host = input.replaceHost;
      if (identity) {
        hostId = identity.hostId;
        replacement = { expectedHostRevision: identity.revision ?? 1, expectedKeyFingerprint: identity.keyFingerprint, replaceHostSlug: host };
      } else {
        // Legacy peer without an identity certificate: retain its routing slug but assign a fresh Host ID.
        hostId = ulid();
        replacement = { replaceHostSlug: host };
      }
    } else {
      if (input.name && !/^[a-zA-Z0-9_.-]{1,64}$/.test(input.name)) throw new RpcError("bad_request", "Host name must use letters, numbers, dot, underscore, or dash");
      host = input.name?.trim() || `host-${ulid().slice(-8).toLowerCase()}`;
      if (this.daemonRecords.has(host) || this.store.getHostIdentityByHost(host)) throw new RpcError("conflict", `Host '${host}' already exists; choose another name or use --replace`);
      hostId = ulid();
    }
    const inviteCode = randomBytes(32).toString("hex");
    this.store.createHostInvite({ inviteDigest: ownershipDigest(inviteCode), createdAt: now, expiresAt, hostId, host, state: "issued", ...replacement });
    return { inviteCode, hostId, host, expiresAt };
  }

  async redeemHostInvite(input: { inviteCode: string; requestId: string; publicKey: string; sans: string[] }): Promise<{ hostId: string; host: string; cert: string; caFingerprint: string; retry: boolean }> {
    if (!this.isRoot || !this.tlsContext?.issueHost) throw new RpcError("not_root", "only an enrolled Root can issue Host identity certificates");
    if (!/^[0-9a-f]{64}$/.test(input.inviteCode) || !input.requestId || !input.publicKey.includes("PUBLIC KEY")) {
      throw new RpcError("bad_request", "inviteCode, requestId, and an SPKI public key are required");
    }
    const sans = [...new Set(input.sans.map((name) => name.trim()).filter(Boolean))].sort();
    if (!sans.length || sans.length > 64) throw new RpcError("bad_request", "sans must contain 1–64 unique Host addresses");
    const inviteDigest = ownershipDigest(input.inviteCode);
    const invite = this.store.getHostInvite(inviteDigest);
    if (!invite) throw new RpcError("invite_not_found", "Host invite is unknown or expired");
    const publicKeyFingerprint = keyFingerprintOfPublicKey(input.publicKey);
    const sansHash = createHash("sha256").update(JSON.stringify(sans)).digest("hex");
    const existingRedemption = this.store.getInviteRedemption(inviteDigest);
    const replacementHostOnline = !!(invite.replaceHostSlug && this.daemonRecords.get(invite.replaceHostSlug)?.online);
    if (existingRedemption) {
      const replay = this.store.commitHostEnrollment({
        inviteDigest, now: Date.now(), requestId: input.requestId, publicKeyFingerprint, sansHash,
        certificate: existingRedemption.certificate ?? "", replacementHostOnline,
      });
      if (replay.redemption.state === "superseded") throw new RpcError("credential_superseded", "this invitation's Host key was replaced; create a new invite");
      return { hostId: replay.identity.hostId, host: replay.identity.host, cert: replay.redemption.certificate!, caFingerprint: this.tlsContext.caFingerprint, retry: true };
    }
    const leaf = await this.tlsContext.issueHost(sans, invite.hostId, input.publicKey);
    // The old Host can reconnect while RSA signing yields; check online state immediately before the synchronous DB commit.
    const stillOnline = !!(invite.replaceHostSlug && this.daemonRecords.get(invite.replaceHostSlug)?.online);
    const result = this.store.commitHostEnrollment({
      inviteDigest, now: Date.now(), requestId: input.requestId, publicKeyFingerprint, sansHash,
      certificate: leaf.cert, replacementHostOnline: stillOnline,
    });
    if (result.redemption.state === "superseded") throw new RpcError("credential_superseded", "this invitation's Host key was replaced; create a new invite");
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
      ...(previous?.features ? { features: previous.features } : {}),
    });
    for (const link of this.hostLinks) {
      const id = link.hostIdentity!;
      if (id.hostId === result.identity.hostId && id.keyFingerprint !== result.identity.keyFingerprint) link.close();
    }
    const bindings = this.store.listHostIdentities();
    for (const child of this.children.values()) if (child.hostIdentity) child.notify("host/bindings", bindings);
    this.emitDaemons();
    return { hostId: result.identity.hostId, host: result.identity.host, cert: result.redemption.certificate!, caFingerprint: this.tlsContext.caFingerprint, retry: result.retry };
  }

  /** Root: short-lived nonces for enrolled Host leaf renewal (hostId → nonce/expiry). */
  private hostChallenges = new Map<string, { nonce: string; expiresAt: number }>();

  issueHostChallenge(hostId: string): { nonce: string; expiresAt: number } {
    if (!this.isRoot) throw new RpcError("not_root", "only the Root issues Host renewal challenges");
    const identity = this.store.getHostIdentity(hostId);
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
    const identity = this.store.getHostIdentity(input.hostId);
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
    this.hostChallenges.delete(input.hostId);
    const sans = [...new Set(input.sans.map((name) => name.trim()).filter(Boolean))].sort();
    if (!sans.length || sans.length > 64) throw new RpcError("bad_request", "sans must contain 1–64 unique Host addresses");
    const leaf = await this.tlsContext.issueHost(sans, input.hostId, input.publicKey);
    const binding = this.store.getHostIdentity(input.hostId);
    if (binding?.state !== "enrolled" || binding.keyFingerprint !== identity.keyFingerprint || binding.revision !== identity.revision) {
      throw new RpcError("credential_superseded", "Host key changed during certificate renewal");
    }
    if (hostIdFromCertificate(leaf.cert) !== input.hostId) throw new RpcError("bad_identity", "issued certificate does not carry the Host ID");
    return { cert: leaf.cert, hostId: input.hostId, caFingerprint: this.tlsContext.caFingerprint };
  }

  /**
   * Rebuild the router from the current config. Idempotent: switching models and
   * turning the LLM off both work while the daemon is running. The result says
   * what is actually running, so `/api/reload` and `cafe config set` can report it.
   */
  async initRouter(): Promise<{ ok: boolean; router: Router["name"]; model?: string; error?: string }> {
    const model = this.config.router.model;
    if (!model) {
      if (this.hasInjectedRouter) return { ok: true, router: this.router.name };
      const changed = this.router.name !== "rules";
      this.router = new RulesRouter();
      this.routerModel = undefined;
      this.lastRouterError = undefined;
      if (changed) this.log("router: rules");
      return { ok: true, router: "rules" };
    }
    if (this.router.name === "llm" && this.routerModel === model) return { ok: true, router: "llm", model };
    try {
      const build =
        this.routerFactory ??
        (async (m: string) =>
          new LlmRouter(await piComplete(m), new RulesRouter(), { timeoutMs: this.config.router.timeoutMs, concurrency: this.config.router.concurrency }));
      const built = await build(model);
      // The model was switched while this one loaded (a slow startup load): the newer choice stands.
      if (this.config.router.model !== model) return { ok: true, router: this.router.name, ...(this.routerModel ? { model: this.routerModel } : {}) };
      this.router = built;
      this.routerModel = model;
      this.lastRouterError = undefined;
      this.log(`router: llm (${model})`);
      return { ok: true, router: this.router.name, model };
    } catch (err) {
      if (this.config.router.model !== model) return { ok: true, router: this.router.name, ...(this.routerModel ? { model: this.routerModel } : {}) };
      this.lastRouterError = (err as Error).message;
      this.log(`router: llm unavailable (${this.lastRouterError}); using ${this.router.name}`);
      return { ok: false, router: this.router.name, model, error: this.lastRouterError };
    }
  }

  /** The startup router load, while it runs; routing waits for it so decisions do not change. */
  private routerLoading?: Promise<unknown>;

  /** Start loading the configured router without waiting for it (daemon startup). */
  startRouter(): void {
    const loading = this.initRouter().finally(() => {
      if (this.routerLoading === loading) this.routerLoading = undefined;
    });
    this.routerLoading = loading;
  }

  /** Wait until the startup router load (if any) has finished. */
  private async routerReady(): Promise<void> {
    if (this.routerLoading) await this.routerLoading;
  }

  /** What the router is actually doing now (config may differ from it). */
  /** What this Daemon can do on the wire (v4-12). An older peer advertises nothing. */
  features(): readonly string[] {
    const features: string[] = [...CURRENT_FEATURES];
    if (this.testTeamRosterAckFeature) features.push("team-roster-ack-v1");
    if (this.assignmentRelayFixture) {
      features.push(RESERVED_ASSIGNMENT_FEATURES[0]);
      if ([...this.local.values()].some((agent) => agent.durableAssignments === true)) {
        features.push(RESERVED_ASSIGNMENT_FEATURES[1]);
      }
    }
    // K1b C: the durable delivery obligation is an isolated acceptance path, never a production promise.
    if (this.deliveryFixture && this.tlsContext?.network) features.push(RESERVED_DELIVERY_FEATURES[0]);
    return features;
  }

  /** Features the connected Root advertises; the Root itself always supports everything (v4-12). */
  rootFeatureList(): string[] {
    return this.isRoot ? [...this.features()] : [...this.rootFeatures];
  }

  /** True when the connected Root advertises every feature in `need` (an absent list = none). */
  private rootSupports(...need: string[]): boolean {
    return this.isRoot || need.every((f) => this.rootFeatures.includes(f));
  }

  routerStatus(): { router: string; model?: string; error?: string; routerLoading?: true } {
    return {
      router: this.router.name,
      ...(this.routerModel ? { model: this.routerModel } : {}),
      ...(this.lastRouterError ? { error: this.lastRouterError } : {}),
      ...(this.routerLoading ? { routerLoading: true as const } : {}),
    };
  }

  /**
   * Choose the router model at runtime. Unlike `setConfigValue` + reload, a model
   * the running daemon cannot load is rolled back here, so the config file and
   * the running router never disagree. `null` / "" turns the LLM off (rules).
   */
  async setRouterModel(model: string | null): Promise<{ ok: boolean; router: Router["name"]; model?: string; error?: string }> {
    const next = model?.trim() || undefined;
    const previous = this.config.router.model;
    if (next === previous) return this.initRouter();
    this.config.router.model = next;
    saveConfig(this.config, this.store.home);
    const applied = await this.initRouter();
    if (applied.ok) return applied;
    // Roll the config back and keep the previous router running; report the failure.
    this.config.router.model = previous;
    saveConfig(this.config, this.store.home);
    const restored = await this.initRouter();
    return { ok: false, router: restored.router, ...(restored.model ? { model: restored.model } : {}), error: applied.error };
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
  /** Why this child has not joined the TLS network yet (v4-6 §10.3); cleared once it has. */
  tlsWaiting?: string;
  tlsNeedsEnrollment = false;

  /**
   * Hosts whose Daemon link arrived on the plaintext port while TLS is on, and was refused (#89).
   * Cleared when that Host next connects over TLS.
   */
  /** `host:port` (a main, plaintext-port address) → the `wss://` endpoint that Host answered with (#92). */
  private tlsEndpoints = new Map<string, string>();
  /** Root: the address each child reported in its latest handshake, so clearing a pin returns to it (#92). */
  private reportedUrls = new Map<string, string>();
  /** Root: Hosts forgotten (v4-8) → when. An address probe that started before that must not write them back. */
  private forgotten = new Map<string, number>();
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

  /** Transport state for `/api/health`, `cafe doctor` and `cafe daemon status`. */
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
    return { address: j.addresses[0]!, ...j, ...(fp ? { caFingerprint: `sha256:${fp}` } : {}), ...(this.isRoot && /^[0-9A-HJKMNP-TV-Z]{26}$/.test(this.hostId) ? { rootHostId: this.hostId } : {}) };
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
    if (!ctx?.network || !this.tlsPort) return undefined;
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
          lastSeenAt: now,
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
   * `fetch` for another Daemon's API. An `https://` target is verified against *this network's* CA
   * explicitly (and its SAN, by Node's default identity check), not the process-wide trust store,
   * which holds one extra CA at a time and would make a probe depend on whichever Daemon set it last.
   */
  private async daemonFetch(url: string, init: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal } = {}): Promise<{ ok: boolean; status: number; json(): Promise<any> }> {
    if (!url.startsWith("https://") || !this.tlsContext) return fetch(url, init);
    const { request } = await import("node:https");
    const u = new URL(url);
    return new Promise((resolve, reject) => {
      const req = request(
        { host: u.hostname.replace(/^\[|\]$/g, ""), port: Number(u.port), path: u.pathname + u.search, method: init.method ?? "GET", headers: init.headers, ca: this.tlsContext!.ca, servername: /^[\d.]+$|:/.test(u.hostname) ? undefined : u.hostname },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () => {
            const text = Buffer.concat(chunks).toString("utf8");
            const status = res.statusCode ?? 0;
            resolve({ ok: status >= 200 && status < 300, status, json: async () => JSON.parse(text) });
          });
          res.on("error", reject);
        },
      );
      req.on("error", reject);
      if (init.signal) {
        if (init.signal.aborted) req.destroy(init.signal.reason as Error);
        init.signal.addEventListener("abort", () => req.destroy(init.signal!.reason as Error), { once: true });
      }
      req.end(init.body);
    });
  }

  /** `http(s)://host:port` for a Daemon's HTTP API, following the same rule as `resolveDaemonUrl`. */
  private async httpBase(addr: string): Promise<string> {
    return (await this.resolveDaemonUrl(addr)).replace(/^ws/, "http");
  }

  /** `ws` client options for a Daemon link: trust exactly the network's CA, never disable verification. */
  private linkOptions(host: string | undefined, verified: (cert: X509Certificate) => void): import("ws").ClientOptions {
    if (!this.tlsContext?.network) return {};
    const expected = host === undefined ? this.rootHostId : [...this.rootBindings.values()].find((binding) => binding.host === host)?.hostId ?? (this.isRoot ? this.store.getHostIdentityByHost(host)?.hostId : undefined);
    if (!expected) throw new RpcError("host_auth_required", "no authenticated Host binding; reconnect to an enrolled Root first");
    const check = (name: string, peerCert: PeerCertificate): Error | undefined => {
      const error = checkServerIdentity(name, peerCert);
      if (error) return error;
      const certificate = new X509Certificate(peerCert.raw);
      const enrolledId = hostIdFromCertificate(certificate.toString());
      if (enrolledId !== expected) return new RpcError("bad_identity", "server certificate has a different Host ID");
      if (host !== undefined) {
        const binding = this.trustBinding(expected);
        if (binding?.state !== "enrolled" || binding.host !== host || binding.keyFingerprint !== keyFingerprintOf(certificate.toString())) {
          return new RpcError("bad_identity", "server certificate does not match the current Root binding");
        }
      }
      verified(certificate);
    };
    return {
      ...this.tlsContext.current(), ca: this.tlsContext.ca, agent: new HttpsAgent({ maxCachedSessions: 0 }),
      checkServerIdentity: check as unknown as import("ws").ClientOptions["checkServerIdentity"],
    };
  }

  private hostLinkHello(): Pick<InitializeParams, "hostId" | "hostAuthVersion" | "rootHostId" | "features"> {
    return { hostId: this.hostId, hostAuthVersion: 1, rootHostId: this.rootHostId, features: [...this.features()] };
  }

  private verifyHostHello(hello: { protocolVersion?: number; features?: string[]; hostId?: string; rootHostId?: string }, certificate: X509Certificate): string {
    if (hello.protocolVersion !== PROTOCOL_VERSION) throw new RpcError("protocol_mismatch", "remote Host uses a different protocol version");
    if (!hello.features?.includes("host-auth-v1")) throw new RpcError("host_auth_required", "upgrade and enroll the remote Host");
    const id = hostIdFromCertificate(certificate.toString());
    if (!id || hello.hostId !== id || hello.rootHostId !== this.rootHostId) throw new RpcError("bad_identity", "remote Host hello does not match the certificate or pinned Root");
    return id;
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
    return this.isRoot ? this.store.getHostIdentity(hostId) : this.rootBindings.get(hostId);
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
    const peer = new Peer(ws);
    ws.on("message", (data) => void peer.receive(data.toString()));
    ws.on("close", () => {
      this.dropHostCertificate(peer);
      peer.closed();
      this.onPeerClosed(peer);
    });
    ws.on("error", () => ws.close());
    peer.on(Methods.initialize, (raw) => {
      if (peer.meta.kind) throw new RpcError("bad_identity", "connection already initialized");
      const p = InitializeParams.parse(raw);
      const hostLink = p.kind === "daemon" || p.kind === "peer";
      if (!local && p.token !== this.config.token) throw new RpcError("unauthorized", "bad token");
      if (p.protocolVersion !== PROTOCOL_VERSION) throw new RpcError("protocol_mismatch", this.mismatchMessage(p));
      if (hostLink && this.tlsContext) {
        if (!secure) this.refusePlaintextLink(p);
        if (!certificate || !this.tlsContext.network || !p.features?.includes("host-auth-v1") || p.hostAuthVersion !== 1) {
          throw new RpcError("host_auth_required", "Host links require an enrolled certificate. Upgrade cafe and enroll with a Root invitation.");
        }
        const id = hostIdFromCertificate(certificate.toString());
        const binding = id ? this.trustBinding(id) : undefined;
        if (!id || !binding || binding.state !== "enrolled" || binding.keyFingerprint !== keyFingerprintOf(certificate.toString()) ||
            p.hostId !== id || p.host !== binding.host || p.rootHostId !== this.rootHostId || id === this.hostId) {
          throw new RpcError("bad_identity", "Host identity does not match the enrolled certificate binding");
        }
        if (p.token !== this.config.token) throw new RpcError("unauthorized", "bad token");
        this.bindHostCertificate(peer, certificate, id);
        this.refusedPlaintext.delete(binding.host);
      }
      peer.meta.kind = p.kind;
      peer.meta.features = p.features ?? [];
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
      if (p.kind === "daemon") return this.onChildDaemon(peer, p);
      if (p.kind === "peer") {
        peer.meta.host = p.host;
        if (p.host && p.url && !this.isRoot) this.learnPeers([{ host: p.host, url: p.url }]);
        this.bindLink(peer);
        return { protocolVersion: PROTOCOL_VERSION, cafeVersion: this.version, ...this.hostLinkHello(), host: this.host, displayName: this.displayName, aliases: this.hostAliases, isRoot: this.isRoot };
      }
      if (p.kind === "ui") this.uis.add(peer);
      return { protocolVersion: PROTOCOL_VERSION, cafeVersion: this.version, features: [...this.features()], host: this.host, displayName: this.displayName, aliases: this.hostAliases, isRoot: this.isRoot };
    });
  }

  /** Why a connection from another cafe release was refused, with the fix. */
  private mismatchMessage(p: InitializeParams): string {
    const who = p.host ? `${p.host} (cafe ${p.cafeVersion ?? "unknown"})` : `this client (cafe ${p.cafeVersion ?? "unknown"})`;
    return `${who} speaks protocol ${p.protocolVersion}, but ${this.host} (cafe ${this.version}) speaks protocol ${PROTOCOL_VERSION}; install the same cafe release on both (npm i -g @blrbiran/cafe@${this.version})`;
  }

  private onPeerClosed(peer: Peer): void {
    this.uis.delete(peer);
    if (peer.meta.kind === "peer") this.dropLink(peer);
    // Drop the key with its last subscriber, as dropLink() does for threadLinks; otherwise every
    // thread ever subscribed keeps an empty Set for the life of the process (#85).
    for (const [threadId, subs] of this.subscribers) {
      subs.delete(peer);
      if (subs.size === 0) this.subscribers.delete(threadId);
    }
    // A Root shutting down does not mark its children's Agents offline: they may keep working over direct links.
    if (peer.meta.kind === "daemon" && peer.meta.host && !this.stopped) {
      const host = peer.meta.host as string;
      if (this.children.get(host) === peer) {
        this.children.delete(host);
        const rec = this.daemonRecords.get(host);
        if (rec) rec.online = false;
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
        const s = t.targets.get(agentId);
        const durableAcked = durable && s === "acked";
        if ((s === "pending" || s === "acked") && !durableAcked && !(s === "pending" && (t.order.clarificationRecipient || durable))) {
          this.targetFailed(t, agentId, "agent disconnected");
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
        if (peer.isClosed || peer.meta.agentId || this.stopped) throw new RpcError("closed", "registration is no longer active");
        this.refuseDuplicateMember(identity);
        // #183: a headless member started outside its roster directory is visible, not refused.
        const teamKey = identity.team && identity.teamChannel ? rosterKey({ host: this.host, team: identity.team, channel: identity.teamChannel }) : undefined;
        const teamRec = teamKey ? this.teamRecords.get(teamKey) : undefined;
        const dirMismatch = teamKey
          ? this.headlessMemberDirMismatch(identity, teamRec, teamKey, teamRec?.members.find((m) => m.name === (identity.member ?? identity.name)), identity.member ?? identity.name)
          : false;
        const proof = resumeProof ? ownershipDigest(resumeProof) : undefined;
        const priorProof = resumeAgentId ? this.store.getKv<string>(`agent-proof:${resumeAgentId}`) : undefined;
        if (priorProof && priorProof !== proof) throw new RpcError("bad_identity", "agent resume proof does not match");
        // An agentId is resumable only with a matching stored proof, or — when this Host has never
        // recorded one (legacy or freshly restarted store) — with a proof the client presents. A bare
        // claim of an unprotected ID is not enough to inherit its delivery authority.
        const resumableProof = !!priorProof === true ? priorProof === proof : !!proof;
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
          address: resumable?.address ?? formatAddress(identity.name, this.registry.nextInstance(identity.name, this.host), this.host),
          host: this.host,
          status: "idle",
          registeredAt: now,
          lastSeenAt: now,
          aliases: resumable?.aliases ?? [],
          legacyAliases: resumable?.legacyAliases ?? [],
          ...(resumable?.displayName ? { displayName: resumable.displayName } : {}),
          ...(dirMismatch ? { memberDirMismatch: true } : {}),
        };
        // #293 (r76): after a daemon restart `recover()` re-tracks the open Orders but the Agent record
        // starts empty, so the Thread said "acked" while the Agent looked free. An Order still open and
        // acked by this same Agent ID is still its work: put it back on the record.
        // Matched by Agent ID only, so a new process (a new ID) never inherits another's work.
        const held = [...this.tracking.values()]
          .filter((t) => t.status === "open" && t.targets.get(record.agentId) === "acked")
          .map((t) => ({ threadId: t.order.threadId, orderId: t.order.orderId }));
        if (held.length) Object.assign(record, { activeOrders: held, activeThreadId: held.at(-1)!.threadId, activeOrderId: held.at(-1)!.orderId });
        if (proof) this.store.setKv(`agent-proof:${record.agentId}`, proof);
        peer.meta.agentId = record.agentId;
        peer.meta.party = { id: record.agentId, address: record.address, host: this.host } satisfies Party;
        this.agents.set(record.agentId, peer);
        this.local.set(record.agentId, record);
        if (takeover) {
          const key = this.terminalClaimKey(takeover, identity.member ?? identity.name);
          const claim = this.terminalClaims.get(key)!;
          clearTimeout(claim.timer);
          delete claim.timer;
          claim.agentId = record.agentId;
          peer.meta.terminalClaim = key;
        }
        this.publishAgents([record]);
        this.learnTeam(record);
        this.log(`registered ${record.address} (${identity.mode}, ${identity.role})`);
        // v4-13: a team member gets its playbook and roster in the registration result. Extra fields
        // are ignored by an old client, and the replicated AgentRecord never carries them.
        const teamContext = this.teamContextFor(record);
        return teamContext ? { ...record, teamContext } : record;
      };
      if (!takeover) {
        if (identity.team && identity.teamChannel && identity.mode !== "tui") {
          const owner = this.store.getKv<Record<string, string>>("rosterOwners")?.[rosterKey({ host: this.host, team: identity.team, channel: identity.teamChannel })];
          if (owner && this.terminalClaims.has(this.terminalClaimKey(canonicalPathOrMissing(owner), identity.member ?? identity.name))) {
            throw new RpcError("member_already_online", `${identity.member ?? identity.name} is in a terminal`);
          }
        }
        return register();
      }
      const supervisor = this.supervisor!;
      return supervisor.withRosterOperation(takeover, async () => {
        if (peer.isClosed || this.stopped || peer.meta.agentId) throw new RpcError("closed", "registration is no longer active");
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
        if (peer.isClosed || this.stopped) throw new RpcError("closed", "registration is no longer active");
        const claim = { dir: takeover, name, team: identity.team!, channel: identity.teamChannel!, proof };
        clearTimeout(prior?.timer);
        this.terminalClaims.set(key, claim);
        supervisor.holdByTerminal(takeover, name);
        this.saveTerminalHints();
        try {
          if (headless) this.retireMemberOrders(headless, "the member was taken over at its terminal");
          const retired = await supervisor.retireTeamWorkers(takeover, name);
          if (retired.pending) throw new RpcError("team_handover", `${name}'s background worker is still stopping`);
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
      if (!parsed.success) throw new RpcError("bad_request", parsed.error.message);
      return this.createOrder(parsed.data, peer);
    });
    peer.on(Methods.orderReceive, (p: { orderId: string; threadId: string; assignmentId: string }) => this.acceptRecipientAssignment(peer, p));
    peer.on(Methods.orderAck, (p: { orderId: string; threadId: string }) => this.agentEvent(peer, p, { type: "order.acked", agentId: peer.meta.agentId }));
    peer.on(Methods.orderHeartbeat, (p: { orderId: string; threadId: string; note?: string }) =>
      this.agentEvent(peer, p, { type: "order.heartbeat", agentId: peer.meta.agentId, note: p.note }),
    );
    peer.on(Methods.orderReply, (p: { orderId: string; threadId: string; text: string; final?: boolean; attachments?: Attachment[] }) =>
      this.agentEvent(peer, p, { type: "order.replied", agentId: peer.meta.agentId, text: p.text, final: p.final ?? true, ...(p.attachments?.length ? { attachments: p.attachments } : {}) }),
    );
    peer.on(Methods.orderDecline, (p: { orderId: string; threadId: string; reason: string; unavailable?: boolean; started?: unknown }) =>
      this.agentEvent(peer, p, { type: "order.declined", agentId: peer.meta.agentId, reason: p.reason, ...(p.unavailable ? { unavailable: true, ...(typeof p.started === "boolean" ? { started: p.started } : {}) } : {}) }),
    );
    peer.on("order/report", async (p: { threadId: string; orderId: string; text: string }) => {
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
      const meta = this.metas.get(order.threadId) ?? this.store.getThread(order.threadId)!;
      const duplicate = this.store.findLastEvent(meta.file, (env) => env.orderId === order.orderId &&
        env.event.type === "order.reported" && env.event.agentId === agentId && env.event.text === p.text);
      const report: ThreadEnvelope = duplicate ?? {
        eventId: ulid(), threadId: order.threadId, orderId: order.orderId, host: this.host, at: Date.now(),
        ...(this.tlsContext?.network ? { eventHostId: this.hostId } : {}),
        actor: { kind: "agent", principalId: agentId },
        event: { type: "order.reported", agentId, ...(this.tlsContext?.network ? { assignmentId: delivery.assignmentId } : {}), text: p.text },
      };
      if (!duplicate) {
        if (!this.isRoot) this.markBackfill(order.threadId, true);
        this.recordEvent(report);
      }
      if (!this.isRoot) {
        if (!this.rootOnline) throw new RpcError("report_pending", "report saved on this Host and will sync when Root reconnects");
        await this.uplink!.request(Methods.threadBackfill, { events: [report] }, 5000);
      }
      return {};
    });
    const cancel = (p: { threadId: string; orderId: string }) => this.cancel(p?.threadId, p?.orderId, { peer });
    peer.on(Methods.orderCancel, cancel);
    peer.on("order/cancel-exact", cancel);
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
      return { sessionId: this.store.getAgentSession(k.kind, k.cwd, k.threadId) };
    });
    peer.on(Methods.agentSessionSet, (p: { threadId: string; kind: string; sessionId: string }) => {
      const k = sessionKey(p);
      if (typeof p.sessionId !== "string" || !p.sessionId) throw new RpcError("bad_request", "sessionId is required");
      this.store.setAgentSession(k.kind, k.cwd, k.threadId, p.sessionId);
      return {};
    });
    peer.on("order/resume-results", (p: { threadId: string; orderId: string }) => {
      const meta = this.metas.get(p.threadId) ?? this.store.getThread(p.threadId);
      const order = meta ? this.findParentOrder(p.orderId, p.threadId) : undefined;
      if (!meta || !order || order.threadId !== p.threadId || order.from.id !== peer.meta.agentId) {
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
    // resume-results: only the asker.
    peer.on("order/result", async (p: { threadId: string; orderId: string }) => {
      const meta = this.metas.get(p.threadId) ?? this.store.getThread(p.threadId);
      const order = meta && typeof p.orderId === "string" ? this.findParentOrder(p.orderId, p.threadId) : undefined;
      if (!meta || !order || order.threadId !== p.threadId || order.from.id !== peer.meta.agentId) {
        throw new RpcError("not_found", "no matching Order this agent asked");
      }
      const evidence = await this.readOrderResult(p.threadId, p.orderId, meta);
      if (!evidence?.result.order) throw new RpcError("not_found", "no matching Order this agent asked");
      const { result, declines } = evidence;
      return { threadId: p.threadId, orderId: p.orderId, status: result.status, replies: result.replies, reports: result.reports, declines };
    });
    // v4-26 rev.3: a roster observer reads a Thread of its own roster channels. Identity fields are
    // client-supplied, so only a loopback connection plus this Host's authoritative roster authorize.
    peer.on("observer/read", async (p: { threadId?: unknown; orderId?: unknown }) => {
      const hidden = () => new RpcError("not_found", "no Thread you can read here; ask the orchestrator for its detail");
      const rec = peer.meta.agentId ? this.registry.get(peer.meta.agentId) : undefined;
      if (!local || !rec || rec.host !== this.host || !rec.team || !rec.teamChannel || !rec.member || typeof p?.threadId !== "string") throw hidden();
      const roster = this.teamRecords.get(rosterKey({ host: this.host, team: rec.team, channel: rec.teamChannel }));
      const entry = roster?.authoritative && !roster.removed ? roster.members.find((m) => m.name === rec.member) : undefined;
      if (!entry?.observer) throw hidden();
      const allowed = new Set(entry.channels?.length ? entry.channels : [roster!.channel]);
      const meta = this.metas.get(p.threadId) ?? this.store.getThread(p.threadId);
      if (!meta || meta.mirror) throw hidden();
      const parent = !meta.channel && meta.parentThreadId ? this.metas.get(meta.parentThreadId) ?? this.store.getThread(meta.parentThreadId) : undefined;
      if (!allowed.has(meta.channel ?? parent?.channel ?? DEFAULT_CHANNEL)) throw hidden();
      const orderId = typeof p.orderId === "string" ? p.orderId : meta.orderId;
      const order = this.findParentOrder(orderId, meta.threadId);
      if (!order || order.threadId !== meta.threadId) throw hidden();
      const evidence = await this.readOrderResult(meta.threadId, orderId, meta);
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
      };
    });
    peer.on("thread/subscribe", (p: { threadId: string }) => {
      this.subscribe(p.threadId, peer);
      return {};
    });
  }

  private assignmentIsActive(order: Order, assignmentId: string, targetHostId: string, deadlineAt?: number): boolean {
    const tracking = this.tracking.get(order.orderId);
    if (order.from.host !== this.host || tracking?.status !== "open" || (tracking.deadlineAt !== undefined && Date.now() >= tracking.deadlineAt)) return false;
    const assignment = [...tracking.assignments.values()].find(({ assignment }) => assignment.assignmentId === assignmentId)?.assignment;
    if (!assignment || assignment.targetHostId !== targetHostId ||
        (deadlineAt !== undefined && assignment.deadlineAt !== deadlineAt)) return false;
    const state = tracking.targets.get(assignment.targetAgentId);
    return state === "pending" || state === "acked";
  }

  private async remoteAssignmentStatus(order: Order, assignmentId: string, deadlineAt?: number): Promise<boolean> {
    const direct = [...(this.threadLinks.get(order.threadId) ?? [])].find((peer) => !peer.isClosed && peer.meta.host === order.from.host);
    const route = direct ?? (this.isRoot ? this.children.get(order.from.host) : this.uplink);
    if (!route || route.isClosed) throw new RpcError("assignment_pending", "waiting for the assignment's owner Host");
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
    if (!order) throw new RpcError("assignment_pending", "waiting for the Order's assignment evidence");
    if (order.threadId !== p.threadId) return { active: false };
    if (order.from.host === this.host) {
      // Only this Host's tracking is recovering. A Root can still proxy a different owner.
      if (this.recoveringOrders) throw new RpcError("assignment_pending", "waiting for the Order owner's recovery");
      return { active: this.assignmentIsActive(order, p.assignmentId, targetHostId, p.deadlineAt) };
    }
    if (!this.isRoot) return { active: false };
    const owner = this.children.get(order.from.host);
    if (!owner || owner.isClosed) throw new RpcError("assignment_pending", "waiting for the assignment's owner Host");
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
      throw new RpcError("assignment_pending", "waiting for local Order recovery");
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

  private agentEvent(peer: Peer, p: { orderId: string; threadId: string; assignmentId?: string }, event: ThreadEventBody): {} {
    const agentId = peer.meta.agentId as string | undefined;
    if (!agentId || this.agents.get(agentId) !== peer) throw new RpcError("not_registered", "agent/register first");
    if (typeof p?.orderId !== "string" || !p.orderId || typeof p.threadId !== "string" || !p.threadId) {
      throw new RpcError("bad_request", "orderId and threadId are required");
    }
    const meta = this.metas.get(p.threadId) ?? this.store.getThread(p.threadId);
    const order = meta ? this.findParentOrder(p.orderId, p.threadId) : undefined;
    if (!order || order.threadId !== p.threadId) throw new RpcError("not_found", "no matching Order on this Thread");
    const delivery = this.findDelivery(order, agentId, this.host);
    if (!delivery) throw new RpcError("not_a_target", "this Agent was not delivered the Order");
    if (p.assignmentId !== undefined && p.assignmentId !== delivery.assignmentId) {
      throw new RpcError("bad_assignment", "Agent event does not match its delivery assignment");
    }

    const tracking = this.tracking.get(order.orderId);
    const closed = tracking ? tracking.status !== "open" : !!this.closingEvent(p.threadId, p.orderId);
    if (closed && !(event.type === "order.replied" && event.final)) return {};
    if (tracking?.targets.get(agentId) === "failed" && !(event.type === "order.replied" && event.final)) return {};
    if (tracking && !tracking.targets.has(agentId)) tracking.targets.set(agentId, "pending");

    let accepted = event;
    if (event.type === "order.replied" && event.attachments?.length) {
      accepted = { ...event, attachments: this.commitAttachments(event.attachments, p.threadId) };
    }
    const assignmentId = p.assignmentId ?? (this.tlsContext?.network ? delivery.assignmentId : undefined);
    if (assignmentId && (accepted.type === "order.acked" || accepted.type === "order.heartbeat" || accepted.type === "order.replied" || accepted.type === "order.declined")) {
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
  }

  // -------------------------------------------------------------------------
  // Registry publication
  // -------------------------------------------------------------------------

  private publishAgents(records: AgentRecord[]): void {
    if (this.isRoot) this.broadcastDelta(this.registry.upsert(records));
    else if (this.rootOnline) this.uplink!.notify(Methods.registryUpsert, { records: records.filter((r) => this.publishableTo(r, this.rootFeatures)) });
    else this.registry.upsert(records); // Root down: keep a local view; resynced on reconnect.
  }

  // -------------------------------------------------------------------------
  // Teams (v4-11)
  // -------------------------------------------------------------------------

  /** Published and loose rosters, without computing any Thread statistics. */
  private liveRosters(): TeamRecord[] {
    const byKey = new Map(this.teamRecords);
    // A team started only by TUIs (no `team start`) still appears: derive from live registrations.
    // An authoritative `.cafe` roster owns membership, and a tombstone must not be resurrected.
    for (const r of this.registry.all()) {
      if (!r.team || !r.teamChannel) continue;
      const key = rosterKey({ host: r.host, team: r.team, channel: r.teamChannel });
      const rec = byKey.get(key);
      if (rec?.authoritative || rec?.removed) continue;
      const next = rec ?? { team: r.team, host: r.host, channel: r.teamChannel, members: [], revision: 0 };
      const name = r.member ?? r.name;
      if (!next.members.some((m) => m.name === name)) {
        next.members = [...next.members, { name, duty: r.duty, description: r.description, tags: r.tags, scope: r.scope, mode: "headless" as const, dir: r.cwd, observer: r.observer }];
      }
      byKey.set(key, next);
    }
    return [...byKey.values()].filter((t) => !t.removed);
  }

  /** Root delivery cannot be called complete until the Root acknowledges a revision/hash CAS. */
  teamPublishPending(rosterDir: string): boolean {
    if (this.isRoot) return false;
    const ids = this.store.getKv<Record<string, string>>("rosterRootIds") ?? {};
    const id = ids[canonicalPathOrMissing(rosterDir)];
    return !id || this.teamRosterCasStates[id]?.status !== "acknowledged";
  }

  /** The live team view used by /api/teams and the Web. */
  teams() {
    const rosters = this.liveRosters();
    if (!rosters.length) return [];
    const outcomes = this.store.channelOutcomes();
    return rosters
      .map((t) => {
        const agents = this.registry.all().filter((r) => r.host === t.host && r.team === t.team && r.teamChannel === t.channel);
        const roster = t.members.map((m) => {
          const a = agents.find((r) => (r.member ?? r.name) === m.name);
          return {
            name: m.name,
            ...(m.duty ? { duty: m.duty } : {}),
            ...(m.dutyAliases?.length ? { dutyAliases: m.dutyAliases } : {}),
            mode: m.mode,
            dir: m.dir,
            ...(m.observer ? { observer: true } : {}),
            ...(a ? { address: a.address, status: a.status, registeredAt: a.registeredAt, ...(a.activeThreadId ? { currentThread: a.activeThreadId } : {}), ...(a.processStartedAt ? { processStartedAt: a.processStartedAt } : {}), ...(a.agent ? { agent: a.agent } : {}), ...(a.toolFeatures?.length ? { toolFeatures: a.toolFeatures } : {}), ...(a.toolProblem ? { toolProblem: a.toolProblem } : {}), ...(a.waitingFor && a.status !== "offline" ? { waitingFor: a.waitingFor } : {}) } : {}),
          };
        });
        const threads = [...this.metas.values()].filter((m) => (m.channel ?? DEFAULT_CHANNEL) === t.channel);
        const outcome = outcomes.get(t.channel);
        return {
          ...t,
          // A child sees the network registry (and therefore whether any member is online) but only
          // its own Threads: mark the view local instead of letting zero counts read as "idle"
          // (v4-11 review). Membership itself is replicated, so the roster is still complete.
          hostOnline: t.host === this.host || this.registry.all().some((r) => r.host === t.host && r.status !== "offline"),
          ...(this.isRoot ? {} : { partial: true }),
          roster,
          online: roster.filter((m) => "status" in m && m.status !== "offline").length,
          total: t.members.length,
          authoritative: t.authoritative === true,
          revision: t.revision,
          openThreads: threads.filter((m) => m.status === "routing" || m.status === "delivering" || m.status === "working").length,
          ...(outcome ? { failedThreads: outcome.failed, doneThreads: outcome.done + outcome.cancelled } : {}),
          ...(threads.length ? { lastActivityAt: Math.max(...threads.map((m) => m.lastActivityAt ?? m.createdAt)) } : {}),
          // Whether this roster reaches the Root; `partial` is about Thread metrics only (v4-12 D8).
          rosterShared: this.isRoot || this.rootSupports("teams"),
        };
      });
  }

  /** Channel index for the Web (v4-11): DB counts plus the teams that use each channel. */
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
    const stats = new Map(this.store.channelStats().map((s) => [s.channel, s]));
    const outcomes = this.store.channelOutcomes();
    const teamsByChannel = new Map<string, { team: string; host: string }[]>();
    for (const { team, host, channel } of this.liveRosters()) {
      const teams = teamsByChannel.get(channel) ?? [];
      teams.push({ team, host });
      teamsByChannel.set(channel, teams);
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
    if (name === DEFAULT_CHANNEL || this.store.channelHasThreads(name)) return true;
    if (this.liveRosters().some((t) => t.channel === name)) return true;
    const hidden = this.store.getKv<Record<string, number>>("hiddenChannels") ?? {};
    if (hidden[name] !== undefined) return true;
    return this.registry.all().some((r) => channelsOf(r).includes(name));
  }

  /** A page of one channel's Threads for an observer (v4-11), newest activity first. */
  channelThreads(channel: string, opts: { after?: number; before?: number; cursor?: { at: number; threadId: string }; limit?: number; full?: boolean } = {}) {
    const limit = Number.isInteger(opts.limit) && opts.limit! > 0 ? Math.min(opts.limit!, 200) : 50;
    const all = this.store.listThreadsInByActivity(channel, { ...opts, limit: limit + 1 });
    const last = all.length > limit ? all[limit - 1] : undefined;
    return {
      // #123: an observer's digest carries a 200-char preview; `--full` is one call that returns the
      // latest reply's whole body, so "what did the front door say" does not need a `cafe thread` per id.
      threads: all.slice(0, limit).map((m) => {
        const summary = this.summaryMeta(m);
        if (!opts.full) return summary;
        const latest = this.fullLatestReply(m);
        if (!latest?.eventId) return summary;
        const { repliesTruncated: _clipped, repliesOmitted: _omitted, ...rest } = summary;
        // #292: with --full the conclusion is not clipped to a list preview either.
        return { ...rest, replies: [latest.reply], repliesFull: true, ...(currentFinalReport(m) ? { finalReport: m.finalReport } : {}) };
      }),
      hasMore: !!last,
      ...(last ? { nextCursor: `${last.lastActivityAt ?? last.createdAt}:${last.threadId}` } : {}),
      exists: all.length > 0 || this.store.listThreadsIn(channel, 1).length > 0 || this.teams().some((t) => t.channel === channel),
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
      const events = meta.orderId ? this.store.readOrderEvents(meta.file, meta.orderId) : [];
      // Ties use journal order. Delayed backfill may append an event with an older timestamp.
      const addresses = recordedAddresses(meta);
      let latest: { reply: ThreadMeta["replies"][number]; eventId: string } | undefined;
      for (const { at, event, eventId } of events) {
        if (latest && at < latest.reply.at) continue;
        const reply = orderReplyView(event);
        if (!reply?.final) continue;
        latest = { reply: { agentId: reply.agentId, address: addresses.get(reply.agentId), at, text: reply.text, source: reply.source }, eventId };
      }
      if (latest) return latest;
    } catch {
      // A replica without the journal falls back to the meta's copy.
    }
    return { reply: cached };
  }

  /**
   * `to: <team>` has one meaning in v4-13: the team's front door, its orchestrator. Reaching every
   * member requires an explicit `broadcast`.
   */
  private resolveTeamTarget(name: string, host: string | undefined, sender: Party): { ids: string[]; failure?: "unknown_team" | "team_offline" | "ambiguous_team" | "loose_team" | "no_orchestrator" | "self_delivery" } {
    let teams = this.liveRosters().filter((t) => t.team === name && (!host || t.host === host));
    if (!teams.length) return { ids: [], failure: "unknown_team" };
    if (teams.length > 1) {
      // Prefer the sender's Host, then a team sharing the sender's own team channel.
      const sameHost = teams.filter((t) => t.host === sender.host);
      const pool = sameHost.length ? sameHost : teams;
      if (pool.length === 1) teams = pool;
      else {
        const senderRec = sender.id ? this.registry.get(sender.id) : undefined;
        const sameChannel = senderRec?.teamChannel ? pool.filter((t) => t.channel === senderRec.teamChannel) : [];
        if (sameChannel.length === 1) teams = sameChannel;
        else return { ids: [], failure: "ambiguous_team" };
      }
    }
    return this.teamFrontDoor(teams[0]!, sender);
  }

  private teamFrontDoor(team: TeamRecord, sender: Party): { ids: string[]; failure?: "loose_team" | "no_orchestrator" | "team_offline" | "self_delivery" } {
    const leads = team.members.filter((m) => isOrchestratorDuty(m.duty));
    // #196: a cohort known only from live registrations has no authoritative roster. That is a
    // different state from "a published roster has no front door", and the caller needs the fix.
    if (!team.authoritative) return { ids: [], failure: "loose_team" };
    if (leads.length !== 1 || leads[0]!.observer) return { ids: [], failure: "no_orchestrator" };
    const online = this.registry.all().filter((r) => this.isTeamMember(r, team) && (r.member ?? r.name) === leads[0]!.name &&
      r.role === "barista" && !r.observer && r.status !== "offline" && (this.hasOrderRoute(r.host)));
    if (online.length !== 1) return { ids: [], failure: "team_offline" };
    if (online[0]!.agentId === sender.id) return { ids: [], failure: "self_delivery" };
    return { ids: [online[0]!.agentId] };
  }

  private isTeamMember(rec: AgentRecord, team: TeamRecord, includeObserver = false): boolean {
    return rec.host === team.host && rec.team === team.team && rec.teamChannel === team.channel &&
      team.members.some((m) => m.name === (rec.member ?? rec.name) && (includeObserver || !m.observer));
  }

  private teamScope(order: Order): { team?: TeamRecord; ambiguous?: true } {
    if (!order.channel || order.channel === DEFAULT_CHANNEL) return {};
    const owners = this.liveRosters().filter((t) => t.channel === order.channel);
    if (owners.every((t) => !t.authoritative)) return {};
    const sender = this.registry.get(order.from.id);
    if (sender?.team && sender.teamChannel === order.channel) {
      const own = owners.find((t) => t.authoritative && this.isTeamMember(sender, t));
      return own ? { team: own } : { ambiguous: true };
    }
    if (owners.length === 1 && owners[0]!.authoritative) return { team: owners[0] };
    return owners.length ? { ambiguous: true } : {};
  }

  /**
   * Names a caller could have meant (r48 "did you mean"): members and duties of the team in scope
   * first; with no scope, every live roster's team, member and duty names and the registered Agents.
   */
  private recipientNames(order: Order): string[] {
    const { team } = this.teamScope(order);
    const rosters = team ? [team] : this.liveRosters();
    const names = rosters.flatMap((t) => [t.team, ...t.members.flatMap((m) => [m.name, ...(m.duty ? [m.duty] : [])])]);
    if (!team) names.push(...this.registry.all().filter((r) => r.role === "barista").map((r) => r.name));
    return [...new Set(names)];
  }

  /** A duty is a roster label in the current team scope. */
  private resolveDuty(order: Order, duty: string, host?: string): { ids: string[]; failure: "ambiguous_channel" | "ambiguous_duty" | "unknown_duty" | "unknown_team" | "no_online_barista" | "not_in_roster" } | { ids: string[]; failure?: undefined } {
    const want = duty.trim().toLowerCase();
    const { team, ambiguous } = this.teamScope(order);
    if (ambiguous) return { ids: [], failure: "ambiguous_channel" };
    // #117: a duty is resolvable even when the Order carries no channel (the default channel). Prefer
    // the current scope; otherwise look across live rosters — a duty held by exactly one roster
    // resolves there. A name held by no roster at all, with no scope to place it in, is not a duty:
    // keep the honest `unknown_team` rather than claiming a duty name we cannot find.
    let target = team;
    if (!target) {
      const holders = this.liveRosters().filter((t) => t.authoritative && t.members.some((m) => m.duty?.trim().toLowerCase() === want));
      if (holders.length > 1 && new Set(holders.map((t) => t.channel)).size > 1) return { ids: [], failure: "ambiguous_channel" };
      if (holders.length > 1) return { ids: [], failure: "ambiguous_duty" };
      target = holders[0];
    }
    if (!target) return { ids: [], failure: "unknown_team" };
    // #117: `duty@host` against a host that does not hold it is a duty miss, not an unknown team —
    // but only when the duty is real somewhere; a name nobody holds stays `unknown_team`.
    if (host && host !== target.host) {
      const known = this.liveRosters().some((t) => t.members.some((m) => m.duty?.trim().toLowerCase() === want));
      return { ids: [], failure: known ? "unknown_duty" : "unknown_team" };
    }
    const names = new Set(target.members.filter((m) => m.duty?.trim().toLowerCase() === want).map((m) => m.name));
    // Explicit `to: <duty>` is the escape hatch: it may reach an online observer too (#117/#192),
    // unlike routing-eligible candidates.
    const candidates = this.registry.all().filter((r) =>
      this.isTeamMember(r, target!, true) && names.has(r.member ?? r.name) && r.role === "barista" && r.status !== "offline");
    if (candidates.length > 1) return { ids: [], failure: "ambiguous_duty" };
    if (candidates.length === 1) return { ids: [candidates[0]!.agentId] };
    if (!names.size) return { ids: [], failure: "unknown_duty" };
    // #189: the duty exists in the roster but no in-roster member is online. If an out-of-roster
    // Agent with that duty is online, say so plainly — "nobody is online" would mislead the caller
    // into starting the member it can already see running.
    if (this.registry.all().some((r) => r.role === "barista" && r.status !== "offline" && (r.duty ?? "").trim().toLowerCase() === want)) {
      return { ids: [], failure: "not_in_roster" };
    }
    return { ids: [], failure: "no_online_barista" };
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
    this.links.get(rec.host)?.peer.notify(method, { ...params, agentId });
  }

  /**
   * One digest per observer per channel while there is new activity (v4-11). It is assembled from the
   * Threads this daemon can see; a child marks it partial because it sees only its own Host.
   */
  private emitDigests(): void {
    // v4-13: the Root publishes the complete network view while it is online; a child only takes
    // over when the Root is offline (its digest is then `partial`). This is one publisher per
    // observer, with the complete view whenever one exists (#109).
    if (!this.isRoot && this.rootOnline) return;
    // The Root sees every observer and the complete network, so it publishes for all of them; a
    // child only publishes for observers registered on itself, and only while the Root is away.
    const observers = this.registry.all().filter((r) => r.observer && (this.isRoot || r.host === this.host));
    if (!observers.length) return;
    const channels = [...new Set(observers.flatMap((r) => channelsOf(r)))];
    let moved = false;
    for (const channel of channels) {
      // A child that just took over starts from the takeover moment instead of replaying what the
      // Root already covered. Its existing cursors are moved forward in setRootOnline(false).
      const since = this.digestSince.get(channel) ?? this.digestTakeoverAt ?? 0;
      // #261: content activity, not raw activity — a heartbeat must not re-open a Thread.
      // #132: oldest first after the composite cursor (at, threadId): the 20 oldest changes are
      // shown, the cursor advances exactly past them, and everything newer (ties at the same
      // millisecond and a backlog beyond this 200-row page included) follows on the next interval.
      const changed = this.store.listThreadsInByContentAfter(channel, { at: since, threadId: this.digestSinceThread.get(channel) ?? "" }, 200);
      // v4-25: who is waiting at a dialog, read from the Registry now. It is not Thread content and
      // never moves the cursor (#261); a change in it alone is worth one digest, a steady state is not.
      const waiting = this.registry.all()
        .filter((r) => r.waitingFor && r.status !== "offline" && channelsOf(r).includes(channel))
        .map((r) => ({ agentId: r.agentId, address: r.address, ...r.waitingFor! }));
      const waitingSig = JSON.stringify(waiting.map((w) => [w.agentId, w.since]));
      const waitingChanged = waitingSig !== (this.digestWaitingSig.get(channel) ?? "[]");
      this.digestWaitingSig.set(channel, waitingSig);
      // A shrinking set is news too (a dialog was answered): it stops a pending observer wake.
      // Do not consume a local notice just because an offline observer is still in the registry.
      const channelObservers = observers.filter((r) => channelsOf(r).includes(channel));
      const reachable = channelObservers.filter((r) => {
        const peer = r.host === this.host ? this.agents.get(r.agentId) : this.children.get(r.host);
        return r.status !== "offline" && peer && !peer.isClosed;
      });
      const headlessDialogCancellations = reachable.length ? this.supervisor?.takeDialogCancellations?.(channel) ?? [] : [];
      if (!changed.length && !waitingChanged && !headlessDialogCancellations.length) continue;
      const visible = changed.slice(0, 20);
      const omitted = changed.slice(20);
      const overflow = omitted.length > 0;
      const digest: ChannelDigest = {
        digestId: `${this.host}:${++this.digestSeq}`,
        channel,
        since,
        threads: visible.map((m) => ({
          threadId: m.threadId,
          orderId: m.orderId,
          status: m.status,
          from: m.from,
          summary: m.summary,
          targets: m.targets,
          replies: (m.replies ?? []).length,
          declined: (m.declines ?? []).length,
          ...(m.closedAt ? { closedAt: m.closedAt } : {}),
          ...(m.parentThreadId ? { parentThreadId: m.parentThreadId } : {}),
          // #123: an observer needs to see who last spoke and roughly what, not only counts.
          ...(() => {
            // v4-26 (#289): the meta keeps only 600 chars of a reply; read the whole one from the
            // journal, and keep both ends — the tail is where errors and verdicts usually are.
            const latest = this.fullLatestReply(m);
            if (!latest) return {};
            const { reply, eventId } = latest;
            const clipped = reply.text.length > DIGEST_PREVIEW_CHARS;
            return {
              lastReplier: reply.agentId,
              lastReplierAddress: reply.address ?? this.registry.get(reply.agentId)?.address,
              lastReplyAt: reply.at,
              lastReplyText: clipped ? digestPreview(reply.text) : reply.text,
              ...(eventId ? { lastReplyEventId: eventId } : {}),
              ...(reply.source ? { lastReplySource: reply.source } : {}),
              ...(clipped || !eventId ? { lastReplyTruncated: true } : {}),
              ...(clipped && eventId ? { lastReplyLength: reply.text.length } : {}),
            };
          })(),
        })),
        omitted: omitted.length,
        ...(omitted.length ? { omittedThreadIds: omitted.map((m) => m.threadId) } : {}),
        omittedFailures: omitted.flatMap((m) =>
          m.status === "failed" && m.closedAt !== undefined && m.orderId
            ? [{ threadId: m.threadId, orderId: m.orderId, status: "failed" as const, summary: m.summary, closedAt: m.closedAt }]
            : [],
        ),
        ...(this.isRoot ? {} : { partial: true }),
        // A cancellation-only digest must not turn an unchanged wait into a new actionable alert.
        ...((waitingChanged || (changed.length && waiting.length)) ? { waiting } : {}),
        ...(headlessDialogCancellations.length ? { headlessDialogCancellations } : {}),
      };
      for (const rec of channelObservers) this.notifyAgent(rec.agentId, Methods.channelDigest, { digest });
      if (!visible.length) continue;
      // A channel cursor is global (one digest per channel per interval); persisting it is what
      // stops a restart from replaying stored activity to a new observer (v4-11 review).
      // #132: advance exactly past the newest Thread shown (time AND id), never to "now": a Thread
      // tied at that millisecond, or written between the read and now, is still ahead of the cursor.
      const lastShown = visible.at(-1)!;
      this.digestSince.set(channel, lastShown.contentActivityAt ?? lastShown.lastActivityAt ?? since);
      this.digestSinceThread.set(channel, lastShown.threadId);
      moved = true;
    }
    if (moved) {
      this.store.setKv("digestSince", Object.fromEntries(this.digestSince));
      this.store.setKv("digestSinceThread", Object.fromEntries(this.digestSinceThread));
    }
  }

  /** Content identity of a roster; an identical re-publish changes nothing (v4-13). */
  private teamHash(rec: Pick<TeamRecord, "team" | "channel" | "members" | "removed" | "authoritative">): string {
    const members = [...rec.members].sort((a, b) => a.name.localeCompare(b.name)).map((m) => JSON.stringify(m));
    return createHash("sha256").update([rec.team, rec.channel, rec.removed ? "removed" : "live", rec.authoritative ? "auth" : "derived", ...members].join("\n")).digest("hex").slice(0, 16);
  }

  /** The compact roster in a `team/roster` update / `teamContext`. */
  private rosterEntries(rec: TeamRecord): TeamRosterEntry[] {
    const agents = this.registry.all().filter((r) => r.host === rec.host && r.team === rec.team && r.teamChannel === rec.channel);
    // #115: mark the front door on the entry itself, so a handover note names the new one from data
    // rather than each client re-deriving it (and the note is never sent bare).
    const frontDoor = rec.members.find((m) => isOrchestratorDuty(m.duty))?.name;
    return rec.members.map((m) => {
      const a = agents.find((r) => (r.member ?? r.name) === m.name);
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
      by: { host: next.host, ...(this.store.getKv<Record<string, string>>("rosterOwners")?.[rosterKey(next)] ? { dir: this.store.getKv<Record<string, string>>("rosterOwners")![rosterKey(next)] } : {}) },
    };
    for (const r of this.registry.all()) {
      if (r.host !== this.host || r.team !== next.team || r.teamChannel !== next.channel || r.agentId === opts.skipAgentId) continue;
      this.notifyAgent(r.agentId, Methods.teamRoster, { update });
    }
  }

  /** One warning per channel that more than one team claims (v4-13, #113). */
  private noteChannelConflict(rec: TeamRecord): void {
    if (rec.removed) return;
    const others = [...this.teamRecords.values()].filter((t) => !t.removed && t.channel === rec.channel && (t.host !== rec.host || t.team !== rec.team));
    if (!others.length || this.teamConflicts.has(rec.channel)) return;
    this.teamConflicts.add(rec.channel);
    this.log(`channel #${rec.channel} is used by ${[...others, rec].map((t) => `${t.team}@${t.host}`).join(", ")}; a message without a target is ambiguous`);
  }

  private storeTeam(rec: TeamRecord, from?: Peer, opts: { skipAgentId?: string; requireDurable?: boolean } = {}): void {
    const key = rosterKey(rec);
    const current = this.teamRecords.get(key);
    const contentHash = this.teamHash(rec);
    // Identical content is a no-op: no revision bump, no roster note, no broadcast. This is what
    // makes `team start`/`team sync` idempotent and keeps a removed member from reappearing.
    if (current?.contentHash === contentHash && !rec.removed) return;
    // A strictly newer revision wins. Equal means a replay/retry: applying it again would only
    // reopen a window for a stale clock to overwrite a genuine update (v4-11 review).
    if (current?.revision !== undefined && rec.revision !== undefined && current.revision >= rec.revision) return;
    const next: TeamRecord = { ...rec, contentHash };
    if (opts.requireDurable) {
      const records = new Map(this.teamRecords);
      records.set(key, next);
      this.persistTeams([...records.values()]);
      this.teamRecords = records;
    } else {
      this.teamRecords.set(key, next);
      this.saveTeams();
    }
    this.noteChannelConflict(next);
    this.notifyRosterChange(current, next, opts);
    if (this.isRoot) for (const child of this.children.values()) if (child !== from && (child.meta.features as string[] | undefined)?.includes("teams")) child.notify(Methods.teamUpsert, { team: next });
  }

  private persistTeams(records: TeamRecord[]): void {
    const tmp = `${this.teamsFile}.tmp`;
    writeFileSync(tmp, JSON.stringify(records, null, 2), { mode: 0o600, flush: true });
    const fileFd = openSync(tmp, "r");
    try { fsyncSync(fileFd); } finally { closeSync(fileFd); }
    renameSync(tmp, this.teamsFile);
    const directoryFd = openSync(dirname(this.teamsFile), "r");
    try { fsyncSync(directoryFd); } finally { closeSync(directoryFd); }
  }

  private saveTeams(): void {
    try {
      this.persistTeams([...this.teamRecords.values()]);
    } catch (err) {
      this.log(`cannot save teams.json: ${(err as Error).message}`);
    }
  }

  private rosterState(peer: Peer, raw: unknown): TeamRosterStateResult {
    if (!this.isRoot) throw new RpcError("not_root", "this daemon is not the Root");
    if (peer.meta.kind !== "daemon" || !peer.hostIdentity || !peer.meta.host || peer.isClosed ||
        !peer.meta.hostReady || this.children.get(peer.meta.host) !== peer) {
      throw new RpcError("bad_identity", "roster state requires an authenticated Host connection");
    }
    const parsed = TeamRosterStateRequest.safeParse(raw);
    if (!parsed.success) throw new RpcError("bad_request", parsed.error.message);
    const owned = [...this.teamRecords.values()].filter((record) =>
      record.rosterRootId === parsed.data.rosterRootId && record.rosterOwnerHostId === peer.hostIdentity!.hostId);
    const cursor = owned.sort((a, b) => (b.rosterCasRevision ?? 0) - (a.rosterCasRevision ?? 0))[0];
    return {
      rosterRootId: parsed.data.rosterRootId,
      revision: cursor?.rosterCasRevision ?? 0,
      contentHash: cursor?.rosterCasContentHash ?? null,
    };
  }

  /** Root-side durable compare-and-swap. The authenticated peer identity, never request data, owns the roster. */
  private acknowledgeRoster(peer: Peer, raw: unknown): TeamRosterAckResult {
    if (!this.isRoot) throw new RpcError("not_root", "this daemon is not the Root");
    if (peer.meta.kind !== "daemon" || !peer.hostIdentity || !peer.meta.host || peer.isClosed ||
        !peer.meta.hostReady || this.children.get(peer.meta.host) !== peer) {
      throw new RpcError("bad_identity", "roster acknowledgment requires an authenticated Host connection");
    }
    const parsed = TeamRosterAckRequest.safeParse(raw);
    if (!parsed.success) throw new RpcError("bad_request", parsed.error.message);
    const request = parsed.data;
    const host = peer.meta.host as string;
    if (request.roster.host !== host || request.roster.rosterRootId !== request.rosterRootId ||
        request.roster.revision !== request.revision || request.roster.contentHash !== request.contentHash) {
      throw new RpcError("bad_identity", "roster identity, Host, revision, or content hash does not match the authenticated request");
    }
    if (request.tombstones.some((record) => record.host !== host || record.rosterRootId !== request.rosterRootId)) {
      throw new RpcError("bad_identity", "roster tombstones must belong to this authenticated Host and rosterRootId");
    }

    const owned = [...this.teamRecords.values()].filter((record) =>
      record.rosterRootId === request.rosterRootId && record.rosterOwnerHostId === peer.hostIdentity!.hostId);
    const cursor = owned.sort((a, b) => (b.rosterCasRevision ?? 0) - (a.rosterCasRevision ?? 0))[0];
    const currentRevision = cursor?.rosterCasRevision ?? 0;
    const currentHash = cursor?.rosterCasContentHash ?? null;
    const requestHash = createHash("sha256").update(canonicalJson(request)).digest("hex");
    if (currentRevision === request.revision && currentHash === request.contentHash && cursor?.rosterCasRequestHash === requestHash) {
      return { status: "ack", rosterRootId: request.rosterRootId, revision: request.revision, contentHash: request.contentHash };
    }

    const occupied = this.teamRecords.get(rosterKey(request.roster));
    if (occupied?.rosterRootId && occupied.rosterRootId !== request.rosterRootId) {
      return { status: "conflict", reason: "destination_owned", rosterRootId: request.rosterRootId, revision: currentRevision, contentHash: currentHash };
    }
    if (currentRevision !== request.baseRevision || currentHash !== request.baseContentHash || request.revision !== request.baseRevision + 1) {
      return { status: "conflict", reason: "stale_base", rosterRootId: request.rosterRootId, revision: currentRevision, contentHash: currentHash };
    }

    const next = new Map(this.teamRecords);
    const changed: Array<{ previous?: TeamRecord; next: TeamRecord }> = [];
    const tombstone = (previous: TeamRecord): TeamRecord => ({
      ...previous,
      members: [],
      revision: request.revision,
      contentHash: this.teamHash({ ...previous, members: [], removed: true }),
      removed: true,
      rosterOwnerHostId: peer.hostIdentity!.hostId,
      rosterCasRevision: request.revision,
      rosterCasContentHash: request.contentHash,
      rosterCasRequestHash: requestHash,
    });
    for (const previous of owned) {
      const renamed = !request.roster.removed && !previous.removed &&
        (previous.team !== request.roster.team || previous.channel !== request.roster.channel);
      if (renamed) {
        const removed = tombstone(previous);
        next.set(rosterKey(removed), removed);
        changed.push({ previous, next: removed });
      }
    }
    for (const requestedTombstone of request.tombstones) {
      const key = rosterKey(requestedTombstone);
      const previous = owned.find((record) => rosterKey(record) === key) ?? this.teamRecords.get(key);
      if (!previous || previous.host !== host || (previous.rosterRootId && previous.rosterRootId !== request.rosterRootId) ||
          (previous.rosterOwnerHostId && previous.rosterOwnerHostId !== peer.hostIdentity.hostId)) {
        throw new RpcError("bad_request", "a roster tombstone must refer to a record owned by this authenticated Host and rosterRootId");
      }
      const removed = tombstone({ ...previous, rosterRootId: request.rosterRootId });
      next.set(rosterKey(removed), removed);
      changed.push({ previous, next: removed });
    }
    const priorAtKey = next.get(rosterKey(request.roster));
    const committed: TeamRecord = {
      ...request.roster,
      rosterOwnerHostId: peer.hostIdentity.hostId,
      contentHash: request.contentHash,
      revision: request.revision,
      rosterCasRevision: request.revision,
      rosterCasContentHash: request.contentHash,
      rosterCasRequestHash: requestHash,
    };
    next.set(rosterKey(committed), committed);
    changed.push({ previous: priorAtKey, next: committed });
    for (const [key, record] of next) {
      if (record.rosterRootId !== request.rosterRootId || record.rosterOwnerHostId !== peer.hostIdentity.hostId) continue;
      next.set(key, { ...record, rosterCasRevision: request.revision, rosterCasContentHash: request.contentHash, rosterCasRequestHash: requestHash });
    }

    // Persist the complete upsert+tombstone set before mutating memory or returning an acknowledgment.
    this.persistTeams([...next.values()]);
    this.teamRecords = next;
    for (const item of changed) {
      this.noteChannelConflict(item.next);
      this.notifyRosterChange(item.previous, item.next);
      for (const child of this.children.values()) {
        if ((child.meta.features as string[] | undefined)?.includes("teams")) child.notify(Methods.teamUpsert, { team: item.next });
      }
    }
    return { status: "ack", rosterRootId: request.rosterRootId, revision: request.revision, contentHash: request.contentHash };
  }

  /** Find the nearest recorded roster owner for implicit sync when the file cannot be read. */
  savedRosterAncestor(start: string): string | undefined {
    const owners = this.store.getKv<Record<string, string>>("rosterOwners") ?? {};
    const paths = new Set(Object.values(owners).map(canonicalPathOrMissing));
    let dir = canonicalPathOrMissing(start);
    while (!paths.has(dir)) {
      const parent = dirname(dir);
      if (parent === dir) return undefined;
      dir = parent;
    }
    return dir;
  }

  quarantineTeamRoster(rosterDir: string): string[] {
    const canonical = canonicalPathOrMissing(rosterDir);
    const owners = this.store.getKv<Record<string, string>>("rosterOwners") ?? {};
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
    return this.supervisor?.markRosterTuiReservationsStale(canonical) ?? [];
  }

  quarantineTeamMember(rosterDir: string, memberName: string): void {
    const canonical = canonicalPathOrMissing(rosterDir);
    const owners = this.store.getKv<Record<string, string>>("rosterOwners") ?? {};
    for (const record of this.local.values()) {
      if (!record.team || !record.teamChannel || (record.member ?? record.name) !== memberName) continue;
      const key = rosterKey({ host: this.host, team: record.team, channel: record.teamChannel });
      let owner: string | undefined;
      try { owner = owners[key] ? realpathSync(owners[key]!) : undefined; } catch { /* stale owner */ }
      if (owner === canonical) this.agents.get(record.agentId)?.close();
    }
  }

  revokeTeamPath(grantId: string): PathGrant {
    const grant = revokeMemberPath(this.store.home, grantId, "revoked-pending");
    const owners = this.store.getKv<Record<string, string>>("rosterOwners") ?? {};
    for (const record of this.local.values()) {
      if (record.team !== grant.team || (record.member ?? record.name) !== grant.member || !record.teamChannel) continue;
      const key = rosterKey({ host: this.host, team: record.team, channel: record.teamChannel });
      if (owners[key] !== grant.rosterRoot) continue;
      let cwd: string | undefined;
      try { cwd = realpathSync(record.cwd); } catch { /* a removed directory still lacks authority */ }
      if (cwd === undefined || cwd === grant.target) this.agents.get(record.agentId)?.close();
    }
    this.supervisor?.holdAfterSafetyStop(grant.rosterRoot, grant.member);
    this.supervisor?.killTeam(grant.rosterRoot, grant.member, grant.target);
    return this.localTeamPathGrants().find((entry) => entry.grantId === grantId)!;
  }

  localTeamPathGrants(): PathGrant[] {
    return readPathGrants(this.store.home).map((grant) => {
      if (grant.state !== "revoked-pending" || this.supervisor?.isStoppingTeamPath(grant.rosterRoot, grant.target)) return grant;
      return revokeMemberPath(this.store.home, grant.grantId);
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
    const roster = this.teamRecords.get(rosterKey({ host: this.host, team: identity.team, channel: identity.teamChannel }));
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
    const roster = this.teamRecords.get(key);
    const memberName = identity.member ?? identity.name;
    const member = roster?.members.find((entry) => entry.name === memberName);
    if (identity.mode !== "tui" && member?.mode !== "tui") return;
    if (!roster?.authoritative || roster.removed) {
      throw new RpcError("team_not_published", "publish this team with cafe team sync before opening its terminal session");
    }
    const owner = this.store.getKv<Record<string, string>>("rosterOwners")?.[key];
    if (identity.mode === "tui" && member?.mode !== "tui" && owner && this.supervisor) {
      const dir = canonicalPathOrMissing(owner);
      const synced = this.supervisor.syncedSpec(dir);
      const entry = synced?.members.find((candidate) => candidate.name === memberName && candidate.mode !== "tui");
      if (!synced || !entry || synced.name !== identity.team || synced.channel !== identity.teamChannel || this.supervisor.relocationFenceBlocks(dir)) {
        throw new RpcError("team_launch_mismatch", "sync the team before opening this member's terminal");
      }
      if (this.supervisor.heldMembers(dir).includes(memberName)) throw new RpcError("team_launch_mismatch", "this member was held after a safety stop; run cafe team sync first");
      const memberDir = validateMemberPath(this.store.home, dir, memberName, entry.dir).realPath;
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
      if (owner && member) allowed = validateMemberPath(this.store.home, owner, memberName, member.dir).realPath;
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
    const owner = this.store.getKv<Record<string, string>>("rosterOwners")?.[key];
    if (!owner) return false;
    try {
      const expected = validateMemberPath(this.store.home, owner, memberName, member.dir).realPath;
      return realpathSync(identity.cwd) !== expected;
    } catch {
      return false;
    }
  }

  /** A registering member teaches this daemon its roster (from teamDir when readable) and publishes it. */
  private learnTeam(rec: AgentRecord): void {
    if (!rec.team || !rec.teamChannel) return;
    const key = rosterKey({ host: rec.host, team: rec.team, channel: rec.teamChannel });
    const current = this.teamRecords.get(key);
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
    if (!this.isRoot && this.rootOnline) {
      if (this.rootSupports("teams")) {
        this.teamLocalLogged = false;
        const saved = this.teamRecords.get(key);
        if (saved) this.uplink!.notify(Methods.teamUpsert, { team: saved });
      } else if (!this.teamLocalLogged) {
        this.teamLocalLogged = true;
        this.log("root does not advertise teams; rosters stay local (cafe team status shows this)");
      }
    }
  }

  /**
   * Publish a roster read from disk even when no worker starts (a TUI-only team), so the Teams
   * page and `to: <team>` do not have to wait for the first registration (v4-11 review). v4-13:
   * this is the only operation that clears a tombstone, and it always publishes the full roster.
   */
  restoreLocalRosterWriteScopes(supervisor: NonNullable<Daemon["supervisor"]>): void {
    const owners = this.store.getKv<Record<string, string>>("rosterOwners") ?? {};
    const rosters: Array<{ directory: string; team: TeamSpec }> = [];
    for (const [key, record] of this.teamRecords) {
      if (record.host !== this.host || !record.authoritative || record.removed || !owners[key]) continue;
      if (!record.members.some((member) => member.mode === "tui" || memberAccess(member, record.members).access === "write")) continue;
      rosters.push({ directory: owners[key], team: { name: record.team, channel: record.channel, members: record.members } });
    }
    supervisor.bootstrapRosterWriteScopes(rosters);
  }

  private persistTeamRosterCas(): void {
    this.store.setKv("teamRosterCas", this.teamRosterCasStates);
  }

  private rosterRootIdFor(canonicalDir: string): string {
    const ids = this.store.getKv<Record<string, string>>("rosterRootIds") ?? {};
    if (ids[canonicalDir]) return ids[canonicalDir]!;
    const rosterRootId = randomUUID();
    this.store.setKv("rosterRootIds", { ...ids, [canonicalDir]: rosterRootId });
    return rosterRootId;
  }

  private rosterCasContentHash(roster: TeamRecord): string {
    const { revision: _revision, contentHash: _hash, rosterOwnerHostId: _owner, rosterCasRevision: _casRevision,
      rosterCasContentHash: _casHash, rosterCasRequestHash: _requestHash, ...content } = roster;
    return createHash("sha256").update(canonicalJson(content)).digest("hex");
  }

  private teamRosterDesiredMatchesAck(state: TeamRosterCasState): boolean {
    return state.desired.contentHash === state.acknowledged?.contentHash &&
      canonicalJson(state.desired.tombstones) === canonicalJson(state.acknowledged.tombstones);
  }

  private rosterCasTombstones(state: TeamRosterCasState, roster: TeamRecord, revision: number): TeamRecord[] {
    const candidates = [...state.desired.tombstones];
    if (state.acknowledged && (state.acknowledged.roster.team !== roster.team || state.acknowledged.roster.channel !== roster.channel)) {
      candidates.push(state.acknowledged.roster);
    }
    const unique = new Map(candidates.map((record) => [rosterKey(record), record]));
    return [...unique.values()].map((record) => ({ ...record, rosterRootId: state.rosterRootId, members: [], revision, removed: true }));
  }

  private prepareTeamRosterCas(rosterDir: string, roster: TeamRecord, tombstones: TeamRecord[] = []): string {
    const rosterRootId = this.rosterRootIdFor(rosterDir);
    const baseRoster: TeamRecord = { ...roster, rosterRootId };
    const contentHash = this.rosterCasContentHash(baseRoster);
    const current: TeamRosterCasState = this.teamRosterCasStates[rosterRootId] ?? {
      rosterRootId,
      rosterDir,
      status: "publish_pending",
      desired: { roster: baseRoster, contentHash, tombstones },
    };
    current.rosterDir = rosterDir;
    current.desired = { roster: baseRoster, contentHash, tombstones };
    if (!current.pending && this.teamRosterDesiredMatchesAck(current)) {
      current.status = "acknowledged";
    } else if (!current.pending) {
      const revision = (current.acknowledged?.revision ?? 0) + 1;
      const nextRoster = { ...baseRoster, revision, contentHash };
      const casTombstones = this.rosterCasTombstones(current, nextRoster, revision);
      current.pending = {
        rosterRootId,
        baseRevision: current.acknowledged?.revision ?? 0,
        baseContentHash: current.acknowledged?.contentHash ?? null,
        revision,
        contentHash,
        roster: nextRoster,
        tombstones: casTombstones,
      };
      current.status = "publish_pending";
    } else {
      current.status = "publish_pending";
    }
    this.teamRosterCasStates[rosterRootId] = current;
    this.persistTeamRosterCas();
    return rosterRootId;
  }

  private async syncTeamRosterCas(peer: Peer, rosterRootId: string): Promise<void> {
    if (this.rosterCasSending.has(rosterRootId) || peer.isClosed || !this.rootSupports("team-roster-ack-v1")) return;
    this.rosterCasSending.add(rosterRootId);
    let retryAfter = false;
    try {
      for (let pass = 0; pass < 2; pass++) {
        let state = this.teamRosterCasStates[rosterRootId];
        if (!state) return;
        const rootState = await peer.request<TeamRosterStateResult>(Methods.teamRosterState, { rosterRootId });
        state = this.teamRosterCasStates[rosterRootId]!;
        const matches = (revision: number, contentHash: string | null) => rootState.revision === revision && rootState.contentHash === contentHash;
        if (state.pending && matches(state.pending.revision, state.pending.contentHash)) {
          state.acknowledged = { roster: state.pending.roster, contentHash: state.pending.contentHash, tombstones: state.pending.tombstones, revision: state.pending.revision };
          state.pending = undefined;
          state.status = "acknowledged";
          this.persistTeamRosterCas();
        } else if (state.acknowledged
          ? !matches(state.acknowledged.revision, state.acknowledged.contentHash)
          : !matches(0, null)) {
          state.status = "revision_conflict";
          this.persistTeamRosterCas();
          this.log(`team roster ${rosterRootId} conflicts with Root revision ${rootState.revision}; inspect and resolve before publishing`);
          return;
        }
        if (!state.pending && !this.teamRosterDesiredMatchesAck(state)) {
          const revision = (state.acknowledged?.revision ?? 0) + 1;
          const roster = { ...state.desired.roster, revision, contentHash: state.desired.contentHash };
          const tombstones = this.rosterCasTombstones(state, roster, revision);
          state.pending = {
            rosterRootId,
            baseRevision: state.acknowledged?.revision ?? 0,
            baseContentHash: state.acknowledged?.contentHash ?? null,
            revision,
            contentHash: state.desired.contentHash,
            roster,
            tombstones,
          };
          state.status = "publish_pending";
          this.persistTeamRosterCas();
        }
        if (!state.pending) return;
        const pending = state.pending;
        const result = await peer.request<TeamRosterAckResult>(Methods.teamRosterAck, pending);
        state = this.teamRosterCasStates[rosterRootId]!;
        if (result.status === "conflict") {
          state.status = "revision_conflict";
          this.persistTeamRosterCas();
          this.log(`team roster ${rosterRootId} conflicts with Root state (${result.reason}, revision ${result.revision}); inspect and resolve before publishing`);
          return;
        }
        if (result.rosterRootId !== rosterRootId || result.revision !== pending.revision || result.contentHash !== pending.contentHash) {
          state.status = "revision_conflict";
          this.persistTeamRosterCas();
          this.log(`Root acknowledged an unexpected revision for team roster ${rosterRootId}; inspect and resolve before publishing`);
          return;
        }
        state.acknowledged = { roster: pending.roster, contentHash: pending.contentHash, tombstones: pending.tombstones, revision: pending.revision };
        state.pending = undefined;
        state.status = "acknowledged";
        this.persistTeamRosterCas();
        if (state.desired.contentHash === state.acknowledged.contentHash) return;
      }
      const latest = this.teamRosterCasStates[rosterRootId];
      retryAfter = !!latest && !this.teamRosterDesiredMatchesAck(latest);
    } catch (error) {
      const state = this.teamRosterCasStates[rosterRootId];
      if (state) {
        state.status = "publish_pending";
        this.persistTeamRosterCas();
      }
      this.log(`team roster ${rosterRootId} publication pending: ${(error as Error).message}`);
    } finally {
      this.rosterCasSending.delete(rosterRootId);
      if (retryAfter && this.rootOnline && this.uplink === peer) {
        const timer = setTimeout(() => void this.syncTeamRosterCas(peer, rosterRootId), 0);
        timer.unref?.();
      }
    }
  }

  private syncAllTeamRosterCas(peer: Peer): void {
    for (const rosterRootId of Object.keys(this.teamRosterCasStates)) void this.syncTeamRosterCas(peer, rosterRootId);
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
    const owner = this.store.getKv<Record<string, string>>("rosterOwners")?.[key];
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
    const owners = this.store.getKv<Record<string, string>>("rosterOwners") ?? {};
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
    const currentSource = this.teamRecords.get(ownerKey);
    if (currentSource && (currentSource.team !== team.name || currentSource.channel !== team.channel)) {
      throw new RpcError("conflict", "relocation must retain the exact saved team and channel identity");
    }
    const oldFile = join(source, ".cafe");
    const newFile = join(destination, ".cafe");
    const committedHash = existsSync(oldFile) ? createHash("sha256").update(readFileSync(oldFile)).digest("hex") : "";
    if (!existsSync(newFile) || createHash("sha256").update(readFileSync(newFile)).digest("hex") !== targetHash) {
      throw new RpcError("conflict", "destination roster changed during relocation; retry with the current file");
    }
    for (const member of team.members) validateMemberPath(this.store.home, destination, member.name, member.dir);
    let result: Awaited<ReturnType<NonNullable<Daemon["supervisor"]>["relocateTeam"]>>;
    try {
      result = await this.supervisor.relocateTeam({
        rosterRootId: pending?.rosterRootId ?? this.rosterRootIdFor(source),
        ownerKey, fromPath: source, toPath: destination, committedHash, targetHash, targetSpec: team,
        quarantineSource: () => this.quarantineTeamRoster(source),
      });
    } catch (error) {
      throw new RpcError("conflict", (error as Error).message);
    }
    if (result.pending.length) return { relocated: false, pending: result.pending, publishPending: false };
    await this.recoverTeamRelocation();
    return { relocated: true, pending: [], publishPending: this.teamPublishPending(destination) };
  }

  async recoverTeamRelocation(): Promise<void> {
    const relocation = this.supervisor?.pendingTeamRelocation();
    if (!relocation || relocation.phase !== "committing") return;
    const owners = this.store.getKv<Record<string, string>>("rosterOwners") ?? {};
    const file = join(relocation.toPath, ".cafe");
    if (!existsSync(file) || createHash("sha256").update(readFileSync(file)).digest("hex") !== relocation.targetHash) {
      throw new RpcError("conflict", "destination roster changed while relocation was pending");
    }
    const destinationTeam = TeamLaunchSpec.safeParse(relocation.targetSpec);
    if (!destinationTeam.success) throw new RpcError("bad_request", destinationTeam.error.message);
    for (const member of destinationTeam.data.members) validateMemberPath(this.store.home, relocation.toPath, member.name, member.dir);
    if (Object.entries(owners).some(([key, path]) => key !== relocation.ownerKey && canonicalPathOrMissing(path) === relocation.toPath)) {
      throw new RpcError("conflict", "destination acquired a different roster owner during relocation");
    }
    if (owners[relocation.ownerKey] !== relocation.toPath) {
      if (owners[relocation.ownerKey] !== relocation.fromPath) throw new RpcError("conflict", "relocation owner changed while recovery was pending");
      this.quarantineTeamRoster(relocation.fromPath);
      this.store.setKv("rosterOwners", { ...owners, [relocation.ownerKey]: relocation.toPath });
    }
    for (const grant of readPathGrants(this.store.home)) if (grant.rosterRoot === relocation.fromPath && grant.state !== "revoked") revokeMemberPath(this.store.home, grant.grantId);
    const ids = this.store.getKv<Record<string, string>>("rosterRootIds") ?? {};
    const { [relocation.fromPath]: _sourceId, ...otherIds } = ids;
    this.store.setKv("rosterRootIds", { ...otherIds, [relocation.toPath]: relocation.rosterRootId });
    const casState = this.teamRosterCasStates[relocation.rosterRootId];
    if (casState) {
      casState.rosterDir = relocation.toPath;
      this.persistTeamRosterCas();
    }
    this.publishRoster(relocation.toPath, relocation.targetSpec, relocation.id);
    this.supervisor!.completeTeamRelocation(relocation.id);
  }

  publishRoster(rosterDir: string, team: TeamSpec, relocationId?: string): void {
    const parsed = TeamLaunchSpec.safeParse(team);
    if (!parsed.success) throw new RpcError("bad_request", parsed.error.message);
    team = parsed.data;
    if (!team.name || !team.channel) return;
    const key = rosterKey({ host: this.host, team: team.name, channel: team.channel });
    this.assertTeamNotRemoving(key);
    const previous = this.teamRecords.get(key);
    const canonical = this.canonicalRosterDir(rosterDir);
    const relocation = this.supervisor?.pendingTeamRelocation();
    if ((relocation?.fromPath === canonical || relocation?.toPath === canonical) && relocation.id !== relocationId) {
      throw new RpcError("conflict", `team directory ${canonical} is fenced by a roster relocation`);
    }
    const launches: Array<{ name: string; cwd: string; hash: string }> = [];
    try {
      for (const member of team.members) {
        const { realPath } = validateMemberPath(this.store.home, canonical, member.name, member.dir);
        if (member.mode === "tui") launches.push({ name: member.name, cwd: realPath, hash: memberLaunchHash(canonical, team, member, realPath) });
      }
    } catch (err) {
      throw new RpcError("bad_request", (err as Error).message);
    }
    const owners = new Map(Object.entries(this.store.getKv<Record<string, string>>("rosterOwners") ?? {}));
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
    const useRosterCas = !this.isRoot && this.testTeamRosterAckFeature;
    const renamedRecords = useRosterCas
      ? [...owners].filter(([oldKey, directory]) => oldKey !== key && directory === canonical)
        .map(([oldKey]) => this.teamRecords.get(oldKey)).filter((record): record is TeamRecord => !!record && !record.removed)
      : [];
    try {
      this.supervisor?.commitRosterWriteScopes(canonical, team);
    } catch (err) {
      throw new RpcError("bad_request", (err as Error).message);
    }
    for (const old of renamedRecords) {
      const oldKey = rosterKey(old);
      owners.delete(oldKey);
      this.storeTeam({ ...old, members: [], removed: true, revision: Math.max(Date.now(), (old.revision ?? 0) + 1) });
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
    if (!this.isRoot) {
      const saved = this.teamRecords.get(key);
      if (saved && useRosterCas) {
        const rosterRootId = this.prepareTeamRosterCas(canonical, saved, renamedRecords);
        if (this.rootOnline && this.uplink && this.rootSupports("team-roster-ack-v1")) void this.syncTeamRosterCas(this.uplink, rosterRootId);
      } else if (saved && this.rootOnline && this.rootSupports("teams")) {
        this.uplink!.notify(Methods.teamUpsert, { team: saved });
      }
    }
    this.log(`roster ${team.name} published from ${rosterDir}`);
  }

  /** Every stored roster record, including tombstones (#264: the remove path must see them). */
  allTeamRecords(): TeamRecord[] {
    return [...this.teamRecords.values()];
  }

  /**
   * #264: tombstones (`removed: true`) exist so a delayed roster update cannot resurrect a team, but
   * they had no lifecycle end: they were filtered out of every view and could not be removed again.
   * A tombstone may be purged when nothing still refers to it — no open Thread in its channel and no
   * rosterOwner pin for one of its directories. `dryRun` reports the same decision without writing.
   */
  pruneTeams(opts: { dryRun?: boolean; host?: string } = {}): { purged: string[]; wouldPurge: string[]; skipped: Array<{ team: string; channel: string; reason: string }> } {
    const host = opts.host ?? this.host;
    const owners = this.store.getKv<Record<string, string>>("rosterOwners") ?? {};
    const purged: string[] = [];
    const wouldPurge: string[] = [];
    const skipped: Array<{ team: string; channel: string; reason: string }> = [];
    // #317: every Thread of the channel counts, not the newest page (a follow-up reopens an old one).
    const open = (channel: string) => this.store.hasOpenThreadIn(channel);
    for (const [key, t] of [...this.teamRecords]) {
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
        this.teamRecords.delete(key);
        purged.push(name);
      }
    }
    if (!opts.dryRun && purged.length) {
      this.saveTeams();
      // A child cannot broadcast; the Root stores the purge and re-broadcasts the absence is implied
      // by the tombstone never returning. Only log here — peers drop a purged record on next sync.
      this.log(`purged ${purged.length} team tombstone(s): ${purged.join(", ")}`);
    }
    return { purged, wouldPurge, skipped };
  }

  private retireMemberOrders(record: AgentRecord, reason: string): void {
    const peer = this.agents.get(record.agentId);
    if (!peer) return;
    let cursor: { createdAt: number; threadId: string } | undefined;
    while (true) {
      const page = this.store.openThreadsPage(200, cursor);
      if (!page.length) break;
      for (const meta of page) {
        const order = this.findParentOrder(meta.orderId, meta.threadId);
        if (!order) continue;
        const delivery = this.findDelivery(order, record.agentId, this.host);
        if (!delivery) continue;
        const events = this.store.readOrderEvents(meta.file, order.orderId).map(({ event }) => event)
          .filter((event) => "agentId" in event && event.agentId === record.agentId);
        if (events.some((event) => event.type === "order.declined" || (event.type === "order.replied" && event.final))) continue;
        this.agentEvent(peer, { orderId: order.orderId, threadId: meta.threadId, assignmentId: delivery.assignmentId }, {
          type: "order.declined", agentId: record.agentId, reason, unavailable: true,
          ...(events.some((event) => event.type === "order.acked") ? { started: true } : {}),
        });
      }
      const last = page.at(-1)!;
      cursor = { createdAt: last.createdAt, threadId: last.threadId };
    }
    peer.close();
    this.onPeerClosed(peer);
  }

  async removeLocalTeam(teamName: string, channel: string): Promise<{ removed: number; stopped: number }> {
    const key = rosterKey({ host: this.host, team: teamName, channel });
    const sup = this.supervisor;
    const owner = this.store.getKv<Record<string, string>>("rosterOwners")?.[key];
    const dirs = new Set(sup?.syncedRosters().filter(({ spec }) => spec.name === teamName && spec.channel === channel).map(({ rosterDir }) => rosterDir));
    if (owner) dirs.add(owner);
    const remove = async (): Promise<{ removed: number; stopped: number }> => {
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
      for (const record of live) this.retireMemberOrders(record, "the team was removed");
      const results = sup ? await Promise.all([...dirs].map((dir) => sup.retireTeamWorkers(dir))) : [];
      if (results.some((result) => result.pending)) throw new RpcError("revocation_pending", `waiting for ${teamName}'s workers to stop; retry cafe team remove ${teamName}`);
      sup?.dropTeamRecords(teamName, channel);
      this.removingTeams.delete(key);
      return { removed, stopped: results.reduce((count, result) => count + result.stopped, 0) };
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
    for (const [key, t] of [...this.teamRecords]) {
      if (t.host !== host || t.team !== teamName || t.removed) continue;
      // #252 review: same-named teams on one Host may differ by channel. A caller that names one
      // channel removes only that roster; without a channel every matching roster is removed.
      if (channel !== undefined && t.channel !== channel) continue;
      this.storeTeam({ ...t, members: [], removed: true, revision: Math.max(Date.now(), (t.revision ?? 0) + 1) }, from, { requireDurable: host === this.host });
      if (this.teamRecords.get(key)?.removed) removed++;
      // A child cannot broadcast to the network; the Root stores the tombstone and re-broadcasts it.
      if (!this.isRoot && this.rootOnline && this.rootSupports("teams")) {
        const saved = this.teamRecords.get(key);
        if (saved) this.uplink!.notify(Methods.teamUpsert, { team: saved });
      }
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
    const record = this.teamRecords.get(key);
    if (record?.removed) return true;
    if (record || !this.loadedTeamRecords || interrupted) return false;
    const owner = this.store.getKv<Record<string, string>>("rosterOwners")?.[key];
    return !owner;
  }

  /** v4-31: whether this Host's roster of that team and channel was removed (tombstoned). */
  teamRemoved(team: string, channel: string): boolean {
    return this.teamRecords.get(rosterKey({ host: this.host, team, channel }))?.removed === true;
  }

  /**
   * #195/#270: drop the rosterOwner pins of a team that is (being) removed. Idempotent; called by
   * `removeTeam` and by a remove of an already-removed team, so a pin left behind by an older build
   * can be released by the same person action instead of blocking `team prune` forever.
   */
  releaseTeamPins(teamName: string, host: string = this.host, channel?: string, only?: (dir: string) => boolean): number {
    const owners = { ...(this.store.getKv<Record<string, string>>("rosterOwners") ?? {}) };
    let released = 0;
    for (const [key, dir] of Object.entries(owners)) {
      if (!key.startsWith(`${host}/${teamName}/`)) continue;
      if (channel !== undefined && key !== `${host}/${teamName}/${channel}`) continue;
      if (only && !only(dir)) continue;
      delete owners[key];
      released++;
    }
    if (released) this.store.setKv("rosterOwners", owners);
    return released;
  }

  /** The playbook + roster a registering member receives (v4-13). */
  private teamContextFor(rec: AgentRecord): TeamContext | undefined {
    if (!rec.team || !rec.teamChannel) return undefined;
    const team = this.teams().find((t) => t.host === rec.host && t.team === rec.team && t.channel === rec.teamChannel);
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
    const rosterDir = team.host === this.host ? this.store.getKv<Record<string, string>>("rosterOwners")?.[rosterKey(team)] : undefined;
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
    if (displayName) this.assertHostNameFree(displayName);
    for (const alias of addAliases.filter(Boolean)) this.assertHostNameFree(alias);
    for (const alias of removeAliases.filter(Boolean)) this.assertHostAliasRemovable(alias);
    if (displayName) {
      const next = displayName.trim();
      // The old display name stays routable but is not a display candidate any more.
      if (this.displayName && this.displayName !== next) this.hostLegacyAliases = [...new Set([...this.hostLegacyAliases, this.displayName])];
      this.displayName = next;
      this.config.displayName = this.displayName;
    }
    this.hostAliases = this.hostAliases.filter((a) => !removeAliases.includes(a));
    this.hostAliases = [...new Set([...this.hostAliases, ...addAliases.map((a) => a.trim()).filter(Boolean)])];
    this.config.aliases = this.hostAliases;
    this.config.legacyAliases = this.hostLegacyAliases;
    saveConfig(this.config, this.store.home);
    const rec = this.daemonRecords.get(this.host)!;
    rec.displayName = this.displayName;
    rec.aliases = this.hostAliases;
    rec.legacyAliases = this.hostLegacyAliases;
    this.emitDaemons();
    if (!this.isRoot && this.rootOnline) this.uplink!.notify(Methods.hostIdentity, { displayName: this.displayName, aliases: this.hostAliases, removeAliases, legacyAliases: this.hostLegacyAliases });
    this.log(`renamed host to ${this.displayName}${this.hostAliases.length ? ` (aliases: ${this.hostAliases.join(", ")})` : ""}`);
    return rec;
  }

  /** Root: rename another Daemon. Works while it is offline (the alias is applied on reconnect). */
  renameHost(host: string, displayName: string, opts: { aliases?: string[]; removeAliases?: string[] } = {}): DaemonRecord {
    if (!this.isRoot) throw new RpcError("not_root", "only the Root can rename another Host");
    const rec = this.daemonRecords.get(host);
    if (!rec) throw new RpcError("not_found", `no daemon '${host}'`);
    const name = displayName.trim() || rec.displayName || host;
    if (name !== (rec.displayName ?? rec.host)) this.assertHostNameFree(name, host);
    const add = (opts.aliases ?? []).map((a) => a.trim()).filter(Boolean);
    for (const a of add) this.assertHostNameFree(a, host);
    const remove = new Set((opts.removeAliases ?? []).map((a) => a.trim()).filter(Boolean));
    for (const a of remove) {
      if (a === host || a === name || (rec.legacyAliases ?? []).includes(a))
        throw new RpcError("bad_request", `'${a}' is kept for routing and cannot be removed (only user-added aliases can)`);
    }
    const prev = rec.displayName ?? rec.host;
    const legacy = [...new Set([...(rec.legacyAliases ?? []), ...(prev !== name ? [prev] : []), host])];
    const aliases = [...new Set([...(rec.aliases ?? []), ...add])].filter((a) => a !== name && !legacy.includes(a) && !remove.has(a));
    rec.displayName = name;
    rec.aliases = aliases;
    rec.legacyAliases = legacy;
    this.config.hostNames[host] = { displayName: name, aliases, legacyAliases: legacy };
    saveConfig(this.config, this.store.home);
    this.children.get(host)?.notify(Methods.hostIdentity, { displayName: name, aliases, removeAliases: [...remove], legacyAliases: legacy });
    this.emitDaemons();
    return rec;
  }

  /** Rename a local Agent: the Address (and agentId) stay stable; the old name stays routable as a legacy alias. */
  renameAgent(agentId: string, displayName: string): AgentRecord {
    const rec = this.local.get(agentId);
    if (!rec) throw new RpcError("not_found", "not a local agent");
    this.assertAgentNameFree(displayName, rec.host, agentId);
    const name = displayName.trim();
    const prev = rec.displayName ?? rec.name;
    const legacyAliases = [...new Set([...rec.legacyAliases, ...(prev !== name ? [prev] : [])])];
    const aliases = rec.aliases.filter((a) => a !== name && !legacyAliases.includes(a));
    const next = { ...rec, displayName: name, aliases, legacyAliases };
    this.local.set(agentId, next);
    this.publishAgents([next]);
    return next;
  }

  /** Local agent or, at the Root, an Agent on a connected child (relayed over `agent/rename`). */
  async renameAgentAny(address: string, displayName: string): Promise<AgentRecord> {
    const ids = this.registry.resolve(this.normalizeAddress(address));
    const rec = ids.length ? this.registry.get(ids[0]!) : undefined;
    if (!rec) throw new RpcError("not_found", `no agent at '${address}'`);
    if (rec.host === this.host) return this.renameAgent(rec.agentId, displayName);
    const child = this.children.get(rec.host);
    if (!child) throw new RpcError("unreachable", `${rec.host} is not connected to the Root`);
    return child.request<AgentRecord>(Methods.agentRename, { agentId: rec.agentId, displayName });
  }

  /** Add an alias that still resolves to a local Agent (no rename). */
  aliasAgent(agentId: string, alias: string): AgentRecord {
    const rec = this.local.get(agentId);
    if (!rec) throw new RpcError("not_found", "not a local agent");
    this.assertAgentNameFree(alias, rec.host, agentId);
    const next = { ...rec, aliases: [...new Set([...rec.aliases, alias.trim()])] };
    this.local.set(agentId, next);
    this.publishAgents([next]);
    return next;
  }

  /** Remove a user-added alias. Automatic legacy aliases stay routable and cannot be removed this way. */
  removeAgentAlias(agentId: string, alias: string): AgentRecord {
    const rec = this.local.get(agentId);
    if (!rec) throw new RpcError("not_found", "not a local agent");
    const a = alias.trim();
    if (!rec.aliases.includes(a)) throw new RpcError("bad_request", `'${a}' is not a removable alias of ${rec.address}${rec.legacyAliases.includes(a) ? " (it is a legacy name kept for routing)" : ""}`);
    const next = { ...rec, aliases: rec.aliases.filter((x) => x !== a) };
    this.local.set(agentId, next);
    this.publishAgents([next]);
    return next;
  }

  /** Remove a user-added alias of this Host. Legacy names (and the stable host id) stay routable. */
  removeHostAlias(alias: string): DaemonRecord {
    const a = alias.trim();
    this.assertHostAliasRemovable(a);
    this.hostAliases = this.hostAliases.filter((x) => x !== a);
    this.config.aliases = this.hostAliases;
    saveConfig(this.config, this.store.home);
    const rec = this.daemonRecords.get(this.host)!;
    rec.aliases = this.hostAliases;
    this.emitDaemons();
    if (!this.isRoot && this.rootOnline) this.uplink!.notify(Methods.hostIdentity, { displayName: this.displayName, aliases: this.hostAliases, removeAliases: [a], legacyAliases: this.hostLegacyAliases });
    return rec;
  }

  private assertHostAliasRemovable(alias: string): void {
    const a = alias.trim();
    if (a === this.host || a === this.displayName || this.hostLegacyAliases.includes(a))
      throw new RpcError("bad_request", `'${a}' is kept for routing and cannot be removed (only user-added aliases can)`);
    if (!this.hostAliases.includes(a)) throw new RpcError("bad_request", `'${a}' is not an alias of this Host`);
  }

  async aliasAgentAny(address: string, alias: string): Promise<AgentRecord> {
    const ids = this.registry.resolve(this.normalizeAddress(address));
    const rec = ids.length ? this.registry.get(ids[0]!) : undefined;
    if (!rec) throw new RpcError("not_found", `no agent at '${address}'`);
    if (rec.host === this.host) return this.aliasAgent(rec.agentId, alias);
    const child = this.children.get(rec.host);
    if (!child) throw new RpcError("unreachable", `${rec.host} is not connected to the Root`);
    return child.request<AgentRecord>(Methods.agentRename, { agentId: rec.agentId, alias });
  }

  async removeAgentAliasAny(address: string, alias: string): Promise<AgentRecord> {
    const ids = this.registry.resolve(this.normalizeAddress(address));
    const rec = ids.length ? this.registry.get(ids[0]!) : undefined;
    if (!rec) throw new RpcError("not_found", `no agent at '${address}'`);
    if (rec.host === this.host) return this.removeAgentAlias(rec.agentId, alias);
    const child = this.children.get(rec.host);
    if (!child) throw new RpcError("unreachable", `${rec.host} is not connected to the Root`);
    return child.request<AgentRecord>(Methods.agentRename, { agentId: rec.agentId, removeAlias: alias });
  }

  /**
   * Root: a person's hand-set address for another Host. It beats the address that Host reports about
   * itself, and — once proven reachable — is what the Root broadcasts to children (#75). `null` clears it.
   */
  async setHostAddress(host: string, url: string | null): Promise<DaemonRecord & { verified?: boolean; error?: string; code?: string }> {
    if (!this.isRoot) throw new RpcError("not_root", "only the Root can set another Host's address");
    if (host === this.host) throw new RpcError("bad_request", "this is the Root itself; set `advertise` instead");
    const record = this.daemons().find((d) => d.host === host);
    if (!record && !host) throw new RpcError("bad_request", "host is required");
    if (url === null) {
      delete this.config.pinnedDaemons[host];
      saveConfig(this.config, this.store.home);
      const rec = this.daemonRecords.get(host);
      // A cleared pin must fall back to the address the Root verified, not keep the stale pin (#75).
      // A cleared pin goes back to what the child itself reports, then to the address the Root verified —
      // never to an older remembered one (#75, #92).
      if (rec) rec.url = this.reportedUrls.get(host) ?? this.verifiedAddress(host) ?? rec.url;
      this.emitDaemons();
      this.log(`cleared pinned address for ${host}`);
      return this.daemons().find((d) => d.host === host) ?? record!;
    }
    const pin = assertDaemonAddress(url).replace(/^ws:\/\//, "");
    // Prove the new address before it reaches the children: a hand-typed Docker address is as useless
    // to them as a self-reported one (#75). The probe goes first, so "saved" is never shown for an
    // address the Root just failed to reach (#83), and a failed probe never overwrites the address a
    // Host that is online right now is reachable at (#103).
    const probe = await this.rememberChildUrl(host, pin);
    const online = this.children.has(host);
    if (probe.verified) {
      this.config.pinnedDaemons[host] = pin;
      saveConfig(this.config, this.store.home);
      const rec = this.daemonRecords.get(host);
      if (rec) rec.url = this.pinnedAddress(host)!;
      this.emitDaemons();
      this.log(`pinned ${host} -> ${pin}`);
    } else if (!online) {
      // The Host is away: remember where to look for it when it comes back. It stays unverified, so
      // it is never broadcast and never hides a reachable address (see `daemons()`).
      this.config.pinnedDaemons[host] = pin;
      saveConfig(this.config, this.store.home);
      this.log(`saved unverified address for ${host} -> ${pin} (not reachable from the Root)`);
    } else {
      this.log(`not saving ${host} address ${pin}: not reachable from the Root; keeping ${record?.url ?? "its current address"}`);
    }
    const result = this.daemons().find((d) => d.host === host) ?? record!;
    return { ...result, ...probe };
  }

  /** Root: the internal id for a Host name — id, display name, alias or legacy alias, of a live or remembered Host. */
  private resolveHostId(name: string): string | undefined {
    const n = name.trim();
    if (!n) return undefined;
    if (this.daemonRecords.has(n) || n in this.config.knownDaemons || n in this.config.pinnedDaemons || n in this.config.hostNames) return n;
    for (const d of this.daemonRecords.values()) {
      if (d.host === "__root__") continue;
      if (d.displayName === n || d.aliases.includes(n) || (d.legacyAliases ?? []).includes(n)) return d.host;
    }
    for (const [host, x] of Object.entries(this.config.hostNames)) {
      if (x.displayName === n || x.aliases.includes(n) || x.legacyAliases.includes(n)) return host;
    }
    return undefined;
  }

  /**
   * Root: forget an offline Host everywhere the network remembers it (v4-8). Not a ban: a machine that
   * still has the token reconnects and reappears. Threads are kept.
   */
  async forgetHost(name: string): Promise<{ host: string; agents: number; config: string[]; openCopies?: number }> {
    if (!this.isRoot) throw new RpcError("not_root", "only the hub can remove a machine; open the hub's Network page");
    const host = this.resolveHostId(name);
    if (!host) throw new RpcError("not_found", `no machine '${name}'`);
    if (host === this.host) throw new RpcError("bad_request", "this is the hub itself; it cannot be removed");
    const online = () => new RpcError("host_online", `${this.daemonRecords.get(host)?.displayName ?? host} is connected right now. Stop cafe on it first (cafe daemon stop), then remove it.`);
    const pinged = this.children.get(host);
    if (pinged && (await this.uplinkAlive(host))) throw online();
    // No await from here on: a child that reconnected during the check is a new peer and stays (§3.2).
    if (this.children.get(host) !== pinged) throw online();
    if (pinged) {
      // A connection that no longer answers: close it, so a machine that is in fact alive reconnects.
      this.children.delete(host);
      pinged.close();
    }
    this.forgotten.set(host, Date.now());
    this.daemonRecords.delete(host);
    this.reportedUrls.delete(host);
    this.refusedPlaintext.delete(host);
    const ids = this.registry.all().filter((r) => r.host === host).map((r) => r.agentId);
    if (ids.length) this.broadcastDelta(this.registry.remove(ids));
    const config: string[] = [];
    for (const key of ["knownDaemons", "pinnedDaemons", "hostNames"] as const) {
      if (host in this.config[key]) {
        delete this.config[key][host];
        config.push(`${key}.${host}`);
      }
    }
    if (config.length) saveConfig(this.config, this.store.home);
    // A forgotten Host's rosters must not linger: a stale member name could make a bare team
    // address ambiguous or resolve to a machine that is no longer part of the network.
    let droppedTeams = 0;
    for (const key of [...this.teamRecords.keys()]) {
      if (key.startsWith(`${host}/`)) {
        this.teamRecords.delete(key);
        droppedTeams++;
      }
    }
    if (droppedTeams) this.saveTeams();
    this.emitDaemons();
    for (const child of this.children.values()) child.notify(Methods.hostForgotten, { host });
    this.log(`forgot host ${host} (${ids.length} agent(s)${config.length ? `; ${config.join(", ")}` : ""})`);
    // v4-20: its open Orders' copies here now wait on it; say how many and how to set them aside.
    const openCopies = this.openCopies().filter((c) => c.owner === host).length;
    return { host, agents: ids.length, config, ...(openCopies ? { openCopies } : {}) };
  }

  /**
   * Child: the Root forgot `host` (v4-8). Drop its address and direct link, and the TLS pins for its
   * endpoints — unless another peer or the Root uses the same endpoint (a reused address must not lose a
   * live peer's pin: clearing it would silently trust that peer's next key).
   */
  private onHostForgotten(x: { host: string }): void {
    const host = x?.host;
    if (!host || host === this.host || host === this.rootHost || host === "__root__") return;
    const link = this.links.get(host);
    if (link) {
      this.links.delete(host);
      link.ws.close();
    }
    const url = this.peerUrls.get(host);
    if (url === undefined) return;
    this.peerUrls.delete(host);
    this.store.setKv("peerUrls", Object.fromEntries(this.peerUrls));
    const keyOf = (u: string) => u.replace(/^wss?:\/\//, "").replace(/\/.*$/, "");
    const keysFor = (u: string) => {
      const plain = keyOf(u);
      const tls = this.tlsEndpoints.get(plain);
      return tls ? [plain, keyOf(tls)] : [plain];
    };
    const inUse = new Set<string>([...[...this.peerUrls.values()].flatMap(keysFor), ...(this.config.root ? keysFor(this.config.root) : [])]);
    const pins = this.config.security.tls.pins;
    let changed = false;
    for (const k of keysFor(url)) {
      if (k in pins && !inUse.has(k)) {
        delete pins[k];
        changed = true;
      }
    }
    if (changed) saveConfig(this.config, this.store.home);
    this.log(`hub forgot host ${host}; dropped its address${changed ? " and TLS pin" : ""}`);
  }

  /** The pinned address if a person set one; also the only child address worth broadcasting. */
  private pinnedAddress(host: string): string | undefined {
    const pin = this.config.pinnedDaemons[host];
    if (!pin) return undefined;
    if (/^wss?:\/\//.test(pin)) return pin;
    // On a TLS network a pin is a main address: once the Host has told us its TLS port the address is
    // its `wss://` endpoint; until then it stays a bare `host:port`, which is upgraded when dialled —
    // never shown or used as `ws://` (#92).
    if (this.tlsContext?.network) return this.tlsEndpoints.get(pin) ?? pin;
    return `ws://${pin}`;
  }

  /**
   * A child address has been proven reachable from this Host (pinned, or probed before saving).
   * A pin counts only once the probe recorded it in `knownDaemons`; until then the last verified
   * address keeps being shared, so an unreachable pin never breaks the other children's direct links.
   */
  private verifiedAddress(host: string): string | undefined {
    const pinned = this.pinnedAddress(host);
    const known = this.config.knownDaemons[host];
    if (pinned && known === pinned) return pinned;
    // A plaintext address remembered before this network used TLS is stale: nothing dials it as is, and
    // handing it out made children (and the Network page) show `ws://<old address>` (#92).
    if (known && this.tlsContext?.network && known.startsWith("ws://")) return undefined;
    return known ? known : undefined;
  }

  /** What another Host actually remembered for `host`, for tests and diagnosis. */
  peerUrlFor(host: string): string | undefined {
    return this.peerUrls.get(host);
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
    const url = this.pinnedAddress(host) || rec?.url || (host === "root" && this.config.root ? `ws://${this.config.root}` : undefined) || this.config.knownDaemons[host];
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
      throw new RpcError("not_found", `no daemon '${host}'`);
    }
    const address = url.replace(/^wss?:\/\//, "");
    const started = Date.now();
    try {
      const res = await this.daemonFetch(`${await this.httpBase(url)}/api/health`, {
        headers: { authorization: `Bearer ${this.config.token}` },
        signal: AbortSignal.timeout(2500),
      });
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
   * stopped is still in the map until its close is processed. Any reply counts, including an
   * `unknown_method` error from an older Daemon.
   */
  private async uplinkAlive(host: string, timeoutMs = 1500): Promise<boolean> {
    const peer = this.children.get(host);
    if (!peer) return false;
    try {
      await peer.request("cafe/ping", {}, timeoutMs);
      return true;
    } catch (err) {
      const code = (err as { code?: string }).code;
      return code !== "closed" && code !== "timeout";
    }
  }

  /** Root: ask a known Host to dial back (used by the Web Network page). */
  async reconnectHost(host: string): Promise<{ host: string; online: boolean; latencyMs?: number; version?: string; error?: string; code?: string }> {
    if (!this.isRoot) throw new RpcError("not_root", "only the Root can reconnect another Host");
    if (this.children.has(host)) return this.testHost(host);
    const rec = this.daemons().find((d) => d.host === host);
    const url = this.pinnedAddress(host) || rec?.url || (host === "root" && this.config.root ? `ws://${this.config.root}` : undefined) || this.config.knownDaemons[host];
    if (!url) throw new RpcError("not_found", `no daemon '${host}'`);
    const me = this.mainAddress();
    try {
      await this.daemonFetch(`${await this.httpBase(url)}/api/root`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${this.config.token}` },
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
    const rec = this.daemons().find((d) => d.host === a.host || d.displayName === a.host || d.aliases.includes(a.host!) || (d.legacyAliases ?? []).includes(a.host!));
    if (!rec || rec.host === a.host) return address;
    return `${a.name}${a.n === undefined ? "" : `#${a.n}`}@${rec.host}`;
  }

  /** Names appear in addresses, so `@` and `#` would make an Agent unreachable. */
  private cleanName(name: string, what: string): string {
    const n = name.trim();
    if (!n) throw new RpcError("bad_request", `${what} must not be empty`);
    if (/[@#]/.test(n)) throw new RpcError("bad_request", `${what} must not contain '@' or '#'`);
    return n;
  }

  /** Display names and aliases are alternate Host ids, so they must be unique network-wide. */
  private assertHostNameFree(name: string, exceptHost = this.host): void {
    const n = this.cleanName(name, "host name");
    for (const d of this.daemons()) {
      if (d.host === exceptHost) continue;
      if (d.host === n || d.displayName === n || (d.aliases ?? []).includes(n) || (d.legacyAliases ?? []).includes(n))
        throw new RpcError("conflict", `host name '${n}' is already used by ${d.host}`);
    }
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

  /** r56: a decliner's address from the registry, else as the Thread recorded it (a removed member). */
  private declinerAddress(agentId: string, meta: ThreadMeta): { address?: string } {
    const address = this.registry.get(agentId)?.address ?? recordedAddresses(meta).get(agentId);
    return address ? { address } : {};
  }

  private unregister(agentId: string): void {
    if (this.isRoot) this.broadcastDelta(this.registry.remove([agentId]));
    else if (this.rootOnline) this.uplink!.notify(Methods.registryRemove, { agentIds: [agentId] });
    else this.registry.remove([agentId]);
  }

  private broadcastDelta(delta: RegistryDelta): void {
    for (const child of this.children.values()) child.notify(Methods.registryDelta, this.deltaFor(delta, child.meta.features as string[] | undefined));
  }

  /**
   * v4-12 D5: an incapable routing peer must not learn an Agent it would mishandle — an old
   * Daemon's `eligible()` knows neither `observer` nor `channels`, so publishing an observer or a
   * channel-only member to it would let it select that Agent. The local registry keeps the record;
   * the peer simply does not see it until it upgrades (a new connection resyncs).
   */
  private publishableTo(rec: AgentRecord, features: readonly string[] | undefined): boolean {
    const caps = features ?? [];
    if (rec.observer && !caps.includes("digests")) return false;
    if (!caps.includes("channels") && !channelsOf(rec).includes(DEFAULT_CHANNEL)) return false;
    return true;
  }

  private deltaFor(delta: RegistryDelta, features: readonly string[] | undefined): RegistryDelta {
    if (!delta.upsert.length) return delta;
    const upsert = delta.upsert.filter((r) => this.publishableTo(r, features));
    return upsert.length === delta.upsert.length ? delta : { ...delta, upsert };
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
  ): Promise<CreatedOrder> {
    if (this.recoveringOrders) throw new RpcError("not_ready", "the daemon is recovering Orders; retry shortly");
    const principal = this.resolveCallerPrincipal(peer, ownerKey, caller);
    if ((ownerKey !== undefined || caller !== undefined) && !principal) {
      throw new RpcError("caller_identity_required", "the supplied caller credential is invalid or is not provisioned on this Host");
    }
    const key = p.idempotencyKey;
    if (!key) return this.createOrderInner(p, peer, ownerKey, principal);
    if (!principal) throw new RpcError("caller_identity_required", "an authenticated caller is required for idempotency");
    const now = Date.now();
    this.pruneIdempotent(now);
    // The Map is already per Daemon/Home. Network enrollment may change hostId in place.
    const scopedKey = JSON.stringify([principal.kind, principal.principalId, key]);
    const requestHash = createHash("sha256").update(canonicalJson(p)).digest("hex");
    const hit = this.idempotentOrders.get(scopedKey);
    if (hit && hit.expiresAt > now) {
      if (hit.requestHash !== requestHash) throw new RpcError("idempotency_conflict", "this idempotency key was already used with a different request");
      if (hit.result) return hit.result;
      if (hit.pending) return hit.pending;
    }
    const entry: IdempotentOrder = { at: now, expiresAt: now + IDEMPOTENCY_WINDOW_MS, requestHash };
    this.idempotentOrders.set(scopedKey, entry);
    // K1b D (fixture): a persisted record must exist before the first journal byte. It stores the
    // frozen IDs; the ordinary Map path stays unchanged when the fixture is off.
    if (this.requestLookupFixture) {
      const prior = this.store.getRequestRecord(principal.kind, principal.principalId, key);
      if (prior && prior.fingerprint !== requestHash) throw new RpcError("idempotency_conflict", "this idempotency key was already used with a different request");
      // Only a proven-unwritten record may be retried. A persisted original response is replayed;
      // a committed-but-unanswered or unresolved record is judged, never silently re-created.
      if (prior?.state === "responded" && prior.responseJson) return JSON.parse(prior.responseJson) as CreatedOrder;
      if (prior?.state === "committed" && prior.threadId && prior.orderId) {
        throw new RpcError("order_committed", `Order ${prior.orderId} on Thread ${prior.threadId} was already committed; read its result instead of retrying`);
      }
      if (prior && prior.state !== "unwritten") throw new RpcError("request_unresolved", "the original request cannot be judged yet; retry later");
      this.reserveRequest(principal, key, requestHash, p, now);
    }
    entry.pending = this.createOrderInner(p, peer, ownerKey, principal, this.requestLookupFixture ? this.reservedRequestIds(principal, key) : undefined);
    try {
      const result = await entry.pending;
      entry.result = result;
      entry.pending = undefined;
      if (this.requestLookupFixture) this.commitRequest(principal, key, result);
      return result;
    } catch (err) {
      // A failed create is not a result: let the caller retry with the same key.
      this.idempotentOrders.delete(scopedKey);
      if (this.requestLookupFixture) this.settleRequestAfterFailure(principal, key, err);
      throw err;
    }
  }

  /**
   * K1b D (fixture): freeze the request's IDs and preconditions before any journal write. A
   * follow-up keeps its Thread; anything else gets a fresh ID. A record left `unwritten` by an
   * earlier failed attempt reuses its reserved IDs (that is the only legitimate retry path).
   */
  private reserveRequest(principal: CallerPrincipal, requestKey: string, fingerprint: string, p: CreateOrderParams, now: number): void {
    const existing = this.store.getRequestRecord(principal.kind, principal.principalId, requestKey);
    if (existing) return;
    this.store.putRequestRecord({
      principalKind: principal.kind, principalId: principal.principalId, requestKey, fingerprint,
      state: "reserved", reservedThreadId: p.threadId ?? ulid(), reservedOrderId: ulid(),
      preconditionsJson: JSON.stringify({ body: p.body, kind: p.kind ?? "order" }),
      createdAt: now,
    });
  }

  private reservedRequestIds(principal: CallerPrincipal, requestKey: string): ReservedRequestIds | undefined {
    const record = this.store.getRequestRecord(principal.kind, principal.principalId, requestKey);
    return record?.reservedThreadId && record.reservedOrderId
      ? { threadId: record.reservedThreadId, orderId: record.reservedOrderId } : undefined;
  }

  /** K1b D (fixture): a successful create is `committed` then `responded` with the exact result. */
  private commitRequest(principal: CallerPrincipal, requestKey: string, result: CreatedOrder): void {
    const record = this.store.getRequestRecord(principal.kind, principal.principalId, requestKey);
    if (!record) return;
    this.store.putRequestRecord({
      ...record, state: "responded", threadId: result.threadId, orderId: result.orderId,
      responseJson: JSON.stringify(result), expiresAt: Date.now() + IDEMPOTENCY_WINDOW_MS,
    });
  }

  /**
   * K1b D (fixture): a create that threw may still have appended the creation frame. Judge from the
   * journal's exact bytes; never guess, and never let a retry mint a second Order.
   */
  private settleRequestAfterFailure(principal: CallerPrincipal, requestKey: string, error: unknown): void {
    const record = this.store.getRequestRecord(principal.kind, principal.principalId, requestKey);
    if (!record?.reservedThreadId) return;
    const file = this.store.threadFile(record.reservedThreadId, record.createdAt ?? Date.now());
    // A partial/torn tail is not proof that the record is whole: only a complete creation (with its
    // recorded frame length) counts as committed; a matching prefix without a complete frame is
    // `unknown`, and retrying with the reserved ID would then be unsafe.
    const verdict = this.creationFrameVerdict(file, record.reservedOrderId ?? "");
    this.store.putRequestRecord({
      ...record, state: verdict,
      threadId: verdict === "committed" ? record.reservedThreadId : undefined,
      orderId: verdict === "committed" ? record.reservedOrderId : undefined,
      journalPath: verdict === "committed" ? file : undefined,
      journalOffset: verdict === "committed" ? 0 : undefined,
      preconditionsJson: JSON.stringify({ ...(record.preconditionsJson ? JSON.parse(record.preconditionsJson) : {}), lastError: (error as Error).message }),
    });
  }

  /**
   * K1b D: does the journal hold a COMPLETE creation frame for this Order? A record without a
   * trailing LF may be torn, so it is `unknown` — never "committed" and never safe to re-mint.
   */
  private creationFrameVerdict(file: string, orderId: string): "committed" | "unwritten" | "unknown" {
    if (!orderId) return "unknown";
    const tail = this.store.journalTail(file);
    if (tail.size === 0) return "unwritten";
    if (!tail.endsWithLf) return "unknown";
    return this.store.readOrderEvents(file, orderId).length > 0 ? "committed" : "unwritten";
  }

  /**
   * K1b D (fixture): judge records a previous process left `reserved`. The creation frame is the
   * evidence: present and complete → committed, absent → unwritten, torn/conflicting → unknown.
   */
  settleReservedRequests(): void {
    if (!this.requestLookupFixture) return;
    for (const record of this.store.listUnsettledRequestRecords()) {
      if (record.state !== "reserved" || !record.reservedThreadId) continue;
      const file = this.store.threadFile(record.reservedThreadId, record.createdAt ?? Date.now());
      const verdict = this.creationFrameVerdict(file, record.reservedOrderId ?? "");
      this.store.putRequestRecord({
        ...record, state: verdict,
        threadId: verdict === "committed" ? record.reservedThreadId : undefined,
        orderId: verdict === "committed" ? record.reservedOrderId : undefined,
        journalPath: verdict === "committed" ? file : undefined,
      });
    }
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
      const principalId = this.store.getCallerPrincipal("connector", digest);
      return principalId ? { kind: "connector", principalId } : undefined;
    }
    const parsed = OwnershipKey.safeParse(caller?.credential ?? ownerKey);
    if (!parsed.success) return undefined;
    const digest = ownershipDigest(parsed.data);
    const principalId = this.store.putCallerPrincipal({ kind: "human", credentialDigest: digest, principalId: `human:${ulid()}` });
    return { kind: "human", principalId };
  }

  /**
   * K1b D (isolated fixture): resolve a caller without creating a principal. A human credential that
   * was never provisioned maps to `human:<digest>`, which is only ever used to look up a record.
   */
  private resolveCallerPrincipalReadOnly(
    peer?: Peer,
    ownerKey?: string,
    caller?: { kind: "human" | "connector"; credential: string },
  ): CallerPrincipal | undefined {
    if (peer?.meta.agentId && this.agents.get(peer.meta.agentId) === peer) {
      return { kind: "agent", principalId: peer.meta.agentId };
    }
    const kind = caller?.kind ?? "human";
    const parsed = OwnershipKey.safeParse(caller?.credential ?? ownerKey);
    if (!parsed.success) return undefined;
    const digest = ownershipDigest(parsed.data);
    const stored = this.store.getCallerPrincipal(kind, digest);
    return { kind, principalId: stored ?? `${kind}:${digest}` };
  }

  /**
   * K1b D (isolated fixture): judge a repeated request without creating anything. Only the exact
   * revalidated principal may see its own record; everything else is `not_found`.
   */
  /** K1b D: only an isolated acceptance fixture exposes the route (production returns 404). */
  requestLookupEnabled(): boolean {
    return this.requestLookupFixture;
  }

  lookupRequest(
    key: string,
    peer?: Peer,
    ownerKey?: string,
    caller?: { kind: "human" | "connector"; credential: string },
  ): RequestLookupResult {
    if (!this.requestLookupFixture) throw new RpcError("not_found", "request lookup is not enabled");
    const principal = this.resolveCallerPrincipalReadOnly(peer, ownerKey, caller);
    if (!principal) return { state: "not_found" };
    const record = this.store.getRequestRecord(principal.kind, principal.principalId, key);
    if (!record || (record.expiresAt !== undefined && record.expiresAt <= Date.now() && record.state === "responded")) {
      return { state: "not_found" };
    }
    switch (record.state) {
      case "responded":
        return { state: "responded", response: JSON.parse(record.responseJson ?? "null") };
      case "committed":
        if (!record.threadId || !record.orderId) return { state: "unresolved" };
        return { state: "committed", threadId: record.threadId, orderId: record.orderId };
      case "unwritten":
        return { state: "unwritten", threadId: record.reservedThreadId, orderId: record.reservedOrderId };
      case "unknown":
      case "reserved":
        return { state: "unresolved" };
    }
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

  private async createOrderInner(p: CreateOrderParams, peer?: Peer, ownerKey?: string, principal?: CallerPrincipal, reserved?: ReservedRequestIds): Promise<CreatedOrder> {
    if (this.draining) throw new RpcError("daemon_draining", "the daemon is draining for an update; retry after it restarts");
    // #149: `as` is a label, not an identity: `#` and `@` are what make an Agent address
    // (`name#n@host`), so a label can never be shaped like one (`orch#1` → `orch_1`).
    const label = (p.as ?? "cli").replace(/[#@]/g, "_") || "cli";
    const from: Party = peer?.meta.party ?? { id: `cli:${ulid()}`, address: `${label}@${this.host}`, host: this.host };
    if (p.escalate && !p.parentOrderId) throw new RpcError("unknown_parent", "escalate: true requires parentOrderId");
    if (p.parentThreadId && !p.parentOrderId) throw new RpcError("bad_request", "parentThreadId requires parentOrderId");
    const parent = p.parentOrderId ? this.findParentOrder(p.parentOrderId, p.parentThreadId) : undefined;
    // Provenance-only parentOrderId keeps its legacy meaning: it may be an ID this Host no longer
    // indexes. A linked child or an escalation must resolve to a real parent.
    if ((p.escalate || p.parentThreadId) && p.parentOrderId && !parent) {
      const knownThread = p.parentThreadId && (this.metas.has(p.parentThreadId) || this.store.getThread(p.parentThreadId));
      throw new RpcError("unknown_parent", knownThread
        ? `parent Thread ${p.parentThreadId} exists but its Order ${p.parentOrderId} could not be read here; run cafe thread ${p.parentThreadId} --order ${p.parentOrderId} on the Host that created it`
        : `cannot find parent order ${p.parentOrderId}${p.parentThreadId ? ` in thread ${p.parentThreadId}` : ""}`);
    }
    if (p.parentThreadId && parent!.threadId !== p.parentThreadId) {
      throw new RpcError("unknown_parent", `parent order ${p.parentOrderId} is not in thread ${p.parentThreadId}`);
    }
    // A cancelled parent cannot adopt new delegated work; the cascade already ran. An
    // escalation/clarification is created after its parent Order closes by design, so it is exempt.
    if (parent && p.parentThreadId && !p.escalate) {
      const closed = this.closingEvent(parent.threadId, parent.orderId);
      if (closed?.event.type === "order.closed" && closed.event.status === "cancelled") {
        throw new RpcError("conflict", "the parent task is cancelled; linked work cannot be created");
      }
    }
    if (p.escalate) {
      const agentId = peer?.meta.agentId as string | undefined;
      if (!agentId || this.agents.get(agentId) !== peer || !this.wasDelivered(parent!, agentId, this.host)) {
        throw new RpcError("not_a_target", "escalate: only a registered Barista that received the parent Order may create a sub-Thread");
      }
    }
    const needsHuman = Boolean(p.escalate && !p.to && !p.broadcast && parent?.humanClarifications &&
      parent.from.id.startsWith("cli:") && peer && this.agents.get(from.id) === peer &&
      this.wasDelivered(parent, from.id, this.host, true));
    if (needsHuman && parent!.from.host !== this.host && !this.canPublishClarificationTo(parent!.from.host)) {
      throw new RpcError("parent_unavailable", "the original requester’s Host is offline or does not support human clarifications");
    }
    // Follow-up: continue an existing Thread. An escalation is always a NEW sub-Thread: one open
    // Order per Thread is the invariant that keeps replies/history/cancel unambiguous (v4-11).
    let prior: ThreadMeta | undefined;
    if (!p.escalate && p.threadId) {
      prior = this.metas.get(p.threadId) ?? this.store.getThread(p.threadId);
      if (!prior) throw new RpcError("not_found", `unknown thread ${p.threadId}`);
      if (prior.clarification) throw new RpcError("clarification_required", "answer the clarification from the original conversation");
      const tc = prior.channel ?? DEFAULT_CHANNEL;
      if (p.channel && p.channel !== tc) throw new RpcError("channel_mismatch", `thread ${prior.threadId} is in channel ${tc}`);
    }
    let effectiveParentOrderId = p.parentOrderId ?? prior?.parentOrderId;
    let effectiveParentThreadId = p.parentThreadId ?? prior?.parentThreadId;
    if (prior?.parentThreadId && prior.parentOrderId) {
      if ((p.parentOrderId && p.parentOrderId !== prior.parentOrderId) || (p.parentThreadId && p.parentThreadId !== prior.parentThreadId)) {
        throw new RpcError("conflict", "a linked Thread cannot change its parent Order");
      }
      effectiveParentOrderId = prior.parentOrderId;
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
      const knownThread = effectiveParentThreadId && (this.metas.has(effectiveParentThreadId) || this.store.getThread(effectiveParentThreadId));
      throw new RpcError("unknown_parent", knownThread
        ? `parent Thread ${effectiveParentThreadId} exists but its Order ${effectiveParentOrderId} could not be read here; run cafe thread ${effectiveParentThreadId} --order ${effectiveParentOrderId} on the Host that created it`
        : `cannot find parent order ${effectiveParentOrderId}${effectiveParentThreadId ? ` in thread ${effectiveParentThreadId}` : ""}`);
    }
    if (effectiveParentThreadId && !effectiveParentOrderId) throw new RpcError("bad_request", "parentThreadId requires parentOrderId");
    if (effectiveParentThreadId && linkedParent?.threadId !== effectiveParentThreadId) {
      throw new RpcError("unknown_parent", `parent order ${effectiveParentOrderId} is not in thread ${effectiveParentThreadId}`);
    }
    const linkedTask = !!effectiveParentThreadId && !p.escalate;
    const agentId = peer?.meta.agentId as string | undefined;
    const parentAgentDelivery = !!(!linkedFollowup && peer && agentId && this.agents.get(agentId) === peer && linkedParent && this.wasDelivered(linkedParent, agentId, this.host));
    const parentCreator = !!(linkedFollowup && peer && agentId === prior!.from.id && prior!.from.host === this.host && linkedParent && this.wasDelivered(linkedParent, agentId, this.host));
    const priorChildOrder = linkedFollowup ? this.findParentOrder(prior!.orderId, prior!.threadId) : undefined;
    const priorChildDelivery = !!(peer && agentId && this.agents.get(agentId) === peer && priorChildOrder && this.wasDelivered(priorChildOrder, agentId, this.host));
    const ownerLinkedParent = !!(!peer && principal?.kind === "human" && linkedParent && this.ownsHumanOrder(linkedParent, ownerKey));
    if (linkedTask && !parentAgentDelivery && !parentCreator && !priorChildDelivery && !ownerLinkedParent) {
      throw new RpcError(principal?.kind === "agent" || peer ? "not_a_target" : "not_owner", "linked work requires the parent recipient or its human owner");
    }
    let replacing: Tracking | undefined;
    if (p.replaceOrderId && (!prior || prior.orderId !== p.replaceOrderId)) throw new RpcError("stale_order", "the Order selected for replacement is no longer current");
    if (prior) {
      const tracked = this.tracking.get(prior.orderId);
      const open = tracked?.status === "open" && tracked.order.threadId === prior.threadId ? tracked : undefined;
      if (p.replaceOrderId && !open) throw new RpcError("stale_order", "the Order selected for replacement is no longer open");
      if (open && !p.replace && !p.replaceOrderId) {
        throw new RpcError("thread_busy", `the previous question in this thread is still open; wait or run \`cafe cancel ${prior.threadId}\``);
      }
      if (open) {
        const ownsOpen = peer
          ? open.customerPeer === peer || (!!agentId && this.agents.get(agentId) === peer && open.order.from.id === agentId)
          : principal?.kind === "connector"
            ? this.store.getKv<string>(`connector-owner:${open.order.orderId}`) === principal.principalId
            : this.ownsCancellation(open.order, ownerKey);
        if (!ownsOpen || open.order.from.host !== this.host) throw new RpcError("not_order_owner", "only the requester can replace this Order");
        replacing = open;
      } else if ((prior.status === "routing" || prior.status === "delivering" || prior.status === "working") && !this.closingEvent(prior.threadId, prior.orderId)) {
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

    const threadId = p.escalate ? ulid() : prior?.threadId ?? reserved?.threadId ?? ulid();
    // Channel (v4-11). A follow-up and a sub-Thread inherit; an explicit channel on a fresh Order
    // wins; a registered Agent defaults to its home channel (the first one it listed).
    const parentChannel = p.escalate && parent ? (this.metas.get(parent.threadId)?.channel ?? this.store.getThread(parent.threadId)?.channel ?? DEFAULT_CHANNEL) : undefined;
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
      const rec = peer?.meta.agentId ? (this.local.get(peer.meta.agentId) ?? this.registry.get(peer.meta.agentId)) : undefined;
      channel = rec ? channelsOf(rec)[0]! : DEFAULT_CHANNEL;
    }
    // v4-23 (#278): an Order that can reach no one never creates a channel. Checked before the
    // attachments move into the Thread and before anything is written, so a refused typo leaves no
    // channel, Thread or blob behind and the corrected retry still has its upload. A new channel has
    // no member by definition (no registered Agent lists it), so without `to:` nobody can receive it;
    // with `to:` the explicit decision is computed once here and reused below (no second routing).
    let preRouted: RoutingDecision | undefined;
    if (!p.escalate && !prior && !effectiveParentThreadId && p.channel && !this.channelExists(p.channel)) {
      const refuse = (decision: { failure?: string; reason: string }) => {
        // The same sources as channelExists(): listed channels plus the ones registered Agents name.
        const known = new Set([...this.channels({ all: true }).map((c) => c.name), ...this.registry.all().flatMap((r) => channelsOf(r))]);
        const close = closeNames(p.channel!, known);
        throw new RpcError(decision.failure ?? "no_channel_members",
          `${decision.reason}; channel #${p.channel} does not exist, so nothing was created${close.length ? ` (did you mean ${close.map((n) => `#${n}`).join(" or ")}?)` : ""}`);
      };
      if (!p.to) refuse({ failure: "no_channel_members", reason: p.broadcast ? "no one to broadcast to" : "no one is in this channel to receive it; address someone with to:" });
      const probe = { orderId: "probe", threadId, kind: p.kind, channel: p.channel, from, to: p.to, body: p.body, chain: [], depth, createdAt: Date.now(), turn: 1, history: [] } as unknown as Order;
      preRouted = this.explicitDecision(probe);
      if (!preRouted.targets.length) refuse(preRouted);
    }
    const requested = p.attachments?.length ? p.attachments : undefined;
    // Unlike ordinary creation, a replacement can still be refused after routing/preflight.
    // Inspect its upload metadata now; leave the blobs staged until those awaits finish.
    const attachments = requested && (replacing
      ? this.inspectAttachments(requested, threadId).map(attachmentMetadata)
      : this.commitAttachments(requested, threadId));
    const authenticatedAgent = !!(peer?.meta.agentId && principal?.kind === "agent");
    const owner = !peer && principal?.kind === "human" && !p.escalate && p.kind === "order" ? OwnershipKey.safeParse(ownerKey) : undefined;
    const order: Order = {
      orderId: reserved?.orderId ?? ulid(),
      threadId,
      kind: p.kind,
      channel,
      ...(p.collect ? { collect: p.collect } : {}),
      from,
      ...(owner?.success ? { humanClarifications: true as const } : {}),
      ...(needsHuman ? { needsHuman: true as const } : {}),
      // Agent RPC identity is authoritative; HTTP owner-linked children are attributed to their human owner.
      origin: authenticatedAgent ? "agent" : ownerLinkedParent ? "human" : p.origin ?? "human",
      provenanceVerified: authenticatedAgent,
      via: authenticatedAgent ? { id: peer!.meta.party!.id, address: peer!.meta.party!.address } : p.via,
      to: p.to,
      body: p.body,
      ...(attachments?.length ? { attachments } : {}),
      parentOrderId: effectiveParentOrderId,
      ...(parentContext ? { parentContext } : {}),
      ...(rootContext ? { rootContext } : {}),
      ...(parentOwnerVerified ? { parentOwnerVerified: true as const } : {}),
      ...(p.escalate ? { parentThreadId: effectiveParentThreadId ?? parent?.threadId, escalate: true } : effectiveParentThreadId ? { parentThreadId: effectiveParentThreadId } : {}),
      chain: [...(effectiveParent?.chain ?? []), ...(effectiveParent ? [effectiveParent.from.id] : [])],
      depth,
      deadlineMs: p.deadlineMs,
      createdAt: Date.now(),
      turn: prior ? prior.turns + 1 : 1,
      history: prior ? this.history(prior) : [],
    };
    // Keep the selected recipient and the stored channel aligned for fresh explicit orders.
    const explicit = preRouted ?? (!p.escalate && !prior && !p.channel && order.to ? this.explicitDecision(order) : undefined);
    const target = explicit?.targets[0];
    // Only when no channel was named: a person who named a new channel keeps it (v4-23 review).
    const targetChannel = target && !p.channel ? this.registry.get(target)?.teamChannel : undefined;
    if (targetChannel) order.channel = targetChannel;
    const stageOwner = () => {
      if (owner?.success) this.store.setKv(`human-owner:${order.orderId}`, ownershipDigest(owner.data));
      const cancellationOwner = !peer ? OwnershipKey.safeParse(ownerKey) : undefined;
      if (cancellationOwner?.success) this.store.setKv(`cancel-owner:${order.orderId}`, ownershipDigest(cancellationOwner.data));
      if (principal?.kind === "connector") this.store.setKv(`connector-owner:${order.orderId}`, principal.principalId);
      this.knownOrders.set(order.orderId, order);
    };
    if (!replacing) stageOwner();
    // Capture the preceding turn before creating the new turn resets this metadata.
    const answeredBefore = prior ? [...new Set(prior.replies.filter((reply) => reply.at < (prior!.closedAt ?? Number.POSITIVE_INFINITY)).map((r) => r.agentId))] : [];
    const priorTargets = prior ? (prior.targetStates?.length ? prior.targetStates.map((s) => s.agentId) : prior.targets) : [];
    const routeNew = () => this.route(order, { isFollowUp: !!prior, responders: answeredBefore, priorTargets }, p.broadcast ?? false);
    let acceptedReplacement: RoutingDecision | undefined;
    let replacementDeadlineAt: number | undefined;
    const assertReplacementCaller = () => {
      if (this.stopped || this.draining) throw new RpcError("daemon_draining", "the daemon is draining for an update; retry after it restarts");
      if (peer?.isClosed || (agentId && this.agents.get(agentId) !== peer)) {
        throw new RpcError("not_order_owner", "the original requester connection is no longer active");
      }
    };
    if (replacing) {
      acceptedReplacement = await routeNew();
      assertReplacementCaller();
      if (replacing.status !== "open" || (this.metas.get(threadId) ?? this.store.getThread(threadId))?.orderId !== replacing.order.orderId) {
        throw new RpcError("stale_order", "the previous Order changed while routing the replacement");
      }
      const defaultMs = order.kind === "notice" || acceptedReplacement.mode !== "unicast" ? this.timing.broadcastDeadlineMs : this.timing.unicastDeadlineMs;
      replacementDeadlineAt = order.createdAt + (order.deadlineMs ?? defaultMs);
      if (!acceptedReplacement.targets.length || Date.now() >= replacementDeadlineAt) {
        throw new RpcError("replacement_unroutable", acceptedReplacement.reason || "no eligible target for the replacement");
      }
    }
    const customerPeer = peer && !peer.meta.party ? peer : undefined;
    const actor: EventActor | undefined = principal ? { kind: principal.kind, principalId: principal.principalId } : undefined;
    let created: OrderAssignmentDelivery["creation"];
    const assignments = new Map<string, OrderAssignmentDelivery>();
    if (replacing && acceptedReplacement) {
      const { variants, ...decision } = acceptedReplacement;
      const prepared = decision.targets.map((agentId) => this.prepareAssignment(order, agentId, variants, replacementDeadlineAt!));
      for (const { assignment } of prepared) {
        if (assignment.relayMode === "strict") {
          await this.preflightAssignmentRoute({ threadId: order.threadId, orderId: order.orderId, assignmentId: assignment.assignmentId,
            agentId: assignment.targetAgentId, targetHostId: assignment.targetHostId, ownerHostId: this.hostId });
        }
      }
      assertReplacementCaller();
      const current = this.tracking.get(replacing.order.orderId);
      const liveTurn = this.metas.get(threadId)?.orderId;
      if (current !== replacing || replacing.status !== "open" || (liveTurn && liveTurn !== replacing.order.orderId) ||
          !this.store.isCurrentOrder(threadId, replacing.order.orderId)) {
        throw new RpcError("stale_order", "the previous Order changed during replacement preflight");
      }
      if (Date.now() >= replacementDeadlineAt!) throw new RpcError("replacement_unroutable", "the replacement expired during preflight");
      for (const { assignment } of prepared) {
        const { targetAgentId, targetHostId, bodyHash } = assignment;
        const recipient = this.registry.get(targetAgentId);
        if (!recipient || this.assignmentTargetHostId(recipient.host) !== targetHostId ||
            assignmentHash(this.forTarget(order, targetAgentId, variants ?? order.variants), targetAgentId, targetHostId) !== bodyHash) {
          throw new RpcError("assignment_unavailable", "replacement assignment target or payload changed during preflight");
        }
      }
      const staged = requested && this.inspectAttachments(requested, threadId);
      if (staged && canonicalJson(staged.map(attachmentMetadata)) !== canonicalJson(attachments)) {
        throw new RpcError("attachment_unavailable", "replacement attachment changed during preflight");
      }
      const predecessors = this.replacementPredecessors(order.threadId, replacing.order.orderId);
      // From here through append there is no await. The legacy staging writes are still not atomic.
      if (staged) this.moveAttachments(staged, threadId);
      stageOwner();
      if (variants) this.store.putOwnerDeliveryData("variants", order.orderId, order.threadId, variants);
      for (const { assignment, order: payload } of prepared) {
        this.store.putOwnerDeliveryData("assignment", assignment.assignmentId, order.threadId, payload);
      }
      if (peer) this.subscribe(order.threadId, peer);
      const references = prepared.map(({ assignment }) => assignment);
      // K1b C: build the replacement envelope (and its frozen event ID) BEFORE the append, so each
      // remote strict obligation is durable before the first journal byte.
      const replacement = this.localEnvelope(order, {
        type: "order.replaced" as const, previousOrderId: replacing.order.orderId, order, decision, assignments: references, deadlineAt: replacementDeadlineAt,
      }, actor);
      if (this.deliveryFixture) {
        for (const assignment of references) {
          this.reserveStrictDelivery(order, this.assignmentProof(assignment, replacement, replacement));
        }
      }
      this.recordEvent(replacement, {});
      created = replacement;
      for (const assignment of references) {
        assignments.set(assignment.targetAgentId, { ...this.assignmentProof(assignment, replacement, replacement), predecessors });
      }
    } else {
      if (peer) this.subscribe(order.threadId, peer);
      created = this.emitEvent(order, { type: "order.created", order }, { actor });
    }
    const t: Tracking = {
      order,
      creation: created,
      assignments,
      deadlineAt: replacementDeadlineAt,
      customerPeer,
      status: "open",
      replied: false,
      targets: new Map(),
      candidates: [],
      timers: new Map(),
    };
    this.tracking.set(order.orderId, t);

    const decision: RoutingDecision = needsHuman
      ? { targets: [], mode: "unicast", reason: "escalate to the person in the original conversation", router: "explicit", candidates: [], needsHuman: true }
      : acceptedReplacement ?? explicit ?? await routeNew();
    const { variants, ...publicDecision } = decision;
    const result = { orderId: order.orderId, threadId: order.threadId, decision: publicDecision };
    if (t.status !== "open") return result;
    t.decision = decision;
    t.candidates = [...decision.candidates];
    const defaultMs = order.kind === "notice" || decision.mode !== "unicast" ? this.timing.broadcastDeadlineMs : this.timing.unicastDeadlineMs;
    // #181: only the *default* unicast window is idle-based; an explicit deadlineMs is the caller's
    // absolute bound, and the hard cap still applies to both.
    const idleMs = decision.mode === "unicast" ? (this.timing.deadlineIdleMs ?? defaultMs) : defaultMs;
    const hardMs = this.timing.deadlineHardMs;
    t.hardDeadlineAt ??= order.createdAt + (hardMs ?? Number.POSITIVE_INFINITY);
    const deadlineAt = Math.min(order.createdAt + (order.deadlineMs ?? idleMs), t.hardDeadlineAt);
    t.deadlineAt = deadlineAt;
    if (!acceptedReplacement) {
      if (variants) this.store.putOwnerDeliveryData("variants", order.orderId, order.threadId, variants);
      this.emitEvent(order, { type: "order.routed", decision: publicDecision, deadlineAt });
    }
    if (needsHuman) {
      this.close(t, "done");
      return result;
    }
    if (decision.targets.length === 0) {
      this.emitEvent(order, { type: "order.failed", reason: decision.failure ?? "no barista available" });
      this.close(t, "failed");
      return result;
    }
    if (Date.now() >= deadlineAt) {
      for (const id of decision.targets) t.targets.set(id, "pending");
      this.finishOnDeadline(t);
      return result;
    }
    // Route time consumes the same idle/hard lifetime as execution and recovery (#181).
    this.armDeadline(t);
    for (const id of decision.targets) t.targets.set(id, "pending");
    for (const id of decision.targets) this.dispatch(t, id);
    return result;
  }

  /** Hydrate only the publishing turn when serving a missed clarification on its original Host. */
  async catchUpClarification(parentThreadId: string, threadId: string): Promise<void> {
    if (this.isRoot || !this.rootOnline || !this.rootSupports("team-child-view")) return;
    const parent = this.metas.get(parentThreadId) ?? this.store.getThread(parentThreadId);
    if (parent?.from.host !== this.host) return;
    const link = this.uplink!;
    const meta = this.metas.get(threadId) ?? this.store.getThread(threadId);
    if (meta?.clarification && this.closingEvent(threadId, meta.clarification.orderId)) return;
    const page = await link.request<{ events: ThreadEnvelope[] } | undefined>("thread/linked-detail", { threadId, parentThreadId, clarificationOnly: true }, 2000);
    const current = this.metas.get(threadId) ?? this.store.getThread(threadId);
    const known = new Set(current ? this.store.readEvents(current.file).map((env) => env.eventId) : []);
    for (const env of page?.events ?? []) {
      if (!known.has(env.eventId)) this.recordEvent(env, { from: link, skipTrack: true });
    }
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

  answerClarification(parentThreadId: string, threadId: string, input: { clarificationOrderId: string; text: string }, ownerKey?: string): CreatedOrder {
    const key = OwnershipKey.safeParse(ownerKey);
    const text = typeof input.text === "string" ? input.text.trim() : "";
    if (!text || text.length > 12_000) throw new RpcError("bad_request", "answer text must be 1–12000 characters");
    const meta = this.metas.get(threadId) ?? this.store.getThread(threadId);
    if (!meta?.clarification || meta.clarification.orderId !== input.clarificationOrderId || meta.parentThreadId !== parentThreadId) {
      throw new RpcError("not_found", "no matching clarification in this conversation");
    }
    const parent = this.linkedParent(meta);
    const digest = parent && this.store.getKv<string>(`human-owner:${parent.orderId}`);
    // #244: the owner credential is the authorization; delivery is only the link back to the asker.
    // A delivery written before `protectedIdentity` existed (2026-11-28) carries the same proof of
    // reachability, so accept either form. Without this, every clarification from an older journal
    // failed `not_owner` even on the Host that asked the question.
    const askerDelivered = !!parent && (this.wasDelivered(parent, meta.from.id, meta.from.host, true) || this.wasDelivered(parent, meta.from.id, meta.from.host));
    if (parent?.from.host !== this.host || !digest || !key.success || ownershipDigest(key.data) !== digest || !askerDelivered) {
      throw new RpcError("not_owner", "open this conversation on its original Host with the client that asked the question");
    }
    if (this.parentCancelled(parent)) {
      throw new RpcError("conflict", "the parent task is cancelled; this clarification is no longer answerable");
    }
    const decision = this.clarificationAnswerRoute(meta.from);
    // JSONL is the acceptance record. The metadata write can lag a journal append at a crash.
    const committed = this.store.findLastEvent(meta.file, ({ event }) => event.type === "order.created" && !!event.order.clarificationRecipient);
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
    const actor = { kind: "human" as const, principalId: this.store.putCallerPrincipal({ kind: "human", credentialDigest: digest, principalId: ulid() }) };
    const order: Order = {
      orderId, threadId, kind: "order", from: parent.from, channel: meta.channel, origin: "human", body: text,
      ...(parentAssignmentId && recipientHostId ? { parentOwnerAttestation: {
        attestationId: ulid(), parentOrderId: parent.orderId, parentThreadId, clarificationOrderId: input.clarificationOrderId,
        recipientAgentId: requesterId, recipientHostId, parentAssignmentId, answerRequestId: orderId,
        answerHash: createHash("sha256").update(text).digest("hex"),
      } } : {}),
// #208/#244: the answer is delivered to the asker's CURRENT instance. Using the stale
      // `meta.from` here made every successor answer fail the delivery guard below.
      clarificationRecipient: requester, parentThreadId, parentOrderId: parent.orderId, parentContext: summarize(parent.body, 639),
      chain: [], depth: parent.depth + 1, createdAt: Date.now(), turn: 2, deadlineMs: this.timing.unicastDeadlineMs,
      history: [{ from: meta.from.address, agentId: meta.from.id, role: "barista", text: compactHistoryText(meta.clarification.question) }],
    };
    if (!this.isRoot && !this.rootOnline) this.markBackfill(threadId);
    const created = this.emitEvent(order, { type: "order.created", order }, { actor });
    const tracking: Tracking = {
      order,
      creation: created,
      assignments: new Map(),
      status: "open",
      replied: false,
      targets: new Map(),
      candidates: [],
      timers: new Map(),
      deadlineAt: order.createdAt + this.timing.unicastDeadlineMs,
      decision,
    };
    this.tracking.set(order.orderId, tracking);
    const remainingMs = Math.max(0, tracking.deadlineAt! - Date.now());
    tracking.deadline = setTimeout(() => this.finishOnDeadline(tracking), remainingMs);
    tracking.targets.set(requesterId, "pending");
    this.armAck(tracking, requesterId);
    this.emitEvent(order, { type: "order.routed", decision, deadlineAt: tracking.deadlineAt });
    this.dispatch(tracking, requesterId);
    return { orderId: order.orderId, threadId, decision };
  }

  /** Resume an already committed answer after a transient dispatch failure; never create a new answer. */
  private retryFailedClarification(meta: ThreadMeta, answer: Order): CreatedOrder {
    const requester = this.liveRequester(answer.clarificationRecipient!);
    if (!requester || requester.id !== answer.clarificationRecipient!.id) {
      throw new RpcError("requester_offline", "the member who asked is offline; the recorded answer can be retried when that member returns");
    }
    const decision = this.clarificationAnswerRoute(requester);
    const creation = this.store.findLastEvent(meta.file, (env) => env.orderId === answer.orderId && env.event.type === "order.created");
    if (!creation) throw new RpcError("not_found", "the recorded clarification answer cannot be read");
    const previous = this.tracking.get(answer.orderId);
    if (previous) this.finishTracking(previous, "failed");
    const assignments = new Map<string, OrderAssignmentDelivery>();
    for (const env of this.store.readOrderEvents(meta.file, answer.orderId)) {
      if (env.event.type !== "order.assigned") continue;
      const reference = OrderAssignmentReference.safeParse(env.event.assignment);
      if (!reference.success) continue;
      const assignment = reference.data;
      assignments.set(assignment.targetAgentId, {
        assignment, ownerHostId: this.hostId, orderCreatedEventId: creation.eventId, assignmentEventId: env.eventId,
        creation: creation as OrderAssignmentDelivery["creation"], assignmentEvent: env as OrderAssignmentDelivery["assignmentEvent"],
      });
    }
    const tracking: Tracking = {
      order: answer, creation: creation as OrderAssignmentDelivery["creation"], assignments,
      status: "open", replied: false, targets: new Map([[requester.id, "pending"]]), candidates: [], timers: new Map(),
      deadlineAt: Date.now() + this.timing.unicastDeadlineMs, decision,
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
      return !!target?.online && !!target.features?.includes("human-clarifications");
    }
    return this.rootOnline && this.rootSupports("human-clarifications") &&
      (host === this.rootHost || this.clarificationHosts.get(this.uplink!)?.has(host) === true);
  }

  /** A candidate route, not proof that a particular Agent is running or accepted an Order. */
  private hasOrderRoute(host: string): boolean {
    return this.rootOnline || host === this.host || this.peerUrls.has(host);
  }

  private hasOrderRecipientRoute(agentId: string, host: string): boolean {
    return host === this.host ? this.agents.has(agentId) : this.hasOrderRoute(host);
  }

  private eligible(order: Order): AgentRecord[] {
    const excluded = new Set([order.from.id, ...order.chain]);
    const channel = order.channel ?? DEFAULT_CHANNEL;
    return this.registry
      .all()
      .filter((r) => r.role === "barista" && r.status !== "offline" && !excluded.has(r.agentId))
      .filter((r) => !r.observer && channelsOf(r).includes(channel))
      .filter((r) => this.inTeamRoster(r))
      .filter((r) => this.hasOrderRoute(r.host));
  }

  /**
   * An authoritative `.cafe` roster owns membership: an agent removed from it must not be a
   * routing target even while its process is still registered (v4-13). A loose team has no roster
   * to enforce, and a non-team agent always passes.
   */
  /**
   * The `/api/agents` view. Same records as the registry, plus a hint for a roster member that is
   * still running but no longer in the authoritative roster (#140): it can be seen, but it is not a
   * delivery target, and the Web should say so rather than show it as a normal agent.
   */
  agentsView(): Array<AgentRecord & { inRoster?: boolean; currentThread?: string; currentThreads?: string[] }> {
    // #207/#130: the same current-thread projection the Teams page uses, so `cafe agents`, the
    // Agents page and the Teams roster agree instead of only the Teams drawer knowing.
    return this.registry.all().map((r) => {
      const threads = [...new Set([...(r.activeOrders ?? []).map((a) => a.threadId), ...(r.activeThreadId ? [r.activeThreadId] : [])])];
      return {
        ...r,
        ...(r.team && r.teamChannel ? { inRoster: this.inTeamRoster(r) } : {}),
        ...(threads.length ? { currentThreads: threads, currentThread: threads.at(-1)! } : {}),
      };
    });
  }

  private inTeamRoster(r: AgentRecord): boolean {
    if (!r.team || !r.teamChannel) return true;
    const rec = this.teamRecords.get(rosterKey({ host: r.host, team: r.team, channel: r.teamChannel }));
    if (!rec) return true;
    if (rec.removed) return false;
    if (!rec.authoritative) return true;
    return rec.members.some((m) => m.name === (r.member ?? r.name));
  }

  /** Earlier turns of a Thread, oldest first, bounded for prompt size. */
  private history(meta: ThreadMeta): Order["history"] {
    const out: Order["history"] = [];
    const events = this.store.readMatchingEvents(meta.file, 12, ({ event }) =>
      event.type === "order.created" || event.type === "order.replaced" || orderReplyView(event)?.final === true,
    );
    for (const env of events) {
      const ev = env.event;
      if (ev.type === "order.created" || ev.type === "order.replaced") {
        out.push({ from: ev.order.from.address, role: "customer", text: compactHistoryText(ev.order.body) });
      } else {
        const reply = orderReplyView(ev);
        if (!reply?.final) continue;
        const speaker = this.registry.get(reply.agentId)?.address ?? reply.agentId;
        const text = reply.source === "operator" ? `[operator override for ${speaker} — not the Barista's own words] ${reply.text}` : reply.text;
        out.push({ agentId: reply.agentId, from: speaker, role: "barista", text: compactHistoryText(text) });
      }
    }
    return out;
  }

  /**
   * The parent Order of a sub-Thread (v4-11). `knownOrders` is memory and bounded, so fall back to
   * the parent Thread's JSONL. Returning undefined is a hard `unknown_parent`, never a router guess.
   */
  private findParentOrder(orderId: string, parentThreadId?: string): Order | undefined {
    const known = this.knownOrders.get(orderId);
    if (known) return known;
    if (!parentThreadId) return undefined;
    const meta = this.metas.get(parentThreadId) ?? this.store.getThread(parentThreadId);
    if (!meta) return undefined;
    const found = this.store.findLastEvent(meta.file, (env) => (env.event.type === "order.created" || env.event.type === "order.replaced") && env.orderId === orderId);
    return found?.event.type === "order.created" || found?.event.type === "order.replaced" ? found.event.order : undefined;
  }

  private async route(order: Order, followUp: { isFollowUp?: boolean; responders?: string[]; priorTargets?: string[] } = {}, broadcast = false): Promise<RoutingDecision> {
    if (order.escalate) return this.routeEscalation(order, broadcast);
    const candidates = this.eligible(order);
    // #121: a follow-up may go back to the agent that answered it. `eligible()` excludes
    // `order.from.id` so a new Order never routes to its own sender; for a follow-up that rule is
    // exactly backwards — the sender is the responder the Thread belongs to.
    const eligibleIds = new Set([...candidates.map((c) => c.agentId), ...(followUp.isFollowUp ? [order.from.id] : [])]);
    const isEligibleNow = (id: string): boolean => {
      if (eligibleIds.has(id)) return true;
      if (!followUp.isFollowUp) return false;
      // The responder keeps its place even if it has drifted out of the routing filter (offline
      // status or another channel), as long as it is still a live Agent on this routable Host.
      // Roster authority and observer exclusion still hold: a member removed from an authoritative
      // `.cafe` is not eligible even while its process runs (v4-13), and an observer never takes an
      // Order (review finding).
      const r = this.registry.get(id);
      return !!r && r.role === "barista" && !r.observer && this.inTeamRoster(r) &&
        (this.hasOrderRoute(r.host));
    };
    if (followUp.isFollowUp && !order.to && !broadcast) {
      // v4-13: a follow-up goes to the previous turn's final responders, then to that turn's
      // targets, then fails honestly. It never falls through to rules/LLM: a clarification
      // broadcast to an unrelated agent is worse than an error (#72).
      const responders = (followUp.responders ?? []).filter(isEligibleNow);
      const prior = (followUp.priorTargets ?? []).filter(isEligibleNow);
      const next = responders.length ? responders : prior;
      const scope = this.teamScope(order);
      if (next.length > 1 && (scope.team || scope.ambiguous)) {
        const names = next.map((id) => this.registry.get(id)?.address ?? id).join(", ");
        return { targets: [], mode: "unicast", reason: `choose a recipient for this follow-up with to: ${names}`, router: "followup", candidates: [], failure: "ambiguous_address" };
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
        reason: `nobody who answered ${order.threadId} is online; address someone explicitly with to:, or start them`,
        router: "followup",
        candidates: [],
        failure: "responders_offline",
      };
    }
    if (order.to) return this.explicitDecision(order);
    if (broadcast) return this.broadcastDecision(order, candidates);
    // A fresh message with a team channel goes to the team's front door.
    const channel = order.channel ?? DEFAULT_CHANNEL;
    if (channel !== DEFAULT_CHANNEL) {
      const owners = this.liveRosters().filter((t) => t.channel === channel);
      if (owners.length > 1) {
        return { targets: [], mode: "unicast", reason: `channel #${channel} is used by several teams; address one with to:`, router: "explicit", candidates: [], failure: "ambiguous_channel" };
      }
      const owner = owners[0];
      if (owner) return this.frontDoorDecision(owner.team, this.teamFrontDoor(owner, order.from));
    }
    await this.routerReady();
    if (this.router.name === "rules" && this.config.router.fallback === "root" && !this.isRoot && this.rootOnline) {
      // An old Root's router lacks channel/duty inputs; for a scoped ask, decide locally from the
      // already channel-filtered candidates instead (v4-12 D6).
      const scoped = (order.channel ?? DEFAULT_CHANNEL) !== DEFAULT_CHANNEL;
      if (scoped && !this.rootSupports("channels")) {
        this.log("root does not advertise channels; routing this channel order locally");
      } else {
        try {
          return this.channelFailure(order, await this.uplink!.request<RoutingDecision>(Methods.routeDecide, { order, candidates: candidates.map((c) => c.agentId), broadcast }, 60_000));
        } catch (err) {
          this.log(`root route/decide failed: ${(err as Error).message}`);
        }
      }
    }
    return this.channelFailure(order, await this.router.decide({ order, candidates, hints: this.hintsFor(candidates) }));
  }

  private frontDoorDecision(name: string, result: ReturnType<Daemon["resolveTeamTarget"]>): RoutingDecision {
    const reason = result.failure === "self_delivery"
      ? `you are the front door of ${name}; address a member explicitly`
      : result.failure === "loose_team"
        ? `team ${name} is only known from live registrations (loose); run \`cafe team sync\` in its roster directory to publish the roster`
        : result.failure ? `team ${name}: ${result.failure}` : `team ${name} front door (orchestrator)`;
    return { targets: result.ids, mode: "unicast", reason, router: "explicit", candidates: [], failure: result.failure };
  }

  private broadcastDecision(order: Order, candidates: AgentRecord[]): RoutingDecision {
    const { team, ambiguous } = this.teamScope(order);
    if (ambiguous) return { targets: [], mode: "broadcast", reason: `channel #${order.channel} is shared; select a team before broadcasting`, router: "explicit", candidates: [], failure: "ambiguous_channel" };
    const targets = (team ? candidates.filter((r) => this.isTeamMember(r, team)) : candidates).map((r) => r.agentId);
    return this.channelFailure(order, { targets, mode: "broadcast", reason: team ? `explicit broadcast to team ${team.team}` : "customer asked everyone", router: "explicit", candidates: [] });
  }

  /**
   * A non-default channel with no eligible member is not "no barista available": name the scope so
   * an agent does not read it as "everyone is offline" (v4-11).
   */
  private channelFailure(order: Order, decision: RoutingDecision): RoutingDecision {
    if (decision.targets.length || decision.failure) return decision;
    const channel = order.channel ?? DEFAULT_CHANNEL;
    const elsewhere = this.registry.all().some((r) => r.role === "barista" && r.status !== "offline" && !r.observer && !channelsOf(r).includes(channel));
    // The eligible pool is empty. Name the scope whenever there is one (a non-default channel, or
    // baristas somewhere else); only a truly empty default network is a plain "nobody online".
    return { ...decision, failure: channel !== DEFAULT_CHANNEL || elsewhere ? "no_channel_members" : "no_online_barista" };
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
    if (parent && (parent.from.id.startsWith("cli:") || rec?.role === "customer")) {
      return { targets: [], mode: "unicast", reason: "the requester is a person; ask for clarification in the original conversation", router: "explicit", candidates: [], failure: "parent_not_agent" };
    }
    if (rec && rec.role === "barista" && rec.status !== "offline") {
      return { targets: [rec.agentId], mode: "unicast", reason: `escalate to parent ${rec.address}`, router: "explicit", candidates: [] };
    }
    return {
      targets: [],
      mode: "unicast",
      reason: `parent ${parent?.from.address ?? order.parentOrderId} is not an online barista`,
      router: "explicit",
      candidates: [],
      failure: "parent_offline",
    };
  }

  /**
   * Explicit addressing is the escape hatch (v4-11): any online barista, any channel, observers
   * included, and the chain is bypassed. Without it a sub-agent could never name its parent.
   */
  private explicitDecision(order: Order): RoutingDecision {
    const ids = this.explicitTargets(order);
    if (ids.length) {
      if (ids.length === 1) {
        return { targets: ids, mode: "unicast", reason: `explicit address ${order.to}`, router: "explicit", candidates: [] };
      }
      // A bare name can match namesakes on several Hosts. The sender's own Host is the intended
      // team; never multicast an internal message to another Host's agent on a guess.
      const local = ids.filter((id) => this.registry.get(id)?.host === order.from.host);
      if (local.length === 1) {
        return { targets: local, mode: "unicast", reason: `explicit address ${order.to} on ${order.from.host}`, router: "explicit", candidates: [] };
      }
      return {
        targets: [],
        mode: "multicast",
        reason: `explicit address ${order.to} matches ${ids.length} agents on different Hosts; use name@host`,
        router: "explicit",
        candidates: [],
        failure: "ambiguous_address",
      };
    }
    // Not an Agent: `to: <team>` (optionally `team@host`) is the team's front door.
    const parsed = order.to ? parseAddress(this.normalizeAddress(order.to)) : undefined;
    if (parsed) {
      const team = this.resolveTeamTarget(parsed.name, parsed.host, order.from);
      if (team.failure !== "unknown_team") return this.frontDoorDecision(order.to!, team);
      // #275: a person is never a duty. The asker up the parent chain is the strongest evidence and
      // wins over anything; a name that merely looks like a person (`cli`, a Customer record) is
      // checked after roster members and duties, and a name that is both is refused as ambiguous.
      const backToPerson = order.parentThreadId
        ? ` Report back in the original Thread instead: cafe_reply with reportThreadId ${order.parentThreadId}${order.parentOrderId ? ` and reportOrderId ${order.parentOrderId}` : ""} (or \`cafe report ${order.parentThreadId} '<result>'${order.parentOrderId ? ` --order ${order.parentOrderId}` : ""}\`).`
        : " Answer in the Thread the person asked in: cafe_reply with reportThreadId/reportOrderId (or `cafe report <threadId> '<result>' --order <orderId>`).";
      const personFailure = (why: string): RoutingDecision => ({ targets: [], mode: "unicast", reason: `${order.to} is a person (${why}), not an Agent; a person cannot receive an Order.${backToPerson}`, router: "explicit", candidates: [], failure: "recipient_is_person" });
      if (this.parentAsker(order, parsed)) return personFailure("the asker of the parent task");
      const person = this.personRecipient(order, parsed);
      const scope = this.teamScope(order).team;
      if (scope && (!parsed.host || parsed.host === scope.host) && scope.members.some((member) => member.name === parsed.name)) {
        return { targets: [], mode: "unicast", reason: `team member ${parsed.name} is not online`, router: "explicit", candidates: [], failure: "no_online_barista" };
      }
      // #205/#192: an offline roster member is still a real member, observers included — explicit
      // addressing already reaches an online observer, so an offline one is offline, not unknown.
      const rosterMember = this.liveRosters().find((t) =>
        (!parsed.host || parsed.host === t.host) && t.members.some((m) => m.name === parsed.name));
      if (rosterMember) {
        return { targets: [], mode: "unicast", reason: `team member ${parsed.name} is not online`, router: "explicit", candidates: [], failure: "no_online_barista" };
      }
      const duty = this.resolveDuty(order, parsed.name, parsed.host);
      if (duty.ids.length) {
        // #275: never deliver silently to a duty that shares a person's name.
        if (person) {
          return { targets: [], mode: "unicast", reason: `${order.to} is both a duty (${duty.ids.map((id) => this.registry.get(id)?.address ?? id).join(", ")}) and a person's name (${person}); address the member by name, or to answer the person:${backToPerson}`, router: "explicit", candidates: [], failure: "recipient_is_person" };
        }
        return { targets: duty.ids, mode: "unicast", reason: `duty ${parsed.name}`, router: "explicit", candidates: [] };
      }
      if (person) return personFailure(person);
      // v4-23 (r48 live: orch wrote `to: "r48"`): a free-text `as` label is weak evidence, so it only
      // replaces an "unknown" answer (never a real member's or duty's state) and names where to answer.
      const askerHint = (): RoutingDecision | undefined => {
        const asker = this.personAskerThread(order, parsed);
        if (!asker) return undefined;
        const where = !asker.mine
          ? "Answer in the Thread where they asked you."
          : asker.open
            ? `Their Order in Thread ${asker.threadId} is still open with you: your final reply there reaches them.`
            : `Report back in Thread ${asker.threadId}: cafe_reply with reportThreadId ${asker.threadId} and reportOrderId ${asker.orderId} (or \`cafe report ${asker.threadId} '<result>' --order ${asker.orderId}\`).`;
        return { targets: [], mode: "unicast", reason: `${order.to} is a person, not an Agent; a person cannot receive an Order. ${where}`, router: "explicit", candidates: [], failure: "recipient_is_person" };
      };
      // #117: `unknown_duty` (a roster exists but nobody holds this duty) must reach the caller;
      // only a name that is not a member, team or duty is `unknown_team`.
      // r48: a name that is no member, team or duty anywhere is not a "duty"; say "unknown target".
      if (duty.failure === "unknown_team") {
        const hint = askerHint();
        if (hint) return hint;
        return { targets: [], mode: "unicast", reason: `unknown target ${order.to}${didYouMean(parsed.name, this.recipientNames(order))}`, router: "explicit", candidates: [], failure: "unknown_team" };
      }
      if (duty.failure) {
        const names =
          duty.failure === "ambiguous_duty"
            ? `: ${this.registry
                .all()
                .filter((r) => (r.duty ?? "").trim().toLowerCase() === parsed.name.trim().toLowerCase())
                .map((r) => r.address)
                .join(", ")}`
            : "";
        // #192: say why nobody answered, so "duty developer" alone is not mistaken for "unknown target".
        const why = duty.failure === "no_online_barista" ? `: nobody holding ${parsed.name} is online`
          : duty.failure === "not_in_roster" ? `: ${parsed.name} is held by an Agent outside this roster (${this.registry.all()
              .filter((r) => r.role === "barista" && r.status !== "offline" && (r.duty ?? "").trim().toLowerCase() === parsed.name.trim().toLowerCase())
              .map((r) => r.address).join(", ")}); add it to the roster or address that Agent by name`
          // r48: a misspelled duty names the likely one ("duty revewer (did you mean reviewer?)").
          : duty.failure === "unknown_duty" ? didYouMean(parsed.name, this.recipientNames(order))
          : "";
        // r48: a name no member or duty of the team carries is not "a duty"; say where it was looked for.
        if (duty.failure === "unknown_duty") {
          const hint = askerHint();
          if (hint) return hint;
          const scope = this.teamScope(order).team;
          return { targets: [], mode: "unicast", reason: `no member or duty named ${parsed.name}${scope ? ` in team ${scope.team}` : ""}${why}`, router: "explicit", candidates: [], failure: duty.failure };
        }
        return { targets: [], mode: "unicast", reason: `duty ${parsed.name}${names}${why}`, router: "explicit", candidates: [], failure: duty.failure };
      }
      // Neither an agent, a team, nor a duty: keep the v4-11 diagnostic, plus a likely name (r48).
      const hint = askerHint();
      if (hint) return hint;
      return { targets: [], mode: "unicast", reason: `unknown target ${order.to}${didYouMean(parsed.name, this.recipientNames(order))}`, router: "explicit", candidates: [], failure: "unknown_team" };
    }
    return { targets: [], mode: "unicast", reason: `no online barista at ${order.to}`, router: "explicit", candidates: [], failure: "no_online_barista" };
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
      const isPerson = rec ? rec.role === "customer" : meta.from.id.startsWith("cli:");
      return !!asker && isPerson && asker.name === parsed.name && (!parsed.host || parsed.host === asker.host);
    };
    const mine = this.store.listThreadsByParticipant(order.from.id, 200).find(askedBy);
    if (mine) return { threadId: mine.threadId, orderId: mine.orderId, mine: true, open: this.tracking.get(mine.orderId)?.status === "open" };
    // Not one the sender took part in: say only that it is a person; never hand out another
    // person's Thread (a report there would fail `not_a_target` anyway).
    const any = this.store.listThreads(300).find(askedBy);
    return any ? { threadId: any.threadId, orderId: any.orderId, mine: false, open: false } : undefined;
  }

  /** #275: `to:` names the person who asked somewhere up this Order's parent chain. */
  private parentAsker(order: Order, parsed: { name: string; host?: string }): boolean {
    let threadId = order.parentThreadId;
    for (let hops = 0; threadId && hops <= MAX_ORDER_DEPTH; hops++) {
      const meta = this.metas.get(threadId) ?? this.store.getThread(threadId);
      if (!meta) break;
      const asker = parseAddress(meta.from.address);
      // The same test as the task projection: a Customer record, or (no record) a person's id.
      const rec = this.registry.get(meta.from.id);
      const isPerson = rec ? rec.role === "customer" : meta.from.id.startsWith("cli:");
      if (isPerson && asker && asker.name === parsed.name && (!parsed.host || parsed.host === asker.host)) return true;
      threadId = meta.parentThreadId;
    }
    return false;
  }

  private explicitTargets(order: Order): string[] {
    if (!order.to) return [];
    return this.registry
      .resolve(this.normalizeAddress(order.to))
      .filter((id) => id !== order.from.id)
      .filter((id) => {
        const r = this.registry.get(id);
        return !!r && r.role === "barista" && r.status !== "offline" && this.inTeamRoster(r);
      });
  }

  private assignmentTargetHostId(host: string): string | undefined {
    if (!this.tlsContext?.network) return host;
    if (host === this.host) return this.hostId;
    if (host === this.rootHost) return this.rootHostId;
    const binding = this.isRoot
      ? this.store.getHostIdentityByHost(host)
      : [...this.rootBindings.values()].find((candidate) => candidate.host === host);
    return binding?.state === "enrolled" ? binding.hostId : undefined;
  }

  private assignmentRelayMode(_host: string): "compat" | "strict" {
    return this.assignmentRelayFixture && this.tlsContext?.network ? "strict" : "compat";
  }

  /** #187: the body this target was delivered — its per-target variant if one was recorded. */
  private textShownTo(order: Order, agentId: string): string {
    const variants = order.variants ?? this.store.getOwnerDeliveryData<Record<string, string>>("variants", order.orderId, order.threadId);
    return variants?.[agentId] ?? order.body;
  }

  private prepareAssignment(order: Order, agentId: string, variants: Record<string, string> | undefined, deadlineAt: number): { assignment: OrderAssignmentReference; order: Order } {
    const recipient = this.registry.get(agentId);
    const targetHostId = recipient && this.assignmentTargetHostId(recipient.host);
    if (!targetHostId || !recipient) throw new RpcError("assignment_unavailable", "no Host binding for the assignment target");
    const targetOrder = this.forTarget(order, agentId, variants ?? order.variants);
    const assignment = {
      assignmentId: ulid(), targetAgentId: agentId, targetHostId,
      bodyHash: assignmentHash(targetOrder, agentId, targetHostId),
      relayMode: this.assignmentRelayMode(recipient.host),
      deadlineAt,
    };
    return { assignment, order: targetOrder };
  }

  private replacementPredecessors(threadId: string, previousOrderId: string): NonNullable<OrderAssignmentDelivery["predecessors"]> {
    const meta = this.metas.get(threadId) ?? this.store.getThread(threadId);
    if (!meta) throw new RpcError("assignment_pending", "replacement lineage is unavailable");
    const lineage: NonNullable<OrderAssignmentDelivery["predecessors"]> = [];
    let orderId = previousOrderId;
    while (lineage.length < 64) {
      const previous = this.store.findLastEvent(meta.file, (env) => env.orderId === orderId &&
        (env.event.type === "order.created" || env.event.type === "order.replaced"));
      if (!previous) break;
      const { event } = previous;
      if (event.type !== "order.created" && event.type !== "order.replaced") break;
      lineage.push({ ...previous, event });
      if (event.type === "order.created") return lineage.reverse();
      orderId = event.previousOrderId;
    }
    throw new RpcError("assignment_pending", "replacement lineage is incomplete or too long");
  }

  private assignmentProof(assignment: OrderAssignmentReference, creation: OrderAssignmentDelivery["creation"], assignmentEvent: OrderAssignmentDelivery["assignmentEvent"]): OrderAssignmentDelivery {
    return { assignment, ownerHostId: creation.eventHostId ?? this.hostId, creation, assignmentEvent,
      orderCreatedEventId: creation.eventId, assignmentEventId: assignmentEvent.eventId };
  }

  private dispatch(t: Tracking, agentId: string): void {
    if (this.stopped || t.status !== "open" || t.uncertainAssignments?.has(agentId)) return;
    t.targets.set(agentId, "pending");
    if (t.deadlineAt !== undefined && Date.now() >= t.deadlineAt) {
      this.finishOnDeadline(t);
      return;
    }
    const rec = this.registry.get(agentId);
    if (!rec) return this.targetFailed(t, agentId, "unknown agent");
    const delivery = t.assignments.get(agentId);
    if (delivery) {
      const order = this.store.getOwnerDeliveryData<Order>("assignment", delivery.assignment.assignmentId, t.order.threadId);
      if (!order || assignmentHash(order, agentId, delivery.assignment.targetHostId) !== delivery.assignment.bodyHash) {
        return this.targetFailed(t, agentId, "canonical assignment payload is unavailable");
      }
      if (t.order.kind === "order") this.armAck(t, agentId);
      this.deliver(order, agentId, delivery);
      return;
    }
    const targetHostId = this.assignmentTargetHostId(rec.host);
    if (!targetHostId) return this.targetFailed(t, agentId, "no authenticated Host binding for assignment target");
    const change = this.prepareOwnerAssignment(t, agentId, targetHostId, this.assignmentRelayMode(rec.host));
    const { assignment, order } = change;
    if (assignment.relayMode === "strict") {
      void this.preflightAssignmentRoute({ threadId: order.threadId, orderId: order.orderId, assignmentId: assignment.assignmentId,
        agentId, targetHostId, ownerHostId: this.hostId }).then(() => this.commitAssignment(t, change)).catch((error: Error) => {
        if (this.pendingAssignmentTarget(t, agentId) && !t.assignments.has(agentId) && !t.uncertainAssignments?.has(agentId)) {
          this.targetFailed(t, agentId, error.message);
        }
      });
      return;
    }
    this.commitAssignment(t, change);
  }

  private prepareOwnerAssignment(t: Tracking, agentId: string, targetHostId: string, relayMode: OrderAssignmentReference["relayMode"]): OwnerAssignmentChange {
    const order = this.forTarget(t.order, agentId, t.decision?.variants ?? t.order.variants);
    return { order, creationEventId: t.creation.eventId, assignment: {
      assignmentId: ulid(), targetAgentId: agentId, targetHostId,
      bodyHash: assignmentHash(order, agentId, targetHostId), relayMode,
      ...(t.deadlineAt ? { deadlineAt: t.deadlineAt } : {}),
    } };
  }

  private pendingAssignmentTarget(t: Tracking, agentId: string): boolean {
    return !this.stopped && this.tracking.get(t.order.orderId) === t && t.status === "open" && t.targets.get(agentId) === "pending";
  }

  private commitAssignment(t: Tracking, { order, assignment, creationEventId }: OwnerAssignmentChange): void {
    const agentId = assignment.targetAgentId;
    if (!this.pendingAssignmentTarget(t, agentId) || t.assignments.has(agentId) || t.uncertainAssignments?.has(agentId)) return;
    if (t.creation.eventId !== creationEventId || t.order.from.host !== this.host) return;
    const live = this.metas.get(order.threadId);
    if ((live && live.orderId !== order.orderId) || !this.store.isCurrentOrder(order.threadId, order.orderId)) return;
    if (t.deadlineAt !== undefined && Date.now() >= t.deadlineAt) return this.finishOnDeadline(t);
    const rec = this.registry.get(agentId);
    if (!rec || this.assignmentTargetHostId(rec.host) !== assignment.targetHostId) {
      return this.targetFailed(t, agentId, "assignment target changed before commit");
    }
    if (assignment.relayMode === "strict" && (assignment.deadlineAt !== t.deadlineAt ||
        assignmentHash(this.forTarget(t.order, agentId, t.decision?.variants ?? t.order.variants), agentId, assignment.targetHostId) !== assignment.bodyHash)) {
      return this.targetFailed(t, agentId, "assignment payload or deadline changed during preflight");
    }

    const env = this.localEnvelope(t.order, { type: "order.assigned", assignment });
    const witness: AssignmentAppendWitness = { state: "unwritten" };
    const proof = this.assignmentProof(assignment, t.creation, env);
    // K1b C: the sender obligation must exist before the first journal byte (fixture-gated). A
    // refusal here fails the target before the assignment is appended; nothing is journaled.
    try {
      this.reserveStrictDelivery(order, proof);
    } catch (error) {
      return this.targetFailed(t, agentId, (error as Error).message);
    }
    try {
      this.store.putOwnerDeliveryData("assignment", assignment.assignmentId, order.threadId, order);
      const written = this.writeRecordedEvent(env, {}, witness);
      if (written.kind !== "appended") return;
      t.assignments.set(agentId, proof);
      this.consumeRecordedEvent(written, {});
    } catch (error) {
      if (witness.state === "appended") {
        this.rememberEvent(env.eventId);
        t.assignments.set(agentId, proof);
      } else if (witness.state === "unknown") {
        (t.uncertainAssignments ??= new Set()).add(agentId);
        this.log(`assignment ${assignment.assignmentId} for Order ${order.orderId}: append result unknown; not redispatching`);
      }
      throw error;
    }
    // Publication can synchronously consume an already staged rejection or close the Order.
    if (!this.pendingAssignmentTarget(t, agentId) || t.assignments.get(agentId) !== proof) return;
    if (t.order.kind === "order") this.armAck(t, agentId);
    this.deliver(order, agentId, proof);
  }

  /**
   * The Order one target receives. A multicast that the router split into sub-questions (v4-7 #39)
   * sends only that target's own text and never carries the other halves: `variants` is stripped so
   * a Barista's prompt cannot leak another target's question. The recorded Order keeps `body`.
   */
  private forTarget(order: Order, agentId: string, variants: Record<string, string> | undefined): Order {
    const rec = this.registry.get(agentId);
    const history = order.turn > 1 && rec?.teamChannel && rec.teamChannel === order.channel
      ? order.history.filter((entry) => entry.role === "customer" || entry.agentId === agentId)
      : order.history;
    if (!variants && history === order.history) return order;
    const { variants: _drop, ...rest } = order;
    return { ...rest, history, body: variants?.[agentId] ?? order.body };
  }

  /** Body-free check used on every strict hop before the private Order payload is sent. */
  private async preflightAssignmentRoute(p: { threadId: string; orderId: string; assignmentId: string; agentId: string; targetHostId: string; ownerHostId: string }): Promise<{ ready: true; features: string[] }> {
    if (!this.assignmentRelayFixture || !this.tlsContext?.network) throw new RpcError("unsupported_capability", "strict assignment relay requires the TLS fixture contract");
    const rec = this.registry.get(p.agentId);
    if (!rec || this.assignmentTargetHostId(rec.host) !== p.targetHostId) throw new RpcError("assignment_unavailable", "strict assignment target changed");
    if (rec.host === this.host) {
      if (!this.agents.has(p.agentId) || this.local.get(p.agentId)?.durableAssignments !== true) {
        throw new RpcError("unsupported_capability", "the exact target Agent does not support durable assignment receipts");
      }
      return { ready: true, features: [RESERVED_ASSIGNMENT_FEATURES[1]] };
    }
    const request = { threadId: p.threadId, orderId: p.orderId, assignmentId: p.assignmentId, agentId: p.agentId, targetHostId: p.targetHostId, ownerHostId: p.ownerHostId };
    if (this.isRoot) {
      const child = this.children.get(rec.host);
      if (!child || !child.meta.features?.includes(RESERVED_ASSIGNMENT_FEATURES[0])) throw new RpcError("unsupported_capability", "target Host does not support strict assignment relay");
      return await child.request(Methods.assignmentPreflight, request, this.timing.ackTimeoutMs);
    }
    if (this.rootOnline) {
      if (!this.rootFeatures.includes(RESERVED_ASSIGNMENT_FEATURES[0]) || !this.uplink) throw new RpcError("unsupported_capability", "Root does not support strict assignment relay");
      return await this.uplink.request(Methods.assignmentPreflight, request, this.timing.ackTimeoutMs);
    }
    const link = await this.link(rec.host);
    if (!link.meta.features?.includes(RESERVED_ASSIGNMENT_FEATURES[0])) throw new RpcError("unsupported_capability", "direct Host does not support strict assignment relay");
    return await link.request(Methods.assignmentPreflight, request, this.timing.ackTimeoutMs);
  }

  private async answerAssignmentPreflight(peer: Peer, p: { threadId: string; orderId: string; assignmentId: string; agentId: string; targetHostId: string; ownerHostId: string }): Promise<{ ready: true; features: string[] }> {
    if (peer.meta.kind !== "daemon" && peer.meta.kind !== "peer") throw new RpcError("bad_identity", "assignment preflight requires a Host link");
    if (!peer.meta.features?.includes(RESERVED_ASSIGNMENT_FEATURES[0]) || !peer.hostIdentity || peer.isClosed) {
      throw new RpcError("unsupported_capability", "authenticated peer does not support strict assignment relay");
    }
    const fromRoot = peer === this.uplink && peer.hostIdentity.hostId === this.rootHostId;
    if ((!fromRoot && p.ownerHostId !== peer.hostIdentity.hostId) || (!this.isRoot && p.targetHostId !== this.hostId)) {
      throw new RpcError("bad_assignment", "assignment preflight does not match the sending and receiving Hosts");
    }
    return this.preflightAssignmentRoute(p);
  }

  private bindAssignmentHostMethods(peer: Peer): void {
    peer.on(Methods.assignmentPreflight, (p) => this.answerAssignmentPreflight(peer, p));
    peer.on(Methods.assignmentRelay, async (x: { order: Order; agentId: string; assignment?: unknown }) => {
      if (!peer.hostIdentity || !peer.meta.features?.includes(RESERVED_ASSIGNMENT_FEATURES[0])) throw new RpcError("unsupported_capability", "authenticated peer does not support strict assignment relay");
      const proof = this.verifyRelay(x.order, x.agentId, x.assignment);
      if (proof.assignment.relayMode !== "strict" || !this.assignmentRelayFixture || !this.tlsContext?.network) throw new RpcError("bad_assignment", "strict relay requires a TLS-bound strict assignment");
      const fromRoot = peer === this.uplink && peer.hostIdentity.hostId === this.rootHostId;
      if (!fromRoot && (proof.ownerHostId !== peer.hostIdentity.hostId || x.order.from.host !== peer.meta.host ||
          proof.creation.eventHostId !== peer.hostIdentity.hostId)) {
        throw new RpcError("bad_assignment", "strict relay owner does not match the authenticated sending Host");
      }
      if (!this.isRoot && proof.assignment.targetHostId !== this.hostId) throw new RpcError("bad_assignment", "strict relay targets a different Host");
      if (peer.meta.kind === "peer") {
        this.joinThread(x.order.threadId, peer);
        this.markBackfill(x.order.threadId, true);
      }
      await this.recordRelayProof(proof, peer);
      await this.performStrictTransfer(x.order, x.agentId, proof);
      return { accepted: true, assignmentId: proof.assignment.assignmentId };
    });
    if (this.deliveryFixture) peer.on(Methods.orderRelayDurable, (x: { order: Order; agentId: string; assignment?: unknown }) => this.acceptDurableRelay(peer, x));
  }

  /**
   * K1b C (fixture-gated): persist the sender obligation for a strict assignment. Called from
   * `commitAssignment` BEFORE the assignment is appended, so a crash after the append can still find
   * the exact event IDs to re-send.
   */
  private reserveStrictDelivery(order: Order, proof: OrderAssignmentDelivery): void {
    if (!this.deliveryFixture) return;
    if (proof.assignment.relayMode !== "strict" || proof.assignment.targetHostId === this.assignmentTargetHostId(this.host)) return;
    const eventIds = [proof.creation.eventId, proof.assignmentEventId];
    try {
      this.store.putOutboundDelivery({
        obligationId: proof.assignmentEventId, targetHostId: proof.assignment.targetHostId,
        orderId: order.orderId, threadId: order.threadId, assignmentId: proof.assignment.assignmentId,
        eventIds, payloadJson: JSON.stringify({ order, agentId: proof.assignment.targetAgentId, assignment: proof }),
      });
    } catch (error) {
      // A full obligation table is backpressure BEFORE the append, not after: nothing is journaled.
      throw new RpcError("unavailable", `cannot reserve durable delivery: ${(error as Error).message}`);
    }
  }

  /**
   * K1b C: send a reserved strict delivery and clear the obligation only on an application-level
   * receipt for the exact events. A deferred/failed attempt keeps the row for the next flush.
   */
  private async sendObligation(peer: Peer, payload: { order: Order; agentId: string; assignment: OrderAssignmentDelivery }): Promise<string[]> {
    const reply = await peer.request<{ applied?: string[] }>(Methods.orderRelayDurable, payload, this.timing.ackTimeoutMs);
    return reply?.applied ?? [];
  }

  /** K1b C: retry every outstanding obligation whose target Host is reachable now. */
  flushOutboundDeliveries(): void {
    if (!this.deliveryFixture) return;
    for (const row of this.store.listOutboundDeliveries()) {
      void this.retryObligation(row).catch(() => {});
    }
  }

  private async retryObligation(row: { assignmentId: string; payloadJson: string }): Promise<void> {
    const payload = JSON.parse(row.payloadJson) as { order: Order; agentId: string; assignment: OrderAssignmentDelivery };
    const applied = await this.performStrictTransfer(payload.order, payload.agentId, payload.assignment, true);
    if (applied.includes(payload.assignment.creation.eventId) && applied.includes(payload.assignment.assignmentEventId)) {
      this.store.removeOutboundDelivery(row.assignmentId);
    }
  }

  /**
   * K1b C (fixture-gated): the receiver side of `order/relay-durable`. Enqueue the assignment under
   * its own ID atomically, then schedule delivery only for the first insert; a duplicate returns the
   * same `applied` list without running the Order twice.
   */
  private async acceptDurableRelay(peer: Peer, x: { order: Order; agentId: string; assignment?: unknown }): Promise<{ applied: string[] }> {
    const proof = this.verifyRelay(x.order, x.agentId, x.assignment);
    if (proof.assignment.relayMode !== "strict" || !this.deliveryFixture || !this.tlsContext?.network) {
      throw new RpcError("bad_assignment", "durable relay requires a TLS-bound strict assignment");
    }
    const fromRoot = peer === this.uplink && peer.hostIdentity?.hostId === this.rootHostId;
    if (!fromRoot && (proof.ownerHostId !== peer.hostIdentity?.hostId || x.order.from.host !== peer.meta.host ||
        proof.creation.eventHostId !== peer.hostIdentity?.hostId)) {
      throw new RpcError("bad_assignment", "durable relay owner does not match the authenticated sending Host");
    }
    if (!this.isRoot && proof.assignment.targetHostId !== this.hostId) throw new RpcError("bad_assignment", "durable relay targets a different Host");
    if (peer.meta.kind === "peer") {
      this.joinThread(x.order.threadId, peer);
      this.markBackfill(x.order.threadId, true);
    }
    // Idempotent handoff: the same assignment ID is a no-op once enqueued, so a retried send never
    // starts a second run. The receipt is this store row, not the Agent's later acknowledgement.
    const first = !this.store.getRecipientAssignment(proof.assignment.assignmentId);
    await this.recordRelayProof(proof, peer);
    if (first) {
      // Only the first insert enqueues and schedules; a duplicate keeps the original row untouched.
      // A full/unreclaimed inbox throws here, a definite refusal the sender keeps its obligation for.
      this.store.putRecipientAssignment({
        ...proof.assignment, body: x.order.body, history: x.order.history ?? [],
        orderId: x.order.orderId, threadId: x.order.threadId,
        receivedAt: Date.now(), ...(proof.assignment.deadlineAt !== undefined ? { deadlineAt: proof.assignment.deadlineAt } : {}),
      });
      await this.performStrictTransfer(x.order, x.agentId, proof);
    }
    return { applied: [proof.creation.eventId, proof.assignmentEventId] };
  }

  private async performStrictTransfer(order: Order, agentId: string, proof: OrderAssignmentDelivery, fromObligation = false): Promise<string[]> {
    const rec = this.registry.get(agentId);
    if (!rec || proof.assignment.targetAgentId !== agentId || proof.assignment.targetHostId !== this.assignmentTargetHostId(rec.host)) {
      throw new RpcError("bad_assignment", "strict assignment target changed");
    }
    await this.preflightAssignmentRoute({ threadId: order.threadId, orderId: order.orderId, assignmentId: proof.assignment.assignmentId,
      agentId, targetHostId: proof.assignment.targetHostId, ownerHostId: proof.ownerHostId });
    if (rec.host === this.host) {
      if (!this.agents.has(agentId) || this.local.get(agentId)?.durableAssignments !== true) throw new RpcError("assignment_unavailable", "the exact target Agent changed after preflight");
      this.deliverLocal(order, agentId, proof);
      return [proof.creation.eventId, proof.assignmentEventId];
    }
    const payload = { order, agentId, assignment: proof };
    const durable = this.deliveryFixture;
    if (this.isRoot) {
      const child = this.children.get(rec.host);
      if (!child?.hostIdentity || child.isClosed || !child.meta.hostReady || !child.meta.features?.includes(RESERVED_ASSIGNMENT_FEATURES[0])) {
        throw new RpcError("unsupported_capability", `daemon ${rec.host} changed after strict preflight`);
      }
      if (durable) {
        if (!child.meta.features?.includes(RESERVED_DELIVERY_FEATURES[0])) throw new RpcError("unsupported_capability", `daemon ${rec.host} does not support durable delivery`);
        return await this.sendObligation(child, payload);
      }
      await child.request(Methods.assignmentRelay, payload, this.timing.ackTimeoutMs);
      return [proof.creation.eventId, proof.assignmentEventId];
    }
    if (this.rootOnline) {
      if (!this.uplink) throw new RpcError("assignment_unavailable", "Root disconnected after strict preflight");
      if (durable) {
        if (!this.uplink.meta.features?.includes(RESERVED_DELIVERY_FEATURES[0])) throw new RpcError("unsupported_capability", "Root does not support durable delivery");
        return await this.sendObligation(this.uplink, payload);
      }
      await this.uplink.request(Methods.assignmentRelay, payload, this.timing.ackTimeoutMs);
      return [proof.creation.eventId, proof.assignmentEventId];
    }
    const link = await this.link(rec.host);
    if (!link.hostIdentity || !link.meta.features?.includes(RESERVED_ASSIGNMENT_FEATURES[0])) throw new RpcError("unsupported_capability", "direct Host capability changed after strict preflight");
    this.joinThread(order.threadId, link);
    this.markBackfill(order.threadId, true);
    if (durable) {
      if (!link.meta.features?.includes(RESERVED_DELIVERY_FEATURES[0])) throw new RpcError("unsupported_capability", "direct Host does not support durable delivery");
      return await this.sendObligation(link, payload);
    }
    await link.request(Methods.assignmentRelay, payload, this.timing.ackTimeoutMs);
    return [proof.creation.eventId, proof.assignmentEventId];
  }

  private deliverStrict(order: Order, agentId: string, proof: OrderAssignmentDelivery): void {
    void this.performStrictTransfer(order, agentId, proof).then((applied) => {
      if (this.deliveryFixture && applied.includes(proof.creation.eventId) && applied.includes(proof.assignmentEventId)) {
        this.store.removeOutboundDelivery(proof.assignment.assignmentId);
      }
    }).catch((error) => {
      // A stopped daemon has closed its Store; an in-flight transfer failing then is not an attempt.
      if (this.deliveryFixture && !this.stopped) this.store.noteOutboundAttempt(proof.assignment.assignmentId, (error as Error).message);
      this.log(`strict assignment relay failed for ${order.orderId}: ${(error as Error).message}`);
      this.relayFailure(order, agentId, (error as Error).message);
    });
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
    if (assignment.assignment.relayMode === "strict") return this.deliverStrict(targetOrder, agentId, assignment);
    if (this.isRoot) {
      if (rec.host === this.host) return this.deliverLocal(targetOrder, agentId, assignment);
      const child = this.children.get(rec.host);
      if (!child) return this.relayFailure(targetOrder, agentId, `daemon ${rec.host} offline`);
      child.notify(Methods.orderRelay, { order: targetOrder, agentId, assignment });
      return;
    }
    if (this.rootOnline) {
      this.uplink!.notify(Methods.orderRelay, { order: targetOrder, agentId, assignment });
      return;
    }
    if (rec.host === this.host) return this.deliverLocal(targetOrder, agentId, assignment);
    if (this.peerUrls.has(rec.host)) return void this.deliverDirect(targetOrder, agentId, rec.host, assignment);
    this.relayFailure(targetOrder, agentId, "root_unreachable");
  }

  // -------------------------------------------------------------------------
  // Direct links (Root offline only, ADR-0004)
  // -------------------------------------------------------------------------

  private async deliverDirect(order: Order, agentId: string, host: string, assignment: OrderAssignmentDelivery): Promise<void> {
    try {
      const link = await this.link(host);
      this.joinThread(order.threadId, link);
      this.markBackfill(order.threadId);
      link.notify(Methods.orderRelay, { order, agentId, assignment });
    } catch (err) {
      this.log(`direct link to ${host} failed: ${(err as Error).message}`);
      this.relayFailure(order, agentId, "root_unreachable");
    }
  }

  /** An open outgoing link to `host`, connecting on demand. */
  private link(host: string): Promise<Peer> {
    const cur = this.links.get(host);
    if (cur && !cur.peer.isClosed) {
      cur.lastUsed = Date.now();
      return Promise.resolve(cur.peer);
    }
    const pending = this.linking.get(host);
    if (pending) return pending;
    const stored = this.peerUrls.get(host);
    if (!stored) return Promise.reject(new Error(`no address for ${host}`));
    const attempt = this.resolveDaemonUrl(stored).then((url) => new Promise<Peer>((resolve, reject) => {
      let certificate: X509Certificate | undefined;
      const ws = new WebSocket(`${url}/ws`, this.linkOptions(host, (cert) => { certificate = cert; }));
      this.watchLink(ws);
      const peer = new Peer(ws);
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
        this.dropLink(peer);
        if (this.links.get(host)?.peer === peer) this.links.delete(host);
        reject(new Error("connection closed"));
      });
      ws.on("open", async () => {
        try {
          const hello = await peer.request(Methods.initialize, { ...this.hostLinkHello(), protocolVersion: PROTOCOL_VERSION, cafeVersion: this.version, kind: "peer", token: this.config.token, host: this.host, url: this.url() });
          if (this.tlsContext?.network) {
            if (!certificate) throw new RpcError("host_auth_required", "direct link has no verified certificate");
            const id = this.verifyHostHello(hello, certificate);
            const binding = this.trustBinding(id);
            if (binding?.state !== "enrolled" || binding.host !== host || hello.host !== host || binding.keyFingerprint !== keyFingerprintOf(certificate.toString())) {
              throw new RpcError("bad_identity", "direct Host binding changed before admission");
            }
            this.bindHostCertificate(peer, certificate, id);
          }
          peer.meta.features = hello.features ?? [];
          this.bindLink(peer);
          clearTimeout(timer);
          this.links.set(host, { peer, ws, lastUsed: Date.now() });
          this.log(`direct link to ${host} open`);
          resolve(peer);
        } catch (err) {
          clearTimeout(timer);
          ws.close();
          reject(err as Error);
        }
      });
    })).finally(() => this.linking.delete(host));
    this.linking.set(host, attempt);
    return attempt;
  }

  private verifyRelay(order: Order, agentId: string, raw: unknown): OrderAssignmentDelivery {
    const result = OrderAssignmentDelivery.safeParse(raw);
    if (!result.success) throw new RpcError("assignment_required", "relay requires a canonical assignment reference");
    const proof = result.data;
    const reference = proof.assignment;
    const creation = proof.creation;
    const ancestors = proof.predecessors ?? [];
    if (ancestors.length) {
      let previousId: string | undefined;
      const orderIds = new Set([order.orderId]);
      for (const ancestor of ancestors) {
        const prior = ancestor.event;
        if (orderIds.has(ancestor.orderId) || ancestor.threadId !== order.threadId || prior.order.threadId !== order.threadId ||
            ancestor.host !== creation.host || ancestor.eventHostId !== creation.eventHostId || prior.order.from.host !== creation.host ||
            ancestor.orderId !== prior.order.orderId || (prior.type === "order.replaced" ? prior.previousOrderId !== previousId : previousId !== undefined)) {
          throw new RpcError("bad_assignment", "replacement lineage does not match the owning Host or preceding Order");
        }
        orderIds.add(ancestor.orderId);
        previousId = ancestor.orderId;
      }
      if (creation.event.type !== "order.replaced" || creation.event.previousOrderId !== previousId) {
        throw new RpcError("bad_assignment", "replacement lineage does not end at the preceding Order");
      }
    }
    const assigned = proof.assignmentEvent;
    const assignmentRef = assigned.event.type === "order.assigned"
      ? assigned.event.assignment
      : assigned.event.assignments.find((item) => item.assignmentId === reference.assignmentId);
    if (!assignmentRef || assigned.eventId !== proof.assignmentEventId || assigned.orderId !== order.orderId || assigned.threadId !== order.threadId ||
        assigned.host !== creation.host || assigned.eventHostId !== creation.eventHostId ||
        canonicalJson(assignmentRef) !== canonicalJson(reference) ||
        creation.eventId !== proof.orderCreatedEventId || creation.orderId !== order.orderId || creation.threadId !== order.threadId ||
        creation.event.order.orderId !== order.orderId || creation.event.order.threadId !== order.threadId ||
        creation.host !== order.from.host || creation.event.order.from.host !== creation.host ||
        (creation.eventHostId !== undefined && creation.eventHostId !== proof.ownerHostId) || reference.targetAgentId !== agentId ||
        reference.bodyHash !== assignmentHash(order, agentId, reference.targetHostId)) {
      throw new RpcError("bad_assignment", "relayed Order does not match its assignment");
    }
    return proof;
  }

  /** Handlers shared by both ends of a direct link. */
  private bindLink(peer: Peer): void {
    peer.on(Methods.assignmentStatus, (p) => this.answerAssignmentStatus(peer, p));
    this.bindAssignmentHostMethods(peer);
    peer.on(Methods.orderRelay, async (x: { order: Order; agentId: string; assignment?: unknown }) => {
      const proof = this.verifyRelay(x.order, x.agentId, x.assignment);
      if (proof.assignment.relayMode === "strict") throw new RpcError("strict_relay_required", "strict assignments cannot use the compatibility relay method");
      if (proof.assignment.targetHostId !== this.assignmentTargetHostId(this.host) ||
          (peer.hostIdentity && (proof.ownerHostId !== peer.hostIdentity.hostId || x.order.from.host !== peer.meta.host))) {
        throw new RpcError("bad_assignment", "direct relay does not match the sending and receiving Hosts");
      }
      await this.recordRelayProof(proof, peer);
      this.joinThread(x.order.threadId, peer);
      this.markBackfill(x.order.threadId, true);
      this.deliverLocal(x.order, x.agentId, proof);
    });
    peer.on(Methods.threadEvent, (env: ThreadEnvelope) => {
      this.touchLink(peer);
      this.recordEvent(env, { from: peer });
    });
  }

  private joinThread(threadId: string, peer: Peer): void {
    let set = this.threadLinks.get(threadId);
    if (!set) this.threadLinks.set(threadId, (set = new Set()));
    set.add(peer);
  }

  private dropLink(peer: Peer): void {
    for (const [id, set] of this.threadLinks) {
      set.delete(peer);
      if (set.size === 0) this.threadLinks.delete(id);
    }
  }

  private touchLink(peer: Peer): void {
    const host = peer.meta.host as string | undefined;
    const cur = host ? this.links.get(host) : undefined;
    if (cur?.peer === peer) cur.lastUsed = Date.now();
  }

  private sweepLinks(): void {
    const now = Date.now();
    for (const [host, l] of this.links) {
      if (now - l.lastUsed < this.timing.linkIdleMs) continue;
      this.links.delete(host);
      l.ws.close();
    }
  }

  private learnPeers(list: { host: string; url: string; online?: boolean }[]): void {
    let changed = false;
    // v4-20: keep the Root's online view, so a child can tell an offline owner from a Customer-only
    // Host (no Agents) that is online. A Host going offline in the list is the moment it was last seen.
    for (const d of list) {
      if (d.host === this.host || typeof d.online !== "boolean") continue;
      const was = this.rootDaemonsOnline.get(d.host);
      this.rootDaemonsOnline.set(d.host, d.online);
      if (d.online || was) this.noteHostSeen(d.host, was === true && !d.online);
    }
    for (const d of list) {
      if (d.host === this.host || !d.url || this.peerUrls.get(d.host) === d.url) continue;
      this.peerUrls.set(d.host, d.url);
      changed = true;
    }
    if (changed) this.store.setKv("peerUrls", Object.fromEntries(this.peerUrls));
  }

  private markBackfill(threadId: string, force = false): void {
    if ((!force && this.rootOnline) || this.backfill.has(threadId)) return;
    this.backfill.set(threadId, Date.now());
    this.saveBackfill();
  }

  private saveBackfill(): void {
    // Both keys: an older release reads `backfill` as a list of ids.
    this.store.setKv("backfill", [...this.backfill.keys()]);
    this.store.setKv("backfillSince", Object.fromEntries(this.backfill));
  }

  /**
   * After reconnecting: give the Root the Threads it missed while we went direct — only the events
   * since the outage began (with a margin for clock skew between Hosts), in bounded batches (#31).
   */
  private async flushBackfill(): Promise<void> {
    for (const [id, since] of [...this.backfill]) {
      if (!this.rootOnline) return;
      const meta = this.metas.get(id) ?? this.store.getThread(id);
      try {
        let rejected = false;
        if (meta) {
          const events = (since ? this.store.readEventsSince(meta.file, since - BACKFILL_SKEW_MS) : this.store.readEvents(meta.file))
            .filter((event) => !this.tlsContext?.network || event.eventHostId === this.hostId);
          for (let i = 0; i < events.length; i += BACKFILL_BATCH) {
            try {
              await this.uplink!.request(Methods.threadBackfill, { events: events.slice(i, i + BACKFILL_BATCH) }, 30_000);
            } catch (error) {
              if (!(error instanceof RpcError) || error.code !== "event_rejected") throw error;
              rejected = true;
              this.log(`backfill of ${id} retained for review: ${error.message}`);
            }
          }
        }
        if (!rejected) {
          this.backfill.delete(id);
          this.saveBackfill();
        }
      } catch (err) {
        this.log(`backfill of ${id} failed: ${(err as Error).message}`);
        return;
      }
    }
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
    const rec = this.local.get(agentId);
    if (rec) {
      // #130: an Agent may hold several Orders; keep the whole set, not just the latest.
      const active = rec.activeOrders ?? (rec.activeThreadId ? [{ threadId: rec.activeThreadId, orderId: rec.activeOrderId ?? "" }] : []);
      if (!active.some((a) => a.orderId === order.orderId)) {
        const next = { ...rec, activeOrders: [...active, { threadId: order.threadId, orderId: order.orderId }], activeThreadId: order.threadId, activeOrderId: order.orderId };
        this.local.set(agentId, next);
        this.publishAgents([next]);
      }
    }
    const foreign = (order.attachments ?? []).some((a) => a.host && a.host !== this.host);
    if (!foreign) return this.notifyLocal(order, agentId, peer, assignment);
    // The origin may be another Host: fetch the blobs before the Barista starts.
    const t = this.tracking.get(order.orderId);
    if (t) this.clearTimer(t, agentId);
    void this.pullAndDeliver(order, agentId, peer, assignment);
  }

  private async pullAndDeliver(order: Order, agentId: string, peer: Peer, assignment: OrderAssignmentDelivery): Promise<void> {
    try {
      await this.pullAttachments(order);
    } catch (err) {
      this.log(`attachment pull failed for ${order.orderId}: ${(err as Error).message}`);
      this.relayFailure(order, agentId, `attachment_unavailable: ${(err as Error).message}`, assignment);
      return;
    }
    // The pull is async: the peer may have disconnected or the Order closed meanwhile. Recording
    // `order.delivered` for a peer that never received it would grant a later connection its authority.
    if (!this.canDeliverLocal(order, agentId, peer, assignment.assignment.deadlineAt)) return;
    try {
      this.notifyLocal(order, agentId, peer, assignment);
      const tracking = this.tracking.get(order.orderId);
      if (tracking && order.kind === "order") this.armAck(tracking, agentId);
    } catch (err) {
      this.log(`could not deliver ${order.orderId} after downloading attachments: ${(err as Error).message}`);
    }
  }

  private canDeliverLocal(order: Order, agentId: string, peer: Peer, deadlineAt?: number): boolean {
    if (peer.isClosed || this.agents.get(agentId) !== peer) return false;
    const hardDeadline = deadlineAt ?? (order.deadlineMs === undefined ? undefined : order.createdAt + order.deadlineMs);
    if (hardDeadline !== undefined && Date.now() >= hardDeadline) return false;
    const tracking = this.tracking.get(order.orderId);
    return tracking ? tracking.status === "open" : !this.closingEvent(order.threadId, order.orderId);
  }

  private notifyLocal(order: Order, agentId: string, peer: Peer, assignment: OrderAssignmentDelivery): void {
    if (!this.canDeliverLocal(order, agentId, peer, assignment.assignment.deadlineAt)) return;
    const durable = this.local.get(agentId)?.durableAssignments === true;
    if (assignment.assignment.relayMode === "strict" && !durable) return;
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
    peer.notify(Methods.orderDeliver, { order, assignmentId: assignment.assignment.assignmentId, attachmentPaths: this.attachmentPaths(order) });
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

  private resumeReplacementDispatch(t: Tracking, agentId: string): void {
    this.clearTimer(t, agentId);
    t.timers.set(agentId, setTimeout(() => {
      if (this.stopped || t.status !== "open" || t.targets.get(agentId) !== "pending") return;
      const recipient = this.registry.get(agentId);
      const reachable = recipient && recipient.status !== "offline" &&
        this.hasOrderRecipientRoute(agentId, recipient.host);
      if (!reachable) {
        this.resumeReplacementDispatch(t, agentId);
        return;
      }
      if (this.wasDelivered(t.order, agentId, recipient.host)) {
        this.armAck(t, agentId);
        return;
      }
      try {
        this.dispatch(t, agentId);
      } catch (err) {
        this.log(`replacement retry failed for ${t.order.orderId}: ${(err as Error).message}`);
      }
    }, this.timing.ackTimeoutMs));
  }

  private armAck(t: Tracking, agentId: string): void {
    this.clearTimer(t, agentId);
    t.timers.set(agentId, setTimeout(() => {
      if (!t.order.clarificationRecipient) {
        // #276: a target that never acknowledged may be frozen. Prove it now rather than leaving
        // it "online · idle" (and routable) until the next ping round.
        // A target busy with another Order may just be blocked in a long step; the periodic ping
        // (misses × agentPingMs) still catches it if it is really gone.
        if (this.registry.get(agentId)?.status !== "busy") (this.agents.get(agentId)?.meta.liveness as LivenessWatch | undefined)?.probe(this.timing.agentProbeMs);
        return this.targetFailed(t, agentId, "no ack");
      }
      if (t.status !== "open" || t.targets.get(agentId) !== "pending") return;
      const rec = this.registry.get(agentId);
      if (!rec || rec.status === "offline" || !this.hasOrderRecipientRoute(agentId, rec.host)) {
        this.armAck(t, agentId);
        return;
      }
      try {
        // A recovered answer may still need its first durable assignment.
        this.dispatch(t, agentId);
      } catch (err) {
        this.log(`clarification retry failed for ${t.order.orderId}: ${(err as Error).message}`);
        if (t.status === "open" && t.targets.get(agentId) === "pending") this.armAck(t, agentId);
      }
    }, this.timing.ackTimeoutMs));
  }

  /**
   * #181: the Order-level deadline is the earlier of (a) idle since the last progress and (b) the
   * absolute hard cap. Called on creation and on every ack/heartbeat, so a live Barista is never
   * failed for being slow, while a leaked Order is still bounded.
   */
  private armDeadline(t: Tracking): void {
    if (t.status !== "open") return;
    if (t.deadline) clearTimeout(t.deadline);
    const now = Date.now();
    // A notice is fire-and-forget: delivery is the outcome, but a target that keeps acking and
    // heartbeating must still be bounded (review finding: the old code kept no timer for a notice).
    if (t.order.kind === "notice") {
      const at = t.order.createdAt + (t.order.deadlineMs ?? this.timing.broadcastDeadlineMs);
      t.deadlineAt = at;
      t.deadline = setTimeout(() => this.finishOnDeadline(t), Math.max(0, at - now));
      t.deadline.unref?.();
      return;
    }
    // The progress-based idle window applies to a UNICAST default only. A multicast/broadcast keeps
    // its own `broadcastDeadlineMs` (review finding: it was being replaced with the unicast window,
    // so a broadcast collected for hours). An explicit `deadlineMs` is the caller's absolute bound.
    const unicast = t.decision?.mode === "unicast";
    const idleMs = unicast ? (this.timing.deadlineIdleMs ?? this.timing.unicastDeadlineMs) : this.timing.broadcastDeadlineMs;
    const at = t.order.deadlineMs !== undefined
      ? t.order.createdAt + t.order.deadlineMs
      : unicast
        ? (t.lastProgressAt ?? t.order.createdAt) + idleMs
        : t.order.createdAt + idleMs;
    const bounded = Math.min(at, t.hardDeadlineAt ?? Number.POSITIVE_INFINITY);
    t.hardDeadlineAt ??= t.order.createdAt + (this.timing.deadlineHardMs ?? Number.POSITIVE_INFINITY);
    t.deadlineAt = bounded;
    t.deadline = setTimeout(() => this.finishOnDeadline(t), Math.max(0, bounded - now));
    t.deadline.unref?.();
  }

  private armHeartbeat(t: Tracking, agentId: string): void {
    this.clearTimer(t, agentId);
    t.timers.set(
      agentId,
      setTimeout(() => this.targetFailed(t, agentId, "lost (missed heartbeats)"), this.timing.heartbeatIntervalMs * HEARTBEAT_MISSES),
    );
  }

  private clearTimer(t: Tracking, agentId: string): void {
    const timer = t.timers.get(agentId);
    if (timer) clearTimeout(timer);
    t.timers.delete(agentId);
  }

  private targetFailed(t: Tracking, agentId: string, reason: string, emit = true): void {
    if (t.status !== "open") return;
    const state = t.targets.get(agentId);
    if (state === "done" || state === "failed") return;
    this.clearTimer(t, agentId);
    t.targets.set(agentId, "failed");
    if (emit) this.emitEvent(t.order, { type: "order.failed", agentId, reason }, { skipTrack: true });
    // Unicast: try the next candidate.
    if (t.decision?.mode === "unicast") {
      const next = t.candidates.shift();
      if (next) return this.dispatch(t, next);
    }
    this.maybeClose(t);
  }

  /** Apply an event to origin tracking. */
  private track(env: ThreadEnvelope): void {
    const t = this.tracking.get(env.orderId);
    if (!t || t.status !== "open") return;
    const ev = env.event;
    if (t.order.clarificationRecipient && "agentId" in ev) {
      const recipient = t.order.clarificationRecipient;
      const ownerDecision = ev.type === "order.final-accepted" || ev.type === "order.failed" || ev.type === "order.dispatch-failed";
      // Acknowledgements and replies name the actual recipient Host. A normalized final or
      // a failure recorded by the dispatching owner is also valid for that exact recipient.
      if (ev.agentId !== recipient.id || (env.host !== recipient.host && !(ownerDecision && env.host === t.order.from.host))) return;
    }
    switch (ev.type) {
      case "order.acked":
        if (t.targets.get(ev.agentId) !== "pending") break;
        t.targets.set(ev.agentId, "acked");
        this.armHeartbeat(t, ev.agentId);
        // #181: an ack is progress; do not fail the Order on the idle window while it works.
        t.lastProgressAt = env.at;
        this.armDeadline(t);
        break;
      case "order.heartbeat":
        if (t.targets.get(ev.agentId) === "acked") this.armHeartbeat(t, ev.agentId);
        t.lastProgressAt = env.at;
        this.armDeadline(t);
        break;
      case "order.replied":
      case "order.overridden":
      case "order.final-accepted": {
        const reply = orderReplyView(ev);
        if (!reply) break;
        if (reply.final) {
          t.replied = true;
          this.clearTimer(t, reply.agentId);
          t.targets.set(reply.agentId, "done");
          // In a fan-out, one good answer is enough: give the others a short
          // grace window instead of holding the Thread to the deadline (#39).
          // `collect: all` deliberately has no grace: silence is not success (v4-11).
          if (t.decision?.mode !== "unicast" && !t.grace && this.hasPending(t) && t.order.collect !== "all") {
            t.grace = setTimeout(() => this.finishGrace(t), this.timing.graceMs);
          }
          this.maybeClose(t);
        } else if (ev.type === "order.replied") this.armHeartbeat(t, reply.agentId);
        break;
      }
      case "order.declined":
        if (t.targets.get(ev.agentId) !== "pending" && t.targets.get(ev.agentId) !== "acked") break;
        this.clearTimer(t, ev.agentId);
        t.targets.set(ev.agentId, "done");
        if (t.decision?.mode === "unicast" && !this.hasReply(t)) {
          const next = t.candidates.shift();
          if (next) {
            this.dispatch(t, next);
            break;
          }
        }
        this.maybeClose(t);
        break;
      case "order.dispatch-failed":
        if (t.targets.get(ev.agentId) === "pending" && t.assignments.get(ev.agentId)?.assignment.assignmentId === ev.assignmentId) {
          this.targetFailed(t, ev.agentId, ev.reason);
        }
        break;
      case "order.failed":
        if (ev.agentId) this.targetFailed(t, ev.agentId, ev.reason, false);
        break;
    }
  }

  private maybeClose(t: Tracking): void {
    if (t.order.kind === "notice") {
      // #159: a notice used to idle until the (long) broadcast deadline even after every
      // target had answered. Close as soon as nothing is pending; a notice with no targets
      // keeps its fire-and-forget deadline semantics.
      const states = [...t.targets.values()];
      if (states.length && !states.some((s) => s === "pending" || s === "acked")) this.close(t, "done");
      return;
    }
    const states = [...t.targets.values()];
    if (states.some((s) => s === "pending" || s === "acked")) return;
    const anyReply = this.hasReply(t);
    this.close(t, anyReply ? "done" : "failed");
  }

  private hasReply(t: Tracking): boolean {
    return t.replied;
  }

  private hasPending(t: Tracking): boolean {
    for (const s of t.targets.values()) if (s === "pending" || s === "acked") return true;
    return false;
  }

  /** The grace window expired: keep the answer, mark the silent targets as skipped. */
  private finishGrace(t: Tracking): void {
    if (t.status !== "open") return;
    t.grace = undefined;
    for (const [id, s] of t.targets) {
      if (s !== "pending" && s !== "acked") continue;
      this.clearTimer(t, id);
      t.targets.set(id, "done");
      // Reuses the decline event so the skip is auditable, but marks it `skipped`: the thread closed
      // first, so this is neither a refusal on the topic nor a decline in the books (#101).
      this.emitEvent(t.order, { type: "order.declined", agentId: id, reason: "skipped: another Barista answered first", unavailable: true, skipped: true }, { skipTrack: true });
    }
    this.maybeClose(t);
  }

  private finishOnDeadline(t: Tracking): void {
    if (t.status !== "open") return;
    if (t.order.kind === "notice") return this.close(t, "done");
    // A deadline is final: unlike a refusal, there is no time left to try the next candidate.
    // `collect: all` reports silent targets as skipped (auditable), not as declines (#101);
    // `any` keeps the old failure semantics, where nobody answered.
    const all = t.order.collect === "all";
    // #181: say which bound fired — no progress (`deadline_idle`) or past the hard cap
    // (`deadline_hard`) — rather than a bare `deadline`.
    const reason = t.hardDeadlineAt !== undefined && Date.now() >= t.hardDeadlineAt
      ? "deadline_hard"
      : t.order.deadlineMs !== undefined
        ? "deadline"
        : "deadline_idle";
    for (const [id, s] of t.targets) {
      if (s !== "pending" && s !== "acked") continue;
      this.clearTimer(t, id);
      t.targets.set(id, all ? "done" : "failed");
      if (all) this.emitEvent(t.order, { type: "order.declined", agentId: id, reason, unavailable: true, skipped: true }, { skipTrack: true });
      else this.emitEvent(t.order, { type: "order.failed", agentId: id, reason, unavailable: true }, { skipTrack: true });
    }
    this.maybeClose(t);
  }

  private finishTracking(t: Tracking, status: "done" | "failed" | "cancelled"): void {
    t.status = status;
    for (const timer of t.timers.values()) clearTimeout(timer);
    t.timers.clear();
    if (t.deadline) clearTimeout(t.deadline);
    if (t.grace) clearTimeout(t.grace);
    t.grace = undefined;
    setTimeout(() => this.tracking.delete(t.order.orderId), 60_000).unref?.();
  }

  private close(t: Tracking, status: "done" | "failed" | "cancelled"): void {
    if (t.status !== "open") return;
    this.finishTracking(t, status);
    // v4-22 rev.3: a front door that delegated closes its Order while the work runs; say so on the
    // close itself, so the asker is not invited to chase a result that will come as a report.
    // A clarification back to the asker is a question for them, not work going on, so it is not
    // counted. On a child Host the count is a lower bound (children made elsewhere may be missing);
    // the renderer says only "still running", never a number.
    const linkedOpen = status === "done"
      ? this.localTaskChildren(t.order.threadId, t.order.orderId, 1_000).filter((c) => !c.clarification &&
        (c.status === "routing" || c.status === "delivering" || c.status === "working")).length
      : 0;
    this.emitEvent(t.order, { type: "order.closed", status, ...(linkedOpen > 0 ? { linkedOpen } : {}) });
    this.noteChildClosed(t, status);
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
    const parent = this.metas.get(parentThreadId) ?? this.store.getThread(parentThreadId);
    if (!parent || parent.from.host !== this.host) return;
    const parentOrder = this.findParentOrder(parentOrderId, parentThreadId);
    if (parentOrder?.orderId !== parentOrderId || parentOrder.threadId !== parentThreadId || parentOrder.from.host !== this.host) return;
    // Deduplicate: a replay or a recovery must not append the event twice.
    const seen = this.store.findLastEvent(parent.file, (env) =>
      env.event.type === "subthread.closed" && env.event.childThreadId === t.order.threadId);
    if (seen) return;
    const own = this.metas.get(t.order.threadId);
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
    const t = this.tracking.get(orderId);
    const current = this.metas.get(threadId) ?? this.store.getThread(threadId);
    // #154: a mirror of an Order another Host owns is still open — say where, not "no longer open".
    const owner = current?.orderId === orderId && current.from.host !== this.host ? current.from.host : t && t.order.from.host !== this.host ? t.order.from.host : undefined;
    if (owner && current && (current.status === "routing" || current.status === "delivering" || current.status === "working")) {
      throw new RpcError("owned_elsewhere", `that Order belongs to Host ${owner}; cancel it there (\`cafe cancel ${threadId}\` on ${owner}). If ${owner} is gone for good, this copy stays open until that Host reports back.`);
    }
    if (!t || current?.orderId !== orderId || t.status !== "open" || t.order.threadId !== threadId || t.order.from.host !== this.host) {
      throw new RpcError("stale_order", "that Order is no longer open on this Host");
    }
    const peer = auth.peer;
    const agentId = peer?.meta.agentId as string | undefined;
    const registeredCreator = agentId && this.agents.get(agentId) === peer && t.order.from.id === agentId;
    let actor: ThreadEnvelope["actor"];
    if (registeredCreator) {
      actor = { kind: "agent", principalId: agentId };
    } else if (peer && t.customerPeer === peer) {
      // Anonymous protocol customers can cancel only from their original connection.
    } else if (auth.operatorKey !== undefined) {
      if (!auth.loopback || !this.verifyOperatorCredential(auth.operatorKey)) throw new RpcError("unauthorized", "cancellation requires the local operator credential on the Order's Host");
      actor = { kind: "operator", principalId: this.store.putCallerPrincipal({ kind: "operator", credentialDigest: this.operatorKeyDigest, principalId: ulid() }) };
    } else if (auth.connectorKey !== undefined) {
      const principal = this.resolveCallerPrincipal(undefined, undefined, { kind: "connector", credential: auth.connectorKey });
      if (!principal || this.store.getKv<string>(`connector-owner:${t.order.orderId}`) !== principal.principalId) {
        throw new RpcError("not_order_owner", "the installed connector does not own this Order");
      }
      actor = { kind: "connector", principalId: principal.principalId };
    } else if (this.ownsCancellation(t.order, auth.ownerKey)) {
      actor = { kind: "human", principalId: this.store.putCallerPrincipal({ kind: "human", credentialDigest: ownershipDigest(auth.ownerKey!), principalId: ulid() }) };
    } else {
      throw new RpcError("not_order_owner", "only the requester or a local operator can cancel this Order");
    }
    // Capture the same local connection so a reconnect's initial idle status cannot confirm recovery.
    const observed = new Map<string, Peer>();
    const waiting = [...t.targets.keys()].flatMap((id): CancelWaiting[] => {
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
    this.emitEvent(t.order, { type: "order.cancelled", by: actor?.kind === "operator" ? "operator" : t.order.from.address }, { actor });
    this.close(t, "cancelled");
    const cascade = this.cascadeCancel(t.order.threadId, t.order.orderId, actor);
    const recovered = observed.size ? await this.observeCancelRecovery(observed) : [];
    return {
      ...(waiting.length ? { waiting } : {}),
      ...(recovered.length ? { recovered } : {}),
      ...(cascade.cascaded.length ? { cascaded: cascade.cascaded } : {}),
      ...(cascade.notInThisDaemon.length ? { notInThisDaemon: cascade.notInThisDaemon } : {}),
      ...(cascade.partial ? { partial: true } : {}),
    };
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
      const children = this.store.listThreadsByParent(item.threadId, 10_000);
      if (children.length >= 10_000) partial = true;
      for (const child of children) {
        if (child.parentOrderId !== item.orderId) continue;
        const open = [...this.tracking.values()].find((candidate) => candidate.status === "open" && candidate.order.threadId === child.threadId);
        if (open && open.status === "open") {
          if (open.order.from.host === this.host) {
            this.emitEvent(open.order, { type: "order.cancelled", by: open.order.from.address, reason: "parent_cancelled" }, { actor });
            this.close(open, "cancelled");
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
  async drain(timeoutMs = 30_000): Promise<{ waitedMs: number; openThreads: number; retryable: string[] }> {
    this.draining = true;
    const start = Date.now();
    const open = () => [...this.tracking.values()].filter((t) => t.status === "open");
    while (Date.now() - start < timeoutMs && open().length) await new Promise((r) => setTimeout(r, 200));
    const still = open();
    return { waitedMs: Date.now() - start, openThreads: still.length, retryable: [...new Set(still.map((t) => t.order.threadId))] };
  }

  /** Tracks only the local legacy pass, not re-delivery readiness or projection catch-up. */
  get orderRecovery(): "recovering" | "complete" {
    return this.recoveringOrders ? "recovering" : "complete";
  }

  finishOrderRecovery(): void {
    this.recoveringOrders = false;
  }

  get isDraining(): boolean {
    return this.draining;
  }

  /** Record an operator override on an open Order, clearly distinguished from an authenticated Barista reply. */
  replyAs(threadId: string, p: { orderId: string; agent: string; text: string; final?: boolean; attachments?: Attachment[] }): {} {
    const meta = this.metas.get(threadId) ?? this.store.getThread(threadId);
    if (!meta) throw new RpcError("not_found", `unknown thread ${threadId}`);
    const orderId = p.orderId;
    const t = this.tracking.get(orderId);
    if (!t || meta.orderId !== orderId || t.status !== "open" || t.order.threadId !== threadId || t.order.from.host !== this.host) {
      throw new RpcError("not_open", `order ${orderId} is not open on this daemon`);
    }
    const ids = this.registry.resolve(this.normalizeAddress(p.agent)).filter((id) => t.targets.has(id));
    if (ids.length !== 1) throw new RpcError("bad_request", `${p.agent} must identify one target of this Order`);
    const targetId = ids[0]!;
    if (t.targets.get(targetId) === "done") throw new RpcError("target_already_final", "the target already has a terminal result");
    if (p.final === false && t.targets.get(targetId) === "failed") throw new RpcError("target_already_final", "a failed target cannot receive an interim update");
    const attachments = p.attachments?.length ? this.commitAttachments(p.attachments, threadId) : undefined;
    const actor = { kind: "operator" as const, principalId: this.store.putCallerPrincipal({ kind: "operator", credentialDigest: this.operatorKeyDigest, principalId: ulid() }) };
    this.emitEvent(t.order, {
      type: "order.overridden",
      targetAgentId: targetId,
      text: p.text,
      final: p.final ?? true,
      ...(attachments?.length ? { attachments } : {}),
    }, { actor });
    return {};
  }

  // -------------------------------------------------------------------------
  // Events: record locally, update metadata, fan out.
  // -------------------------------------------------------------------------

  private localEnvelope<E extends ThreadEventBody>(order: Order, event: E, actor?: ThreadEnvelope["actor"], eventId?: string): ThreadEnvelope & { event: E } {
    return {
      eventId: eventId ?? ulid(), threadId: order.threadId, orderId: order.orderId, host: this.host, at: Date.now(), event,
      ...(this.tlsContext?.network ? { eventHostId: this.hostId } : {}),
      ...(actor ? { actor } : {}),
    };
  }

  private emitEvent<E extends ThreadEventBody>(order: Order, event: E, opts: { skipTrack?: boolean; actor?: ThreadEnvelope["actor"]; eventId?: string } = {}): ThreadEnvelope & { event: E } {
    const env = this.localEnvelope(order, event, opts.actor, opts.eventId);
    this.recordEvent(env, opts);
    return env;
  }

  /** Entry point for every event, local or relayed. Idempotent on eventId. */
  private seen = new Set<string>();
  /** Cheap counters for /api/health (dogfooding probes, #31/#34): since this Daemon started. */
  /** When this daemon process started (ms); the *SinceStart metrics count from here. */
  readonly startedAt = Date.now();
  /** Historical finalReplyAt metadata rows repaired during this daemon's startup recovery. */
  finalReplyAtBackfilled = 0;
  finalReportBackfilled = 0;
  /** #154: open Threads replicated from another Host that this Daemon cannot resume (owned remotely). */
  recoverySkippedMirrors = 0;
  /** #154: `recover()`'s return value, kept so /api/health can show it without re-running recovery. */
  recoveredOpenOrders = 0;
  private stats = { events: 0, appendBytes: 0, metaWrites: 0, metaBytes: 0, snapshotMs: 0, searchMs: 0 };
  private loopLagMs = 0;
  /** Cost of the last routing-hint recompute, for /api/health (#68). */
  private hintMs = 0;
  private hintRows = 0;
  /** Live SSE/WebSocket clients, maintained by the server (#70). */
  readonly streamCounts = { sse: 0, ws: 0 };
  private lagTimer?: ReturnType<typeof setInterval>;
  private leafTimer?: ReturnType<typeof setInterval>;
  private enrolTimer?: ReturnType<typeof setTimeout>;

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
    let delay = this.timing.enrolRetryBaseMs;
    const attempt = () => {
      if (this.stopped || !this.tlsContext?.enrol || this.tlsContext.network) return;
      void this.tlsContext
        .enrol()
        .then(() => {
          this.tlsWaiting = undefined;
          this.waitingLogged = false;
          this.log(`tls: joined the network (ca ${this.tlsContext?.caFingerprint})`);
          // Our own address now names the TLS endpoint; tell the UIs (and, via the uplink, the Root).
          this.emitDaemons();
        })
        .catch((err) => {
          const reason = (err as Error).message;
          if (reason !== this.tlsWaiting) this.log(`tls: waiting to join the network: ${reason}`);
          this.tlsWaiting = reason;
          if (this.stopped) return;
          this.enrolTimer = setTimeout(attempt, delay);
          this.enrolTimer.unref?.();
          delay = Math.min(this.timing.enrolRetryMaxMs, delay * 2);
        });
    };
    attempt();
  }

  /** Append to the Thread's JSONL, keeping the byte counters for /api/health. */
  private appendEvent(file: string, env: ThreadEnvelope): number {
    const written = this.store.appendEvent(file, env);
    this.stats.appendBytes += written;
    this.stats.events++;
    return written;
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

  /** Snapshot of the counters exposed at GET /api/health. */
  metrics(): {
    threads: number;
    events: number;
    appendBytes: number;
    metaWrites: number;
    metaBytes: number;
    snapshotMs: number;
    searchMs: number;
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
    const threads = this.store.countThreads();
    const indexed = this.store.countIndexed();
    return {
      // Scoped names (#86): *SinceStart reset when the daemon restarts (see startedAt in /api/health),
      // *Total are what the database holds, last* time the most recent operation. The unscoped
      // names below are the same values, kept for one release for existing readers.
      eventsSinceStart: this.stats.events,
      appendBytesSinceStart: this.stats.appendBytes,
      metaWritesSinceStart: this.stats.metaWrites,
      metaBytesSinceStart: this.stats.metaBytes,
      threadsTotal: threads,
      indexedEventsTotal: indexed,
      lastSnapshotMs: this.stats.snapshotMs,
      lastSearchMs: this.stats.searchMs,
      threads,
      ...this.stats,
      eventLoopLagMs: this.loopLagMs,
      cachedThreads: this.metas.size,
      cachedOrders: this.knownOrders.size,
      indexedEvents: indexed,
      hintMs: Math.round(this.hintMs * 100) / 100,
      hintRows: this.hintRows,
      threadListeners: this.listenerCount("thread"),
      subscribedThreads: this.subscribers.size,
      sseClients: this.streamCounts.sse,
      wsClients: this.streamCounts.ws,
    };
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
   * Keep the in-memory caches bounded on a long-running Daemon (#31). Closed Threads are
   * re-read from SQLite on demand, so evicting them costs one row read, not correctness.
   */
  private evictCaches(): void {
    const metaMax = META_CACHE_MAX();
    if (metaMax > 0 && this.metas.size > metaMax) {
      const keep = metaMax / 2;
      const victims = [...this.metas.values()]
        .filter((m) => m.status === "done" || m.status === "failed" || m.status === "cancelled")
        .sort((a, b) => (a.lastActivityAt ?? 0) - (b.lastActivityAt ?? 0))
        .slice(0, Math.max(0, this.metas.size - keep));
      for (const m of victims) {
        if (this.metaFlush.has(m.threadId)) continue;
        this.metas.delete(m.threadId);
      }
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
    const parentMeta = this.metas.get(proof.parentThreadId) ?? this.store.getThread(proof.parentThreadId);
    const parent = parentMeta && this.store.findLastEvent(parentMeta.file, (entry) => entry.orderId === proof.parentOrderId &&
      (entry.event.type === "order.created" || entry.event.type === "order.replaced"));
    if (!parent || (parent.event.type !== "order.created" && parent.event.type !== "order.replaced")) {
      return { kind: "order", id: proof.parentOrderId };
    }
    if (parent.eventHostId !== env.eventHostId || parent.host !== env.host || parent.actor?.kind !== "human" ||
        parent.actor.principalId !== env.actor.principalId || parent.event.order.from.id !== answer.from.id) {
      throw new RpcError("bad_identity", "clarification answer must come from the original human owner Host");
    }
    const questionMeta = this.metas.get(env.threadId) ?? this.store.getThread(env.threadId);
    const question = questionMeta && this.store.findLastEvent(questionMeta.file, ({ event, orderId }) =>
      orderId === proof.clarificationOrderId && event.type === "order.created" && event.order.needsHuman === true);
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

  private missingOwnerEvidence(env: ThreadEnvelope): MissingEventAuthority | undefined {
    const { event } = env;
    const meta = this.metas.get(env.threadId) ?? this.store.getThread(env.threadId);
    const canonicalCreation = (orderId: string) => meta && this.store.findLastEvent(meta.file, (entry) =>
      entry.threadId === env.threadId && entry.orderId === orderId &&
      (entry.event.type === "order.created" || entry.event.type === "order.replaced"));
    if (event.type === "order.created" || event.type === "order.replaced") {
      if (event.order.orderId !== env.orderId || event.order.threadId !== env.threadId || event.order.from.host !== env.host) {
        throw new RpcError("bad_identity", "Order creation does not match its owning Host and Thread");
      }
      const previous = canonicalCreation(env.orderId);
      if (previous && canonicalJson(previous) !== canonicalJson(env)) {
        throw new RpcError("bad_identity", "Order creation conflicts with the journal");
      }
      if (event.type === "order.created") {
        if (env.eventHostId && event.order.clarificationRecipient) return this.missingClarificationEvidence(env, event.order);
        if (meta && meta.from.host !== env.host) throw new RpcError("bad_identity", "only the Thread owner Host may start another Order");
        return;
      }
      if (event.previousOrderId === env.orderId || event.decision.variants ||
          event.assignments.some((assignment) => "body" in assignment || !OrderAssignmentReference.safeParse(assignment).success)) {
        throw new RpcError("bad_assignment", "replacement must commit public assignment references for a new Order");
      }
    }
    if (event.type === "order.closed" && !["done", "failed", "cancelled"].includes(event.status)) {
      throw new RpcError("bad_request", "Order closure must use a terminal status");
    }
    if (event.type === "order.routed" && event.decision.variants) {
      throw new RpcError("bad_assignment", "shared route cannot contain private routing variants");
    }
    const ownerSkip = event.type === "order.declined" && event.skipped;
    if (!ownerSkip && event.type !== "order.routed" && event.type !== "order.cancelled" && event.type !== "order.closed" &&
        event.type !== "order.failed" && event.type !== "order.assigned" && event.type !== "order.replaced" &&
        event.type !== "order.overridden" && event.type !== "order.final-accepted") return;
    const orderId = event.type === "order.replaced" ? event.previousOrderId : env.orderId;
    const creation = canonicalCreation(orderId);
    if (!creation) return { kind: "order", id: orderId };
    if (!creation.eventHostId || env.eventHostId !== creation.eventHostId || env.host !== creation.host) {
      // Older Host Auth peers use order.failed for a recipient-side dispatch
      // failure. Accept it only for an exact, public assignment to that Host.
      if (creation.eventHostId && meta && event.type === "order.failed" && event.agentId && env.eventHostId) {
        const refs = this.store.readOrderEvents(meta.file, orderId).flatMap(({ event: entry, eventHostId, host }) => {
          if (eventHostId !== creation.eventHostId || host !== creation.host) return [];
          return entry.type === "order.assigned" ? [entry.assignment] : entry.type === "order.replaced" ? entry.assignments : [];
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
    if (event.type === "order.assigned" && ("body" in event.assignment || !OrderAssignmentReference.safeParse(event.assignment).success)) {
      throw new RpcError("bad_assignment", "the shared assignment event requires a public reference");
    }
    if (event.type === "order.overridden" && env.actor?.kind !== "operator") {
      throw new RpcError("bad_identity", "operator override requires an operator actor");
    }
  }

  private missingAssignmentEvidence(env: ThreadEnvelope): MissingEventAuthority | undefined {
    const missingOwner = this.missingOwnerEvidence(env);
    if (missingOwner) return missingOwner;
    const event = env.event;
    if (event.type === "order.final-accepted") {
      const meta = this.metas.get(env.threadId) ?? this.store.getThread(env.threadId);
      const source = meta && this.store.findLastEvent(meta.file, ({ eventId }) => eventId === event.replyEventId);
      if (!source) return { kind: "reply", id: event.replyEventId };
      const reply = source.event;
      if (source.orderId !== env.orderId || source.threadId !== env.threadId || reply.type !== "order.replied" ||
          !reply.final || !reply.awaitingOwner || reply.auditOnly || reply.agentId !== event.agentId ||
          reply.assignmentId !== event.assignmentId || reply.text !== event.text ||
          canonicalJson(reply.attachments) !== canonicalJson(event.attachments)) {
        throw new RpcError("bad_assignment", "owner decision does not match its source reply");
      }
      return this.missingAssignmentEvidence(source);
    }
    if (event.type === "order.declined" && event.skipped) return;
    if (event.type === "subthread.closed") {
      // System event, written only by the Daemon that owns the parent Thread (#194). It is never
      // accepted from a peer: otherwise a linked Host could append arbitrary "finished" text to a
      // Thread it does not own.
      throw new RpcError("bad_identity", "subthread.closed is written by the parent Thread's own Host");
    }
    if (event.type === "order.reported" && event.source === "operator") {
      // A human owner or the local operator wrote this on the Order-owning Host (#197). It is not an
      // Agent reply, so it carries no assignment; the host-ownership check above already ran.
      if (env.actor?.kind !== "operator" && env.actor?.kind !== "human") {
        throw new RpcError("bad_identity", "an operator report requires an operator or human actor");
      }
      return;
    }
    if (event.type !== "order.acked" && event.type !== "order.heartbeat" && event.type !== "order.replied" &&
        event.type !== "order.declined" && event.type !== "order.reported" && event.type !== "order.delivered" &&
        event.type !== "order.dispatch-failed") return;
    if (!event.agentId) throw new RpcError("bad_identity", "Agent event requires a nonempty Agent ID");
    const meta = this.metas.get(env.threadId) ?? this.store.getThread(env.threadId);
    let assignmentId = event.assignmentId;
    if (!assignmentId) {
      // An earlier build published reports without an assignment ID. Recover their authority
      // from the original delivery instead of relying on whether the Agent is still registered.
      const delivery = event.type === "order.reported" && meta && env.eventHostId &&
        this.store.findLastEvent(meta.file, (entry) => entry.orderId === env.orderId &&
          entry.threadId === env.threadId && entry.host === env.host && entry.eventHostId === env.eventHostId &&
          entry.event.type === "order.delivered" && entry.event.agentId === event.agentId && !!entry.event.assignmentId);
      if (!delivery || delivery.event.type !== "order.delivered" || !delivery.event.assignmentId) {
        throw new RpcError("bad_identity", "Agent event requires a recorded assignment from its Host");
      }
      assignmentId = delivery.event.assignmentId;
    }
    if (!meta) return { kind: "order", id: env.orderId };
    const assignment = this.store.getOrderAssignment(meta.file, env.orderId, assignmentId);
    if (!assignment) return { kind: "assignment", id: assignmentId };
    if (assignment.threadId !== env.threadId || assignment.assignment.targetAgentId !== event.agentId ||
        assignment.assignment.targetHostId !== env.eventHostId) {
      throw new RpcError("bad_assignment", "event does not match its assigned Agent and Host");
    }
    if (event.type === "order.delivered" || event.type === "order.dispatch-failed") return;
    if (env.actor?.kind !== "agent" || env.actor.principalId !== event.agentId) {
      throw new RpcError("bad_assignment", "event actor does not match the assigned Agent");
    }
    const delivered = this.store.findLastEvent(meta.file, (entry) =>
      entry.orderId === env.orderId && entry.threadId === env.threadId && entry.host === env.host &&
      entry.eventHostId === env.eventHostId && entry.event.type === "order.delivered" &&
      entry.event.assignmentId === assignmentId && entry.event.agentId === event.agentId);
    if (!delivered) return { kind: "delivery", id: assignmentId };
  }

  private replayAssignmentEvents(threadId: string, opts: { skipTrack?: boolean; from?: Peer } = {}): void {
    let progress: boolean;
    do {
      progress = false;
      const pending = this.store.listPendingEvents(threadId).sort((a, b) => a.at - b.at ||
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
          this.store.removePendingEvent(env.eventId);
          continue;
        }
        const meta = this.metas.get(threadId) ?? this.store.getThread(threadId);
        if (!meta || !this.store.findLastEvent(meta.file, ({ eventId }) => eventId === env.eventId)) {
          // The sender was authenticated when the envelope entered the pending journal.
          this.recordEvent(env, { skipTrack: opts.skipTrack && !this.tracking.has(env.orderId), replaying: true });
        }
        this.store.removePendingEvent(env.eventId);
        progress = true;
      }
    } while (progress);
  }

  recordEvent(env: ThreadEnvelope, opts: RecordEventOptions = {}): void {
    const result = this.writeRecordedEvent(env, opts);
    if ("env" in result) this.consumeRecordedEvent(result, opts);
  }

  private writeRecordedEvent(env: ThreadEnvelope, opts: RecordEventOptions, witness?: AssignmentAppendWitness): WrittenEvent | { kind: "skipped" | "staged" } {
    if (opts.from?.hostIdentity && !ThreadEnvelope.safeParse(env).success) {
      throw new RpcError("bad_request", "invalid authenticated thread event");
    }
    if (opts.from?.hostIdentity && (this.isRoot || opts.from.meta.kind === "peer")) {
      if (env.eventHostId !== opts.from.hostIdentity.hostId || env.host !== opts.from.meta.host) {
        throw new RpcError("bad_identity", "event source differs from the authenticated Host");
      }
    }
    if (this.stopped || this.seen.has(env.eventId)) return { kind: "skipped" };
    // v4-20: any event a Host emitted is news from it — but a replayed old event is not fresh news,
    // so the time is the earlier of now and the event's own time (throttled, never moves back).
    this.noteHostSeen(env.host, false, Math.min(Date.now(), env.at));
    let event = env.event;
    if (event.type === "order.replied" && event.final && event.assignmentId && env.eventHostId && env.actor?.kind === "agent" && !event.awaitingOwner) {
      event = { ...event, awaitingOwner: true };
      env = { ...env, event };
    }
    if (opts.from?.hostIdentity) {
      const missing = this.missingAssignmentEvidence(env);
      if (missing) {
        if (event.type === "order.heartbeat") return { kind: "skipped" };
        this.store.stagePendingEvent(env, missing);
        return { kind: "staged" };
      }
    }
    if (event.type === "order.replied" && event.final && this.hasFinalOverride(env.threadId, env.orderId, event.agentId)) {
      env = { ...env, event: { ...event, auditOnly: true } };
    }
    const closed = this.closingEvent(env.threadId, env.orderId);
    const authenticatedReplay = !!opts.from?.hostIdentity || opts.replaying === true;
    if (closed && !allowsEventAfterClose(env, closed, authenticatedReplay)) return { kind: "skipped" };
    const tracking = this.tracking.get(env.orderId);
    const targetAlreadyFailed = !opts.skipTrack && tracking?.status === "open" && "agentId" in event &&
      typeof event.agentId === "string" && tracking.targets.get(event.agentId) === "failed";
    const disposition = prepareEventDisposition(event, targetAlreadyFailed);
    if (disposition === "skip") return { kind: "skipped" };
    let kind: WrittenEvent["kind"] = disposition === "live-only" ? "live-only" : "unlogged";
    const rememberAfterAppend = event.type === "order.created" || event.type === "order.assigned" || event.type === "order.replaced";
    if (!rememberAfterAppend) this.rememberEvent(env.eventId);

    let replacementAppend: { offset: number; bytes: number } | undefined;
    if (event.type === "order.replaced") {
      if (event.order.threadId !== env.threadId || event.order.orderId !== env.orderId || event.previousOrderId === env.orderId) {
        throw new RpcError("bad_request", "replacement must name the previous and new Orders on one Thread");
      }
      const prior = this.metas.get(env.threadId) ?? this.store.getThread(env.threadId);
      const file = prior?.file ?? this.store.threadFile(env.threadId, event.order.createdAt);
      const offset = this.store.journalSize(file);
      const bytes = this.appendEvent(file, env);
      replacementAppend = { offset, bytes };
      const previous = this.tracking.get(event.previousOrderId);
      if (previous) this.finishTracking(previous, "cancelled");
    }
    let meta = this.updateMeta(env);
    let projectionPersisted = false;
    // Keep `cafe search` current without rescanning JSONL (#34); the index is best-effort.
    try {
      this.store.indexEvent(env, (id) => this.registry.get(id)?.address ?? id);
    } catch (err) {
      this.log(`search index: ${(err as Error).message}`);
    }
    // Attachments live on their origin Host. Elsewhere they are metadata only,
    // but the row is needed so the local Web/CLI can proxy the download.
    const carried = env.event.type === "order.created" || env.event.type === "order.replaced"
      ? env.event.order.attachments : orderReplyView(env.event)?.attachments;
    for (const a of carried ?? []) {
      if (!a.host || a.host === this.host || this.store.getArtifact(a.id)) continue;
      this.store.putArtifact({ id: a.id, threadId: env.threadId, host: a.host, name: a.name, mime: a.mime, size: a.size, sha256: a.sha256, createdAt: env.at });
    }
    // The Customer's own daemon pulls reply/order blobs in the background, so a
    // download still works after the origin Host goes offline again.
    if (meta?.from.host === this.host) for (const a of carried ?? []) this.enqueuePull(a, env.threadId);
    if (meta) {
      // Heartbeats renew leases and remain visible live. Recovery only needs durable acks.
      if (disposition === "persist") {
        const bytesBefore = replacementAppend?.offset ?? this.store.journalSize(meta.file);
        let bytesWritten: number;
        try {
          bytesWritten = replacementAppend?.bytes ?? this.appendEvent(meta.file, env);
          if (witness) witness.state = "appended";
        } catch (error) {
          if (witness) witness.state = this.store.confirmAssignmentAppend(meta.file, bytesBefore, env);
          throw error;
        }
        kind = "appended";
        if (rememberAfterAppend) this.rememberEvent(env.eventId);
        try {
          const projected = projectFollowupEvent(this.store, meta, env, bytesBefore, bytesWritten, (agentId) => this.registry.get(agentId)?.address);
          if (projected) {
            meta = projected;
            this.metas.set(meta.threadId, meta);
            this.stats.metaBytes += Buffer.byteLength(JSON.stringify(meta));
            this.stats.metaWrites++;
            projectionPersisted = true;
          }
        } catch (err) {
          this.log(`follow-up projection update failed: ${(err as Error).message}`);
        }
      }
      // Thread creation and closure are durable immediately; activity updates can wait.
      if (env.event.type === "order.created" || env.event.type === "order.closed" || env.event.type === "order.replaced") {
        const pending = this.metaFlush.get(meta.threadId);
        if (pending) clearTimeout(pending);
        this.metaFlush.delete(meta.threadId);
        if (!projectionPersisted) this.writeMeta(meta);
      } else {
        this.scheduleMeta(meta);
      }
    }
    return { kind, env, meta, tracking };
  }

  private consumeRecordedEvent({ env, meta, tracking }: WrittenEvent, opts: RecordEventOptions): void {
    this.publishRecordedEvent(env, meta, opts);
    const event = env.event;
    if (tracking && event.type === "order.replied") this.acceptAgentFinal(tracking, env);
    if (!opts.replaying && (event.type === "order.created" || event.type === "order.replaced" || event.type === "order.assigned" || event.type === "order.delivered" || event.type === "order.replied")) {
      const assignmentId = event.type === "order.assigned" ? event.assignment.assignmentId
        : event.type === "order.delivered" ? event.assignmentId : undefined;
      const threads = new Set([env.threadId, ...this.store.pendingDependentThreads(env.eventId, env.orderId, assignmentId)]);
      for (const threadId of threads) this.replayAssignmentEvents(threadId, opts);
    }
  }

  /** Publish after journal/projection handling (or immediately for a live-only heartbeat). */
  private publishRecordedEvent(env: ThreadEnvelope, meta: ThreadMeta | undefined, opts: { skipTrack?: boolean; from?: Peer }): void {
    // Fan out first: tracking may synchronously emit follow-up events (e.g. order.closed).
    const parent = meta && this.linkedParent(meta);
    const subscribers = new Set(this.subscribers.get(env.threadId));
    if (parent?.from.host === this.host) {
      for (const s of this.subscribers.get(parent.threadId) ?? []) subscribers.add(s);
    }
    for (const s of subscribers) if (s !== opts.from) s.notify(Methods.threadEvent, env);
    // #244: a live push carries the same derived clarification state as a list view, or the card
    // would flicker back to "in progress" until the next snapshot.
    for (const ui of this.uis) ui.notify(Methods.threadEvent, { env, ...(meta ? { meta: this.withClarificationState(meta) } : {}) });
    if (this.isRoot) this.fanOutToChildren(env, opts.from, parent?.from.host);
    else if (this.rootOnline && opts.from !== this.uplink && (!this.uplink!.hostIdentity || env.eventHostId === this.hostId)) this.uplink!.notify(Methods.threadEvent, env);
    for (const l of this.threadLinks.get(env.threadId) ?? []) {
      if (l === opts.from || l.isClosed || (l.hostIdentity && env.eventHostId !== this.hostId)) continue;
      this.touchLink(l);
      l.notify(Methods.threadEvent, env);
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
    if (!opts.skipTrack) this.track(env);
  }

  private acceptAgentFinal(t: Tracking, env: ThreadEnvelope): void {
    const reply = env.event;
    if (reply.type !== "order.replied" || !reply.final || !reply.awaitingOwner || reply.auditOnly || !reply.assignmentId ||
        t.status !== "open" || t.order.from.host !== this.host) return;
    const state = t.targets.get(reply.agentId);
    if (!state || state === "done" || this.missingAssignmentEvidence(env)) return;
    this.emitEvent(t.order, {
      type: "order.final-accepted", agentId: reply.agentId, assignmentId: reply.assignmentId,
      replyEventId: env.eventId, text: reply.text, ...(reply.attachments?.length ? { attachments: reply.attachments } : {}),
    });
  }

  /** `noTopic`: count the outcome but do not tie it to the Order's keywords (operational declines). */
  private recordOutcome(env: ThreadEnvelope, agentId: string, kind: "answered" | "declined" | "failed", noTopic?: boolean): void {
    const rec = this.registry.get(agentId) ?? this.local.get(agentId);
    const order = this.knownOrders.get(env.orderId);
    this.store.recordAgentEvent(agentId, kind, env.at, env.threadId, {
      identity: rec ? identityOf(rec) : undefined,
      ...(env.event.type === "order.final-accepted" ? { resultId: env.event.replyEventId } : {}),
      tokens: order && !noTopic ? orderKeywords(order.body) : undefined,
    });
    this.hintsDirty = true;
  }

  // -------------------------------------------------------------------------
  // Routing hints (docs/specs/v2-1-routing-hints.md)
  // -------------------------------------------------------------------------

  /** Hints from this Daemon's own outcomes, recomputed lazily. */
  private ownHints(): Record<string, RoutingHint> {
    const now = Date.now();
    if (!this.hintsDirty && now - this.localHintsAt < HINTS_MAX_AGE_MS) return this.localHints;
    // Grouped in SQL (#68): pulling every row of the last week into JS blocked the event loop for a
    // quarter second on a busy Root, every 30 seconds, whether or not anything had changed.
    const started = performance.now();
    const rows = this.store.outcomeSummary(now - HINT_WINDOW_MS);
    this.localHints = hintsFromSummary(rows, now);
    this.hintMs = performance.now() - started;
    this.hintRows = rows.length;
    this.localHintsAt = now;
    this.hintsDirty = false;
    return this.localHints;
  }

  /** Hints by identity: the Root's network-wide view while it is online, else our own. */
  routingHints(): Record<string, RoutingHint> {
    if (!this.isRoot && this.rootOnline && this.rootHints) return this.rootHints;
    return this.ownHints();
  }

  /** Recent routing mix, fan-out and response timings from Thread metadata (no JSONL scan). */
  routingStats(limit = 200) {
    const n = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 1000) : 200;
    return computeRoutingStats(this.store.listThreads(n));
  }

  private hintsFor(candidates: AgentRecord[]): Map<string, RoutingHint> | undefined {
    if (!this.config.router.learn) return undefined;
    const all = this.routingHints();
    const out = new Map<string, RoutingHint>();
    for (const c of candidates) {
      const h = all[identityOf(c)];
      if (h) out.set(c.agentId, h);
    }
    return out.size ? out : undefined;
  }

  /** Root: push hints to child Daemons when they changed. */
  private pushHints(force?: Peer): void {
    if (!this.isRoot) return;
    if (this.stopped) return; // #227: a tick that races stop() must not touch the closed store
    const hints = this.ownHints();
    const json = JSON.stringify(hints);
    if (force) return force.notify(Methods.hintsUpdate, { hints });
    if (json === this.pushedHints) return;
    this.pushedHints = json;
    for (const child of this.children.values()) child.notify(Methods.hintsUpdate, { hints });
  }

  private clearActiveOrder(agentId: string, threadId: string, orderId: string): void {
    const rec = this.local.get(agentId);
    if (!rec) return;
    // #130: drop exactly this Order and fall back to another still-active one, so cancelling the
    // "current" Order never leaves the Agent busy with no pointer.
    const active = rec.activeOrders ?? (rec.activeThreadId ? [{ threadId: rec.activeThreadId, orderId: rec.activeOrderId ?? "" }] : []);
    const remaining = active.filter((a) => a.orderId !== orderId);
    if (remaining.length === active.length && !(rec.activeOrderId === orderId)) return;
    const next = { ...rec, ...(remaining.length ? { activeOrders: remaining, activeThreadId: remaining.at(-1)!.threadId, activeOrderId: remaining.at(-1)!.orderId } : {}) };
    if (!remaining.length) {
      delete next.activeOrders;
      delete next.activeThreadId;
      delete next.activeOrderId;
    }
    this.local.set(agentId, next);
    this.publishAgents([next]);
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
    const meta = this.metas.get(threadId) ?? this.store.getThread(threadId);
    return !!meta && !!this.store.findLastEvent(meta.file, ({ orderId: sourceOrderId, event }) =>
      sourceOrderId === orderId && event.type === "order.overridden" && event.final && event.targetAgentId === agentId);
  }

  private findDelivery(order: Order, agentId: string, host: string, protectedIdentity = false) {
    const meta = this.metas.get(order.threadId) ?? this.store.getThread(order.threadId);
    const found = meta && this.store.findLastEvent(meta.file, (env) =>
      env.orderId === order.orderId && env.host === host && env.event.type === "order.delivered" && env.event.agentId === agentId &&
      (!protectedIdentity || env.event.protectedIdentity === true));
    if (found?.event.type === "order.delivered") return found.event;
  }

  private wasDelivered(order: Order, agentId: string, host: string, protectedIdentity = false): boolean {
    return !!this.findDelivery(order, agentId, host, protectedIdentity);
  }

  private ownsCancellation(order: Order, ownerKey?: string): boolean {
    const parsed = OwnershipKey.safeParse(ownerKey);
    if (!parsed.success) return false;
    const digest = this.store.getKv<string>(`cancel-owner:${order.orderId}`) ?? this.store.getKv<string>(`human-owner:${order.orderId}`);
    return digest === ownershipDigest(parsed.data);
  }

  private ownsHumanOrder(order: Order, ownerKey?: string): boolean {
    if (!order.from.id.startsWith("cli:") || order.origin === "agent") return false;
    const digest = this.store.getKv<string>(`human-owner:${order.orderId}`);
    const parsed = OwnershipKey.safeParse(ownerKey);
    return !!digest && parsed.success && ownershipDigest(parsed.data) === digest;
  }

  private parentLinks = new Map<string, Order>();

  private linkedParent(meta: ThreadMeta): Order | undefined {
    if (!meta.parentOrderId || !meta.parentThreadId) return undefined;
    const cached = this.parentLinks.get(meta.threadId);
    if (cached) return cached;
    const parent = this.findParentOrder(meta.parentOrderId, meta.parentThreadId);
    const humanOwnerLink = meta.parentOwnerVerified === true && meta.origin === "human" && meta.from.id.startsWith("cli:") && parent?.from.id.startsWith("cli:");
    if (parent?.threadId !== meta.parentThreadId || (!humanOwnerLink && !this.wasDelivered(parent, meta.from.id, meta.from.host))) return undefined;
    if (this.parentLinks.size >= 2048) this.parentLinks.delete(this.parentLinks.keys().next().value!);
    this.parentLinks.set(meta.threadId, parent);
    return parent;
  }

  /** Root: forward an event to every Host taking part in the Thread, except where it came from. */
  private fanOutToChildren(env: ThreadEnvelope, from?: Peer, parentHost?: string): void {
    const meta = this.metas.get(env.threadId);
    const hosts = new Set<string>();
    if (parentHost) hosts.add(parentHost);
    if (meta) {
      hosts.add(meta.from.host);
      for (const id of meta.targets) {
        const r = this.registry.get(id);
        if (r) hosts.add(r.host);
      }
    }
    hosts.delete(this.host);
    for (const h of hosts) {
      const child = this.children.get(h);
      if (child && child !== from) child.notify(Methods.threadEvent, env);
    }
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
    const meta = this.metas.get(creation.threadId) ?? this.store.getThread(creation.threadId);
    if (this.closingEvent(creation.threadId, creation.orderId)) {
      throw new RpcError("stale_order", "the relayed Order has already closed");
    }
    const priorCreation = meta && this.store.findLastEvent(meta.file, (env) =>
      env.orderId === creation.orderId && (env.event.type === "order.created" || env.event.type === "order.replaced"));
    if (priorCreation && priorCreation.eventId !== creation.eventId) {
      throw new RpcError("bad_assignment", "relay creation does not match the recorded Order");
    }
    const pending = new Map<string, ThreadEnvelope>();
    for (const event of [...(proof.predecessors ?? []), creation, assignmentEvent]) {
      const existing = meta && this.store.findLastEvent(meta.file, ({ eventId }) => eventId === event.eventId);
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
      const current = this.metas.get(event.threadId) ?? this.store.getThread(event.threadId);
      if (!current || !this.store.findLastEvent(current.file, ({ eventId }) => eventId === event.eventId)) {
        throw new RpcError("assignment_pending", "the owner creation and assignment must be journaled before relay");
      }
    }
    if (this.closingEvent(creation.threadId, creation.orderId)) {
      throw new RpcError("stale_order", "the relayed Order closed while its proof was being recorded");
    }
  }

  private updateMeta(env: ThreadEnvelope): ThreadMeta | undefined {
    const ev = env.event;
    let meta = this.metas.get(env.threadId) ?? this.store.getThread(env.threadId);
    if (!meta) {
      if (ev.type !== "order.created" && ev.type !== "order.replaced") return undefined;
      meta = {
        threadId: env.threadId,
        orderId: env.orderId,
        kind: ev.order.kind,
        ...(ev.order.channel ? { channel: ev.order.channel } : {}),
        ...(ev.order.parentThreadId ? { parentThreadId: ev.order.parentThreadId } : {}),
        ...(ev.order.parentOrderId ? { parentOrderId: ev.order.parentOrderId } : {}),
        ...(ev.order.parentOwnerVerified ? { parentOwnerVerified: true as const } : {}),
        ...(ev.order.needsHuman ? { clarification: { orderId: ev.order.orderId, question: ev.order.body } } : {}),
        from: ev.order.from,
        orderHost: ev.order.from.host,
        ...(ev.order.origin ? { origin: ev.order.origin } : {}),
        ...(ev.order.via ? { via: ev.order.via } : {}),
        ...(ev.order.provenanceVerified !== undefined ? { provenanceVerified: ev.order.provenanceVerified } : {}),
        targets: [],
        status: "routing",
        summary: summarize(ev.order.body),
        summaryTurn: ev.order.turn,
        createdAt: ev.order.createdAt,
        file: this.store.threadFile(env.threadId, ev.order.createdAt),
        turns: 0,
        replies: [],
        declines: [],
      };
    }
    this.metas.set(env.threadId, meta);
    meta.lastActivityAt = env.at;
    // #261: a heartbeat (and anything else that only renews a lease) keeps `lastActivityAt` moving so
    // list ordering and card time stay truthful, but it must not count as a content change. The
    // observer digest pages on `contentActivityAt`, so an unchanged working Thread appears once.
    if (CONTENT_ACTIVITY_EVENTS.has(ev.type)) meta.contentActivityAt = env.at;
    this.evictCaches();
    const addr = (id: string) => this.registry.get(id)?.address;
    type TargetState = "pending" | "acked" | "replied" | "declined" | "failed" | "skipped" | "overridden";
    const setTargetState = (agentId: string, state: TargetState, onlyUpgrade = false) => {
      const list = (meta.targetStates ??= []);
      const entry = list.find((x) => x.agentId === agentId);
      // r56: record the address while the target is known, so it still reads by name once removed.
      const address = entry?.address ?? addr(agentId);
      if (!entry) list.push({ agentId, state, ...(address ? { address } : {}) });
      else {
        if (!onlyUpgrade || entry.state === "pending") entry.state = state;
        if (address && !entry.address) entry.address = address;
      }
    };
    if (ev.type === "order.created" || ev.type === "order.replaced") {
      this.knownOrders.set(ev.order.orderId, ev.order);
      // A new turn: the Thread now reflects this Order. The title stays on the
      // first question so a multi-turn Thread is still recognisable in list views.
      if (ev.order.turn < meta.turns) return meta;
      if (ev.order.orderId !== meta.orderId || meta.turns === 0) {
        const firstTurn = meta.turns === 0;
        meta.orderId = ev.order.orderId;
        // v4-20: the owner of this turn's Order, persisted (knownOrders is in memory and trimmed).
        meta.orderHost = ev.order.from.host;
        meta.turns = Math.max(meta.turns + 1, ev.order.turn);
        if (firstTurn) {
          meta.summary = summarize(ev.order.body);
          meta.summaryTurn = ev.order.turn;
        }
        for (const a of ev.order.attachments ?? []) {
          const list = (meta.attachments ??= []);
          if (list.length < MAX_META_ATTACHMENTS && !list.some((x) => x.id === a.id)) list.push(a);
        }
        meta.turnStartedAt = ev.order.createdAt;
        meta.origin = ev.order.origin;
        meta.via = ev.order.via;
        meta.provenanceVerified = ev.order.provenanceVerified;
        meta.reason = undefined;
        meta.router = undefined;
        meta.status = "routing";
        // r57: keep the names of this turn's parties before the per-turn lists reset.
        if (!firstTurn) {
          const earlier = new Map((meta.earlierAddresses ?? []).map((e) => [e.agentId, e.address]));
          // Refresh the position of a party seen again, so the bound evicts the least recent first.
          for (const [agentId, address] of recordedAddresses({ ...meta, earlierAddresses: undefined })) { earlier.delete(agentId); earlier.set(agentId, address); }
          const kept = [...earlier].slice(-MAX_EARLIER_ADDRESSES).map(([agentId, address]) => ({ agentId, address }));
          if (kept.length) meta.earlierAddresses = kept;
        }
        meta.replies = [];
        meta.declines = [];
        meta.targetStates = [];
        meta.closedAt = undefined;
        meta.finalReplyAt = undefined;
        if (ev.type === "order.replaced") {
          meta.mode = ev.decision.mode;
          meta.reason = ev.decision.reason;
          meta.router = ev.decision.router;
          meta.status = "delivering";
          for (const id of ev.decision.targets) {
            if (!meta.targets.includes(id)) meta.targets.push(id);
            setTargetState(id, "pending");
          }
        }
      }
      return meta;
    }
    // Late events from an earlier turn are recorded but do not change the Thread's state.
    if (env.orderId !== meta.orderId) return meta;
    switch (ev.type) {
      case "order.routed":
        meta.mode = ev.decision.mode;
        meta.reason = ev.decision.reason;
        meta.router = ev.decision.router;
        for (const id of ev.decision.targets) if (!meta.targets.includes(id)) meta.targets.push(id);
        for (const id of ev.decision.targets) setTargetState(id, "pending");
        meta.status = "delivering";
        break;
      case "order.delivered":
        if (meta.closedAt !== undefined) break;
        if (!meta.targets.includes(ev.agentId)) meta.targets.push(ev.agentId);
        setTargetState(ev.agentId, "pending");
        break;
      case "order.acked":
        if (meta.status === "delivering" || meta.status === "routing") meta.status = "working";
        if (meta.clarification && meta.turns > 1 && ev.agentId === meta.from.id) meta.clarification.acknowledged = true;
        setTargetState(ev.agentId, "acked", true);
        break;
      case "order.replied":
      case "order.overridden":
      case "order.final-accepted": {
        const reply = orderReplyView(ev);
        if (!reply) break;
        meta.firstReplyAt ??= env.at;
        // #237: remember when this Order last answered (an operator override included: a person
        // closing the loop is also a result). A reply after all child work is a report.
        if (reply.final) meta.finalReplyAt = env.at;
        if (reply.final) {
          pushBounded(meta.replies, { agentId: reply.agentId, address: addr(reply.agentId), text: reply.text.slice(0, 600), at: env.at, ...(reply.source ? { source: reply.source } : {}) }, MAX_META_REPLIES);
          if (meta.closedAt === undefined) setTargetState(reply.agentId, ev.type === "order.overridden" ? "overridden" : "replied");
        }
        break;
      }
      case "order.declined":
        // A grace skip is not a decline: with a late reply the same agent would sit in both lists (#101).
        // r55: `unavailable` (waiting at a dialog, timed out, shutting down) is not "this is not mine".
        if (!ev.skipped) pushBounded(meta.declines, { agentId: ev.agentId, address: addr(ev.agentId), reason: ev.reason.slice(0, 300), at: env.at, ...(ev.unavailable ? { unavailable: true, ...(typeof ev.started === "boolean" ? { started: ev.started } : {}) } : {}) }, MAX_META_DECLINES);
        setTargetState(ev.agentId, ev.skipped ? "skipped" : "declined");
        break;
      case "order.failed":
        if (ev.agentId) setTargetState(ev.agentId, "failed");
        break;
      case "order.closed":
        meta.status = ev.status;
        meta.closedAt = env.at;
        break;
      case "order.reported": {
        meta.reportedOrderId = env.orderId;
        // #292: the conclusion itself, not only the fact that one exists. Bounded in the row; the
        // whole text stays in the journal (`cafe thread`, `--order`).
        meta.finalReport = this.finalReportOf(env, ev, meta.orderId === env.orderId && meta.status === "cancelled");
        break;
      }
    }
    return meta;
  }

  // -------------------------------------------------------------------------
  // Recovery after a restart
  // -------------------------------------------------------------------------

  /** Repair committed local cancellations before any client can reconnect or create a new turn. */
  repairInterruptedCancellations(): void {
    let cursor: { createdAt: number; threadId: string } | undefined;
    while (true) {
      const page = this.store.openThreadsPage(1000, cursor);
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
          const persisted = this.store.getThread(threadId);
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
    // A crash after appending answer acceptance can leave a closed publication in SQLite.
    // Repair the index from the journal so normal Order recovery can resume the original ID.
    for (const meta of this.store.unansweredClarifications()) {
      const answer = this.store.findLastEvent(meta.file, ({ event }) => event.type === "order.created" &&
        !!event.order.clarificationRecipient && event.order.from.host === this.host);
      if (!answer) continue;
      const events = this.store.readOrderEvents(meta.file, answer.orderId);
      for (const env of events) this.updateMeta(env);
      const restored = this.metas.get(meta.threadId);
      if (restored) this.writeMeta(restored);
    }
    let n = 0;
    let cursor: { createdAt: number; threadId: string } | undefined;
    while (true) {
      const page = this.store.openThreadsPage(1000, cursor);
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
        if (this.marks()[meta.threadId]?.orderId !== meta.orderId) this.recoverySkippedMirrors++;
        continue;
      }
      this.metas.set(meta.threadId, meta);
      this.knownOrders.set(order.orderId, order);
      for (const e of events) this.seen.add(e.eventId);
      const assignments = new Map<string, OrderAssignmentDelivery>();
      for (const env of events) {
        const recorded = env.event.type === "order.assigned"
          ? [env.event.assignment]
          : env.event.type === "order.replaced" && env.event.order.orderId === order.orderId && env.event.order.threadId === order.threadId
            ? env.event.assignments ?? []
            : [];
        for (const assignment of recorded) {
          const reference = OrderAssignmentReference.safeParse(assignment);
          if (!reference.success || "body" in assignment || env.host !== this.host || (this.tlsContext?.network && env.eventHostId !== this.hostId)) continue;
          assignments.set(assignment.targetAgentId, {
            assignment: reference.data,
            ownerHostId: env.eventHostId ?? this.hostId,
            orderCreatedEventId: createdEnv.eventId,
            assignmentEventId: env.eventId,
            creation: { ...createdEnv, event: created },
            ...(created.type === "order.replaced" ? { predecessors: this.replacementPredecessors(order.threadId, created.previousOrderId) } : {}),
            assignmentEvent: env.event.type === "order.replaced"
              ? { ...env, event: env.event }
              : { ...env, event: { type: "order.assigned", assignment: reference.data } },
          });
        }
      }
      const t: Tracking = {
        order,
        creation: { ...createdEnv, event: created },
        assignments,
        status: "open",
        replied: false,
        targets: new Map(),
        candidates: [],
        timers: new Map(),
      };
      this.tracking.set(order.orderId, t);
      n++;
      const savedRoute = events.find((e) => e.event.type === "order.routed")?.event;
      const routed = savedRoute ?? (created.type === "order.replaced"
        ? { type: "order.routed" as const, decision: created.decision, deadlineAt: created.deadlineAt }
        : order.clarificationRecipient
          ? { type: "order.routed" as const, decision: this.clarificationAnswerRoute(order.clarificationRecipient) }
          : undefined);
      const routedDeadlineAt = routed?.type === "order.routed" ? routed.deadlineAt : undefined;
      t.deadlineAt = routedDeadlineAt ?? [...assignments.values()].find(({ assignment }) => assignment.deadlineAt !== undefined)?.assignment.deadlineAt;
      if (order.needsHuman) {
        this.close(t, "done");
        continue;
      }
      if (!routed || routed.type !== "order.routed") {
        this.emitEvent(order, { type: "order.failed", reason: "daemon restarted before routing finished" });
        this.close(t, "failed");
        continue;
      }
      const variants = this.store.getOwnerDeliveryData<Record<string, string>>("variants", order.orderId, order.threadId);
      t.decision = variants ? { ...routed.decision, variants } : routed.decision;
      for (const id of routed.decision.targets) t.targets.set(id, "pending");
      for (const id of assignments.keys()) t.targets.set(id, "pending");
      for (const { event: ev } of events) {
        if (ev.type === "order.delivered" && !t.targets.has(ev.agentId)) t.targets.set(ev.agentId, "pending");
        else if (ev.type === "order.acked" && t.targets.get(ev.agentId) === "pending") t.targets.set(ev.agentId, "acked");
        else if (orderReplyView(ev)?.final) {
          t.targets.set(orderReplyView(ev)!.agentId, "done");
          t.replied = true;
        } else if (ev.type === "order.declined") t.targets.set(ev.agentId, "done");
        else if (ev.type === "order.failed" && ev.agentId) t.targets.set(ev.agentId, "failed");
      }
      t.candidates = routed.decision.candidates.filter((id) => !t.targets.has(id));
      for (const [id, st] of t.targets) {
        if (st === "pending" && created.type === "order.replaced" && assignments.has(id) && !this.wasDelivered(order, id, this.registry.get(id)?.host ?? this.host)) {
          this.resumeReplacementDispatch(t, id);
        } else if (st === "pending") this.armAck(t, id);
        else if (st === "acked") this.armHeartbeat(t, id);
      }
      // A recovered Order gets the same idle/hard bounds as a fresh one (#181): last progress is
      // reconstructed from the journal, so a Barista that keeps heartbeating after a restart is not
      // failed on an absolute clock.
      // Heartbeats are not persisted, so the journal's last ack can be older than the idle window
      // even though the Barista is alive. Treat the restart as progress: a still-acked target gets
      // one fresh idle window, and its heartbeat lease (re-armed below) still catches a dead one.
      for (const { event: ev, at } of events) {
        if (ev.type === "order.acked" || ev.type === "order.heartbeat" || ev.type === "order.replied") t.lastProgressAt = Math.max(t.lastProgressAt ?? 0, at);
      }
      if ([...t.targets.values()].some((st) => st === "acked")) t.lastProgressAt = Date.now();
      const defaultMs = routed.decision.mode !== "unicast" || order.kind === "notice" ? this.timing.broadcastDeadlineMs : this.timing.unicastDeadlineMs;
      t.deadlineAt ??= Math.min((t.lastProgressAt ?? order.createdAt) + (order.deadlineMs ?? defaultMs), order.createdAt + (this.timing.deadlineHardMs ?? Number.POSITIVE_INFINITY));
      this.armDeadline(t);
      for (const env of events) {
        if (env.event.type === "order.replied" && env.event.awaitingOwner) this.acceptAgentFinal(t, env);
        if (env.event.type === "order.final-accepted") this.recordOutcome(env, env.event.agentId, "answered");
      }
      this.maybeClose(t);
      }
      const last = page.at(-1)!;
      cursor = { createdAt: last.createdAt, threadId: last.threadId };
    }
    const pendingThreads = new Set(this.store.listPendingEvents().map(({ threadId }) => threadId));
    for (const threadId of pendingThreads) {
      try {
        this.replayAssignmentEvents(threadId);
      } catch (err) {
        this.log(`pending assignment recovery failed for ${threadId}: ${(err as Error).message}`);
      }
    }
    this.backfillFinalReplyTimestamps();
    this.backfillFinalReports();
    if (this.finalReportBackfilled) this.log(`filled in ${this.finalReportBackfilled} result report(s) for Threads closed before the field existed`);
    if (n) this.log(`recovered ${n} open order(s)`);
    if (this.recoverySkippedMirrors) this.log(`skipped ${this.recoverySkippedMirrors} open order(s) owned by another Host (mirrors cannot be resumed or cancelled here)`);
    this.recoveredOpenOrders = n;
    return n;
  }

  /** #292: the row copy of a result report (bounded; the journal keeps the whole text). */
  private finalReportOf(env: ThreadEnvelope, ev: { agentId: string; text: string }, afterCancel: boolean, address?: string): NonNullable<ThreadMeta["finalReport"]> {
    const text = ev.text.length > REPORT_META_CHARS ? ev.text.slice(0, REPORT_META_CHARS) : ev.text;
    const known = this.registry.get(ev.agentId)?.address ?? address;
    return {
      orderId: env.orderId, agentId: ev.agentId, at: env.at, text,
      ...(known ? { address: known } : {}),
      ...(text.length < ev.text.length ? { truncated: true, length: ev.text.length } : {}),
      ...(afterCancel ? { afterCancel: true } : {}),
    };
  }

  /**
   * #292 (r78): a Thread closed before `finalReport` existed has `reportedOrderId` but no report in its
   * row, and it never gets another event. Replay its journal once, the same way `recordEvent` would
   * have, so the list, `--json` and the Feed show the conclusion. Appends no events.
   */
  private backfillFinalReport(current: ThreadMeta): ThreadMeta | undefined {
    if (!current.reportedOrderId || current.finalReport) return undefined;
    // Only the reported Order's own events: live, `recordEvent` judged `afterCancel` while that Order
    // was the current one, i.e. by its own close, never by a later follow-up's.
    let cancelled = false;
    let report: ThreadMeta["finalReport"];
    for (const env of this.store.readOrderEvents(current.file, current.reportedOrderId)) {
      const ev = env.event;
      if (ev.type === "order.closed") cancelled = ev.status === "cancelled";
      else if (ev.type === "order.reported") {
        const address = current.replies?.find((r) => r.agentId === ev.agentId)?.address;
        report = this.finalReportOf(env, ev, cancelled, address);
      }
    }
    return report ? { ...current, finalReport: report } : undefined;
  }

  /** #292 (r78): fill `finalReport` of Threads closed before the field existed, once per row. */
  private backfillFinalReports(): void {
    let cursor: { createdAt: number; threadId: string } | undefined;
    while (true) {
      const page = this.store.reportedWithoutFinalReportPage(1000, cursor);
      if (!page.length) break;
      for (const listed of page) {
        const cached = this.metas.get(listed.threadId);
        const current = cached ?? listed;
        try {
          const reported = this.backfillFinalReport(current);
          if (!reported) continue;
          this.writeMeta(reported);
          if (cached) this.metas.set(reported.threadId, reported);
          this.finalReportBackfilled++;
        } catch (error) {
          this.log(`could not backfill the result report for ${current.threadId}: ${(error as Error).message}`);
        }
      }
      const last = page.at(-1)!;
      cursor = { createdAt: last.createdAt, threadId: last.threadId };
    }
  }

  /** Fill missing latest-turn timestamps from terminal Orders' journals, without appending events. */
  private backfillFinalReplyTimestamps(): void {
    let cursor: { createdAt: number; threadId: string } | undefined;
    while (true) {
      const page = this.store.terminalThreadsPage(1000, cursor);
      if (!page.length) break;
      for (const listed of page) {
        const cached = this.metas.get(listed.threadId);
        const current = cached ?? listed;
        if (current.finalReplyAt !== undefined || current.orderId !== listed.orderId) continue;
        let final: ThreadEnvelope | undefined;
        try {
          final = this.store.findLastEvent(current.file, (env) =>
            env?.orderId === current.orderId && !!env.event && orderReplyView(env.event)?.final === true);
        } catch (error) {
          this.log(`could not backfill final reply for ${current.threadId}: ${(error as Error).message}`);
          continue;
        }
        if (!final) continue;
        const updated = { ...current, finalReplyAt: final.at };
        this.writeMeta(updated);
        if (cached) this.metas.set(updated.threadId, updated);
        this.finalReplyAtBackfilled++;
      }
      const last = page.at(-1)!;
      cursor = { createdAt: last.createdAt, threadId: last.threadId };
    }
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
    this.forgotten.delete(host);
    peer.meta.host = host;
    const now = Date.now();
    const override = this.config.hostNames[host];
    const displayName = override?.displayName ?? p.displayName ?? host;
    const aliases = [...new Set([...(p.aliases ?? []), ...(override?.aliases ?? [])])];
    const legacyAliases = [...new Set([...(p.legacyAliases ?? []), ...(override?.legacyAliases ?? [])])];
    this.daemonRecords.set(host, { host, hostId: peer.hostIdentity?.hostId ?? host, displayName, aliases, legacyAliases, url: p.url ?? "", isRoot: false, online: true, connectedAt: now, lastSeenAt: now, version: p.cafeVersion, features: p.features ?? [] });
    this.noteHostSeen(host, true);
    if (p.cafeVersion && p.cafeVersion !== this.version) this.log(`daemon ${host} runs cafe ${p.cafeVersion}; this root runs ${this.version}`);
    if (p.url) this.reportedUrls.set(host, p.url);
    if (p.url) void this.rememberChildUrl(host, p.url);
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
    if (this.rosterAckFixture || this.testTeamRosterAckFeature) {
      peer.on(Methods.teamRosterState, (x: unknown) => this.rosterState(peer, x));
      peer.on(Methods.teamRosterAck, (x: unknown) => this.acknowledgeRoster(peer, x));
    }
    peer.on(Methods.teamUpsert, (x: { team: TeamRecord }) => {
      const { rosterRootId: _rootId, rosterOwnerHostId: _owner, rosterCasRevision: _casRevision, rosterCasContentHash: _casHash, rosterCasRequestHash: _requestHash, ...legacyTeam } = x.team;
      const existing = this.teamRecords.get(rosterKey({ ...legacyTeam, host }));
      if (existing?.rosterRootId) throw new RpcError("conflict", "this roster is managed by durable roster CAS; legacy team/upsert is refused");
      this.storeTeam({ ...legacyTeam, host }, peer);
      return {};
    });
    peer.on(Methods.teamRemove, (x: { team?: unknown; host?: unknown }) => {
      if (typeof x?.team !== "string" || !x.team) throw new RpcError("bad_request", "team is required");
      if (typeof x.host === "string" && x.host && x.host !== host) throw new RpcError("bad_identity", "a Host can remove only its own team rosters");
      if ([...this.teamRecords.values()].some((record) => record.host === host && record.team === x.team && record.rosterRootId)) {
        throw new RpcError("conflict", "this roster is managed by durable roster CAS; remove it with a CAS tombstone");
      }
      this.removeTeam(x.team, host, peer);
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
    peer.on(Methods.registryRemove, (x: { agentIds: string[] }) => {
      const own = x.agentIds.filter((id) => this.registry.get(id)?.host === host);
      this.broadcastDelta(this.registry.remove(own));
    });
    peer.on("registry/sync", (x: { records: AgentRecord[] }) => {
      // Child reports its full local set after (re)connecting: replace that host's entries.
      const stale = this.registry.all().filter((r) => r.host === host && !x.records.some((n) => n.agentId === r.agentId)).map((r) => r.agentId);
      if (stale.length) this.broadcastDelta(this.registry.remove(stale));
      if (x.records.length) this.broadcastDelta(this.registry.upsert(x.records.map((r) => ({ ...r, host }))));
      return {};
    });
    peer.on(Methods.assignmentStatus, (p) => this.answerAssignmentStatus(peer, p));
    this.bindAssignmentHostMethods(peer);
    peer.on(Methods.orderRelay, async (x: { order: Order; agentId: string; assignment?: unknown }) => {
      const proof = this.verifyRelay(x.order, x.agentId, x.assignment);
      if (proof.assignment.relayMode === "strict") throw new RpcError("strict_relay_required", "strict assignments cannot use the compatibility relay method");
      if (peer.hostIdentity && (proof.ownerHostId !== peer.hostIdentity.hostId || x.order.from.host !== host || proof.creation.eventHostId !== peer.hostIdentity.hostId)) {
        throw new RpcError("bad_assignment", "relay owner does not match the authenticated Host");
      }
      await this.recordRelayProof(proof, peer);
      this.deliver(x.order, x.agentId, proof);
    });
    peer.on(Methods.threadEvent, (env: ThreadEnvelope) => this.recordEvent(env, { from: peer }));
    peer.on("agent/kick", (x: { agentId: string }) => this.kick(x.agentId));
    peer.on("thread/children", (p: { threadId: string; limit: number; beforeId?: string }) => {
      if (typeof p.threadId !== "string") throw new RpcError("bad_request", "threadId is required");
      const beforeId = typeof p.beforeId === "string" && /^[a-zA-Z0-9_.-]{1,128}$/.test(p.beforeId) ? p.beforeId : undefined;
      return this.localChildren(p.threadId, Math.max(1, Math.min(201, Number(p.limit) || 200)), beforeId)
        .filter((child) => this.linkedParent(child)?.from.host === host);
    });
    peer.on(Methods.threadTaskStatuses, async (p: { parents?: unknown }) => {
      if (!Array.isArray(p.parents) || p.parents.length > 200) throw new RpcError("bad_request", "parents must be an array of at most 200 parent references");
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
        return {
          threadId,
          orderId,
          ...(projected.taskStatus ? { taskStatus: projected.taskStatus } : {}),
          ...(projected.pendingChildren !== undefined ? { pendingChildren: projected.pendingChildren } : {}),
          childrenPartial: projected.childrenPartial ?? projected.pendingChildren === undefined,
          ...(projected.reportedOrderId ? { reportedOrderId: projected.reportedOrderId } : {}),
        };
      }));
    });
    peer.on("thread/reports", (p: { threadId: string; orderId?: string }) => {
      if (typeof p.threadId !== "string") return [];
      const meta = p.orderId ? this.taskOrderMeta(p.threadId, p.orderId) : this.metas.get(p.threadId) ?? this.store.getThread(p.threadId);
      if (!meta || meta.from.host !== host) return [];
      const events = p.orderId ? this.store.readOrderEvents(meta.file, p.orderId) : this.store.readEventsTail(meta.file, 200);
      return events.filter((env) => env.event.type === "order.reported");
    });
    peer.on("thread/linked-detail", (p: { threadId: string; parentThreadId?: string; limit?: number; before?: string; clarificationOnly?: boolean }) => {
      if (typeof p.threadId !== "string") throw new RpcError("bad_request", "threadId is required");
      const meta = this.metas.get(p.threadId) ?? this.store.getThread(p.threadId);
      if (!meta || this.linkedParent(meta)?.from.host !== host) return undefined;
      if (p.clarificationOnly) {
        if (!meta.clarification || meta.parentThreadId !== p.parentThreadId) return undefined;
        return { events: this.store.readOrderEvents(meta.file, meta.clarification.orderId).slice(0, 8) };
      }
      return this.thread(p.threadId, { limit: Math.min(200, Math.max(1, Number(p.limit) || 100)), before: p.before });
    });
    peer.on(Methods.threadBackfill, (x: { events: ThreadEnvelope[] }) => {
      // Skip events already on file (the Root may have restarted and lost its in-memory dedupe set).
      const first = x.events[0];
      const meta = first ? (this.metas.get(first.threadId) ?? this.store.getThread(first.threadId)) : undefined;
      // Only the Root's events from that window can repeat these (#31): read the tail back to there.
      const from = Math.min(...x.events.map((e) => e.at)) - BACKFILL_SKEW_MS;
      const known = new Set(meta ? this.store.readEventsSince(meta.file, from).map((e) => e.eventId) : []);
      let rejected: RpcError | undefined;
      for (const env of x.events) {
        if (known.has(env.eventId)) continue;
        try {
          this.recordEvent(env, { from: peer, skipTrack: true });
        } catch (error) {
          if (!peer.hostIdentity || !(error instanceof RpcError) || !["bad_identity", "bad_assignment", "bad_request"].includes(error.code)) throw error;
          rejected ??= error;
        }
      }
      if (rejected) throw new RpcError("event_rejected", rejected.message);
      return {};
    });
    peer.on(Methods.routeDecide, async (x: { order: Order; candidates: string[]; broadcast?: boolean }) => {
      const cands = x.candidates.map((id) => this.registry.get(id)).filter((r): r is AgentRecord => !!r);
      await this.routerReady();
      return this.router.decide({ order: x.order, candidates: cands, hints: this.hintsFor(cands), broadcast: x.broadcast });
    });
    this.log(`daemon ${host} connected (${p.url})`);
    const publish = () => {
      if (this.children.get(host) !== peer) return;
      this.emitDaemons();
      peer.notify(Methods.registrySnapshot, { version: this.registry.version, records: this.registry.all().filter((r) => this.publishableTo(r, peer.meta.features as string[] | undefined)) });
      for (const team of this.teamRecords.values()) if ((peer.meta.features as string[] | undefined)?.includes("teams")) peer.notify(Methods.teamUpsert, { team });
      this.pushHints(peer);
    };
    if (peer.hostIdentity) {
      peer.on("host/ready", () => {
        if (peer.meta.hostReady) return {};
        peer.meta.hostReady = true;
        // K1b C: a child that just finished its handshake may have obligations waiting for it.
        if (this.deliveryFixture) queueMicrotask(() => this.flushOutboundDeliveries());
        // Updates and the fresh snapshot use the same ordered channel.
        peer.notify("host/bindings", this.store.listHostIdentities());
        publish();
        return {};
      });
    } else {
      setImmediate(publish);
    }
    return {
      protocolVersion: PROTOCOL_VERSION, cafeVersion: this.version, ...this.hostLinkHello(), host: this.host,
      displayName: this.displayName, aliases: this.hostAliases, isRoot: true, registryVersion: this.registry.version,
      ...(peer.hostIdentity ? { hostBindings: this.store.listHostIdentities() } : {}),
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
      const res = await this.daemonFetch(`${url.replace(/^ws/, "http")}/api/health`, {
        headers: { authorization: `Bearer ${this.config.token}` },
        signal: AbortSignal.timeout(2000),
      });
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
    this.config.knownDaemons[host] = url;
    saveConfig(this.config, this.store.home);
    this.log(`known daemon ${host} -> ${url}`);
    // Children only learn verified addresses (#75); now that this one is verified, share it.
    this.emitDaemons();
    return { verified: true };
  }

  /** Root: after moving to a new address, tell every known Daemon where it is now. */
  async announceRoot(): Promise<void> {
    if (!this.isRoot) return;
    const me = this.mainAddress();
    const targets = Object.entries(this.config.knownDaemons).filter(([host]) => !this.children.has(host));
    // Probe in parallel: one dead Daemon must not delay the others.
    const worker = async () => {
      for (let next = targets.shift(); next; next = targets.shift()) {
        const [host, url] = next;
        try {
          const res = await this.daemonFetch(`${await this.httpBase(url)}/api/root`, {
            method: "POST",
            headers: { "content-type": "application/json", authorization: `Bearer ${this.config.token}` },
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
    if (this.isRoot || this.stopped || !this.rootCandidates().length) return;
    // Fail-closed (v4-6 §10.3, #79): a TLS Host that has not enrolled the network CA does not dial its
    // Root at all — a plaintext uplink is exactly the downgrade TLS exists to prevent. The enrolment
    // retry reconnects once it succeeds.
    if (this.tlsContext && !this.tlsContext.network) {
      if (!this.waitingLogged) this.log(`tls: not connecting to root ${this.config.root} until this Host joins the TLS network (${this.tlsWaiting ?? "enrolling"})`);
      this.waitingLogged = true;
      return;
    }
    const gen = ++this.dialGen;
    void this.dialRoot(this.nextRootTarget(), gen);
  }

  /** Where this Host may look for its Root: the configured address, the last one that worked, learned ones. */
  rootCandidates(): string[] {
    const list = [this.config.root, this.lastRootAddr, ...this.rootAddressesLearned].filter((x): x is string => !!x);
    return [...new Set(list)];
  }

  private nextRootTarget(): string {
    const list = this.rootCandidates();
    return list[this.rootDialIndex % list.length] ?? this.config.root!;
  }

  /**
   * Merge Root addresses learned from `root/moved` (v4-10). Bounded, newest first: a Root on several
   * networks reports every address it has, and an old one is kept as a fallback.
   */
  rememberRootAddresses(addresses: string[]): void {
    const clean = addresses.filter((a) => typeof a === "string" && /^[^\s:]+:\d+$|^\[[^\]]+\]:\d+$/.test(a));
    if (!clean.length) return;
    const merged = [...new Set([...clean, ...this.rootAddressesLearned])].slice(0, 8);
    if (merged.join() === this.rootAddressesLearned.join()) return;
    this.rootAddressesLearned = merged;
    this.store.setKv("rootAddresses", merged);
  }

  /** A dial failed or a working address dropped: try the next candidate, and rediscover now and then. */
  private rootFailed(): void {
    this.rootDialIndex += 1;
    if (this.rootDialIndex % Math.max(2, this.rootCandidates().length * 2) === 0) this.discoverRootOnce();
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
  private discoveryDelayMs = DISCOVERY_MIN_MS;
  private discoveryTries = 0;
  private discoverRootOnce(): void {
    if (this.stopped || this.rootOnline || !this.config.discovery || process.env.CAFE_DISCOVERY === "0") return;
    if (this.discoveryTries >= DISCOVERY_MAX_TRIES) return;
    const now = Date.now();
    if (now - this.lastRootDiscoveryAt < this.discoveryDelayMs) return;
    this.lastRootDiscoveryAt = now;
    this.discoveryTries += 1;
    // 30 s → 1 m → 2 m → 4 m → 5 m, then stop trying: a permanently orphaned child must not multicast forever.
    this.discoveryDelayMs = Math.min(DISCOVERY_MAX_MS, this.discoveryDelayMs * 2);
    void discoverRoots(2000)
      .then((roots) => {
        if (this.stopped || this.rootOnline) return;
        const addrs = roots.filter((r) => r.host !== this.host).map((r) => r.addr);
        if (!addrs.length) return;
        this.log(`discovery: root candidates ${addrs.join(", ")}`);
        this.rememberRootAddresses(addrs);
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
  /** Reconnect rotation over `rootCandidates()` (#104); advanced on every dropped/failed dial. */
  private rootDialIndex = 0;
  private lastRootDiscoveryAt = 0;
  /** Root addresses learned through `root/moved`, newest first, bounded (v4-10). */
  private rootAddressesLearned: string[] = [];
  private lastRootAddr?: string;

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
    const peer = new Peer(ws);
    ws.on("open", async () => {
      try {
        const hello = await peer.request<{ host: string; displayName?: string; aliases?: string[]; cafeVersion?: string; features?: string[]; protocolVersion?: number; hostId?: string; rootHostId?: string; hostBindings?: unknown; isRoot?: boolean }>(Methods.initialize, {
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
        // A rotated candidate may answer from a different Root (same token, a sibling network, a
        // spoofed discovery answer). Only an address the person set is trusted to change the Root.
        const knownRoot = this.rootHost ?? this.store.getKv<string>("rootHost");
        if (target !== this.config.root && knownRoot && hello.host !== knownRoot) {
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
          peer.meta.features = hello.features ?? [];
          bindUplink();
          await peer.request("host/ready", {}, this.timing.linkConnectTimeoutMs);
          if (peer.isClosed || this.uplinkSocket !== ws) throw new RpcError("closed", "Root link was superseded during initialization");
        }
        this.uplink = peer;
        this.bindAgentMethods(peer); // the Root may relay agent/rename down this connection
        this.rootHost = hello.host;        this.rootVersion = hello.cafeVersion;
        this.rootFeatures = hello.features ?? [];
        this.rootDisplayName = hello.displayName;
        this.store.setKv("rootHost", hello.host);
        this.reconnectDelay = 0;
        this.rootDialIndex = 0;
        this.rootConnectedAddr = target;
        this.rootLastSeenAt = Date.now();
        this.discoveryDelayMs = DISCOVERY_MIN_MS;
        this.discoveryTries = 0;
        if (this.lastRootAddr !== target) this.log(`root reachable at ${target}`);
        // The address that worked is remembered as a candidate, not written over the person's
        // `root:` setting: a hand-set root may be an ssh tunnel that is right even when a probe fails.
        this.lastRootAddr = target;
        this.store.setKv("lastRoot", target);
        this.setRootOnline(true);
        await peer.request("registry/sync", { records: [...this.local.values()].filter((r) => this.publishableTo(r, this.rootFeatures)) });
        // A roster learned while the Root was offline was stored but never published. The Root
        // replays its own records on connect; send this Host's rosters the other way too (v4-11 review).
        if (this.rootSupports("teams")) {
          if (this.rootSupports("team-roster-ack-v1")) {
            const owners = this.store.getKv<Record<string, string>>("rosterOwners") ?? {};
            for (const team of this.teamRecords.values()) {
              if (team.host !== this.host || !team.authoritative || team.removed) continue;
              const directory = owners[rosterKey(team)];
              if (directory) this.prepareTeamRosterCas(directory, team);
            }
            this.syncAllTeamRosterCas(peer);
          } else {
            for (const team of this.teamRecords.values()) if (team.host === this.host) peer.notify(Methods.teamUpsert, { team });
          }
        }
        void this.flushBackfill();
        this.log(`connected to root ${target}`);
      } catch (err) {
        this.log(`root handshake failed: ${(err as Error).message}`);
        this.rootFailed();
        ws.close();
      }
    });
    const bindUplink = () => this.bindUplinkHandlers(peer, ws);
    if (!this.tlsContext?.network) bindUplink();
    ws.on("message", (data) => void peer.receive(data.toString()));
    ws.on("error", () => {});
    ws.on("close", () => {
      this.dropHostCertificate(peer);
      peer.closed();
      if (this.uplinkSocket !== ws) return;
      const wasOnline = this.uplink === peer;
      this.uplink = undefined;
      this.rootHints = undefined;
      if (wasOnline) {
        this.setRootOnline(false);
        this.log("root connection lost");
      }
      this.rootFailed();
      this.scheduleReconnect();
    });
  }

  private bindUplinkHandlers(peer: Peer, ws: WebSocket): void {
    peer.on("host/bindings", (bindings: unknown) => {
      if (peer.hostIdentity?.hostId === this.rootHostId && this.uplinkSocket === ws) this.installRootBindings(bindings);
    });
    peer.on(Methods.registrySnapshot, (x: { version: number; records: AgentRecord[] }) => {
      const remote = x.records.filter((r) => r.host !== this.host);
      this.registry.applySnapshot(x.version, [...remote, ...this.local.values()]);
    });
    peer.on(Methods.teamUpsert, (x: { team: TeamRecord }) => {
      this.storeTeam(x.team, peer);
      return {};
    });
    peer.on(Methods.teamRemove, (x: { team?: unknown; host?: unknown }) => {
      if (typeof x?.team !== "string" || !x.team) throw new RpcError("bad_request", "team is required");
      this.removeTeam(x.team, typeof x.host === "string" && x.host ? x.host : this.host, peer);
      return {};
    });
    peer.on(Methods.channelDigest, (x: { agentId?: string; digest: ChannelDigest }) => {
      if (x.agentId) this.agents.get(x.agentId)?.notify(Methods.channelDigest, { digest: x.digest });
      return {};
    });
    peer.on(Methods.teamRoster, (x: { agentId?: string; update: TeamRosterUpdate }) => {
      if (x.agentId) this.notifyAgent(x.agentId, Methods.teamRoster, { update: x.update });
      return {};
    });
    peer.on(Methods.daemonsChanged, (list: DaemonRecord[]) => {
      if (this.uplinkSocket !== ws) return;
      // TLS sends this before replying to host/ready. Associate it with this Peer
      // now, but only consult the snapshot through the active uplink.
      this.clarificationHosts.set(peer, new Set(list.filter((d) => d.online && d.features?.includes("human-clarifications")).map((d) => d.host)));
      this.learnPeers(list);
    });
    peer.on(Methods.rootMoved, (x: { addresses?: string[] }) => this.rememberRootAddresses(x?.addresses ?? []));
    peer.on(Methods.hostForgotten, (x: { host: string }) => this.onHostForgotten(x));
    peer.on(Methods.hostIdentity, (x: { displayName?: string; aliases?: string[]; removeAliases?: string[]; legacyAliases?: string[] }) => {
      if (x.displayName) {
        this.displayName = x.displayName;
        this.config.displayName = x.displayName;
      }
      if (x.removeAliases?.length) {
        this.hostAliases = this.hostAliases.filter((a) => !x.removeAliases!.includes(a));
        this.config.aliases = this.hostAliases;
      }
      if (x.aliases) {
        this.hostAliases = [...new Set([...this.hostAliases, ...x.aliases])];
        this.config.aliases = this.hostAliases;
      }
      if (x.legacyAliases) {
        this.hostLegacyAliases = [...new Set([...this.hostLegacyAliases, ...x.legacyAliases])];
        this.config.legacyAliases = this.hostLegacyAliases;
      }
      saveConfig(this.config, this.store.home);
      const self = this.daemonRecords.get(this.host);
      if (self) {
        self.displayName = this.displayName;
        self.aliases = this.hostAliases;
        self.legacyAliases = this.hostLegacyAliases;
      }
      this.emitDaemons();
      return {};
    });
    peer.on(Methods.hintsUpdate, (x: { hints: Record<string, RoutingHint> }) => {
      this.rootHints = x.hints;
    });
    peer.on(Methods.registryDelta, (raw) => {
      const d = RegistryDelta.parse(raw);
      if (!this.registry.applyDelta(d)) {
        // Gap: re-request a full snapshot by reconnecting.
        ws.close();
      }
    });
    peer.on(Methods.assignmentStatus, (p) => this.answerAssignmentStatus(peer, p));
    this.bindAssignmentHostMethods(peer);
    peer.on(Methods.orderRelay, async (x: { order: Order; agentId: string; assignment?: unknown }) => {
      const proof = this.verifyRelay(x.order, x.agentId, x.assignment);
      if (proof.assignment.relayMode === "strict") throw new RpcError("strict_relay_required", "strict assignments cannot use the compatibility relay method");
      if (proof.assignment.targetHostId !== this.assignmentTargetHostId(this.host)) {
        throw new RpcError("bad_assignment", "relay targets a different Host");
      }
      await this.recordRelayProof(proof, peer);
      this.deliverLocal(x.order, x.agentId, proof);
    });
    peer.on(Methods.threadEvent, (env: ThreadEnvelope) => this.recordEvent(env, { from: peer }));
    peer.on("agent/kick", (x: { agentId: string }) => this.agents.get(x.agentId)?.close());
  }

  private setRootOnline(online: boolean): void {
    const rootAddr = this.rootConnectedAddr ?? this.config.root;
    const rec: DaemonRecord = this.daemonRecords.get("__root__") ?? { host: this.rootHost ?? "root", hostId: this.rootHost, aliases: [], legacyAliases: [], url: rootAddr ? `ws://${rootAddr}` : "", isRoot: true, online, lastSeenAt: Date.now() };
    rec.online = online;
    if (this.rootHost) rec.host = this.rootHost;
    if (this.rootDisplayName) rec.displayName = this.rootDisplayName;
    if (online) rec.version = this.rootVersion;
    if (online) rec.features = [...this.rootFeatures];
    // Show where the uplink actually is, not only what the file says: after a move they differ (#104).
    rec.url = rootAddr ? `ws://${rootAddr}` : "";
    rec.lastSeenAt = Date.now();
    if (online) rec.connectedAt = Date.now();
    else this.rootConnectedAddr = undefined;
    // v4-13 digest handover: the Root publishes while connected. When a child takes over, start
    // from now instead of replaying activity the Root already summarized (#109).
    if (online) this.digestTakeoverAt = undefined;
    else if (!this.isRoot && !this.stopped) {
      this.digestTakeoverAt = Date.now();
      for (const ch of this.digestSince.keys()) this.digestSince.set(ch, this.digestTakeoverAt);
      this.digestSinceThread.clear();
      this.store.setKv("digestSince", Object.fromEntries(this.digestSince));
      this.store.setKv("digestSinceThread", {});
    }
    this.daemonRecords.set("__root__", rec);
    if (!online) {
      // Remote agents become unreachable unless their Daemon can be reached directly (ADR-0004).
      const remote = this.registry.all().filter((r) => r.host !== this.host && r.status !== "offline" && !this.peerUrls.has(r.host));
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

  /** Change the Root address at runtime (CLI `cafe root set`, or Root dial-back). Persists to config.yml. */
  setRoot(addr: string): void {
    if (this.isRoot) throw new RpcError("is_root", "this daemon is the root");
    const clean = assertDaemonAddress(addr);
    this.config.root = clean;
    saveConfig(this.config, this.store.home);
    this.reconnectDelay = 0;
    this.rootDialIndex = 0;
    const old = this.uplinkSocket;
    this.uplinkSocket = undefined;
    old?.close();
    this.uplink = undefined;
    this.connectRoot();
  }

  // -------------------------------------------------------------------------
  // Retention and search (docs/specs/v2-5-retention-search.md)
  // -------------------------------------------------------------------------

  /**
   * Finished threads and outcome stats older than `days`. `dryRun` (the default
   * for callers) only reports what would go; nothing is deleted without it off.
   */
  /**
   * A human owner (or the local operator) writes the final result back to a closed human Order (#197).
   * This is the CLI/MCP/HTTP counterpart of the extension's `cafe_reply(reportThreadId, reportOrderId)`.
   * It records `order.reported { source: "operator" }`, attributed to the owner, never impersonating a
   * Barista, and needs no agent assignment.
   */
  async reportAsOwner(threadId: string, orderId: string, text: string, auth: { ownerKey?: string; operator?: boolean; asMember?: string }): Promise<{ reported: boolean; threadId: string; orderId: string }> {
    if (typeof threadId !== "string" || !threadId || typeof orderId !== "string" || !orderId) throw new RpcError("bad_request", "threadId and orderId are required");
    if (typeof text !== "string" || !text.trim() || text.length > 12_000) throw new RpcError("bad_request", "report text (up to 12000 characters) is required");
    const order = this.findParentOrder(orderId, threadId);
    if (!order || order.threadId !== threadId) throw new RpcError("not_found", `no Order ${orderId} in thread ${threadId}`);
    if (!order.from.id.startsWith("cli:")) throw new RpcError("not_owner", "only a human Order can receive a result report");
    const humanOwner = auth.ownerKey !== undefined && this.ownsHumanOrder(order, auth.ownerKey);
    if (!humanOwner && !auth.operator) throw new RpcError("not_owner", "report with the Order owner's key, or as the local operator");
    if (!this.closingEvent(threadId, orderId)) throw new RpcError("order_open", "reply to the open Order instead");
    // --as labels the operator report with a registered Barista's address; it stays an operator report.
    let targetAgentId: string | undefined;
    if (auth.asMember) {
      const rec = this.registry.all().find((r) => r.address === auth.asMember || r.agentId === auth.asMember || r.name === auth.asMember);
      if (!rec) throw new RpcError("unknown_target", `no registered Barista matches ${auth.asMember}`);
      targetAgentId = rec.agentId;
    }
    const meta = this.metas.get(threadId) ?? this.store.getThread(threadId)!;
    const actor: EventActor = humanOwner ? { kind: "human", principalId: "owner" } : { kind: "operator", principalId: "operator" };
    const duplicate = this.store.findLastEvent(meta.file, (env) => env.orderId === orderId &&
      env.event.type === "order.reported" && env.event.source === "operator" && env.event.text === text);
    const report: ThreadEnvelope = duplicate ?? {
      eventId: ulid(), threadId, orderId, host: this.host, at: Date.now(),
      ...(this.tlsContext?.network ? { eventHostId: this.hostId } : {}),
      actor,
      event: { type: "order.reported", agentId: targetAgentId ?? "operator", source: "operator", text },
    };
    if (!duplicate) {
      if (!this.isRoot) this.markBackfill(threadId, true);
      this.recordEvent(report);
    }
    if (!this.isRoot) {
      if (!this.rootOnline) throw new RpcError("report_pending", "report saved on this Host and will sync when Root reconnects");
      await this.uplink!.request(Methods.threadBackfill, { events: [report] }, 5000);
    }
    return { reported: !duplicate, threadId, orderId };
  }

  /** Delete exactly one finished Thread and everything derived from it (#166). Refuses an open
   * Thread (cancel it first) and a Thread this Host did not create, so a stray id cannot remove
   * another Host's history. */
  deleteThread(threadId: string): { threadId: string; bytes: number } {
    const meta = this.metas.get(threadId) ?? this.store.getThread(threadId);
    if (!meta) throw new RpcError("not_found", `unknown thread ${threadId}`);
    // v4-20: a copy a person set aside may be deleted here, on a Root or a child.
    const setAside = this.mirrorOf(meta)?.state === "set_aside";
    // A set-aside copy skips only the status check; an Order this Host still tracks is never deleted.
    if (this.tracking.get(meta.orderId)?.status === "open" || (!setAside && (meta.status === "routing" || meta.status === "delivering" || meta.status === "working"))) {
      throw new RpcError("order_open", "cancel the open Order before deleting the Thread");
    }
    if (!setAside && meta.from.host !== this.host && !this.isRoot) throw new RpcError("not_owner", "delete the Thread on the Host that created it");
    const bytes = this.store.deleteThreads([meta]);
    this.store.deleteAgentSessions([threadId]);
    this.store.deleteArtifactsForThread(threadId);
    this.store.unindexThread(threadId);
    this.metas.delete(threadId);
    this.dropMarks([threadId]);
    rmSync(join(this.store.home, "artifacts", threadId), { recursive: true, force: true });
    this.hintsDirty = true;
    return { threadId, bytes };
  }

  prune(days: number, dryRun: boolean): { dryRun: boolean; cutoff: number; threads: number; bytes: number; agentEvents: number; oldest?: number } {
    const cutoff = Date.now() - days * 24 * 3600_000;
    const open = new Set([...this.tracking.values()].filter((t) => t.status === "open").map((t) => t.order.threadId));
    const stale = this.store.staleThreads(cutoff).filter((m) => !open.has(m.threadId));
    const oldest = stale.reduce<number | undefined>((o, m) => (o === undefined || m.createdAt < o ? m.createdAt : o), undefined);
    if (dryRun) {
      let bytes = 0;
      for (const m of stale) {
        try {
          bytes += statSync(m.file).size;
        } catch {
          // file already gone
        }
      }
      return { dryRun, cutoff, threads: stale.length, bytes, agentEvents: this.store.countAgentEventsBefore(cutoff), oldest };
    }
    const bytes = this.store.deleteThreads(stale);
    this.store.deleteAgentSessions(stale.map((m) => m.threadId));
    for (const m of stale) {
      this.metas.delete(m.threadId);
      this.store.deleteArtifactsForThread(m.threadId);
      this.store.unindexThread(m.threadId);
      rmSync(join(this.store.home, "artifacts", m.threadId), { recursive: true, force: true });
    }
    this.dropMarks(stale.map((m) => m.threadId));
    const agentEvents = this.store.deleteAgentEventsBefore(cutoff);
    this.hintsDirty = true;
    this.log(`pruned ${stale.length} thread(s), ${agentEvents} stat row(s) older than ${days} day(s)`);
    return { dryRun, cutoff, threads: stale.length, bytes, agentEvents, oldest };
  }

  /** Plain substring search over questions and answers, newest threads first. Scans the JSONL files.
 * A scan longer than `budgetMs` returns what it found so far and marks `stats.truncated`. */
  search(
    q: string,
    limit = 20,
    opts: { budgetMs?: number; stats?: { scanned: number; elapsedMs: number; truncated: boolean }; channel?: string } = {},
  ): { meta: ThreadMeta; hits: { orderId: string; who: string; text: string; at: number }[] }[] {
    const started = performance.now();
    const channel = opts.channel;
    const fill = (scanned: number, truncated: boolean) => {
      const elapsedMs = performance.now() - started;
      this.stats.searchMs = elapsedMs;
      if (opts.stats) Object.assign(opts.stats, { scanned, elapsedMs, truncated });
    };
    if (!Number.isFinite(limit) || limit <= 0) {
      fill(0, false);
      return [];
    }
    const needle = q.toLowerCase();
    const budget = opts.budgetMs ?? 1_000;
    // Fast path: the FTS trigram index answers substring queries without touching the JSONL (#34).
    // Very short queries (below the trigram minimum) and any index failure fall back to the scan.
    if (needle.length >= 3) {
      try {
        const indexed = this.store.searchIndex(q, limit * 5, channel);
        if (!indexed.short) {
          const byThread = new Map<string, { meta: ThreadMeta; hits: { orderId: string; who: string; text: string; at: number }[] }>();
          const seenEvents = new Set<string>();
          for (const h of indexed.hits) {
            const meta = this.metas.get(h.threadId) ?? this.store.getThread(h.threadId);
            if (!meta) continue;
            if (channel && (meta.channel ?? DEFAULT_CHANNEL) !== channel) continue;
            if (seenEvents.has(h.eventId)) continue;
            seenEvents.add(h.eventId);
            const entry = byThread.get(h.threadId) ?? { meta, hits: [] };
            const i = h.text.toLowerCase().indexOf(needle);
            const start = Math.max(0, i - 60);
            entry.hits.push({ orderId: h.orderId, who: h.who, at: h.at, text: i < 0 ? h.text.slice(0, 160) : `${start ? "…" : ""}${h.text.slice(start, i + needle.length + 100)}` });
            byThread.set(h.threadId, entry);
          }
          const out = [...byThread.values()].sort((a, b) => b.meta.createdAt - a.meta.createdAt).slice(0, limit);
          fill(byThread.size, false);
          return out;
        }
      } catch {
        // Fall through to the JSONL scan.
      }
    }
    const out: { meta: ThreadMeta; hits: { orderId: string; who: string; text: string; at: number }[] }[] = [];
    let scanned = 0;
    for (const meta of this.store.allThreads()) {
      if (channel && (meta.channel ?? DEFAULT_CHANNEL) !== channel) continue;
      scanned++;
      const hits: { orderId: string; who: string; text: string; at: number }[] = [];
      for (const env of this.store.readEvents(meta.file)) {
        const ev = env.event;
        const [who, text] =
          ev.type === "order.created" ? [ev.order.from.address, ev.order.body] : ev.type === "order.replied" || ev.type === "order.reported" ? [this.registry.get(ev.agentId)?.address ?? ev.agentId, ev.text] : [undefined, undefined];
        if (!text || !who) continue;
        const i = text.toLowerCase().indexOf(needle);
        if (i < 0) continue;
        const start = Math.max(0, i - 60);
        hits.push({ orderId: env.orderId, who, at: env.at, text: `${start ? "…" : ""}${text.slice(start, i + needle.length + 100)}` });
      }
      if (hits.length) out.push({ meta, hits });
      if (out.length >= limit) break;
      if (performance.now() - started > budget) {
        fill(scanned, true);
        return out;
      }
    }
    fill(scanned, false);
    return out;
  }

  /**
   * Index Threads that predate search indexing and scan each existing Thread once for result reports.
   * Runs bounded batches at startup so upgrades converge without blocking the event loop.
   */
  /**
   * #255: fill the participant index for Threads written before it existed. Runs in the background
   * like the search backfill, is resumable, and uses the journal so every turn's asker counts.
   */
  backfillThreadParticipants(): void {
    try {
      const { completed, scanned } = this.store.backfillParticipants((file) => this.store.readEvents(file));
      if (scanned) this.log(`indexed participants for ${scanned} thread(s)${completed ? "" : " (continuing next start)"}`);
    } catch (err) {
      this.log(`participant backfill failed: ${(err as Error).message}`);
    }
  }

  backfillSearchIndex(): void {
    const batch = 200;
    let rounds = 0;
    const run = () => {
      let todo: ThreadMeta[];
      try {
        todo = this.store.threadsNeedingIndex(batch);
      } catch {
        return;
      }
      if (!todo.length) return;
      const started = performance.now();
      const who = (id: string) => this.registry.get(id)?.address ?? id;
      for (const m of todo) {
        try {
          for (const env of this.store.readEvents(m.file)) this.store.indexEvent(env, who);
          this.store.markSearchBackfilled(m.threadId);
        } catch {
          // An unreadable Thread must not stop the backfill; it remains eligible on the next start.
        }
      }
      this.log(`search index: backfilled ${todo.length} thread(s) in ${Math.round(performance.now() - started)}ms`);
      if (todo.length === batch && ++rounds < 20) setTimeout(run, 250).unref?.();
    };
    run();
  }

  /** Daily automatic pruning when `retention.days` is set. */
  private schedulePrune(): void {
    const days = this.config.retention.days;
    if (!days) return;
    const run = () => {
      try {
        this.prune(days, false);
      } catch (err) {
        this.log(`prune failed: ${(err as Error).message}`);
      }
    };
    this.pruneTimer = setTimeout(run, 60_000);
    this.pruneInterval = setInterval(run, 24 * 3600_000);
    this.pruneTimer.unref?.();
    this.pruneInterval.unref?.();
  }

  /** Pull-later queue: a Customer's daemon keeps trying until the origin Host is reachable again. */
  private schedulePulls(): void {
    for (const p of this.store.getKv<Array<{ a: Attachment; threadId: string }>>("pendingPulls") ?? []) {
      this.pendingPulls.set(`${p.threadId}:${p.a.id}`, p);
    }
    this.pullTimer = setInterval(() => void this.sweepPulls(), 30_000);
    this.pullTimer.unref?.();
  }

  private enqueuePull(a: Attachment, threadId: string): void {
    if (!a.host || a.host === this.host) return;
    const key = `${threadId}:${a.id}`;
    if (this.pendingPulls.has(key)) return;
    this.pendingPulls.set(key, { a, threadId });
    this.store.setKv("pendingPulls", [...this.pendingPulls.values()]);
  }

  async sweepPulls(): Promise<void> {
    if (this.stopped) return;
    // #186: a pull that never succeeds used to retry every 30 s forever, logging each time. Give up
    // after a bounded number of attempts and log once, so an offline origin cannot spam the log or
    // pin memory/serialized state forever.
    const MAX_ATTEMPTS = 240; // 240 × 30 s = 2 h
    for (const [key, p] of [...this.pendingPulls]) {
      if (this.stopped) return;
      try {
        await this.pullAttachment(p.a, p.threadId);
        if (this.stopped) return;
        this.pendingPulls.delete(key);
      } catch (err) {
        if (this.stopped) return;
        const attempts = (p.attempts ?? 0) + 1;
        if (attempts >= MAX_ATTEMPTS) {
          this.pendingPulls.delete(key);
          this.log(`giving up on attachment ${p.a.id} from ${p.a.host} after ${attempts} attempts: ${(err as Error).message}`);
          continue;
        }
        p.attempts = attempts;
        if (attempts === 1 || attempts % 20 === 0) this.log(`attachment ${p.a.id} still waiting for ${p.a.host} (attempt ${attempts}): ${(err as Error).message}`);
      }
    }
    this.store.setKv("pendingPulls", [...this.pendingPulls.values()]);
  }

  /** Delete staged uploads that never became part of an Order (default: older than 24 h). */
  cleanStagedArtifacts(maxAgeMs = 24 * 3600_000): number {
    const cutoff = Date.now() - maxAgeMs;
    let bytes = 0;
    for (const a of this.store.stagedArtifacts(cutoff)) {
      const path = this.artifactPath(a);
      if (existsSync(path)) {
        bytes += statSync(path).size;
        rmSync(path, { force: true });
      } else {
        // #186: the blob is already gone; drop the dead staged row instead of leaving a phantom
        // upload that `doctor` would report as "record but no file" forever.
        this.store.deleteArtifact(a.id);
      }
    }
    this.store.deleteStagedArtifacts(cutoff);
    return bytes;
  }

  /**
   * #186: artifact blobs no row points at (a deleted Thread, a restored backup, or a crash between
   * the write and the row). Read-only — it only reports, so a caller cannot lose a valid download by
   * accident. A blob whose name (`<id>-...`) still matches a live artifact row is never an orphan.
   */
  orphanArtifacts(): { dir: string; files: string[]; bytes: number } {
    const live = new Set(this.store.allArtifacts().map((a) => a.id));
    const files: string[] = [];
    let bytes = 0;
    const root = join(this.store.home, "artifacts");
    let dirs: string[];
    try {
      dirs = readdirSync(root);
    } catch {
      return { dir: root, files, bytes };
    }
    for (const sub of dirs) {
      const dir = join(root, sub);
      let names: string[];
      try {
        names = readdirSync(dir);
      } catch {
        continue;
      }
      for (const name of names) {
        const id = name.split("-")[0];
        if (id && live.has(id)) continue;
        const path = join(dir, name);
        try {
          if (statSync(path).isFile()) {
            files.push(path);
            bytes += statSync(path).size;
          }
        } catch {
          // vanished between listing and stat
        }
      }
    }
    return { dir: root, files, bytes };
  }

  /** #186: delete the orphan blobs `orphanArtifacts()` reported. Explicit (a person/cron decides). */
  collectOrphanArtifacts(): { removed: number; bytes: number } {
    const { files, bytes } = this.orphanArtifacts();
    let removed = 0;
    const touched = new Set<string>();
    for (const path of files) {
      try {
        rmSync(path, { force: true });
        removed++;
        touched.add(dirname(path));
      } catch {
        // keep going; a locked file is retried next run
      }
    }
    // An emptied `artifacts/<threadId>/` directory is left over too (#186); `_staging` is recreated
    // on demand, so an empty one may go as well. Only directories this run emptied are touched.
    for (const dir of touched) {
      try {
        if (!readdirSync(dir).length) rmdirSync(dir);
      } catch {
        // not empty any more, or already gone
      }
    }
    return { removed, bytes };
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

  private emitDaemons(): void {
    const list = this.daemons();
    this.emit("daemons", list);
    for (const ui of this.uis) ui.notify(Methods.daemonsChanged, list);
    // Children keep every Daemon's address so they can go direct while the Root is offline (ADR-0004).
    // Only addresses proven reachable from the Root are shared: a child behind Docker reports an
    // address nobody else can use, and broadcasting it broke every direct link once the Root was down (#75).
    if (this.isRoot) {
      const verified = list.map((d) => (d.host === this.host ? d : { ...d, url: this.verifiedAddress(d.host) ?? "" }));
      const rootAddresses = this.rootAddressesForPeers();
      for (const child of this.children.values()) {
        child.notify(Methods.daemonsChanged, verified);
        child.notify(Methods.rootMoved, { addresses: rootAddresses });
      }
    }
  }

  // -------------------------------------------------------------------------
  // Attachments (docs/specs/v4-1-attachments.md)
  // -------------------------------------------------------------------------

  attachmentLimits() {
    const a = this.config.attachments;
    return { maxBytes: a.maxMb * 1024 * 1024, threadMaxBytes: a.threadMaxMb * 1024 * 1024, maxCount: a.maxCount };
  }

  /** Keep the download name filesystem-safe; only the display name keeps the original. */
  static safeName(name: string): string {
    const base = name.split(/[\\/]/).pop() ?? "file";
    const safe = base.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "_").slice(0, 120);
    return safe || "file";
  }

  artifactPath(a: { id: string; name: string }, threadId?: string): string {
    return join(this.store.home, "artifacts", threadId ?? "_staging", `${a.id}-${Daemon.safeName(a.name)}`);
  }

  ensureArtifactDir(threadId?: string): string {
    const dir = join(this.store.home, "artifacts", threadId ?? "_staging");
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  /** A completed upload, before its Order exists. */
  registerStaged(input: { id: string; name: string; mime: string; size: number; sha256: string; uploader?: Party }): Attachment {
    const artifact: Attachment = { id: input.id, name: input.name, mime: input.mime, size: input.size, sha256: input.sha256, host: this.host };
    this.store.putArtifact({ id: input.id, name: input.name, mime: input.mime, size: input.size, sha256: input.sha256, host: this.host, createdAt: Date.now() });
    return input.uploader ? { ...artifact, uploader: input.uploader } : artifact;
  }

  /** Move staged blobs into the Thread's directory and return wire metadata. */
  commitAttachments(requested: Attachment[], threadId: string): Attachment[] {
    const staged = this.inspectAttachments(requested, threadId);
    this.moveAttachments(staged, threadId);
    return staged.map(attachmentMetadata);
  }

  private inspectAttachments(requested: Attachment[], threadId: string): StoredArtifact[] {
    const limits = this.attachmentLimits();
    if (requested.length > limits.maxCount) throw new RpcError("too_many_attachments", `at most ${limits.maxCount} attachments per Order`);
    let total = this.store.artifactsForThread(threadId).reduce((n, a) => n + a.size, 0);
    // Validate everything first: a rejected Order must not leave half the blobs in the Thread.
    return requested.map((req) => {
      const stored = this.store.getArtifact(req.id);
      if (!stored || stored.host !== this.host) throw new RpcError("bad_request", `unknown attachment ${req.id}`);
      if (stored.threadId && stored.threadId !== threadId) throw new RpcError("bad_request", `attachment ${req.id} belongs to another thread`);
      total += stored.size;
      if (total > limits.threadMaxBytes) throw new RpcError("attachment_too_large", "this Thread exceeds attachments.threadMaxMb");
      if (!stored.threadId && !existsSync(this.artifactPath(stored))) throw new RpcError("attachment_unavailable", `attachment ${req.id} is missing on this host`);
      return stored;
    });
  }

  private moveAttachments(staged: StoredArtifact[], threadId: string): void {
    for (const stored of staged) {
      if (!stored.threadId) {
        const to = this.artifactPath(stored, threadId);
        mkdirSync(dirname(to), { recursive: true });
        renameSync(this.artifactPath(stored), to);
        this.store.putArtifact({ ...stored, threadId });
      }
    }
  }

  /** Local blob for an attachment, if this Host holds it. */
  readArtifact(id: string): { artifact: Attachment; path: string } | undefined {
    const stored = this.store.getArtifact(id);
    if (!stored) return undefined;
    const path = this.artifactPath(stored, stored.threadId);
    if (!existsSync(path)) return undefined;
    return { artifact: { id: stored.id, name: stored.name, mime: stored.mime, size: stored.size, sha256: stored.sha256, host: stored.host }, path };
  }

  /** Absolute path the Barista can open (same Host only). */
  private attachmentPaths(order: Order): Record<string, string> {
    const out: Record<string, string> = {};
    for (const a of order.attachments ?? []) {
      const found = this.readArtifact(a.id);
      if (found) out[a.id] = found.path;
    }
    return out;
  }

  artifactOrigin(host: string): string | undefined {
    if (host === this.host) return `http://127.0.0.1:${this.config.port}`;
    const d = this.daemons().find((x) => x.host === host || x.displayName === host || x.aliases.includes(host));
    const url = d?.url ?? this.peerUrls.get(host);
    return url?.replace(/^ws(s?):\/\//, "http$1://").replace(/\/ws$/, "");
  }

  /** Fetch missing blobs from their origin Host before the Barista is told about the Order. */
  async pullAttachments(order: Order): Promise<void> {
    for (const a of order.attachments ?? []) await this.pullAttachment(a, order.threadId);
  }

  /** Pull one remote attachment into this Thread's directory (also used by the pull-later queue). */
  async pullAttachment(a: Attachment, threadId: string): Promise<void> {
    if (this.stopped) throw new RpcError("not_ready", "daemon is stopping");
    if (!a.host || a.host === this.host) return;
    const existing = this.store.getArtifact(a.id);
    if (existing?.threadId === threadId && existsSync(this.artifactPath(existing, threadId))) return;
    const base = this.artifactOrigin(a.host);
    if (!base) throw new Error(`origin host ${a.host} is not known to this daemon`);
    const res = await fetch(`${base}/api/artifacts/${encodeURIComponent(a.id)}`, {
      headers: this.config.token ? { authorization: `Bearer ${this.config.token}` } : {},
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) throw new Error(`origin ${a.host} returned HTTP ${res.status}`);
    const bytes = Buffer.from(await res.arrayBuffer());
    // Network completion from a stopped daemon must not modify a successor's Home.
    if (this.stopped) throw new RpcError("not_ready", "daemon is stopping");
    if (bytes.length !== a.size) throw new Error(`attachment ${a.id}: expected ${a.size} bytes, got ${bytes.length}`);
    const sha = createHash("sha256").update(bytes).digest("hex");
    if (sha !== a.sha256) throw new Error(`attachment ${a.id}: sha256 mismatch`);
    const path = this.artifactPath(a, threadId);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, bytes);
    this.store.putArtifact({ id: a.id, threadId, host: a.host, name: a.name, mime: a.mime, size: a.size, sha256: a.sha256, createdAt: Date.now() });
  }

  /** What the running process is actually using (for `cafe config diff`); never includes the token. */
  runtimeConfig() {
    const running = {
      mode: this.isRoot ? "root" : "daemon",
      host: this.host,
      displayName: this.config.displayName,
      port: this.config.port,
      advertise: this.config.advertise,
      root: this.config.root,
      router: this.config.router,
      retention: this.config.retention,
      attachments: this.config.attachments,
      discovery: this.config.discovery,
      // Report the CA fingerprint actually in force, so a fingerprint enrolled automatically at
      // startup does not show as a pending change (the file still lags until the next save).
      security: { ...this.config.security, tls: { ...this.config.security.tls, caFingerprint: this.tlsContext?.caFingerprint ?? this.config.security.tls.caFingerprint } },
    };
    // Saved-but-not-applied values, so the CLI and Web can say "restart required"
    // without reading config.yml themselves.
    return { ...running, pending: diffConfig(loadConfig(this.store.home), running) };
  }

  /** Machine-level checks for the Web Settings page; the CLI doctor adds extension/skill checks. */
  doctor(webStale = false, webBuildBehind = false): { ok: boolean; checks: { name: string; level: "ok" | "warn" | "fail"; detail: string; next?: string }[] } {
    const checks: { name: string; level: "ok" | "warn" | "fail"; detail: string; next?: string }[] = [];
    checks.push({ name: "daemon", level: "ok", detail: `${this.host}${this.isRoot ? " (hub)" : ""}, ${this.daemons().length} machine(s) known` });

    const configured = this.config.router.model;
    if (!configured) checks.push({ name: "router", level: "ok", detail: "rules (no router.model configured)", next: "cafe config set router.model <provider/model>" });
    else if (this.routerLoading) checks.push({ name: "router", level: "warn", detail: `loading ${configured}; Orders wait for it`, next: "cafe doctor (again in a moment)" });
    else if (this.router.name !== "llm" || this.routerModel !== configured) {
      checks.push({ name: "router", level: "fail", detail: `configured ${configured}, running ${this.routerModel ?? this.router.name}${this.lastRouterError ? ` (${this.lastRouterError})` : ""}`, next: `cafe router set ${configured}` });
    } else checks.push({ name: "router", level: "ok", detail: `llm (${configured})` });

    if (this.isRoot) checks.push({ name: "root", level: "ok", detail: "this machine is the hub" });
    else if (this.rootOnline) checks.push({ name: "root", level: "ok", detail: `hub ${this.config.root ?? "discovered"} online` });
    else checks.push({ name: "root", level: "warn", detail: "hub offline; cross-machine orders use direct links", next: "cafe root test" });

    const pending = this.runtimeConfig().pending;
    const restart = pending.filter((p) => p.mode === "restart-required");
    const hot = pending.filter((p) => p.mode === "hot");
    if (restart.length) checks.push({ name: "config", level: "warn", detail: `restart required: ${restart.map((p) => p.key).join(", ")}`, next: "cafe daemon restart" });
    else if (hot.length) checks.push({ name: "config", level: "warn", detail: `hot changes not applied: ${hot.map((p) => p.key).join(", ")}`, next: "cafe config apply" });
    else checks.push({ name: "config", level: "ok", detail: "config.yml matches the running daemon" });

    // The source check first: its next step (build, then restart) also covers a stale served build.
    if (webBuildBehind) checks.push({ name: "web", level: "warn", detail: "Web source files are newer than the last build; pages may show an older UI", next: "npm run build:web, then cafe daemon restart" });
    else if (webStale) checks.push({ name: "web", level: "warn", detail: "the build on disk is newer than the one served", next: "cafe daemon restart" });

    // v4-20 (#154): copies of another Host's open Orders whose owner has been away for long.
    try {
      const waiting = this.openCopies().filter((c) => c.mirror?.state === "waiting");
      if (waiting.length) {
        const oldest = waiting.reduce((a, b) => (a.mirror!.since <= b.mirror!.since ? a : b));
        const hosts = [...new Set(waiting.map((c) => c.owner))];
        const hours = Math.max(1, Math.round((Date.now() - oldest.mirror!.since) / 3_600_000));
        checks.push({
          name: "mirrors", level: "warn",
          detail: `${waiting.length} open cop${waiting.length === 1 ? "y waits" : "ies wait"} on ${hosts.length === 1 ? `${hosts[0]}, which` : `${hosts.length} Hosts; ${oldest.owner}`} has been away for ${hours} h; they are not counted as in progress`,
          next: `cafe threads --owned-by ${oldest.owner} --abandon-copies   (dry run; add --yes to set them aside here)`,
        });
      }
    } catch (err) {
      this.log(`mirror check failed: ${(err as Error).message}`);
    }

    // #186: a blob whose row is gone (restored backup / manual delete) is invisible otherwise.
    try {
      const orphans = this.store.reconcileArtifacts((a) => this.artifactPath(a, a.threadId)).missingBlob;
      if (orphans.length) {
        // #186: the file is gone, so "download it" cannot help. Name the Threads, and offer what does:
        // restore the files from a backup, or remove the Thread (a person decides; nothing is automatic).
        const threads = [...new Set(orphans.map((a) => a.threadId ?? "(staged upload)"))];
        const shown = threads.slice(0, 3);
        const firstThread = threads.find((id) => id !== "(staged upload)");
        checks.push({
          name: "artifacts", level: "warn",
          detail: `${orphans.length} attachment(s) have a record but no file, so they cannot be downloaded (in ${shown.join(", ")}${threads.length > shown.length ? `, +${threads.length - shown.length} more` : ""})`,
          next: firstThread ? `restore the files from a backup, or remove the Thread: cafe thread ${firstThread} --rm` : "restore the files from a backup; a staged upload is dropped automatically after a day",
        });
      }
    } catch (err) {
      this.log(`artifact reconcile failed: ${(err as Error).message}`);
    }
    // #186: a blob no row points at (deleted Thread / restored backup) still takes disk. Report it
    // without removing anything; `cafe artifacts gc` is the explicit action.
    try {
      const orphaned = this.orphanArtifacts();
      if (orphaned.files.length) checks.push({ name: "artifact-blobs", level: "warn", detail: `${orphaned.files.length} orphan attachment file(s), ${orphaned.bytes} bytes, no record points at them`, next: "cafe artifacts gc" });
    } catch (err) {
      this.log(`artifact orphan scan failed: ${(err as Error).message}`);
    }

    checks.push(this.tlsCheck());
    if (this.tlsContext) {
      if (this.isRoot) {
        const legacy = [...new Set([...Object.keys(this.config.knownDaemons), ...this.daemonRecords.keys()])]
          .filter((host) => host !== this.host && !this.store.getHostIdentityByHost(host));
        if (legacy.length) checks.push({
          name: "host-auth",
          level: "warn",
          detail: `these machines need Host enrollment: ${legacy.join(", ")}`,
          next: "upgrade them and create a one-use invitation on this Root for each Host",
        });
        else checks.push({ name: "host-auth", level: "ok", detail: "Host connections require an enrolled certificate" });
      } else if (this.config.root && this.tlsContext.network && !this.rootOnline) {
        checks.push({
          name: "host-auth",
          level: "warn",
          detail: "Root is offline. Direct links can use cached Host bindings until the peer certificate expires.",
          next: "restore the Root connection to refresh Host bindings and revocations",
        });
      }
      const refused = this.refusals();
      const trying = refused.filter((r) => r.recent);
      const stopped = refused.filter((r) => !r.recent);
      const who = (list: typeof refused) => list.map((r) => `${r.host}${r.version ? ` (cafe ${r.version})` : ""}`).join(", ");
      const ago = (at: number) => `${Math.max(1, Math.round((Date.now() - at) / 60_000))}m ago`;
      checks.push(
        trying.length
          ? {
              name: "tls-links",
              level: "fail",
              detail: `refusing plaintext links from ${who(trying)}; they stay off the network until they connect over TLS${stopped.length ? ` (also refused earlier: ${stopped.map((r) => `${r.host} ${ago(r.at)}`).join(", ")})` : ""}`,
              next: "on each: upgrade cafe, cafe config set security.mode tls, cafe daemon restart",
            }
          : stopped.length
            ? {
                name: "tls-links",
                level: "warn",
                detail: `refused a plaintext link from ${stopped.map((r) => `${r.host}${r.version ? ` (cafe ${r.version})` : ""} ${ago(r.at)}`).join(", ")}; not tried since (forgotten after ${Math.round(this.timing.refusedForgetMs / 3_600_000) || 1} h)`,
                next: "nothing to do unless that machine should join: then on it, upgrade cafe, cafe config set security.mode tls, cafe daemon restart",
              }
          : { name: "tls-links", level: "ok", detail: "every Daemon link uses TLS" },
      );
    }

    // #82: a supervised Barista that gave up says why, instead of only failing in its own log.
    for (const w of this.supervisor?.list() ?? []) {
      if (w.state !== "failed") continue;
      checks.push({ name: "barista", level: "fail", detail: `${w.dir}#${w.slot} (${w.agent}) gave up: ${w.lastError?.split("\n")[0] ?? "it kept exiting"} — log: ${w.log}`, next: `cafe barista start --dir ${w.dir}${w.agent !== "pi" ? ` --agent ${w.agent}` : ""}` });
    }

    // #66: the log is capped, but a person should still hear about a file that keeps hitting the cap.
    try {
      const logPath = join(this.store.home, "daemon.log");
      if (existsSync(logPath) && statSync(logPath).size > 15 * 1024 * 1024) {
        checks.push({ name: "log", level: "warn", detail: `daemon.log is ${Math.round(statSync(logPath).size / 1024 / 1024)} MB; past versions are in daemon.log.1`, next: "cafe daemon restart" });
      }
    } catch {
      // no log yet
    }

    const offline = this.daemons().filter((d) => d.host !== this.host && !d.online);
    if (offline.length) checks.push({ name: "machines", level: "warn", detail: `offline: ${offline.map((d) => d.displayName ?? d.host).join(", ")}`, next: "cafe daemon status" });
    else checks.push({ name: "machines", level: "ok", detail: "every known machine is online" });

    return { ok: !checks.some((c) => c.level === "fail"), checks };
  }

  /** TLS state for `cafe doctor` (v4-6 §10.3, #81A): mode, port, network, leaf expiry and SAN. */
  private tlsCheck(): { name: string; level: "ok" | "warn" | "fail"; detail: string; next?: string } {
    const st = this.tlsStatus();
    if (st.mode === "plaintext") {
      return { name: "tls", level: "warn", detail: "TLS is off (security.mode: plaintext): traffic between machines is not encrypted", next: "cafe config set security.mode tls && cafe daemon restart" };
    }
    const port = st.port ? `:${st.port}` : "(no TLS port)";
    if (!st.network) {
      const detail = `TLS on ${port}, but not on the network yet — not connecting to the hub until it is: ${st.waiting}`;
      if (/fingerprint/i.test(st.waiting ?? "")) {
        return { name: "tls", level: "fail", detail, next: "cafe root show (on the hub) and compare the CA fingerprint" };
      }
      if (this.tlsNeedsEnrollment) {
        return {
          name: "tls", level: "fail", detail,
          next: "On the Root, run `cafe host invite`. Here, run `cafe connect <root> --invite <code>`, then `cafe daemon restart`.",
        };
      }
      return { name: "tls", level: "fail", detail, next: "cafe root test" };
    }
    try {
      const leaf = new X509Certificate(this.tlsContext!.current().cert);
      const days = Math.floor((Date.parse(leaf.validTo) - Date.now()) / 86_400_000);
      // Every address another machine may dial, not just `advertise` (#91): a leaf missing the VPN
      // address passed this check while the child behind the VPN failed with "IP address mismatch".
      const missing = missingSans(this.tlsContext!.current().cert, this.desiredSans());
      const base = `on ${port}, ca ${st.caFingerprint?.slice(0, 11)}…, leaf valid ${days} more days`;
      if (days < 21) return { name: "tls", level: "warn", detail: `${base} (renews automatically within 21 days; renewal has not happened yet)`, next: "cafe daemon renew-cert" };
      if (missing.length) {
        return {
          name: "tls",
          level: "warn",
          detail: `${base}, but the leaf does not name ${missing.join(", ")} (machines dialling ${missing.length > 1 ? "those addresses" : "that address"} are refused; it renews within ${Math.round(this.timing.leafCheckIntervalMs / 60_000) || 1} min)`,
          next: "cafe daemon renew-cert",
        };
      }
      return { name: "tls", level: "ok", detail: base };
    } catch (err) {
      return { name: "tls", level: "warn", detail: `TLS on ${port}; cannot read the leaf: ${(err as Error).message}`, next: "cafe daemon renew-cert" };
    }
  }

  private localChildren(threadId: string, limit: number, beforeId?: string): ThreadMeta[] {
    return this.store.listThreadsByParent(threadId, limit, beforeId).map((meta) => this.summaryMeta(this.metas.get(meta.threadId) ?? meta));
  }

  private localTaskChildren(threadId: string, orderId: string, limit = 10_001): ThreadMeta[] {
    // `order.created`/`order.closed` are written to SQLite synchronously, so the row carries the
    // durable lifecycle status; an in-memory meta may still hold an earlier snapshot of it.
    return this.store.listThreadsByParentOrder(threadId, orderId, limit).map((meta) => {
      const live = this.metas.get(meta.threadId);
      return this.summaryMeta(live
        ? { ...meta, lastActivityAt: Math.max(meta.lastActivityAt ?? 0, live.lastActivityAt ?? 0) }
        : meta);
    });
  }

  /**
   * #134: children page with an explicit `(createdAt, threadId)` cursor so same-millisecond
   * children are not skipped across a page boundary, and `nextCursor` lets a client reach past the
   * first page instead of reading `partial: true` with no next step.
   */
  async childView(threadId: string, limit: number, beforeId?: string): Promise<{ children: ThreadMeta[]; partial: boolean; nextCursor?: string }> {
    const pageLimit = Math.max(1, Math.min(limit, 200));
    const localPage = this.localChildren(threadId, pageLimit + 1, beforeId);
    const localPartial = localPage.length > pageLimit;
    const local = localPage.slice(0, pageLimit);
    // `all` is the probe page (limit + 1) so `hasMore` is truthful; only `pageLimit` rows go out.
    const pageOf = (all: ThreadMeta[], partial: boolean) => ({
      children: all.slice(0, pageLimit),
      partial: partial || all.length > pageLimit,
      ...(all.length > pageLimit ? { nextCursor: all[pageLimit - 1]!.threadId } : {}),
    });
    if (this.isRoot) return pageOf(localPage, localPartial);
    const parent = this.metas.get(threadId) ?? this.store.getThread(threadId);
    if (parent?.from.host !== this.host || !this.rootOnline || !this.rootSupports("team-child-view")) {
      return { children: local, partial: true, ...(local.length ? { nextCursor: local[local.length - 1]!.threadId } : {}) };
    }
    try {
      const remote = await this.uplink!.request<ThreadMeta[]>("thread/children", { threadId, limit: pageLimit + 1, ...(beforeId ? { beforeId } : {}) }, 2000);
      const byId = new Map(localPage.map((child) => [child.threadId, child]));
      for (const child of remote) if (child.from.host !== this.host || !byId.has(child.threadId)) byId.set(child.threadId, child);
      const all = [...byId.values()].sort((a, b) => b.createdAt - a.createdAt || (a.threadId < b.threadId ? 1 : -1));
      return pageOf(all, localPartial || all.length > pageLimit);
    } catch {
      return { children: local, partial: true, ...(local.length ? { nextCursor: local[local.length - 1]!.threadId } : {}) };
    }
  }

  /** Whether the selected Order was created in this Thread, including earlier turns. */
  hasOrder(threadId: string, orderId: string): boolean {
    return this.findParentOrder(orderId, threadId)?.threadId === threadId;
  }

  private taskOrderMeta(threadId: string, orderId: string): ThreadMeta | undefined {
    const meta = this.metas.get(threadId) ?? this.store.getThread(threadId);
    if (!meta || meta.orderId === orderId) return meta;
    const order = this.findParentOrder(orderId, threadId);
    const closed = this.closingEvent(threadId, orderId)?.event;
    if (order?.threadId !== threadId || closed?.type !== "order.closed") return undefined;
    const reported = this.store.findLastEvent(meta.file, (env) => env.orderId === orderId && env.event.type === "order.reported");
    // #237: `meta.finalReplyAt` describes the latest turn; this projection is about an exact
    // (possibly earlier) Order, so read that Order's own last final reply from the journal.
    const ownFinal = this.store.findLastEvent(meta.file, (env) =>
      env.orderId === orderId && orderReplyView(env.event)?.final === true);
    return {
      ...meta,
      orderId,
      from: order.from,
      origin: order.origin,
      status: closed.status,
      reportedOrderId: reported ? orderId : undefined,
      ...(ownFinal ? { finalReplyAt: ownFinal.at } : { finalReplyAt: undefined }),
    };
  }

  /** Waiters read reports after the terminal Order stream has ended. */
  async orderResult(threadId: string, orderId: string) {
    return (await this.readOrderResult(threadId, orderId))?.result;
  }

  /** WS readers bind the entire result to the caller's already-authorized journal. */
  private async readOrderResult(threadId: string, orderId: string, authorized?: ThreadMeta) {
    const authorizedFile = authorized?.file;
    let meta = this.taskOrderMeta(threadId, orderId);
    if (!meta || (authorizedFile !== undefined && meta.file !== authorizedFile)) return undefined;
    if (!this.isRoot && this.rootOnline && this.rootSupports("team-child-view") && meta.from.host === this.host && meta.from.id.startsWith("cli:")) {
      await this.catchUpReports(meta, orderId);
      meta = this.taskOrderMeta(threadId, orderId) ?? meta;
      if (authorizedFile !== undefined && meta.file !== authorizedFile) return undefined;
    }
    // `--order` / `/result?orderId=` describe that Order only; the Thread-scoped projection is for
    // list/detail of the latest turn.
    const events = this.store.readOrderEvents(meta.file, orderId);
    const replies = events.flatMap(({ event, at, eventId }) => {
      const reply = orderReplyView(event);
      return reply?.final
        ? [{ agentId: reply.agentId, ...(this.registry.get(reply.agentId)?.address ? { address: this.registry.get(reply.agentId)!.address } : {}), eventId, text: reply.text, at, final: true as const, ...(reply.source ? { source: reply.source } : {}) }]
        : [];
    });
    const reports = events.flatMap(({ event }) =>
      event.type === "order.reported" ? [{ agentId: event.agentId, text: event.text }] : [],
    );
    const finalReplyAt = replies.at(-1)?.at ?? meta.finalReplyAt;
    const taskStatus = projectTaskStatus({ ...meta, finalReplyAt }, this.localTaskChildren(threadId, orderId), false);
    // r55 (#291): who asked and what, from the same read (the HTTP view prints it; agent RPCs ignore it).
    const created = events.find(({ event }) => (event.type === "order.created" || event.type === "order.replaced") &&
      event.order.threadId === threadId && event.order.orderId === orderId)?.event;
    const order = created?.type === "order.created" || created?.type === "order.replaced"
      ? { from: created.order.from.address, body: created.order.body } : undefined;
    const result = { status: meta.status, taskStatus, finalReplyAt, replies, reports, ...(order ? { order } : {}) };
    const declines = authorized
      ? events.flatMap(({ event }) =>
        event.type === "order.declined" ? [{ agentId: event.agentId, ...this.declinerAddress(event.agentId, authorized), reason: event.reason, ...(event.unavailable ? { unavailable: true, ...(typeof event.started === "boolean" ? { started: event.started } : {}) } : {}) }] : [])
      : [];
    return { result, declines };
  }

  async projectTaskMeta(meta: ThreadMeta, includeRemote = true): Promise<ThreadMeta> {
    const [projected] = await this.projectTaskMetas([meta]);
    if (!includeRemote) return projected;
    const display = await this.childView(meta.threadId, 200);
    return display.partial ? { ...projected, childrenPartial: true } : projected;
  }

  async projectTaskMetas(metas: ThreadMeta[]): Promise<ThreadMeta[]> {
    const parents = this.isRoot ? [] : metas.filter((meta) => meta.from.host === this.host);
    let remote = new Map<string, { taskStatus?: ThreadMeta["taskStatus"]; pendingChildren?: number; childrenPartial: boolean; reportedOrderId?: string }>();
    if (!this.isRoot && this.rootOnline && this.rootSupports("team-child-view") && parents.length) {
      try {
        const rows = await this.uplink!.request<Array<{ threadId: string; orderId: string; taskStatus?: ThreadMeta["taskStatus"]; pendingChildren?: number; childrenPartial: boolean; reportedOrderId?: string }>>(
          Methods.threadTaskStatuses,
          { parents: parents.map(({ threadId, orderId }) => ({ threadId, orderId })) },
          3000,
        );
        remote = new Map(rows.map((row) => [`${row.threadId}:${row.orderId}`, row]));
      } catch {
        // A list must remain bounded when the Root cannot answer. Fall back to local evidence below.
      }
    }
    // Read the current turn after the Root RPC: a parent can advance while we wait.
    const missing = new Set(metas.map(({ threadId }) => threadId).filter((id) => !this.metas.has(id)));
    const stored = this.store.currentOrderIds([...missing]);
    return metas.map((meta) => {
      const live = this.metas.get(meta.threadId);
      const threadScoped = (live ? live.orderId : stored.get(meta.threadId)) === meta.orderId;
      // Only persisted child facts feed the reducers. Rendering a child here adds
      // reply clipping and clarification journal reads whose output is discarded.
      const children = threadScoped
        ? this.store.listThreadsByParent(meta.threadId, 10_000)
        : this.store.listThreadsByParentOrder(meta.threadId, meta.orderId);
      const partial = threadScoped && children.length >= 10_000;
      const localStatus = threadScoped
        ? projectThreadTaskStatus(meta, children, partial)
        : projectTaskStatus(meta, children, false);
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
        : this.isFrontDoorOrder(meta) ? (localDelegated > 0 ? "delegated" as const : "self" as const) : undefined;
      const projected = remote.get(`${meta.threadId}:${meta.orderId}`);
      if (projected) {
        // The Root sees every Host's children, so its answer wins when it has one. Local evidence only
        // fills a status Root omitted (work created here that has not synced yet) or a view Root
        // called incomplete.
        let taskStatus = projected.taskStatus;
        if (taskStatus === undefined || (projected.childrenPartial === true && localStatus)) taskStatus = localStatus ?? taskStatus;
        if ((meta.reportedOrderId === meta.orderId || projected.reportedOrderId === meta.orderId) && taskStatus !== "working" && taskStatus !== "unknown") taskStatus = "done";
        const pendingChildren = projected.childrenPartial === false && projected.pendingChildren !== undefined ? projected.pendingChildren : localPending ?? projected.pendingChildren;
        return { ...this.summaryMeta(meta), ...projected, ...(taskStatus ? { taskStatus } : {}), ...(pendingChildren !== undefined ? { pendingChildren } : {}), ...(localDelegated !== undefined ? { delegatedChildren: localDelegated } : {}), ...(localDelegation ? { delegationTarget: localDelegation } : {}) };
      }
      if (localStatus) return { ...this.summaryMeta(meta), taskStatus: localStatus, ...(localPending !== undefined ? { pendingChildren: localPending } : {}), ...(localDelegated !== undefined ? { delegatedChildren: localDelegated } : {}), ...(localDelegation ? { delegationTarget: localDelegation } : {}) };
      if (localDelegated !== undefined) return { ...this.summaryMeta(meta), delegatedChildren: localDelegated, ...(localDelegation ? { delegationTarget: localDelegation } : {}) };
      return this.summaryMeta(meta);
    });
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
      const roster = this.teamRecords.get(rosterKey({ host: rec.host, team: rec.team, channel: rec.teamChannel }));
      const member = roster?.members.find((m) => m.name === (rec.member ?? rec.name));
      if (member ? isOrchestratorDuty(member.duty) : isOrchestratorDuty(rec.duty)) return true;
    }
    return (meta.reason ?? "").includes("front door");
  }

  /** Linked children still in an open state (routing/delivering/working), excluding unanswered clarifications. */
  private pendingChildCount(children: ThreadMeta[]): number {
    return children.filter((child) => (!child.clarification || child.turns > 1) &&
      (child.status === "routing" || child.status === "delivering" || child.status === "working")).length;
  }

  /**
   * #244: whether a clarification can still be answered right now. Derived on every read so a
   * member that comes back makes an `expired` clarification `awaiting` again without a repair job.
   * Only the Host that holds the Thread can judge this (it owns the registry for local members and
   * the roster evidence for remote ones), and a read on another Host does not fabricate a verdict.
   */
  private clarificationState(meta: ThreadMeta): { state: "awaiting" | "accepted" | "expired"; expiredReason?: "asker_offline" | "parent_cancelled" } {
    if (!meta.clarification) return { state: "awaiting" };
    if (meta.turns > 1) return { state: "accepted" };
    if (this.answeredClarification(meta)) return { state: "accepted" };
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

  /** #294: the parent Order of a clarification was cancelled (its answer can no longer be used). */
  private parentCancelled(parent: { threadId: string; orderId: string }): boolean {
    const close = this.closingEvent(parent.threadId, parent.orderId);
    return close?.event.type === "order.closed" && close.event.status === "cancelled";
  }

  /** An answer Order is journaled for this clarification (the durable acceptance record). */
  private answeredClarification(meta: ThreadMeta): boolean {
    return !!this.store.findLastEvent(meta.file, ({ event }) => event.type === "order.created" && !!event.order.clarificationRecipient);
  }

  /** List views need the latest outcome, not the whole reply text. */
  /** #244: a copy of `meta` carrying the derived clarification state, if it has a clarification. */
  private withClarificationState(meta: ThreadMeta): ThreadMeta {
    const withState = meta.clarification ? { ...meta, clarification: { ...meta.clarification, ...this.clarificationState(meta) } } : meta;
    // v4-20: every read path (lists, snapshot, detail, the live UI push) goes through here, so a
    // copy waiting on an offline owner never flickers back to "in progress".
    const mirror = this.mirrorOf(meta);
    if (mirror) return { ...withState, mirror };
    if (withState.mirror) {
      const { mirror: _drop, ...rest } = withState;
      return rest;
    }
    return withState;
  }

  // ---- v4-20: copies of another Host's open Order (#154 step 2) --------------------------------

  private hostSeenCache?: Record<string, number>;
  private hostSeenWritten = new Map<string, number>();
  /** Child: the Root's view of which Hosts are online (from `daemons/changed`). */
  private rootDaemonsOnline = new Map<string, boolean>();
  private mirrorMarks?: Record<string, { orderId: string; owner: string; markedAt: number; by: string }>;

  private hostSeenMap(): Record<string, number> {
    return (this.hostSeenCache ??= { ...(this.store.getKv<Record<string, number>>("hostSeen") ?? {}) });
  }

  /** Local clock only; at most one write a minute per Host unless `force` (a disconnect). */
  private noteHostSeen(host: string | undefined, force = false, at = Date.now()): void {
    if (!host || host === this.host || this.stopped) return;
    const now = Date.now();
    if (!force && now - (this.hostSeenWritten.get(host) ?? 0) < 60_000) return;
    const map = this.hostSeenMap();
    if ((map[host] ?? 0) >= at) return;
    this.hostSeenWritten.set(host, now);
    map[host] = at;
    try {
      this.store.setKv("hostSeen", map);
    } catch {
      // the store is closing; the in-memory value still answers until then
    }
  }

  /** When this Host last saw `host`; never seen (or before this feature) → this daemon's start. */
  private lastSeenOf(host: string): number {
    return this.hostSeenMap()[host] ?? this.startedAt;
  }

  /** Is the owner online? A child without its Root cannot know (`unknown` never makes a copy wait). */
  ownerState(host: string): "online" | "offline" | "unknown" {
    if (host === this.host) return "online";
    if (this.isRoot) return this.daemonRecords.get(host)?.online ? "online" : "offline";
    if (!this.rootOnline) return "unknown";
    if (host === this.rootHost) return "online";
    return this.rootDaemonsOnline.get(host) ? "online" : "offline";
  }

  private marks(): Record<string, { orderId: string; owner: string; markedAt: number; by: string }> {
    return (this.mirrorMarks ??= { ...(this.store.getKv<Record<string, { orderId: string; owner: string; markedAt: number; by: string }>>("abandonedMirrors") ?? {}) });
  }

  private saveMarks(): void {
    try {
      this.store.setKv("abandonedMirrors", this.marks());
    } catch {
      // closing store
    }
  }

  private dropMarks(threadIds: string[]): void {
    const marks = this.marks();
    let changed = false;
    for (const id of threadIds) if (marks[id]) { delete marks[id]; changed = true; }
    if (changed) this.saveMarks();
  }

  /** The derived `ThreadMeta.mirror`, or undefined for a Thread this Host owns / that is not open. */
  /** Rows from before `orderHost` existed: read the current Order's owner from the journal once. */
  private legacyOwners = new Map<string, string | undefined>();
  private ownerOf(meta: ThreadMeta): string | undefined {
    if (meta.orderHost) return meta.orderHost;
    if (!meta.from?.host || meta.from.host === this.host) return meta.from?.host;
    const key = `${meta.threadId}:${meta.orderId}`;
    if (!this.legacyOwners.has(key)) {
      let host: string | undefined;
      try {
        host = this.findParentOrder(meta.orderId, meta.threadId)?.from.host;
      } catch {
        host = undefined;
      }
      this.legacyOwners.set(key, host ?? meta.from.host);
      if (this.legacyOwners.size > 2_000) this.legacyOwners.delete(this.legacyOwners.keys().next().value!);
    }
    return this.legacyOwners.get(key);
  }

  mirrorOf(meta: ThreadMeta): ThreadMeta["mirror"] {
    // Old rows may lack fields (#212's tolerance applies here too).
    const owner = this.ownerOf(meta);
    if (!owner || owner === this.host) return undefined;
    const mark = this.marks()[meta.threadId];
    const open = meta.status === "routing" || meta.status === "delivering" || meta.status === "working";
    if (!open) {
      // Lazy cleanup: a mark outlives nothing once its copy closed.
      if (mark) this.dropMarks([meta.threadId]);
      return undefined;
    }
    const state = this.ownerState(owner);
    // The judgement uses the daemon's start as a grace for a Host never recorded; the person is
    // shown the best evidence of the owner's last news instead (the copy's own last activity).
    const seen = this.hostSeenMap()[owner];
    const since = seen ?? meta.lastActivityAt ?? meta.createdAt;
    if (mark && mark.orderId !== meta.orderId) this.dropMarks([meta.threadId]);
    else if (mark && state !== "online") return { owner, state: "set_aside", since, setAsideAt: mark.markedAt };
    if (state !== "offline") return undefined;
    const forgotten = this.forgotten.has(owner);
    if (!forgotten && Date.now() - this.lastSeenOf(owner) < this.timing.mirrorStaleMs) return undefined;
    return { owner, state: "waiting", since, ...(forgotten ? { forgotten: true } : {}) };
  }

  /** Every open copy this Host holds, with its derived mirror state (doctor, bulk set-aside). */
  private openCopies(): Array<{ meta: ThreadMeta; owner: string; mirror: ThreadMeta["mirror"] }> {
    const out: Array<{ meta: ThreadMeta; owner: string; mirror: ThreadMeta["mirror"] }> = [];
    let cursor: { createdAt: number; threadId: string } | undefined;
    while (true) {
      const page = this.store.openThreadsPage(1000, cursor);
      if (!page.length) break;
      for (const stored of page) {
        const meta = this.metas.get(stored.threadId) ?? stored;
        const owner = this.ownerOf(meta);
        if (!owner || owner === this.host) continue;
        out.push({ meta, owner, mirror: this.mirrorOf(meta) });
      }
      const last = page.at(-1)!;
      cursor = { createdAt: last.createdAt, threadId: last.threadId };
    }
    return out;
  }

  /**
   * v4-20: set this Host's copy of another Host's open Order aside. Local, reversible, and never an
   * event: the owner is not told, nothing is closed, and the owner coming back makes it live again.
   */
  abandonCopy(threadId: string, by = "local"): { threadId: string; owner: string; at: number } {
    const meta = this.metas.get(threadId) ?? this.store.getThread(threadId);
    if (!meta) throw new RpcError("not_found", `unknown thread ${threadId}`);
    const owner = this.ownerOf(meta);
    if (!owner || owner === this.host) throw new RpcError("owned_here", "this Host owns that Order; cancel it instead (cafe cancel)");
    const mirror = this.mirrorOf(meta);
    if (mirror?.state === "set_aside") return { threadId, owner, at: mirror.setAsideAt! };
    if (!(meta.status === "routing" || meta.status === "delivering" || meta.status === "working")) throw new RpcError("not_open", "that copy is not open");
    const state = this.ownerState(owner);
    if (state === "online") throw new RpcError("host_online", `${owner} is online; cancel it there (\`cafe cancel ${threadId}\` on ${owner})`);
    if (state === "unknown") throw new RpcError("owner_unknown", `this Host cannot tell whether ${owner} is online while its Root is offline; try again once the Root is back`);
    if (mirror?.state !== "waiting") {
      throw new RpcError("not_waiting", `${owner} was seen ${Math.round((Date.now() - this.lastSeenOf(owner)) / 60_000)} min ago; a copy can be set aside once its owner has been away for ${Math.round(this.timing.mirrorStaleMs / 3_600_000)} h (or the Host was removed)`);
    }
    const at = Date.now();
    this.marks()[threadId] = { orderId: meta.orderId, owner, markedAt: at, by };
    this.saveMarks();
    this.log(`set aside copy ${threadId} (Order ${meta.orderId} owned by ${owner}, ${by})`);
    // No event exists to push; the caller (CLI/Web) re-reads the Thread.
    return { threadId, owner, at };
  }

  /** v4-20 bulk form: every waiting copy owned by `host`; a dry run unless `yes`. */
  abandonCopies(host: string, yes: boolean): { host: string; threads: string[]; applied: boolean } {
    const threads = this.openCopies().filter((c) => c.owner === host && c.mirror?.state === "waiting").map((c) => c.meta.threadId);
    if (yes) for (const id of threads) this.abandonCopy(id, "bulk");
    return { host, threads, applied: yes };
  }


  summaryMeta(meta: ThreadMeta): ThreadMeta {
    const all = meta.replies ?? [];
    const kept = all.slice(-3);
    const clipped = kept.some((r) => String(r.text ?? "").length > 160);
    // r55 (#292): a report of an earlier turn is not this turn's conclusion; the list omits it.
    const { finalReport: _stored, ...state } = this.withClarificationState(meta);
    return {
      ...state,
      replies: kept.map((r) => {
        const text = String(r.text ?? "");
        return { ...r, text: text.length > 160 ? `${text.slice(0, 159)}…` : text };
      }),
      // #212: say when the list view is not the whole story, so a clipped reply is not read as final.
      ...(clipped ? { repliesTruncated: true } : {}),
      ...(all.length > kept.length ? { repliesOmitted: all.length - kept.length } : {}),
      declines: (meta.declines ?? []).slice(-3).map((d) => {
        const reason = String(d.reason ?? "");
        return { ...d, reason: reason.length > 160 ? `${reason.slice(0, 159)}…` : reason };
      }),
      // #292: the list keeps the conclusion visible, clipped like a reply but with its full length.
      ...(meta.finalReport && currentFinalReport(meta) ? { finalReport: meta.finalReport.text.length > 600
        ? { ...meta.finalReport, text: `${meta.finalReport.text.slice(0, 599)}…`, truncated: true, length: meta.finalReport.length ?? meta.finalReport.text.length }
        : meta.finalReport } : {}),
    };
  }

  snapshot(channel?: string) {
    const started = performance.now();
    const result = {
      host: this.host,
      displayName: this.displayName,
      aliases: this.hostAliases,
      isRoot: this.isRoot,
      rootOnline: this.rootOnline,
      router: this.router.name,
      ...(this.routerModel ? { routerModel: this.routerModel } : {}),
      ...(this.lastRouterError ? { routerError: this.lastRouterError } : {}),
      registryVersion: this.registry.version,
      features: [...this.features()],
      agents: this.registry.all(),
      daemons: this.daemons(),
      threads: (channel ? this.store.listThreadsIn(channel, 200) : this.store.listThreads(200)).map((m) => this.summaryMeta(m)),
    };
    this.stats.snapshotMs = performance.now() - started;
    return result;
  }

  private async catchUpReports(meta: ThreadMeta, orderId?: string): Promise<void> {
    const link = this.uplink!;
    try {
      const reports = await link.request<ThreadEnvelope[]>("thread/reports", { threadId: meta.threadId, orderId }, 2000);
      for (const env of reports) {
        if (env.threadId !== meta.threadId || (orderId && env.orderId !== orderId) || env.event.type !== "order.reported") continue;
        if (!this.store.findLastEvent(meta.file, (event) => event.eventId === env.eventId)) this.recordEvent(env, { from: link, skipTrack: true });
      }
    } catch {
      // Local reports remain readable while Root is unavailable.
    }
  }

  async linkedThreadDetail(threadId: string, opts: { limit?: number; before?: string; heartbeats?: boolean }) {
    const local = this.thread(threadId, opts);
    if (this.isRoot || !this.rootOnline || !this.rootSupports("team-child-view")) return local;
    if (!local || (local.meta.parentThreadId && local.meta.from.host !== this.host)) {
      try {
        return await this.uplink!.request<ReturnType<Daemon["thread"]>>("thread/linked-detail", { threadId, ...opts }, 2000) ?? local;
      } catch {
        return local;
      }
    }
    if (local.meta.from.host === this.host && local.meta.from.id?.startsWith("cli:")) {
      await this.catchUpReports(local.meta);
      return this.thread(threadId, opts);
    }
    return local;
  }

  thread(threadId: string, opts: { limit?: number; before?: string; heartbeats?: boolean } = {}) {
    const meta = this.metas.get(threadId) ?? this.store.getThread(threadId);
    if (!meta) return undefined;
    // A default page rather than the whole JSONL: the Web UI, SSE replay and `cafe thread` all hit this
    // path, and parsing a long Thread whole blocked the event loop (#31). Callers that truly need
    // everything page backwards from the end.
    const limit = opts.limit === undefined ? DEFAULT_THREAD_PAGE : Math.max(1, opts.limit);
    const page = this.store.readEventsPage(meta.file, limit, opts.before, { heartbeats: opts.heartbeats === true });
    // #153: tell a viewer how many legacy heartbeat rows the default page skipped, so a long
    // Thread's hidden history is not silently invisible.
    // #291: the summary is a short title; a reader needs the first Order's whole body even when this
    // page starts later. It is the journal's first event, read from the head of the file.
    const onPage = page.events.some((e) => e.event.type === "order.created" && e.event.order.turn === 1);
    let head: ThreadEnvelope | undefined;
    if (!onPage) {
      try {
        head = this.store.readEventsFromOffset(meta.file, 0, 256 * 1024, 4).events
          .find((e) => e.event.type === "order.created" && e.event.order.turn === 1);
      } catch { /* no journal (legacy or deleted): the summary stands in */ }
    }
    const openingBody = head?.event.type === "order.created" ? head.event.order.body : undefined;
    return { meta, ...page, ...(openingBody !== undefined ? { openingBody } : {}) };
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
    if (live && live.status === "open") return undefined;
    const meta = this.metas.get(threadId) ?? this.store.getThread(threadId);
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
    clearInterval(this.hintsTimer);
    clearInterval(this.linkSweep);
    clearTimeout(this.pruneTimer);
    clearInterval(this.pruneInterval);
    clearInterval(this.pullTimer);
    clearInterval(this.stagingTimer);
    clearInterval(this.digestTimer);
    clearInterval(this.followupProjectionTimer);
    clearInterval(this.lagTimer);
    clearInterval(this.leafTimer);
    clearTimeout(this.enrolTimer);
  }

  stop(): void {
    this.stopped = true;
    for (const claim of this.terminalClaims.values()) clearTimeout(claim.timer);
    for (const stop of this.linkWatchers) stop();
    this.linkWatchers.clear();
    this.registry.removeAllListeners();
    this.removeAllListeners();
    this.clearBackgroundTimers();
    for (const t of this.tracking.values()) {
      for (const timer of t.timers.values()) clearTimeout(timer);
      if (t.deadline) clearTimeout(t.deadline);
      if (t.grace) clearTimeout(t.grace);
    }
    // A failed recovery may have been caused by a persistent write error. Do not let a second
    // write failure retain the connection or leave scheduled Order work behind.
    try {
      this.flushMetas();
      this.store.setKv("pendingPulls", [...this.pendingPulls.values()]);
    } finally {
      for (const l of this.links.values()) l.ws.close();
      this.uplinkSocket?.close();
      for (const p of this.agents.values()) p.close();
      for (const p of this.children.values()) p.close();
      this.store.close();
    }
  }
}

/**
 * #247: build the `cafe connect` commands shown in the Web's "join another machine" block.
 *
 * One one-use invite exists, so at most ONE command may carry it: repeating it on every address
 * looked like "four commands to try", and the first failed attempt could consume the redemption and
 * strand the rest. The first address gets the ticket; later ones say how to mint a fresh one.
 */
export function joinCommandsFor(input: {
  addresses: string[];
  token: string;
  inviteCode?: string;
  caFingerprint?: string;
}): string[] {
  return input.addresses.map((address, i) => {
    const invite = input.inviteCode
      ? (i === 0 ? ` --invite ${input.inviteCode}` : "")
      : " --invite <code from cafe host invite>";
    return `cafe connect ${address} --token ${input.token}${invite}${input.caFingerprint ? ` --ca-fingerprint ${input.caFingerprint}` : ""}`;
  });
}

/** The addresses another machine can try to join this Root at (#95); see `Daemon.joinHint()`. */
export function joinAddresses(o: { advertise?: string; port: number; tlsPort?: number; lan: string[] }): { addresses: string[]; advertised: boolean } {
  const port = o.tlsPort || o.port;
  if (o.advertise) {
    const address = hostWithPort(o.advertise, port);
    // An explicit public port may be forwarded by NAT. Keep it as a candidate, and include
    // the TLS listener when the old advertised address explicitly names the main port.
    const namesMainPort = address === hostWithPort(bareHost(address), o.port);
    const tlsAddress = hostWithPort(bareHost(address), port);
    return { addresses: namesMainPort && tlsAddress !== address ? [tlsAddress, address] : [address], advertised: true };
  }
  const lan = o.lan.length ? o.lan : ["127.0.0.1"];
  return { addresses: lan.map((a) => hostWithPort(a, port)), advertised: false };
}

export function lanAddress(): string {
  for (const list of Object.values(networkInterfaces())) {
    for (const ni of list ?? []) if (ni.family === "IPv4" && !ni.internal) return ni.address;
  }
  return "127.0.0.1";
}

/** Does this look like `host:port` (rather than a bare host or an IPv6 address)? */
function hasPort(addr: string): boolean {
  if (addr.startsWith("[")) return /^\[[^\]]+\]:\d+$/.test(addr);
  return /^[^:]+:\d+$/.test(addr);
}

/**
 * `advertise` may be a bare host or already carry a port. Appending `:port` unconditionally produced
 * `ws://127.0.0.1:4801:4801`, which was then persisted as a child's `root:` and killed it on boot (#76).
 */
export function hostWithPort(addr: string, port: number): string {
  return hasPort(addr) ? addr : `${addr}:${port}`;
}

/** `advertise` without any port it carries (the TLS address uses the TLS port instead). */
export function bareHost(addr: string): string {
  if (!hasPort(addr)) return addr;
  return addr.replace(/:\d+$/, "");
}

/** The address this Host tells other machines to dial: `advertise` (if set) or the LAN IP, plus the port. */
export function advertisedAddress(config: { advertise?: string; port: number }): string {
  return hostWithPort(config.advertise ?? lanAddress(), config.port);
}

/** A Root/peer address is accepted only when it can become a WebSocket URL. */
export function assertDaemonAddress(addr: string): string {
  const trimmed = addr.trim();
  if (!trimmed) throw new RpcError("bad_request", "address is required");
  let url: URL;
  try {
    url = new URL(`ws://${trimmed}`);
  } catch {
    throw new RpcError("bad_request", `'${addr}' is not a host:port address`);
  }
  if (!url.hostname || !url.port) throw new RpcError("bad_request", `'${addr}' must be host:port (for example 192.168.1.20:4777)`);
  if (url.pathname !== "/" || url.search || url.hash) throw new RpcError("bad_request", `'${addr}' must be host:port, without a path`);
  return trimmed;
}
