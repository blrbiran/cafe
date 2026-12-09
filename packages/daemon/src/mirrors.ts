import type { ThreadMeta } from "@cafe/protocol";
import type { Store } from "./store.ts";

/**
 * Round 88 (#319 v6 P1.3): copies of another Host's open Order (v4-20 #154 step 2).
 *
 * Moved verbatim out of `daemon.ts`. These are local facts and one derived judgement:
 *
 * - `hostSeen`: the local clock, at most one write a minute per Host (`noteSeen`).
 * - `abandonedMirrors`: a person's set-aside mark. Never an event; the owner is not told.
 * - `mirrorOf(meta)`: derived on every read from the owner's state plus those two maps.
 *
 * The daemon injects what it alone knows: who is online (which differs on Root and child), whether
 * the owner was forgotten, whether the local Order is still tracked, and when this process started.
 * Reading `mirrorOf` can drop a stale mark, which is the existing lazy-cleanup contract — a read is
 * therefore allowed to persist that one cleanup.
 */

export interface MirrorDeps {
  store: Store;
  host: string;
  isRoot: boolean;
  /** Root: from its daemon records. Child: the Root's view, or `unknown` while the Root is offline. */
  ownerState(host: string): "online" | "offline" | "unknown";
  /** The Root of this child, or undefined on a Root. */
  rootHost?(): string | undefined;
  rootOnline(): boolean;
  forgotten(host: string): boolean;
  mirrorStaleMs(): number;
  startedAt(): number;
  /** Old rows may lack `orderHost`; the journal is read once and cached. */
  orderOwner(meta: ThreadMeta): string | undefined;
  log(message: string): void;
}

type Mark = { orderId: string; owner: string; markedAt: number; by: string };

export class Mirrors {
  private hostSeenCache?: Record<string, number>;
  private readonly hostSeenWritten = new Map<string, number>();
  private mirrorMarks?: Record<string, Mark>;
  private readonly legacyOwners = new Map<string, string | undefined>();

  private readonly deps: MirrorDeps;

  constructor(deps: MirrorDeps) {
    this.deps = deps;
  }

  // ---- hostSeen -----------------------------------------------------------------------------

  private hostSeenMap(): Record<string, number> {
    return (this.hostSeenCache ??= { ...(this.deps.store.getKv<Record<string, number>>("hostSeen") ?? {}) });
  }

  /** Local clock only; at most one write a minute per Host unless `force` (a disconnect). */
  noteSeen(host: string | undefined, force = false, at = Date.now()): void {
    if (!host || host === this.deps.host) return;
    const now = Date.now();
    if (!force && now - (this.hostSeenWritten.get(host) ?? 0) < 60_000) return;
    const map = this.hostSeenMap();
    if ((map[host] ?? 0) >= at) return;
    this.hostSeenWritten.set(host, now);
    map[host] = at;
    try {
      this.deps.store.setKv("hostSeen", map);
    } catch {
      // the store is closing; the in-memory value still answers until then
    }
  }

  /** When this Host last saw `host`; never seen (or before this feature) → this daemon's start. */
  lastSeenOf(host: string): number {
    return this.hostSeenMap()[host] ?? this.deps.startedAt();
  }

  /** When this Host last saw `host`, if it ever did (no default). */
  seenAt(host: string): number | undefined {
    return this.hostSeenMap()[host];
  }

  // ---- set-aside marks -----------------------------------------------------------------------

  marks(): Record<string, Mark> {
    return (this.mirrorMarks ??= { ...(this.deps.store.getKv<Record<string, Mark>>("abandonedMirrors") ?? {}) });
  }

  private saveMarks(): void {
    try {
      this.deps.store.setKv("abandonedMirrors", this.marks());
    } catch {
      // closing store
    }
  }

  dropMarks(threadIds: string[]): void {
    const marks = this.marks();
    let changed = false;
    for (const id of threadIds) if (marks[id]) { delete marks[id]; changed = true; }
    if (changed) this.saveMarks();
  }

  /** The mark for one Thread's current Order, if any (recovery uses it to tell a set-aside copy apart). */
  markFor(threadId: string, orderId: string): Mark | undefined {
    const mark = this.marks()[threadId];
    return mark && mark.orderId === orderId ? mark : undefined;
  }

  // ---- derived mirror state ------------------------------------------------------------------

