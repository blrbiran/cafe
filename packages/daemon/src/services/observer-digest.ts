import { reportedTerminalWait } from "@cafe/protocol/work-state";
import { channelsOf, type AgentRecord, type ChannelDigest, type ThreadMeta } from "@cafe/protocol";

/** v4-26: a digest reply preview: replies longer than this keep their head and tail. */
export const DIGEST_PREVIEW_CHARS = 400;
/** v4-26 (#289): first 120 + last 280 chars, so a failure at the end of a long reply is visible. */
export function digestPreview(text: string): string {
  if (text.length <= DIGEST_PREVIEW_CHARS) return text;
  const head = text.slice(0, 120).replace(/[\uD800-\uDBFF]$/, "");
  const tail = text.slice(-280).replace(/^[\uDC00-\uDFFF]/, "");
  return `${head} … ${tail}`;
}

/** A parent-side closure can be known even when its exact child is no longer readable. */
export interface DigestChildClose {
  at: number;
  evidence?: ChannelDigest["threads"][number]["lastChildClosed"];
}

/** What the digest service reads from the Daemon, each evaluated when used (#319 v9 rule 6). */
export interface ObserverDigestsDeps {
  /** A channel's Threads whose content changed after the `(at, threadId)` cursor, oldest first. */
  changedIn(channel: string, after: { at: number; threadId: string }, limit: number): ThreadMeta[];
  kv: { get<T>(key: string): T | undefined; set(key: string, value: unknown): void };
  registry(): { all(): AgentRecord[]; get(agentId: string): AgentRecord | undefined };
  role(): { isRoot: boolean; rootOnline: boolean; host: string };
  /** The observer's connection (local agent socket or its Host's link) is open. */
  connected(observer: AgentRecord): boolean;
  /** The latest reply's whole body (from the journal), with its event id when known. */
  latestReply(meta: ThreadMeta): { reply: ThreadMeta["replies"][number]; eventId?: string } | undefined;
  /** Latest committed closure whose child's exact creation confirms both parent IDs. */
  latestChildClose(meta: ThreadMeta): DigestChildClose | undefined;
  /** Headless dialogs the supervisor answered as cancelled since the last digest of this channel. */
  takeDialogCancellations(channel: string): NonNullable<ChannelDigest["headlessDialogCancellations"]>;
  notify(observerAgentId: string, digest: ChannelDigest): void;
  log(message: string): void;
}

/**
 * Round 92 (#319 v9 S1): per-channel observer digests (v4-11, v4-13 hand-over, #132 cursor, v4-25
 * waiting set, v4-26 previews). Owns the channel cursors (persisted in kv so a restart does not
 * replay stored activity), the hand-over moment, the waiting signatures and the interval timer.
 */
export class ObserverDigests {
  private readonly deps: ObserverDigestsDeps;
  private timer?: ReturnType<typeof setInterval>;
  private seq = 0;
  /** channel → last digest timestamp. Persisted: a restarted daemon must not re-emit stored activity. */
  private readonly since = new Map<string, number>();
  /** #132: the last Thread a channel's digest covered at `since` (the cursor's tie-breaker). */
  private readonly sinceThread = new Map<string, string>();
  /** v4-25: the waiting set last sent per channel, so a steady dialog is not re-sent every interval. */
  private readonly waitingSig = new Map<string, string>();
  /** When a child takes over digests after losing the Root, new channels start from here (v4-13). */
  private takeoverAt?: number;

  constructor(deps: ObserverDigestsDeps) {
    this.deps = deps;
  }

  /** Restore the persisted cursors (a restart must not re-emit stored activity, v4-11 review). */
  load(): void {
    const saved = this.deps.kv.get<Record<string, number>>("digestSince");
    if (saved) for (const [channel, ts] of Object.entries(saved)) if (typeof ts === "number") this.since.set(channel, ts);
    const ties = this.deps.kv.get<Record<string, string>>("digestSinceThread");
    if (ties) for (const [channel, id] of Object.entries(ties)) if (typeof id === "string" && this.since.has(channel)) this.sinceThread.set(channel, id);
  }

