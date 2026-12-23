import { networkInterfaces } from "node:os";
import { isIP } from "node:net";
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
  return hasPort(addr) ? addr : `${isIP(addr) === 6 ? `[${addr}]` : addr}:${port}`;
}

/** `advertise` without any port it carries (the TLS address uses the TLS port instead). */
export function bareHost(addr: string): string {
  if (!hasPort(addr)) return addr;
  return addr.replace(/:\d+$/, "");
}

/** Return an error if an IPv6 join address cannot be reached by the IPv4-only TLS listener. */
export function joinAddressProblem(input: {
  advertise?: string;
  bind?: string;
  addresses: readonly string[];
  ipv6Available?: boolean;
  port: number;
  tlsPort?: number;
}): { detail: string; next: string } | undefined {
  if (!input.bind) return;
  const ipv4Only = isIP(input.bind) === 4;
  const next = (family: string) => `set advertise to a reachable ${family} address with cafe config set advertise <address>, then restart this daemon`;
  if (!input.advertise) {
    if (input.addresses.length === 1 && bareHost(input.addresses[0]!) === "127.0.0.1" && input.ipv6Available) {
      return {
        detail: ipv4Only ? "this machine has only IPv6 network addresses, but this Cafe's encrypted listener accepts only IPv4"
          : "the automatic join address is local-only; set the IPv6 address other machines use to reach this Cafe",
        next: next(ipv4Only ? "IPv4" : "IPv6"),
      };
    }
    return;
  }
  if (!ipv4Only) return;
  const host = bareHost(input.advertise);
  if (isIP(host.replace(/^\[|\]$/g, "")) !== 6) return;
  // An explicit forwarding port is not the direct listener; do not infer its address family.
  if (hasPort(input.advertise) && input.advertise !== hostWithPort(host, input.port) && input.advertise !== hostWithPort(host, input.tlsPort ?? input.port)) return;
  return {
    detail: `the advertised address ${input.advertise} uses IPv6, but this Cafe's encrypted listener accepts only IPv4`,
    next: next("IPv4"),
  };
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
  const reachable = o.lan.filter((a) => !unreachableFromOthers(a));
  const lan = reachable.length ? reachable : o.lan.length ? o.lan : ["127.0.0.1"];
  return { addresses: lan.map((a) => hostWithPort(a, port)), advertised: false };
}

/**
 * Round 165: addresses another machine cannot dial, left out of join suggestions when any other
 * exists: link-local 169.254/16, and 198.18/15 (RFC 2544 benchmarking), which proxy tools such as
 * Clash or Surge give their TUN interface — a newcomer was offered `198.18.0.1` as the way in.
 */
function unreachableFromOthers(ip: string): boolean {
  const [a, b] = ip.split(".").map(Number);
  return (a === 169 && b === 254) || (a === 198 && (b === 18 || b === 19));
}

export const TLS_INVITE_NEXT = "enable TLS on the Root with `cafe config set security.mode tls`, restart it, then run `cafe host invite` there";

/** Quote the values in a command intended for a POSIX shell. */
function shellWord(value: string): string {
  return /^[a-zA-Z0-9_.:/-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
}

/** #247: only the first of the Root's addresses carries the one-use invitation. */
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
    return `cafe connect ${shellWord(address)} --token ${shellWord(input.token)}${invite}${input.caFingerprint ? ` --ca-fingerprint ${shellWord(input.caFingerprint)}` : ""}`;
  });
}

/** A configured Root is a bare authority with an explicit, nonzero port. */
export function parseRootAddress(input: string): string | undefined {
  const match = /^(\[[^\[\]]+\]|[^:/?#@\\\s%]+):([0-9]+)$/.exec(input.trim());
  if (!match) return;
  const port = Number(match[2]); // URL.port drops an explicitly specified default port.
  if (port < 1 || port > 65_535) return;
  try {
    const url = new URL(`ws://${match[1]}:${port}`);
    if (url.hostname && url.pathname === "/" && !url.username && !url.password && !url.search && !url.hash) return `${url.hostname}:${port}`;
  } catch { /* malformed host */ }
}

/** Historical join commands accepted one trailing slash. Never persist that spelling again. */
export function parseSavedRootAddress(input: string): string | undefined {
  return parseRootAddress(input.trim().replace(/\/$/, ""));
}

export const ADVERTISE_REQUIREMENT = "advertise must be a hostname or IP address, optionally with a port (1–65535), without a scheme or path";

/** Use the same authority parser as connect, also allowing omission of the port. */
export function parseAdvertiseAddress(input: string): string | undefined {
  const value = input.trim();
  if (!value) return;
  if (hasPort(value)) return parseRootAddress(value);
  const address = parseRootAddress(hostWithPort(value, 1));
  return address?.slice(0, -2);
}

export const ROOT_ADDRESS_REQUIREMENT = "Root address must be host:port, without a scheme or path";
export const ROOT_ADDRESS_NEXT = "cafe root set <host:port>";

export function assertRootAddress(input: string): string {
  const address = parseRootAddress(input);
  if (!address) throw new RpcError("bad_request", `${ROOT_ADDRESS_REQUIREMENT}\nnext: ${ROOT_ADDRESS_NEXT}`);
  return address;
}

/** What the hub saves for another machine: `host:port`, or the URL that machine announced. */
export function isDialableAddress(addr: string): boolean {
  return /:\d+\/?$/.test(addr) && URL.canParse(/^wss?:\/\//.test(addr) ? addr : `ws://${addr}`);
}

/** A peer address is accepted only when it can become a WebSocket URL. */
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