  /** Rows from before `orderHost` existed: read the current Order's owner from the journal once. */
  ownerOf(meta: ThreadMeta): string | undefined {
    if (meta.orderHost) return meta.orderHost;
    if (!meta.from?.host || meta.from.host === this.deps.host) return meta.from?.host;
    const key = `${meta.threadId}:${meta.orderId}`;
    if (!this.legacyOwners.has(key)) {
      let host: string | undefined;
      try {
        host = this.deps.orderOwner(meta);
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
    if (!owner || owner === this.deps.host) return undefined;
    const mark = this.marks()[meta.threadId];
    const open = meta.status === "routing" || meta.status === "delivering" || meta.status === "working";
    if (!open) {
      // Lazy cleanup: a mark outlives nothing once its copy closed.
      if (mark) this.dropMarks([meta.threadId]);
      return undefined;
    }
    const state = this.deps.ownerState(owner);
    // The judgement uses the daemon's start as a grace for a Host never recorded; the person is
    // shown the best evidence of the owner's last news instead (the copy's own last activity).
    const seen = this.seenAt(owner);
    const since = seen ?? meta.lastActivityAt ?? meta.createdAt;
    if (mark && mark.orderId !== meta.orderId) this.dropMarks([meta.threadId]);
    else if (mark && state !== "online") return { owner, state: "set_aside", since, setAsideAt: mark.markedAt };
    if (state !== "offline") return undefined;
    const forgotten = this.deps.forgotten(owner);
    if (!forgotten && Date.now() - this.lastSeenOf(owner) < this.deps.mirrorStaleMs()) return undefined;
    return { owner, state: "waiting", since, ...(forgotten ? { forgotten: true } : {}) };
  }

  /** Every open copy this Host holds, with its derived mirror state (doctor, bulk set-aside). */
  openCopies(liveMeta: (threadId: string) => ThreadMeta | undefined): Array<{ meta: ThreadMeta; owner: string; mirror: ThreadMeta["mirror"] }> {
    const out: Array<{ meta: ThreadMeta; owner: string; mirror: ThreadMeta["mirror"] }> = [];
    let cursor: { createdAt: number; threadId: string } | undefined;
    while (true) {
      const page = this.deps.store.threads.openPage(1000, cursor);
      if (!page.length) break;
      for (const stored of page) {
        const meta = liveMeta(stored.threadId) ?? stored;
        const owner = this.ownerOf(meta);
        if (!owner || owner === this.deps.host) continue;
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
  abandonCopy(threadId: string, by: string, metaOf: (threadId: string) => ThreadMeta | undefined, error: (code: string, message: string) => Error): { threadId: string; owner: string; at: number } {
    const meta = metaOf(threadId);
    if (!meta) throw error("not_found", `unknown thread ${threadId}`);
    const owner = this.ownerOf(meta);
    if (!owner || owner === this.deps.host) throw error("owned_here", "this Host owns that Order; cancel it instead (cafe cancel)");
    const mirror = this.mirrorOf(meta);
    if (mirror?.state === "set_aside") return { threadId, owner, at: mirror.setAsideAt! };
    if (!(meta.status === "routing" || meta.status === "delivering" || meta.status === "working")) throw error("not_open", "that copy is not open");
    const state = this.deps.ownerState(owner);
    if (state === "online") throw error("host_online", `${owner} is online; cancel it there (\`cafe cancel ${threadId}\` on ${owner})`);
    if (state === "unknown") throw error("owner_unknown", `this Host cannot tell whether ${owner} is online while its Root is offline; try again once the Root is back`);
    if (mirror?.state !== "waiting") {
      throw error("not_waiting", `${owner} was seen ${Math.round((Date.now() - this.lastSeenOf(owner)) / 60_000)} min ago; a copy can be set aside once its owner has been away for ${Math.round(this.deps.mirrorStaleMs() / 3_600_000)} h (or the Host was removed)`);
    }
    const at = Date.now();
    this.marks()[threadId] = { orderId: meta.orderId, owner, markedAt: at, by };
    this.saveMarks();
    this.deps.log(`set aside copy ${threadId} (Order ${meta.orderId} owned by ${owner}, ${by})`);
    // No event exists to push; the caller (CLI/Web) re-reads the Thread.
    return { threadId, owner, at };
  }

  /** v4-20 bulk form: every waiting copy owned by `host`; a dry run unless `yes`. */
  abandonCopies(host: string, yes: boolean, liveMeta: (threadId: string) => ThreadMeta | undefined, metaOf: (threadId: string) => ThreadMeta | undefined, error: (code: string, message: string) => Error): { host: string; threads: string[]; applied: boolean } {
    const threads = this.openCopies(liveMeta).filter((c) => c.owner === host && c.mirror?.state === "waiting").map((c) => c.meta.threadId);
    if (yes) for (const id of threads) this.abandonCopy(id, "bulk", metaOf, error);
    return { host, threads, applied: yes };
  }
}
