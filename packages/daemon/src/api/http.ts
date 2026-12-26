import type { z } from "zod";
import { gzipSync } from "node:zlib";
import type { IncomingMessage, ServerResponse } from "node:http";
import { networkInterfaces } from "node:os";
import { DEFAULT_CHANNEL, MAX_HTTP_JSON_BYTES, THREAD_STATUS_FILTERS, type ThreadStatusFilter } from "@cafe/protocol";
import { invalidInput, RpcError } from "@cafe/protocol/peer";

/**
 * Round 91 (#319 v8 D2): the request/response primitives, lifted out of `server.ts`.
 *
 * These are the pieces every route shares and none of them touch the Daemon: address and origin
 * checks (#65), the bearer token reader, the bounded JSON reader, the gzip writer, and the query
 * parameter parsers. Moving them first means the coming route table can import one small module
 * instead of reaching into the 1,600-line handler file.
 */

let hostCache: { daemonId: unknown; hosts: Set<string>; at?: number } | undefined;

/** Loopback in `remoteAddress` form; a test through a proxy would not be, which is intended. */
export function isLoopback(req: IncomingMessage): boolean {
  const a = req.socket.remoteAddress ?? "";
  return a === "127.0.0.1" || a === "::1" || a === "::ffff:127.0.0.1";
}

/** `host:port`, `[::1]:port` and a bare IPv6 address all reduce to the host part. */
export function hostOnly(host: string): string {
  const v6 = /^\[([^\]]+)\](?::\d+)?$/.exec(host);
  if (v6) return v6[1]!;
  const withPort = /^([^:]+):\d+$/.exec(host);
  return (withPort ? withPort[1]! : host).toLowerCase();
}

/** `Host` header reduced to what an Origin must match: lowercase host:port, default port dropped. */
export function hostOnlyPort(host: string): string {
  const lower = host.trim().toLowerCase();
  try {
    return new URL(`http://${lower}`).host;
  } catch {
    return lower;
  }
}

/** The daemon facts the host checks need; keeps this module from importing `Daemon`. */
export interface HostCheckFacts {
  id: unknown;
  host: string;
  advertise?: string;
}

/**
 * Hosts a browser may use to reach this daemon (#65). A page can only be trusted when it came from
 * one of these: a DNS-rebinding page arrives with its own domain in `Host`, and an IP that belongs to
 * this machine cannot be rebound.
 */
export function allowedHosts(facts: HostCheckFacts, fresh = false): Set<string> {
  if (!fresh && hostCache && hostCache.daemonId === facts.id) return hostCache.hosts;
  const hosts = new Set<string>(["localhost", "127.0.0.1", "::1", facts.host.toLowerCase()]);
  if (facts.advertise) hosts.add(hostOnly(facts.advertise));
  for (const list of Object.values(networkInterfaces())) {
    for (const ni of list ?? []) if (ni.address) hosts.add(ni.address.toLowerCase());
  }
  hostCache = { daemonId: facts.id, hosts };
  return hosts;
}

/**
 * An address that came up after the cache was built (a VPN, a DHCP change) is ours too. Rebuild on a
 * miss, at most once a second, so an unknown Host cannot make every request walk the interfaces.
 */
export function isOurHost(facts: HostCheckFacts, host: string): boolean {
  if (allowedHosts(facts).has(host)) return true;
  const now = Date.now();
  const cache = hostCache;
  if (cache && cache.daemonId === facts.id && cache.at && now - cache.at < 1000) return false;
  const hosts = allowedHosts(facts, true);
  if (hostCache) hostCache.at = now;
  return hosts.has(host);
}

export function hostAllowed(req: IncomingMessage, facts: HostCheckFacts): boolean {
  const raw = req.headers.host;
  // HTTP/1.1 requires Host; a missing one is not a browser we can vouch for.
  if (!raw) return false;
  return isOurHost(facts, hostOnly(raw));
}

/**
 * A browser sends `Origin` on every cross-origin write, and a page cannot forge it. A request from
 * the console/CLI/MCP has no Origin at all, so it is allowed; what must never pass is a page on some
 * other site (CSRF, #65). Same-origin means the Origin names exactly the scheme + host + port the
 * request arrived on, not merely a hostname this machine answers to (#65 follow-up).
 */
export function originAllowed(req: IncomingMessage, facts: HostCheckFacts): boolean {
  const origin = req.headers.origin;
  if (!origin) return true;
  const host = req.headers.host;
  if (!host) return false;
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  const scheme = (req.socket as { encrypted?: boolean }).encrypted ? "https" : "http";
  if (url.protocol !== `${scheme}:`) return false;
  if (url.host.toLowerCase() !== hostOnlyPort(host)) return false;
  // Belt and braces: a forged Host that is not one of ours still fails.
  return isOurHost(facts, hostOnly(url.host.toLowerCase()));
}

