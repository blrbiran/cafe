/**
 * Discord connector core: the platform-independent half of the Discord connector.
 *
 * The adapter talks to Discord through a small `DiscordPlatform` interface so the whole event →
 * Order → reply path is unit-tested with a fake platform (no bot token, no network). `discordjs.ts`
 * is the real implementation, loaded lazily so the SDK itself never depends on discord.js.
 */
import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { ConnectorContext, ConnectorMain, ConnectorOptions } from "@cafe/connector/sdk";
import { defineConnector } from "@cafe/connector/sdk";
import type { OutboxItem } from "./state.ts";

export const DISCORD_MAX_CHARS = 2000;

export interface PlatformAttachment {
  id: string;
  name: string;
  /** The CDN URL Discord handed us. Treated as untrusted until it passes the host allowlist. */
  url: string;
  size: number;
  contentType?: string;
}

export interface PlatformMessage {
  /** Discord message id: also the idempotency key. */
  eventId: string;
  guildId?: string;
  channelId: string;
  userId: string;
  text: string;
  mentionEveryone?: boolean;
  mentionsBot: boolean;
  authorIsBot: boolean;
  /** Files on the message; only used when the connector opts into attachments. */
  attachments?: PlatformAttachment[];
}

export interface PlatformDownload {
  bytes: Uint8Array;
  name: string;
  mime: string;
}

export interface DiscordPlatform {
  /**
   * Connect and start delivering messages. Resolves when the connection ends (a stop/close),
   * not on success — the connector awaits it, so "connected" is signalled through `onReady`.
   */
  connect(onMessage: (m: PlatformMessage) => Promise<void>, onError: (err: Error) => void, onReady?: () => void): Promise<void>;
  /** Send one chunk (≤ 2000 chars) to a channel. `nonce` is stable per chunk so a resend dedupes. */
  send(channelId: string, text: string, opts?: { nonce?: string }): Promise<void>;
  /**
   * Fetch one attachment's bytes. Only called after `filterReason`/`useReason` approved the URL;
   * adapters may still refuse (Discord CDN URLs expire), which fails the event, not the connector.
   */
  download(a: PlatformAttachment, opts: { maxBytes: number }): Promise<PlatformDownload>;
  /** Whether the gateway is ready to process messages right now. */
  isReady?(): boolean;
  /** Disconnect (tests: stop delivering). */
  close(): Promise<void>;
}

export interface DiscordConfig {
  allowGuilds: string[];
  allowChannels: string[];
  allowUsers: string[];
  allowDMs: boolean;
  requireMention: boolean;
  /** Inbound files are opt-in: a platform-supplied URL is fetched by this process. */
  allowAttachments: boolean;
  /** Hosts an attachment URL may point at (exact match; https only). */
  attachmentHosts: string[];
  /** Per-file cap; also bounded by the Daemon's attachments.maxMb. */
  attachmentMaxMb: number;
  /** A channel quiet for this long starts a new cafe Thread with its next message. */
  newThreadAfterHours: number;
}

/** Only Discord's own CDN by default: a message URL is attacker-controlled input. */
export const DEFAULT_ATTACHMENT_HOSTS = ["cdn.discordapp.com", "media.discordapp.net"];

function stringList(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && !!x) : [];
}

function positive(v: unknown, fallback: number): number {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : fallback;
}

export function readConfig(config: Record<string, unknown>): DiscordConfig {
  return {
    allowGuilds: stringList(config.allowGuilds),
    allowChannels: stringList(config.allowChannels),
    allowUsers: stringList(config.allowUsers),
    allowDMs: !!config.allowDMs,
    requireMention: config.requireMention !== false,
    allowAttachments: !!config.allowAttachments,
    attachmentHosts: (config.attachmentHosts === undefined ? DEFAULT_ATTACHMENT_HOSTS : stringList(config.attachmentHosts)).map((h) => h.toLowerCase()),
    attachmentMaxMb: positive(config.attachmentMaxMb, 25),
    newThreadAfterHours: positive(config.newThreadAfterHours, 6),
  };
}

function allows(list: string[], value: string | undefined): boolean {
  return list.length === 0 || (!!value && list.includes(value));
}

