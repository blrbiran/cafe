/**
 * Transport scheme helpers (v4-6 #61). One place decides `ws:`/`wss:` and `http:`/`https:` so no
 * caller hard-codes a scheme. Defaults to plaintext for callers that have not opted into TLS
 * (the Web UI on 4777 never dials the TLS port).
 */

export interface SchemeOptions {
  tls?: boolean;
  /** Path appended for the WebSocket endpoint; `/ws` for a Daemon. */
  path?: string;
}

/** `ws://host:port/ws` or `wss://host:port/ws`. */
export function daemonWsUrl(addr: string, opts: SchemeOptions = {}): string {
  const scheme = opts.tls ? "wss" : "ws";
  const path = opts.path ?? "/ws";
  return `${scheme}://${addr}${path.startsWith("/") ? path : `/${path}`}`;
}

/** `http://host:port` or `https://host:port`. */
export function daemonHttpUrl(addr: string, opts: SchemeOptions = {}): string {
  return `${opts.tls ? "https" : "http"}://${addr}`;
}

/**
 * A hostname on this machine: `localhost`, `::1` (bracketed or not) or `127.0.0.0/8`. #319 v10 C8:
 * the client-side answer for every CLI, extension and SDK caller (they had nine copies that disagreed
 * on `::1` and `127.x`). The Daemon's own check of a request's socket address is separate.
 */
export function isLoopbackHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return host === "localhost" || host === "::1" || /^127(?:\.\d{1,3}){3}$/.test(host);
}

/** `isLoopbackHost` for a `host:port`, `[v6]:port`, bare host or URL. */
export function isLoopbackAddr(target: string): boolean {
  // A bare IPv6 address (`::1`, no brackets, no port) is not a URL authority.
  if (!target.includes("://") && !target.startsWith("[") && target.split(":").length > 2) return isLoopbackHost(target);
  try {
    return isLoopbackHost(new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(target) ? target : `http://${target}`).hostname);
  } catch {
    return isLoopbackHost(target.replace(/:\d+$/, ""));
  }
}

/** Transport allowed for owner, connector, and operator capabilities. */
export function callerCredentialTransport(target: string): "loopback" | "verified-tls" | "remote-plaintext" {
  try {
    const url = new URL(/^https?:\/\//i.test(target) ? target : `http://${target}`);
    if (url.protocol === "https:") return "verified-tls";
    if (isLoopbackHost(url.hostname)) return "loopback";
  } catch {
    return "remote-plaintext";
  }
  return "remote-plaintext";
}