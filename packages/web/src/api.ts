import type { AgentRecord, Attachment, CancelResult, ConnectorStatusRow, DaemonRecord, RoutingDecision, RoutingHint, TaskStopView, ThreadEnvelope, ThreadMeta } from "@cafe/protocol";
import { callerCredentialTransport } from "@cafe/protocol/urls";
import type { JoinHint } from "./join.ts";
import { authHeaders, authState, bootToken, takeTokenFromUrl, tokenStore } from "./auth.ts";

/** AgentRecord as /api/agents returns it: roster members carry `inRoster` (#140). */
export type AgentView = AgentRecord & { inRoster?: boolean; currentThread?: string; currentThreads?: string[]; memberDirMismatch?: boolean };

/**
 * #319 v18 §3.B.6: the HTTP view types live in @cafe/protocol/views so the Daemon's producers and
 * this consumer share one shape; these names are the historical import surface.
 */
import type { SnapshotView as Snapshot, ThreadDetailView as ThreadDetail, ChannelInfoView as ChannelInfo, TeamView, SearchHit, InboxView, LeftoverProcess, SupervisedWorker as BaristaInfo } from "@cafe/protocol/views";
export type { LeftoverProcess, SupervisedWorker as BaristaInfo } from "@cafe/protocol/views";
export type { Snapshot, ThreadDetail, ChannelInfo, TeamView, SearchHit, InboxView };

/**
 * The daemon token on another machine (#97): read once from a `#token=` / `?token=` link or the
 * token prompt, kept in this browser, and sent only as `Authorization: Bearer`.
 */
const boot = typeof location === "undefined" ? {} : bootToken(location.href, typeof localStorage === "undefined" ? undefined : localStorage);
if (boot.cleanUrl) history.replaceState(history.state, "", boot.cleanUrl);
export const token: string | undefined = boot.token;
/** Spec 2026-12-19 one person §4.2: a one-use pair code this page was opened with (`cafe web`); used only after the person confirms. */
export const bootPair: string | undefined = "pair" in boot ? boot.pair : undefined;
/**
 * Round 160 (new-user walkthrough): a `cafe web` link pasted into a tab that is already open only
 * changes the hash, so the boot path above never saw its pair code (or token) and the link was
 * silently ignored. Reload once: the next load takes it through the same path as a fresh open.
 */
if (typeof window !== "undefined") {
  window.addEventListener("hashchange", () => {
    const later = takeTokenFromUrl(location.href);
    if (later.pair || later.token) location.reload();
  });
}

/** Save a token typed into the prompt and start over with it. */
export function useToken(value: string): void {
  tokenStore(localStorage).set(value.trim());
  location.reload();
}

/** "Forget the token on this browser" in Settings. */
export function forgetToken(): void {
  tokenStore(localStorage).clear();
  location.reload();
}

export class ApiError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

function orderOwnerKey(): string | undefined {
  try {
    const storageKey = "cafe-order-owner";
    const saved = localStorage.getItem(storageKey);
    if (saved && /^[0-9a-f]{64}$/.test(saved)) return saved;
    const key = Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, "0")).join("");
    localStorage.setItem(storageKey, key);
    return key;
  } catch {
    return undefined;
  }
}

/**
 * This browser's owner key for a read that only reports what this viewer may do (spec 2026-12-19 one
 * person §4.3): sent over loopback or HTTPS, never over remote plain HTTP, where the read goes
 * without it instead of failing.
 */
export function viewerKey(): string | undefined {
  if (typeof location === "undefined") return undefined;
  return callerCredentialTransport(location.origin) === "remote-plaintext" ? undefined : orderOwnerKey();
}