/** Why a message's attachments may not be fetched, or undefined when they are acceptable. */
export function useReason(m: PlatformMessage, c: DiscordConfig): string | undefined {
  const files = m.attachments ?? [];
  if (!files.length) return undefined;
  if (!c.allowAttachments) return "attachments are disabled (allowAttachments: false)";
  const maxBytes = c.attachmentMaxMb * 1024 * 1024;
  for (const a of files) {
    let url: URL;
    try {
      url = new URL(a.url);
    } catch {
      return `attachment ${a.id} has no usable URL`;
    }
    if (url.protocol !== "https:") return `attachment ${a.id} must be fetched over https`;
    // Exact host match: `cdn.discordapp.com.evil.example` must not inherit the allowance.
    if (!c.attachmentHosts.includes(url.hostname.toLowerCase())) return `attachment ${a.id} host ${url.hostname} is not an allowed attachment host`;
    if (a.size > maxBytes) return `attachment ${a.id} is too large (${a.size} bytes > ${c.attachmentMaxMb}MB)`;
  }
  return undefined;
}

/** Why a Discord message is ignored, or undefined when it should become an Order. */
export function filterReason(m: PlatformMessage, c: DiscordConfig): string | undefined {
  if (m.authorIsBot) return "author is a bot";
  if (!m.text.trim() && !(c.allowAttachments && m.attachments?.length)) return "empty message";
  if (m.mentionEveryone) return "@everyone/@here is not accepted";
  if (!m.guildId && !c.allowDMs) return "direct messages are disabled (allowDMs: false)";
  if (m.guildId && !allows(c.allowGuilds, m.guildId)) return `guild ${m.guildId} is not in allowGuilds`;
  if (!allows(c.allowChannels, m.channelId)) return `channel ${m.channelId} is not in allowChannels`;
  if (!allows(c.allowUsers, m.userId)) return `user ${m.userId} is not in allowUsers`;
  if (c.requireMention && !m.mentionsBot && m.guildId) return "message does not mention the bot (requireMention)";
  return useReason(m, c);
}

/**
 * `/new` (optionally after the bot mention) starts a new conversation in this channel. Returns the
 * question that follows it ("" for a bare `/new`), or undefined when the message is not a `/new`.
 */
export function newCommand(text: string): string | undefined {
  const m = /^(?:\s*<@!?\d+>)*\s*\/new(?:\s+([\s\S]*))?$/i.exec(text);
  return m ? (m[1] ?? "").trim() : undefined;
}

export const NEW_CONVERSATION_REPLY = "OK, your next message starts a new conversation. / 好的，下一条消息会开始新的对话。";

/**
 * The cafe Thread this channel's next message continues, or undefined to start a new one: the channel
 * has none yet, the Thread is gone, or it has been quiet for `newThreadAfterHours`.
 */
async function currentThread(ctx: ConnectorContext, channelId: string, now = Date.now()): Promise<string | undefined> {
  const known = ctx.threads.get(channelId);
  if (!known) return undefined;
  const quietMs = readConfig(ctx.config).newThreadAfterHours * 3_600_000;
  try {
    const { meta } = await ctx.cafe.getThread(known, { limit: 1 });
    const last = Number(meta.lastActivityAt ?? meta.createdAt);
    if (Number.isFinite(last) && now - last < quietMs) return known;
    ctx.log(`channel ${channelId}: thread ${known} quiet for ${Math.round((now - last) / 60_000)} min; starting a new one`);
  } catch (err) {
    ctx.log(`channel ${channelId}: thread ${known} unavailable (${(err as Error).message}); starting a new one`);
  }
  return undefined;
}

/** Split a reply into Discord-sized chunks at a word or newline boundary where possible. */
export function chunkText(text: string, max = DISCORD_MAX_CHARS): string[] {
  const out: string[] = [];
  let rest = text;
  while (rest.length > max) {
    let cut = rest.lastIndexOf("\n", max);
    if (cut < max / 2) cut = rest.lastIndexOf(" ", max);
    if (cut < max / 2) cut = max;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n/, "");
  }
  if (rest) out.push(rest);
  return out.length ? out : [""];
}

/**
 * A stable per-(event, chunk) nonce. Discord dedupes a resend that repeats the same nonce within
 * its window, so a crash-recovery re-delivery cannot post the same answer twice.
 */
function chunkNonce(eventId: string, index: number): string {
  return createHash("sha256").update(`${eventId}:${index}`).digest("hex").slice(0, 24);
}

/**
 * Order body for an inbound message. File contents never go into the prompt: the Order carries
 * attachment metadata, and a Barista reads the blob through cafe's own attachment path.
 */