  start(intervalMs: number): void {
    this.timer = setInterval(() => {
      try {
        this.emit();
      } catch (err) {
        this.deps.log(`digest failed: ${(err as Error).message}`);
      }
    }, intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    clearInterval(this.timer);
  }

  /** v4-13: the Root is back and publishes again; a later take-over starts from its own moment. */
  rootRegained(): void {
    this.takeoverAt = undefined;
  }

  /** v4-13 (#109): a child takes over from now instead of replaying activity the Root already summarized. */
  rootLost(): void {
    this.takeoverAt = Date.now();
    for (const ch of this.since.keys()) this.since.set(ch, this.takeoverAt);
    this.sinceThread.clear();
    this.deps.kv.set("digestSince", Object.fromEntries(this.since));
    this.deps.kv.set("digestSinceThread", {});
  }

  /** One digest per channel with an observer, when something an observer can see changed. */
  emit(): void {
    // v4-13: the Root publishes the complete network view while it is online; a child only takes
    // over when the Root is offline (its digest is then `partial`). This is one publisher per
    // observer, with the complete view whenever one exists (#109).
    const role = this.deps.role();
    if (!role.isRoot && role.rootOnline) return;
    // The Root sees every observer and the complete network, so it publishes for all of them; a
    // child only publishes for observers registered on itself, and only while the Root is away.
    const observers = this.deps.registry().all().filter((r) => r.observer && (role.isRoot || r.host === role.host));
    if (!observers.length) return;
    const channels = [...new Set(observers.flatMap((r) => channelsOf(r)))];
    let moved = false;
    for (const channel of channels) {
      // A child that just took over starts from the takeover moment instead of replaying what the
      // Root already covered. Its existing cursors are moved forward in setRootOnline(false).
      const since = this.since.get(channel) ?? this.takeoverAt ?? 0;
      const sinceThreadId = this.sinceThread.get(channel) ?? "";
      const ahead = (at: number, parentId: string) => at > since || (at === since && parentId > sinceThreadId);
      // #261: content activity, not raw activity — a heartbeat must not re-open a Thread.
      // #132: oldest first after the composite cursor (at, threadId): the 20 oldest changes are
      // shown, the cursor advances exactly past them, and everything newer (ties at the same
      // millisecond and a backlog beyond this 200-row page included) follows on the next interval.
      const changed = this.deps.changedIn(channel, { at: since, threadId: sinceThreadId }, 200);
      // v4-25: who is waiting at a dialog, read from the Registry now. It is not Thread content and
      // never moves the cursor (#261); a change in it alone is worth one digest, a steady state is not.
      const waiting = this.deps.registry().all()
        .flatMap((agent) => {
          const waiting = reportedTerminalWait(agent);
          return waiting && channelsOf(agent).includes(channel) ? [{ agentId: agent.agentId, address: agent.address, ...waiting }] : [];
        });
      const waitingSig = JSON.stringify(waiting.map((w) => [w.agentId, w.since]));
      const waitingChanged = waitingSig !== (this.waitingSig.get(channel) ?? "[]");
      this.waitingSig.set(channel, waitingSig);
      // A shrinking set is news too (a dialog was answered): it stops a pending observer wake.
      // Do not consume a local notice just because an offline observer is still in the registry.
      const channelObservers = observers.filter((r) => channelsOf(r).includes(channel));
      const reachable = channelObservers.filter((r) => r.status !== "offline" && this.deps.connected(r));
      const headlessDialogCancellations = reachable.length ? this.deps.takeDialogCancellations(channel) : [];
      if (!changed.length && !waitingChanged && !headlessDialogCancellations.length) continue;
      const visible = changed.slice(0, 20);
      const omitted = changed.slice(20);
      const digest: ChannelDigest = {
        digestId: `${role.host}:${++this.seq}`,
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
            const closure = this.deps.latestChildClose(m);
            // Consume only what this batch's stored parent card can acknowledge. The journal may
            // already contain a newer closure while the parent projection is still being saved.
            const newClosure = closure && closure.at <= (m.contentActivityAt ?? m.lastActivityAt ?? 0) && ahead(closure.at, m.threadId) ? closure : undefined;
            const change = newClosure?.evidence ? { lastChildClosed: newClosure.evidence } : {};
            const latest = this.deps.latestReply(m);
            if (!latest) return change;
            const { reply, eventId } = latest;
            const clipped = reply.text.length > DIGEST_PREVIEW_CHARS;
            return {
              ...change,
              ...(newClosure && !ahead(reply.at, m.threadId) ? { lastReplyIsContext: true as const } : {}),
              lastReplier: reply.agentId,
              lastReplierAddress: reply.address ?? this.deps.registry().get(reply.agentId)?.address,
              lastReplyAt: reply.at,
              lastReplyText: clipped ? digestPreview(reply.text) : reply.text,
              ...(eventId ? { lastReplyEventId: eventId } : {}),
              ...(reply.source === "operator" ? { lastReplySource: "operator" as const } : {}),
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
        ...(role.isRoot ? {} : { partial: true }),
        // A cancellation-only digest must not turn an unchanged wait into a new actionable alert.
        ...((waitingChanged || (changed.length && waiting.length)) ? { waiting } : {}),
        ...(headlessDialogCancellations.length ? { headlessDialogCancellations } : {}),
      };
      for (const rec of channelObservers) this.deps.notify(rec.agentId, digest);
      if (!visible.length) continue;
      // A channel cursor is global (one digest per channel per interval); persisting it is what
      // stops a restart from replaying stored activity to a new observer (v4-11 review).
      // #132: advance exactly past the newest Thread shown (time AND id), never to "now": a Thread
      // tied at that millisecond, or written between the read and now, is still ahead of the cursor.
      const lastShown = visible.at(-1)!;
      this.since.set(channel, lastShown.contentActivityAt ?? lastShown.lastActivityAt ?? since);
      this.sinceThread.set(channel, lastShown.threadId);
      moved = true;
    }
    if (moved) {
      this.save();
    }
  }

  private save(): void {
    this.deps.kv.set("digestSince", Object.fromEntries(this.since));
    this.deps.kv.set("digestSinceThread", Object.fromEntries(this.sinceThread));
  }
}