async function call<T>(method: string, path: string, body?: unknown, signal?: AbortSignal, ownerKey?: string): Promise<T> {
  if (ownerKey && callerCredentialTransport(location.origin) === "remote-plaintext") {
    throw new ApiError("tls_required", "caller credentials require loopback access or the HTTPS Cafe address");
  }
  const res = await fetch(path, {
    method,
    signal,
    headers: { ...authHeaders(token), ...(body === undefined ? {} : { "content-type": "application/json" }), ...(ownerKey ? { "x-cafe-order-owner": ownerKey } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) authState.markRequired();
  if (!res.ok) throw new ApiError(data.error ?? String(res.status), data.message ?? data.error ?? `${res.status} ${res.statusText}`);
  return data as T;
}

export interface RouterState {
  ok: boolean;
  router: string;
  model?: string;
  error?: string;
}

/** A saved config.yml value the running daemon has not applied yet. */
export interface ConfigDiffRow {
  key: string;
  file: unknown;
  running: unknown;
  mode: "hot" | "restart-required";
}

/** Machine-level checks shared with the CLI doctor. */
export interface DoctorCheck {
  name: string;
  level: "ok" | "warn" | "fail";
  detail: string;
  next?: string;
}

export interface RuntimeConfig {
  mode: "root" | "daemon";
  host: string;
  displayName?: string;
  port: number;
  advertise?: string;
  root?: string;
  router: { model?: string; fallback?: string; learn?: boolean; timeoutMs?: number; concurrency?: number };
  retention?: { days?: number };
  discovery?: boolean;
  pending: ConfigDiffRow[];
}

const taskStopPath = (threadId: string, orderId: string) => `/api/threads/${encodeURIComponent(threadId)}/orders/${encodeURIComponent(orderId)}/stop`;

export const api = {
  snapshot: (channel?: string) => call<Snapshot>("GET", `/api/snapshot${channel ? `?channel=${encodeURIComponent(channel)}` : ""}`),
  connectors: (signal: AbortSignal) => call<ConnectorStatusRow[]>("GET", "/api/connectors", undefined, signal),
  /** Threads created before `before` (ms), newest first. */
  threads: (before: { createdAt: number; threadId: string } | undefined, limit: number, channel?: string, agent?: string) => {
    const query = new URLSearchParams({ limit: String(limit) });
    if (before) {
      query.set("before", String(before.createdAt));
      query.set("beforeId", before.threadId);
    }
    if (channel) query.set("channel", channel);
    // #255: a participant page is answered by the daemon's index, not a client-side window.
    if (agent) query.set("agent", agent);
    return call<ThreadMeta[]>("GET", `/api/threads?${query}`);
  },
  /** Full-text search over questions and answers (all threads, not only the loaded ones). */
  search: (q: string, limit: number, channel?: string) => call<{ meta: ThreadMeta; hits: SearchHit[] }[]>("GET", `/api/search?q=${encodeURIComponent(q)}&limit=${limit}${channel ? `&channel=${encodeURIComponent(channel)}` : ""}`),
  /** Teams replicated to this daemon (v4-11). */
  teams: () => call<TeamView[]>("GET", "/api/teams"),
  /** #252: tombstone a roster this Host published (refused while a member is online or for a remote
   * roster). The channel disambiguates same-named teams on one Host. */
  removeTeam: (team: string, host: string, channel: string) =>
    call<{ ok: true; removed: number }>("DELETE", `/api/teams?team=${encodeURIComponent(team)}&host=${encodeURIComponent(host)}&channel=${encodeURIComponent(channel)}`),
  /** Channel index: counts plus the teams using each channel. */
  channels: () => call<ChannelInfo[]>("GET", "/api/channels"),
  /** #119: every channel, hidden ones included (the manage panel). */
  allChannels: () => call<ChannelInfo[]>("GET", "/api/channels?all=1"),
  setChannelHidden: (name: string, hidden: boolean) => call<{ name: string; hidden: boolean }>("POST", `/api/channels/${encodeURIComponent(name)}/hidden`, { hidden }),
  /** v4-20: set a copy of another Host's Order aside on this Host (never cancels it there). */
  abandonCopy: (threadId: string) => call<{ threadId: string; owner: string; at: number }>("POST", `/api/threads/${encodeURIComponent(threadId)}/abandon-copy`, {}),
  /** One channel's Threads, newest activity first (observer/Web paging). */
  channelThreads: (name: string, opts: { after?: number; before?: number; limit?: number } = {}) => {
    const qs = new URLSearchParams();
    if (opts.after) qs.set("after", String(opts.after));
    if (opts.before) qs.set("before", String(opts.before));
    if (opts.limit) qs.set("limit", String(opts.limit));
    const q = qs.toString();
    return call<{ threads: ThreadMeta[]; hasMore: boolean; exists: boolean }>("GET", `/api/channels/${encodeURIComponent(name)}/threads${q ? `?${q}` : ""}`);
  },
  /** §4.2: link this browser to the person who ran `cafe web` (after the person confirms on the page). */
  pair: (code: string) => call<{ linked: true }>("POST", "/api/owner/pair", { code }, undefined, orderOwnerKey()),
  /** §4.2: unlink this browser (Settings). */
  unpair: () => call<{ linked: false }>("DELETE", "/api/owner/pair", undefined, undefined, orderOwnerKey()),
  /** §4.2: whether this browser (at this address) is linked to a person here. */
  ownerStatus: (key: string) => call<{ linked: boolean }>("GET", "/api/owner", undefined, undefined, key),
  /** #397: this browser's inbox (questions it can answer, then the conversations it started). */
  inbox: (key: string, cursor?: string) =>
    call<InboxView>("GET", `/api/inbox?limit=30${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`, undefined, undefined, key),
  /** `asViewer`: also learn what this browser may do here (`viewer`); only for the open conversation. */
  thread: (id: string, opts?: { limit?: number; before?: string; asViewer?: boolean }) => {
    const qs = new URLSearchParams();
    if (opts?.limit) qs.set("limit", String(opts.limit));
    if (opts?.before) qs.set("before", opts.before);
    const q = qs.toString();
    return call<ThreadDetail>("GET", `/api/threads/${encodeURIComponent(id)}${q ? `?${q}` : ""}`, undefined, undefined, opts?.asViewer ? viewerKey() : undefined);
  },
  /** Clarification/assignment sub-Threads of one Thread (v4-13, #112); #134 pages by cursor. */
  children: async (parentThreadId: string, beforeId?: string) => {
    const cursor = beforeId ? `&beforeId=${encodeURIComponent(beforeId)}` : "";
    // `answerable`: the questions on this page this browser can answer (spec 2026-12-19 one person §4.3).
    const result = await call<ThreadMeta[] | { children: ThreadMeta[]; partial: boolean; hasMore?: boolean; nextCursor?: string; answerable?: string[] }>("GET", `/api/threads?parent=${encodeURIComponent(parentThreadId)}&limit=200&view=1${cursor}`, undefined, undefined, viewerKey());
    return Array.isArray(result) ? { children: result, partial: false } : result;
  },
  /** New question, or a follow-up when `threadId` is set (rejects with `thread_busy` while a turn is open). */
  createOrder: (p: { body: string; to?: string; broadcast?: boolean; kind?: "order" | "notice"; threadId?: string; channel?: string; attachments?: Attachment[]; replaceOrderId?: string; replaceQueuedOnly?: boolean }) =>
    call<{ orderId: string; threadId: string; decision: RoutingDecision }>("POST", "/api/orders", { ...p, as: "web", origin: "human" }, undefined, orderOwnerKey()),
  answerClarification: (parent: string, child: string, clarificationOrderId: string, text: string) =>
    call<{ orderId: string }>("POST", `/api/threads/${encodeURIComponent(parent)}/clarifications/${encodeURIComponent(child)}/answer`, { clarificationOrderId, text }, undefined, orderOwnerKey()),
  cancel: (threadId: string, orderId: string) => {
    if (location.protocol !== "https:" && !["localhost", "127.0.0.1", "[::1]"].includes(location.hostname)) {
      throw new Error("Open Cafe over HTTPS to cancel this Order.");
    }
    return call<CancelResult>("POST", `/api/threads/${encodeURIComponent(threadId)}/orders/${encodeURIComponent(orderId)}/cancel`, undefined, undefined, orderOwnerKey());
  },
  /** #410: stop the whole task this Order belongs to. */
  stopTask: (threadId: string, orderId: string) => {
    if (location.protocol !== "https:" && !["localhost", "127.0.0.1", "[::1]"].includes(location.hostname)) {
      throw new Error("Open Cafe over HTTPS to stop this task.");
    }
    return call<TaskStopView>("POST", taskStopPath(threadId, orderId), undefined, undefined, orderOwnerKey());
  },
  taskStopStatus: (threadId: string, orderId: string, signal?: AbortSignal) => call<TaskStopView>("GET", taskStopPath(threadId, orderId), undefined, signal),
  kick: (agentId: string) => call<{}>("DELETE", `/api/agents/${encodeURIComponent(agentId)}`),
  /** Last 7 days per Barista identity (`name@host`); survives Barista restarts. */
  routingHints: () => call<{ learn: boolean; hints: Record<string, RoutingHint> }>("GET", "/api/routing/hints"),
  health: () => call<{ ok: boolean; host: string; isRoot: boolean; router: string; model?: string; error?: string; version?: string }>("GET", "/api/health"),
  /** Events after `after` from the daemon's recent ring (WebSocket reconnect backfill). */
  eventHistory: (after: string) => call<{ events: ThreadEnvelope[]; gap: boolean }>("GET", `/api/events/history?after=${encodeURIComponent(after)}`),
  /** pi's model catalogue for the routing picker. */
  routerModels: (search?: string) => call<{ models: string[] }>("GET", `/api/router/models${search ? `?search=${encodeURIComponent(search)}` : ""}`),
  /** Apply a model, or clear to rules with null. A bad model is rolled back by the daemon. */
  setRouterModel: (model: string | null) => call<RouterState>("POST", "/api/router", { model }),
  /** Local Host display name and its aliases; internal ids never change. */
  setHostIdentity: (displayName: string | undefined, aliases: string[], removeAliases: string[] = []) =>
    call<{ host: string; displayName?: string; aliases: string[]; legacyAliases?: string[] }>("POST", "/api/host", { displayName, aliases, removeAliases }),
  renameHost: (host: string, displayName: string | undefined, aliases: string[] = [], removeAliases: string[] = []) =>
    call<unknown>("POST", "/api/hosts/rename", { host, displayName, aliases, removeAliases }),
  testHost: (host: string) => call<{ host: string; online: boolean; via?: "direct" | "uplink"; address?: string; latencyMs?: number; version?: string; error?: string; code?: string }>("POST", "/api/hosts/test", { host }),
  forgetHost: (host: string) => call<{ host: string; agents: number; config: string[]; revoked?: boolean }>("POST", "/api/hosts/forget", { host }),
  /** Root on a TLS network: machines removed from it (their certificate revoked). */
  removedHosts: () => call<Array<{ host: string; hostId: string }>>("GET", "/api/hosts/removed"),
  reconnectHost: (host: string) => call<{ host: string; online: boolean; latencyMs?: number; version?: string; error?: string; code?: string }>("POST", "/api/hosts/reconnect", { host }),
  /** Root only: pin the address other machines use for `host`; `null` forgets it (#75). */
  setHostAddress: (host: string, url: string | null) => call<DaemonRecord & { verified?: boolean; error?: string; code?: string }>("POST", "/api/hosts/address", { host, url }),
  renameAgent: (address: string, displayName: string) => call<unknown>("POST", "/api/agents/rename", { address, displayName }),
  aliasAgent: (address: string, alias: string) => call<unknown>("POST", "/api/agents/rename", { address, alias }),
  removeAgentAlias: (address: string, removeAlias: string) => call<unknown>("POST", "/api/agents/rename", { address, removeAlias }),
  baristas: (signal?: AbortSignal) => call<BaristaInfo[]>("GET", "/api/baristas", undefined, signal),
  /** Start a supervised Barista. `bin` picks pi (default) or omp; `agent` picks codex or claude. */
  startBarista: (p: { dir: string; agent: "pi" | "omp" | "codex" | "claude"; access?: "read-only" | "workspace-write" }) =>
    call<BaristaInfo[]>("POST", "/api/baristas", p),
  stopBarista: (dir: string, member?: string) => member
    ? call<{ stopped: number }>("POST", "/api/team-stop", { rosterDir: dir, members: [member] })
    : call<{ stopped: number }>("DELETE", `/api/baristas?${new URLSearchParams({ dir })}`),
  /** Stop or start every background member of a team this machine publishes; its roster stays. */
  stopTeam: (team: string, channel: string) => call<unknown>("POST", "/api/team-stop", { team, channel }),
  /** #553: programs that outlived the background members that started them. */
  leftovers: (team: string, channel: string) => call<{ leftover: LeftoverProcess[] }>("GET", `/api/leftovers?${new URLSearchParams({ team, channel })}`).then((r) => r.leftover),
  startTeam: (team: string, channel: string) => call<BaristaInfo[]>("POST", "/api/team-start", { team, channel }),
  /** Root and a masked token for the Settings panel; never the full secret. */
  // #249: `token` is present only when the same-machine (loopback) Web asks; another device gets the mask.
  settings: () => call<{ root?: string; token?: string; tokenHint?: string; tokenSet: boolean; join?: JoinHint; joinUnavailable?: "tls_required" | "join_address_unavailable"; joinAddressProblem?: { detail: string; next: string }; web?: { https: string[] } }>("GET", "/api/settings"),
  /** #247: a join command from the Root itself (loopback only). The Web cannot hold the operator
   * credential, so when no invite can be minted the command names the one step that produces a code. */
  joinCommand: (p: { replaceHost?: string } = {}) => call<import("./join.ts").JoinCommand>("POST", "/api/host/join-command", p),
  /** Public (no token needed): the CA, its fingerprint and the TLS port, or nulls when TLS is off. */
  tls: () => call<{ ca: string | null; fingerprint256: string | null; tlsPort?: number }>("GET", "/api/tls"),
  /** What the daemon is running plus config.yml changes it has not applied yet. */
  config: () => call<RuntimeConfig>("GET", "/api/config"),
  saveConfig: (p: { advertise?: string | null; retentionDays?: number | null }) =>
    call<{ ok: boolean; restartRequired: boolean; pending: RuntimeConfig["pending"] }>("POST", "/api/config", p),
  doctor: () => call<{ ok: boolean; checks: DoctorCheck[] }>("GET", "/api/doctor"),
  /** Refuse too many or too large files before any of them is uploaded, as the CLI does. */
  checkAttachments: (sizes: number[]) => call<{ ok: true }>("POST", "/api/artifacts/preflight", { sizes }),
  /** Upload one file before creating the Order; the returned metadata goes on the Order. */
  uploadAttachment: (file: File, onProgress?: (pct: number) => void): Promise<Attachment> =>
    new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open("POST", `/api/artifacts?name=${encodeURIComponent(file.name)}&mime=${encodeURIComponent(file.type || "application/octet-stream")}`);
      for (const [k, v] of Object.entries(authHeaders(token))) xhr.setRequestHeader(k, v);
      xhr.upload.onprogress = (e) => {
        if (e.lengthComputable && onProgress) onProgress(Math.round((e.loaded / e.total) * 100));
      };
      xhr.onload = () => {
        const data = JSON.parse(xhr.responseText || "{}") as { attachment?: Attachment; error?: string; message?: string };
        if (xhr.status === 401) authState.markRequired();
        if (xhr.status >= 200 && xhr.status < 300 && data.attachment) resolve(data.attachment);
        else reject(new ApiError(data.error ?? String(xhr.status), data.message ?? data.error ?? `${xhr.status} ${xhr.statusText}`));
      };
      xhr.onerror = () => reject(new ApiError("network", "upload failed"));
      xhr.send(file);
    }),
  attachmentUrl: (id: string) => `/api/artifacts/${encodeURIComponent(id)}`,
  /**
   * A link cannot carry a header, so with a token the file is fetched and handed to the browser
   * as a download; on this machine (no token) the plain link is enough.
   */
  downloadAttachment: async (id: string, name: string): Promise<void> => {
    const res = await fetch(`/api/artifacts/${encodeURIComponent(id)}`, { headers: authHeaders(token) });
    if (res.status === 401) authState.markRequired();
    if (!res.ok) throw new ApiError(String(res.status), `${res.status} ${res.statusText}`);
    const href = URL.createObjectURL(await res.blob());
    const a = document.createElement("a");
    a.href = href;
    a.download = name;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(href), 60_000);
  },
  /** Controlled-update state left by `cafe update` (v4-2). */
  update: () =>
    call<{ current?: string; lastGood?: string; pending?: string; running?: { version?: string }; log?: Array<{ at: number; action: string; ok: boolean; error?: string }> }>("GET", "/api/update"),
};

export function wsUrl(): string {
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${location.host}/ws`;
}
