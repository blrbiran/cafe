import { parseSavedRootAddress } from "../net/addresses.ts";

/** What the Root address book reads from the Daemon, each evaluated when used (#319 v9 rule 6). */
export interface RootAddressesDeps {
  kv: { get<T>(key: string): T | undefined; set(key: string, value: unknown): void };
}

export const DISCOVERY_MIN_MS = 30_000;
export const DISCOVERY_MAX_MS = 5 * 60_000;
export const DISCOVERY_MAX_TRIES = 6;
const MAX_LEARNED = 8;

/**
 * Round 92 (#319 v9 S6a, spec §4.4): where a child Host looks for its Root. Owns the addresses the
 * Root reported (`root/moved`, v4-10; kv `rootAddresses`, newest first, at most 8), the last address
 * that worked (kv `lastRoot`), the reconnect rotation (#104) and the mDNS rediscovery backoff.
 * Dialling stays in the Daemon: it touches TLS, registration, replication and digest take-over.
 */
export class RootAddresses {
  private readonly deps: RootAddressesDeps;
  private learned: string[] = [];
  /** The address the last successful uplink was dialled at. */
  last?: string;
  /** Reconnect rotation over the candidates, advanced on failed dials. */
  private dialIndex = 0;
  /** After a live link drops, start this rotation at the address that carried it. */
  private preferLast = false;
  private discoveryDelayMs = DISCOVERY_MIN_MS;
  private discoveryTries = 0;
  private lastDiscoveryAt = 0;

  constructor(deps: RootAddressesDeps) {
    this.deps = deps;
  }

  /** Where the Root was reachable last time, and where it said it could be reached. */
  load(): void {
    const learned = this.deps.kv.get<string[]>("rootAddresses") ?? [];
    this.learned = RootAddresses.valid(learned).slice(0, MAX_LEARNED);
    const last = this.deps.kv.get<string>("lastRoot");
    this.last = typeof last === "string" ? parseSavedRootAddress(last) : undefined;
  }

  private static valid(values: readonly string[]): string[] {
    return [...new Set(values.map((value) => typeof value === "string" ? parseSavedRootAddress(value) : undefined)
      .filter((address): address is string => address !== undefined))];
  }

  /** The configured address, the last one that worked, then learned ones; deduplicated, in that order. */
  candidates(configured: string | undefined): string[] {
    const list = [configured, this.last, ...this.learned].filter((x): x is string => !!x);
    return [...new Set(list)];
  }

  /** The candidate the rotation points at; `fallback` when the list is empty. */
  pick(list: readonly string[], fallback: string): string {
    const start = this.preferLast && this.last ? Math.max(0, list.indexOf(this.last)) : 0;
    return list[(start + this.dialIndex) % list.length] ?? fallback;
  }

  /** Merge reported addresses: only `host:port`, deduplicated, newest first, bounded; kv only on change. */
  remember(addresses: string[]): void {
    const clean = RootAddresses.valid(addresses);
    if (!clean.length) return;
    const merged = [...new Set([...clean, ...this.learned])].slice(0, MAX_LEARNED);
    if (merged.join() === this.learned.join()) return;
    this.learned = merged;
    this.deps.kv.set("rootAddresses", merged);
  }

  /** Keep the authenticated address without declaring the new link stable enough to reset retry policy. */
  rememberReachable(target: string): void {
    if (this.last === target) return;
    this.last = target;
    this.deps.kv.set("lastRoot", target);
  }

  /** A link that completed initialization can reset rotation and discovery backoff. */
  connected(target: string): void {
    this.resetRotation();
    this.discoveryDelayMs = DISCOVERY_MIN_MS;
    this.discoveryTries = 0;
    this.rememberReachable(target);
  }

  /**
   * #381: an uplink that was live dropped. Its address is the best evidence available, so the next
   * dial goes there first; if that dial fails, `failed()` resumes the normal rotation.
   */
  dropped(): void {
    this.preferLast = true;
    this.dialIndex = 0;
  }

  /** Advance after a failed dial. True when it is time to try rediscovery. */
  failed(candidateCount: number): boolean {
    this.dialIndex += 1;
    return this.dialIndex % Math.max(2, candidateCount * 2) === 0;
  }

  /** A person pointed this Host at a Root: start the rotation from the configured address. */
  resetRotation(): void {
    this.dialIndex = 0;
    this.preferLast = false;
  }

  get discoveryAvailable(): boolean { return this.discoveryTries < DISCOVERY_MAX_TRIES; }

  /**
   * The rediscovery budget (v4-10): 30 s → 1 m → 2 m → 4 m → 5 m, then stop — a permanently orphaned
   * child must not multicast forever. The caller checks stopped/online/config first; this checks the
   * tries cap, then the rate, and only then spends a try.
   */
  mayDiscover(now: number): boolean {
    if (this.discoveryTries >= DISCOVERY_MAX_TRIES) return false;
    if (now - this.lastDiscoveryAt < this.discoveryDelayMs) return false;
    this.lastDiscoveryAt = now;
    this.discoveryTries += 1;
    this.discoveryDelayMs = Math.min(DISCOVERY_MAX_MS, this.discoveryDelayMs * 2);
    return true;
  }
}
