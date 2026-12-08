import type { WebSocket } from "ws";
import type { Peer } from "@cafe/protocol/peer";

/** An open outgoing direct link to another Host (ADR-0004). */
export interface DirectLink {
  peer: Peer;
  ws: WebSocket;
  lastUsed: number;
}

/** What the link table reads from the Daemon, each evaluated when used (#319 v9 rule 6). */
export interface LinkTableDeps {
  kv: { get<T>(key: string): T | undefined; set(key: string, value: unknown): void };
  /** A link unused for this long is closed by the sweep. */
  idleMs(): number;
}

/**
 * Round 92 (#319 v9 S6b, spec §4.4): the state of direct links between Daemons, used while the Root
 * is offline (ADR-0004). Owns the open links by Host, the dials in flight (one per Host), which links
 * take part in each Thread, the other Hosts' addresses (kv `peerUrls`) and the idle sweep. Opening a
 * link (WebSocket, TLS identity, handlers) stays in the Daemon.
 */
export class LinkTable {
  private readonly deps: LinkTableDeps;
  private readonly links = new Map<string, DirectLink>();
  private readonly linking = new Map<string, Promise<Peer>>();
  private readonly threadLinks = new Map<string, Set<Peer>>();
  private readonly urls = new Map<string, string>();
  private sweepTimer?: ReturnType<typeof setInterval>;

  constructor(deps: LinkTableDeps) {
    this.deps = deps;
  }

  /** Read the addresses remembered from the Root's Host list (a child only). */
  load(): void {
    for (const [host, url] of Object.entries(this.deps.kv.get<Record<string, string>>("peerUrls") ?? {})) this.urls.set(host, url);
  }

  /** Close idle links periodically (a child only; the Root keeps no direct links). */
  start(): void {
    this.sweepTimer = setInterval(() => this.sweep(Date.now()), Math.min(this.deps.idleMs(), 60_000));
    this.sweepTimer.unref?.();
  }

  stop(): void {
    clearInterval(this.sweepTimer);
  }

  // --- links -------------------------------------------------------------

  get(host: string): DirectLink | undefined {
    return this.links.get(host);
  }

  set(host: string, link: DirectLink): void {
    this.links.set(host, link);
  }

  /** Remove `host`'s link only if it is still `peer`: a stale socket closing must not evict its replacement. */
  deleteIf(host: string, peer: Peer): void {
    if (this.links.get(host)?.peer === peer) this.links.delete(host);
  }

  /** Remove and close `host`'s link, whichever it is (the Host was forgotten). */
  dropHost(host: string): void {
    const link = this.links.get(host);
    if (!link) return;
    this.links.delete(host);
    link.ws.close();
  }

  /** Mark `peer`'s link used now, if it is still the link for its Host. */
  touch(peer: Peer): void {
    const host = peer.meta.host as string | undefined;
    const cur = host ? this.links.get(host) : undefined;
    if (cur?.peer === peer) cur.lastUsed = Date.now();
  }

  /** Any open link (replication falls back to one while the Root is away). */
  firstOpen(): Peer | undefined {
    for (const link of this.links.values()) if (!link.peer.isClosed) return link.peer;
    return undefined;
  }

  /** Close links unused for `idleMs`. */
  sweep(now: number): void {
    const idle = this.deps.idleMs();
    for (const [host, link] of this.links) {
      if (now - link.lastUsed < idle) continue;
      this.links.delete(host);
      link.ws.close();
    }
  }

  closeAll(): void {
    for (const link of this.links.values()) link.ws.close();
  }

  // --- dials in flight ---------------------------------------------------

  pending(host: string): Promise<Peer> | undefined {
    return this.linking.get(host);
  }

  /** Share one dial per Host; the entry clears itself when the dial settles. Returns the tracked promise. */
  track(host: string, attempt: Promise<Peer>): Promise<Peer> {
    const tracked = attempt.finally(() => this.linking.delete(host));
    this.linking.set(host, tracked);
    return tracked;
  }

  // --- Thread participation ----------------------------------------------

  join(threadId: string, peer: Peer): void {
    let set = this.threadLinks.get(threadId);
    if (!set) this.threadLinks.set(threadId, (set = new Set()));
    set.add(peer);
  }

  /** Forget `peer` in every Thread; a Thread left with no link loses its key. */
  drop(peer: Peer): void {
    for (const [id, set] of this.threadLinks) {
      set.delete(peer);
      if (set.size === 0) this.threadLinks.delete(id);
    }
  }

  peersOf(threadId: string): ReadonlySet<Peer> | undefined {
    return this.threadLinks.get(threadId);
  }

  // --- other Hosts' addresses ---------------------------------------------

  urlOf(host: string): string | undefined {
    return this.urls.get(host);
  }

  hasUrl(host: string): boolean {
    return this.urls.has(host);
  }

  allUrls(): IterableIterator<string> {
    return this.urls.values();
  }

  /** Adopt addresses from the Root's Host list; kv is written only when something changed. */
  learnUrls(list: ReadonlyArray<{ host: string; url?: string }>, self: string): void {
    let changed = false;
    for (const d of list) {
      if (d.host === self || !d.url || this.urls.get(d.host) === d.url) continue;
      this.urls.set(d.host, d.url);
      changed = true;
    }
    if (changed) this.save();
  }

  /** Forget `host`'s address; returns the removed address (kv written only then). */
  forgetUrl(host: string): string | undefined {
    const url = this.urls.get(host);
    if (url === undefined) return undefined;
    this.urls.delete(host);
    this.save();
    return url;
  }

  private save(): void {
    this.deps.kv.set("peerUrls", Object.fromEntries(this.urls));
  }
}