async function orderAttachments(ctx: ConnectorContext, platform: DiscordPlatform, m: PlatformMessage): Promise<{ text: string; attachments?: Array<Record<string, unknown>> }> {
  const cfg = readConfig(ctx.config);
  const files = m.attachments ?? [];
  if (!files.length || !cfg.allowAttachments) return { text: m.text };
  const maxBytes = cfg.attachmentMaxMb * 1024 * 1024;
  const attachments: Array<Record<string, unknown>> = [];
  for (const a of files) {
    const got = await platform.download(a, { maxBytes });
    if (got.bytes.byteLength > maxBytes) throw new Error(`attachment ${a.id} is larger than ${cfg.attachmentMaxMb}MB`);
    attachments.push(await ctx.cafe.uploadAttachment({ bytes: got.bytes, name: got.name, mime: got.mime }));
  }
  return { text: m.text, ...(attachments.length ? { attachments } : {}) };
}

/** Follow the exact Order's visible replay, then send its final replies to Discord. */
export async function followAndSend(ctx: ConnectorContext, platform: DiscordPlatform, item: Pick<OutboxItem, "eventId" | "channel" | "threadId" | "orderId">, signal?: AbortSignal): Promise<void> {
  if (!item.threadId || !item.orderId) throw new Error(`event ${item.eventId} has no Thread/Order to follow`);
  const finals: string[] = [];
  let opened = false;
  let closed = false;
  for await (const e of ctx.cafe.streamThread(item.threadId, { orderId: item.orderId, signal })) {
    if (e.threadId !== item.threadId || e.orderId !== item.orderId) continue;
    if (e.event.type === "order.created" || e.event.type === "order.replaced") opened = true;
    if (e.event.type === "order.replied" && e.event.final) finals.push(e.event.text);
    if (e.event.type === "order.closed") {
      closed = true;
      break;
    }
  }
  if (!opened || !closed) throw new Error(`incomplete result stream for Order ${item.orderId}`);
  if (!finals.length) ctx.error(`order ${item.orderId} closed without a final reply`);
  let chunkIndex = 0;
  for (const text of finals) {
    for (const chunk of chunkText(text)) {
      signal?.throwIfAborted();
      await platform.send(item.channel, chunk, { nonce: chunkNonce(item.eventId, chunkIndex++) });
    }
  }
  ctx.outbox.markDelivered(item.eventId);
}

const activeByContext = new WeakMap<ConnectorContext, Map<string, Promise<void>>>();

function oncePerEvent(ctx: ConnectorContext, eventId: string, task: () => Promise<void>): Promise<void> {
  let active = activeByContext.get(ctx);
  if (!active) activeByContext.set(ctx, active = new Map());
  const current = active.get(eventId);
  if (current) return current;
  const run = Promise.resolve().then(task).finally(() => active.delete(eventId));
  active.set(eventId, run);
  return run;
}

function noteFailure(ctx: ConnectorContext, eventId: string, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  ctx.error(`event ${eventId}: ${message}`);
  try {
    const item = ctx.outbox.get(eventId);
    if (item?.threadId && item.orderId) ctx.outbox.markDeliveryPending(eventId, message);
    else if (item) ctx.outbox.markFailed(eventId, message);
  } catch (writeError) {
    ctx.error(`event ${eventId}: could not persist failure: ${String(writeError)}`);
  }
}

async function followStored(ctx: ConnectorContext, platform: DiscordPlatform, item: OutboxItem, signal?: AbortSignal): Promise<void> {
  if (item.delivered || signal?.aborted) return;
  const cfg = readConfig(ctx.config);
  if (!allows(cfg.allowChannels, item.channel) || !allows(cfg.allowUsers, item.user)) {
    noteFailure(ctx, item.eventId, "stored destination no longer allowed");
    return;
  }
  try { await followAndSend(ctx, platform, item, signal); }
  catch (error) { if (!signal?.aborted) noteFailure(ctx, item.eventId, error); }
}