/** GET/HEAD change nothing; everything else can. */
export function isWrite(method: string | undefined): boolean {
  return !!method && method !== "GET" && method !== "HEAD" && method !== "OPTIONS";
}

/**
 * The caller's token. Only `Authorization: Bearer` is accepted (v4-6 §3.6): a `?token=` parameter
 * ends up in logs, shell history and every proxy along the way.
 */
export function tokenOf(req: IncomingMessage): string | undefined {
  const h = req.headers.authorization;
  return h?.startsWith("Bearer ") ? h.slice(7) : undefined;
}

// Large content belongs in the separately bounded artifact upload endpoint.
async function readJson(req: IncomingMessage): Promise<unknown> {
  const tooLarge = () => new RpcError("body_too_large", "JSON body exceeds 1 MiB; upload large content as an attachment");
  if (Number(req.headers["content-length"]) > MAX_HTTP_JSON_BYTES) throw tooLarge();
  const chunks: Buffer[] = [];
  let bytes = 0;
  // Leave the socket open long enough to deliver a 413 if a chunked request exceeds the limit.
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    const buf = chunk as Buffer;
    bytes += buf.length;
    if (bytes > MAX_HTTP_JSON_BYTES) throw tooLarge();
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks, bytes).toString("utf8");
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) throw new RpcError("bad_request", "invalid JSON body");
    throw error;
  }
}

/**
 * The only way to read a JSON body: checked against a schema that refuses unknown fields (a lenient one
 * does not compile). An empty body reads as `{}`. Call it after the transport and credential checks, so
 * those refusals come first.
 */
export async function readBody<S extends z.ZodRawShape>(req: IncomingMessage, schema: z.ZodObject<S, z.core.$strict>): Promise<z.output<z.ZodObject<S, z.core.$strict>>> {
  const body = await readJson(req);
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new RpcError("bad_request", "expected a JSON object");
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw invalidInput(parsed.error.issues, schema);
  return parsed.data;
}

/**
 * Round 91 (#319 v8 A1): a JSON response above a floor is gzipped when the caller accepts it.
 *
 * The static assets were pre-gzipped, but every `/api/*` response was sent raw. A snapshot is ~90 KB
 * of mostly repetitive thread metadata (measured 90,834 B → 17,804 B on the live home, 5.1×). The
 * floor keeps small bodies (health polls, 404s) on one write without a compressor round trip.
 */
export const GZIP_MIN_BYTES = 1024;

export function send(res: ServerResponse, status: number, body: unknown): void {
  const json = JSON.stringify(body);
  const accepts = String(res.req?.headers["accept-encoding"] ?? "");
  // `json.length` is UTF-16 code units, not bytes: 500 CJK characters are 500 units but ~1.5 KB on
  // the wire — the exact payload the compression is for. Measure the bytes that will be sent.
  if (Buffer.byteLength(json) >= GZIP_MIN_BYTES && /\bgzip\b/.test(accepts)) {
    res.writeHead(status, { "content-type": "application/json", "content-encoding": "gzip", vary: "accept-encoding" });
    res.end(gzipSync(json));
    return;
  }
  res.writeHead(status, { "content-type": "application/json" });
  res.end(json);
}

export const MAX_LIMIT = 1000;

/** A page-size query parameter. SQLite treats LIMIT -1 as "no limit", so nothing invalid may reach it. */
export function parseLimit(raw: string | null, def: number, opts: { zeroOk?: boolean } = {}): number {
  if (raw === null || raw === "") return def;
  const n = Number(raw);
  const min = opts.zeroOk ? 0 : 1;
  if (!Number.isInteger(n) || n < min || n > MAX_LIMIT) throw new RpcError("bad_request", `invalid limit: expected integer in ${min}..${MAX_LIMIT}`);
  return n;
}

export function parseBefore(raw: string | null): number | undefined {
  if (raw === null || raw === "") return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) throw new RpcError("bad_request", "invalid before: expected a positive timestamp");
  return n;
}

export function parseStatus(raw: string | null): ThreadStatusFilter | undefined {
  if (raw === null || raw === "") return undefined;
  const status = THREAD_STATUS_FILTERS.find((known) => known === raw);
  if (!status) throw new RpcError("bad_request", `invalid status: expected ${THREAD_STATUS_FILTERS.join("|")}`);
  return status;
}

/** Re-exported so a route module can name the default channel without a protocol import. */
export { DEFAULT_CHANNEL };
