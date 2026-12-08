import { networkInterfaces } from "node:os";
import { RpcError } from "@cafe/protocol/peer";

/**
 * Round 88 (#319 v6 P1): daemon addresses, one implementation.
 *
 * These used to be free functions at the bottom of `daemon.ts`, which meant the 9k-line class file
 * also owned host:port parsing. The rules are pure string logic plus one `networkInterfaces()` scan;
 * they have no daemon state, so they belong beside the other narrow modules.
 *
 * Nothing here is new behaviour: every function moved verbatim. The #76 and #247 comments are kept
 * because they are the only record of why the rules look the way they do.
 */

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

export function lanAddress(): string {
  for (const list of Object.values(networkInterfaces())) {
    for (const ni of list ?? []) if (ni.family === "IPv4" && !ni.internal) return ni.address;
  }
  return "127.0.0.1";
}

/** The address this Host tells other machines to dial: `advertise` (if set) or the LAN IP, plus the port. */
export function advertisedAddress(config: { advertise?: string; port: number }): string {
  return hostWithPort(config.advertise ?? lanAddress(), config.port);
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

/**
 * Round 92 (#319 v9, Host network operations): what a person's pin for another Host means as a dial
 * address. On a TLS network a pin is a main address: once that Host has told us its TLS port the
 * address is its `wss://` endpoint; until then it stays a bare `host:port`, which is upgraded when
 * dialled — never shown or used as `ws://` (#92).
 */
export function pinnedDialAddress(pin: string | undefined, tlsNetwork: boolean, tlsEndpoints: ReadonlyMap<string, string>): string | undefined {
  if (!pin) return undefined;
  if (/^wss?:\/\//.test(pin)) return pin;
  if (tlsNetwork) return tlsEndpoints.get(pin) ?? pin;
  return `ws://${pin}`;
}

/**
 * A child address proven reachable from this Host. A pin counts only once the probe recorded it as
 * known; until then the last verified address keeps being shared, so an unreachable pin never breaks
 * the other children's direct links. A plaintext address remembered before the network used TLS is
 * stale: nothing dials it as is, and handing it out showed `ws://<old address>` (#92).
 */
export function verifiedDialAddress(pinned: string | undefined, known: string | undefined, tlsNetwork: boolean): string | undefined {
  if (pinned && known === pinned) return pinned;
  if (known && tlsNetwork && known.startsWith("ws://")) return undefined;
  return known || undefined;
}

/** The TLS pin keys an address stands for: its `host:port`, plus its learned TLS endpoint's. */
export function endpointKeys(url: string, tlsEndpoints: ReadonlyMap<string, string>): string[] {
  const keyOf = (u: string) => u.replace(/^wss?:\/\//, "").replace(/\/.*$/, "");
  const plain = keyOf(url);
  const tls = tlsEndpoints.get(plain);
  return tls ? [plain, keyOf(tls)] : [plain];
}

/**
 * v4-8: the TLS pins a forgotten Host's address held that may be dropped — those no other peer
 * address (and not the Root) still uses. A reused address must not lose a live peer's pin: clearing
 * it would silently trust that peer's next key.
 */
export function releasablePins(url: string, stillUsed: Iterable<string>, tlsEndpoints: ReadonlyMap<string, string>, pins: Readonly<Record<string, unknown>>): string[] {
  const inUse = new Set<string>();
  for (const u of stillUsed) for (const k of endpointKeys(u, tlsEndpoints)) inUse.add(k);
  return endpointKeys(url, tlsEndpoints).filter((k) => k in pins && !inUse.has(k));
}