async function sendAndFollow(ctx: ConnectorContext, platform: DiscordPlatform, m: PlatformMessage, fresh: string | undefined, signal?: AbortSignal): Promise<void> {
  try {
    const known = fresh === undefined ? await currentThread(ctx, m.channelId) : undefined;
    const { text, attachments } = await orderAttachments(ctx, platform, fresh === undefined ? m : { ...m, text: fresh });
    signal?.throwIfAborted();
    // Preparation cannot submit an Order. Save the reservation only after it succeeds, but before
    // the POST, so a later failure is treated as ambiguous even after a restart.
    ctx.outbox.add({ eventId: m.eventId, channel: m.channelId, user: m.userId, text: m.text, status: "pending" });
    const created = await ctx.cafe.sendOrder({
      body: text.trim() ? text : "Please see the attached file.",
      ...(known ? { threadId: known } : {}),
      idempotencyKey: m.eventId,
      origin: "agent",
      via: { address: ctx.address, ...(m.userId ? { id: m.userId } : {}) },
      as: ctx.name,
      ...(attachments ? { attachments } : {}),
    });
    if (typeof created.threadId !== "string" || !created.threadId || typeof created.orderId !== "string" || !created.orderId) {
      throw new Error("daemon response did not identify the Order");
    }
    const item = ctx.outbox.markSent(m.eventId, created.threadId, created.orderId);
    if (!item) throw new Error("missing outbox reservation for the accepted Order");
    ctx.threads.set(m.channelId, created.threadId);
    ctx.seen.add(m.eventId);
    await followStored(ctx, platform, item, signal);
  } catch (err) {
    noteFailure(ctx, m.eventId, err);
  }
}

/**
 * K1b D: a saved row without both IDs may still name a committed Order whose response was lost.
 * Ask the Daemon (read-only). A Daemon without the adjudication route has no answer, and the row
 * stays unresolved — never resubmit blindly. A committed answer is adopted and followed, not sent.
 */
async function adoptCommittedRequest(ctx: ConnectorContext, platform: DiscordPlatform, m: PlatformMessage, item: OutboxItem, signal?: AbortSignal): Promise<void> {
  if (item.threadId && item.orderId) return followStored(ctx, platform, item, signal);
  const found = await ctx.cafe.lookupRequest(m.eventId).catch(() => undefined);
  if (found?.state === "committed" && found.threadId && found.orderId) {
    const updated = ctx.outbox.markSent(m.eventId, found.threadId, found.orderId);
    if (updated) { ctx.threads.set(m.channelId, found.threadId); await followStored(ctx, platform, updated, signal); return; }
  }
  ctx.log(`skip ${m.eventId}: waiting for the original Order outcome`);
}

/** Handle one Discord message: filter, dedupe, send the Order, follow and reply. */
export async function handleMessage(ctx: ConnectorContext, platform: DiscordPlatform, m: PlatformMessage, signal?: AbortSignal): Promise<void> {
  const why = filterReason(m, readConfig(ctx.config));
  if (why) {
    ctx.log(`skip ${m.eventId}: ${why}`);
    return;
  }
  return oncePerEvent(ctx, m.eventId, async () => {
    if (signal?.aborted) return;
    const existing = ctx.outbox.get(m.eventId);
    if (existing) {
      if (existing.threadId && existing.orderId) await followStored(ctx, platform, existing, signal);
      else await adoptCommittedRequest(ctx, platform, m, existing, signal);
      return;
    }
    if (ctx.seen.has(m.eventId)) {
      ctx.log(`skip ${m.eventId}: already handled`);
      return;
    }
    const fresh = newCommand(m.text);
    if (fresh === "" && !m.attachments?.length) {
      ctx.threads.delete(m.channelId);
      ctx.seen.add(m.eventId);
      await platform.send(m.channelId, NEW_CONVERSATION_REPLY, { nonce: chunkNonce(m.eventId, 0) }).catch((err) => ctx.error(`event ${m.eventId}: ${(err as Error).message}`));
      return;
    }
    await sendAndFollow(ctx, platform, m, fresh, signal);
  });
}

// Startup replay must not open one stream per persisted row or wait forever on open Orders.
const RECOVERY_WORKERS = 4;
const RECOVERY_WINDOW_MS = 10_000;
const RECOVERY_RETRY_MS = 15_000;

/** Recover only Orders whose exact IDs are already known, including old retryable failed rows. */
export async function recover(ctx: ConnectorContext, platform: DiscordPlatform, signal?: AbortSignal): Promise<void> {
  // Rows with both IDs are followed; id-less rows are asked about (K1b D) before they are skipped.
  for (const item of ctx.outbox.pending().filter((row) => !row.threadId || !row.orderId)) {
    const found = await ctx.cafe.lookupRequest(item.eventId).catch(() => undefined);
    if (found?.state === "committed" && found.threadId && found.orderId) ctx.outbox.markSent(item.eventId, found.threadId, found.orderId);
  }
  let eventIds = [...ctx.outbox.undelivered(), ...ctx.outbox.pending().filter((item) => !!item.threadId && !!item.orderId)]
    .map(({ eventId }) => eventId);
  while (!signal?.aborted && eventIds.length) {
    const deferred: string[] = [];
    let next = 0;
    const worker = async () => {
      while (!signal?.aborted && next < eventIds.length) {
        const eventId = eventIds[next++]!;
        if (activeByContext.get(ctx)?.has(eventId)) continue;
        await oncePerEvent(ctx, eventId, async () => {
          const current = ctx.outbox.get(eventId);
          if (!current || current.delivered || signal?.aborted) return;
          const window = AbortSignal.timeout(RECOVERY_WINDOW_MS);
          await followStored(ctx, platform, current, signal ? AbortSignal.any([signal, window]) : window);
          if (window.aborted && !signal?.aborted && !ctx.outbox.get(eventId)?.delivered) deferred.push(eventId);
        }).catch((error) => ctx.error(`event ${eventId}: ${String(error)}`));
      }
    };
    await Promise.all(Array.from({ length: Math.min(RECOVERY_WORKERS, eventIds.length) }, worker));
    eventIds = deferred;
    if (eventIds.length && !signal?.aborted) {
      try { await delay(RECOVERY_RETRY_MS, undefined, { signal, ref: false }); }
      catch (error) { if (!signal?.aborted) throw error; }
    }
  }
}

export interface DiscordConnectorOptions extends ConnectorOptions {
  /** Inject the platform (tests); the real Discord.js client is created when omitted. */
  platform?: () => Promise<DiscordPlatform>;
}

export function createDiscordConnector(opts: DiscordConnectorOptions = {}): ConnectorMain {
  let platform: DiscordPlatform | undefined;
  let gatewayState: "connecting" | "connected" | "disconnected" = "connecting";
  let stopRequested = false;
  const lifetime = new AbortController();
  /** Set once the connector is holding the process open; `stop()` uses it to end `run()` cleanly. */
  let releaseHold: (() => void) | undefined;

  const shutdown = () => {
    stopRequested = true;
    lifetime.abort();
    void platform?.close();
    releaseHold?.();
  };

  const base = defineConnector(async (ctx) => {
    if (typeof ctx.config.token !== "string" || !ctx.config.token) {
      throw new Error("config.token is not set (run `cafe connector config discord token <bot token>`)");
    }
    platform = opts.platform ? await opts.platform() : await (await import("./discordjs.ts")).createDiscordJsPlatform(ctx);
    // `connect()` resolves only when the connection ends. `onReady` fires once the gateway is up.
    const ready = new Promise<void>((resolve, reject) => {
      void platform!
        .connect(
          (m) => (stopRequested ? Promise.resolve() : handleMessage(ctx, platform!, m, lifetime.signal)),
          (err) => ctx.error(err.message),
          () => {
            gatewayState = "connected";
            ctx.heartbeat();
            resolve();
          },
        )
        .then(() => {
          gatewayState = "disconnected";
          ctx.heartbeat();
          reject(new Error("Discord disconnected before login completed"));
        }, (err: Error) => {
          gatewayState = "disconnected";
          ctx.heartbeat();
          reject(err);
        });
    });
    try {
      await ready;
    } catch (err) {
      await platform.close();
      throw err;
    }
    ctx.log(`connected as ${ctx.address}`);
    void recover(ctx, platform, lifetime.signal).catch((error) => ctx.error(`could not recover Discord replies: ${String(error)}`));
    // Hold the process open until a stop signal (or `main.stop()`); the gateway runs in the background.
    const stop = () => shutdown();
    try {
      await new Promise<void>((resolve) => {
        releaseHold = resolve;
        if (stopRequested) return stop();
        process.once("SIGTERM", stop);
        process.once("SIGINT", stop);
      });
    } finally {
      process.off("SIGTERM", stop);
      process.off("SIGINT", stop);
      releaseHold = undefined;
    }
  }, {
    ...opts,
    connectionState: () => gatewayState === "connected" && platform?.isReady?.() === false ? "disconnected" : gatewayState,
  });
  return {
    run: () => base.run(),
    stop: () => {
      shutdown();
      base.stop();
    },
  };
}