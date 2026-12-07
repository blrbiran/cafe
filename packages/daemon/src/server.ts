import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { createSecureContext, TLSSocket, type SecureContext } from "node:tls";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { networkInterfaces } from "node:os";
import { createReadStream, createWriteStream, existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync, unlinkSync } from "node:fs";
import { Readable } from "node:stream";
import { finished, pipeline } from "node:stream/promises";
import { dirname, extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ulid } from "ulid";
import { WebSocketServer } from "ws";
import { CreateOrderParams, Methods, rosterDriftSummary, sameJson, TeamSpec, type ThreadEnvelope } from "@cafe/protocol";
import { rosterDrift } from "./team-drift.ts";
import { loadTeamMember, readCafeFile } from "@cafe/protocol/cafe-file";
import { RpcError } from "@cafe/protocol/peer";
import { joinCommandsFor } from "./net/addresses.ts";
import type { Daemon } from "./daemon.ts";
import { homeId, loadConfig, saveConfig } from "./config.ts";
import { eventMatches, parseEventFilter, replayAfter } from "./events.ts";
import { orderCloseView } from "./event-preparation.ts";
import { createSseWriter, type SseWriter } from "./sse-writer.ts";
import { listRouterModels } from "./router.ts";
import { connectorStatuses } from "./connector-status.ts";
import { canonicalPathOrMissing, trustMemberPath } from "./team-paths.ts";

/** pi's model catalogue is expensive to build; settings can ask for it repeatedly. */
let modelCache: { at: number; models: string[] } | undefined;
async function routerModels(search?: string): Promise<string[]> {
  if (!modelCache || Date.now() - modelCache.at > 60_000) {
    modelCache = { at: Date.now(), models: await listRouterModels() };
  }
  const q = search?.toLowerCase();
  return q ? modelCache.models.filter((m) => m.toLowerCase().includes(q)) : modelCache.models;
}

/** Barista kinds `cafe barista start --agent` accepts; anything else (a raw `bin`) is refused (#65). */
const AGENT_NAMES = ["pi", "omp", "codex", "claude"] as const;

/**
 * The UI is a local app: nothing loads from elsewhere, styles are Tailwind classes plus a few inline
 * ones, and the WebSocket is same-origin. `ws:`/`wss:` keep the live stream working over either (#69).
 */
const CSP = "default-src 'self'; img-src 'self' data:; connect-src 'self' ws: wss:; style-src 'self' 'unsafe-inline'; script-src 'self'; font-src 'self'";

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".json": "application/json",
  ".ico": "image/x-icon",
};

/** The built web UI: from the installed `@cafe/web` package, else the sibling workspace package. */
export function defaultWebDist(): string {
  // Published package: dist/cli.js, with the web build in ../web.
  const bundled = resolve(dirname(fileURLToPath(import.meta.url)), "../web");
  if (existsSync(join(bundled, "index.html"))) return bundled;
  try {
    return join(dirname(fileURLToPath(import.meta.resolve("@cafe/web/package.json"))), "dist");
  } catch {
    return resolve(dirname(fileURLToPath(import.meta.url)), "../../web/dist");
  }
}

/** A static file: raw bytes, a gzip copy when that is smaller, and an ETag over the content (#69). */
interface StaticFile {
  body: Buffer;
  gz?: Buffer;
  type: string;
  etag: string;
}

/** Read the built web UI into memory once (flat, exact-match lookup; no path traversal). */
function loadStatic(dist: string): Map<string, StaticFile> {
  const files = new Map<string, StaticFile>();
  if (!existsSync(dist)) return files;
  const walk = (dir: string, prefix: string) => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) {
        walk(full, `${prefix}${name}/`);
        continue;
      }
      const body = readFileSync(full);
      const type = MIME[extname(name)] ?? "application/octet-stream";
      const gz = /^(text\/|application\/(javascript|json))/.test(type) && body.length > 1024 ? gzipSync(body) : undefined;
      files.set(`${prefix}${name}`, { body, ...(gz && gz.length < body.length ? { gz } : {}), type, etag: `"${createHash("sha1").update(body).digest("hex").slice(0, 16)}"` });
    }
  };
  walk(dist, "");
  // #136: `/icon.svg` is a stable name, so a browser that once cached it can keep a stale tab icon.
  // Register a content-fingerprinted alias (`/icon-<hash>.svg`, immutable) and point the HTML at it.
  const icon = files.get("icon.svg");
  if (icon) {
    const hash = icon.etag.replace(/"/g, "").slice(0, 10);
    files.set(`icon-${hash}.svg`, icon);
  }
  return files;
}

/**
 * #136: rewrite the static icon link in an HTML page to its fingerprinted alias, so a release that
 * changes the art changes the URL. Any other markup is left byte-identical.
 */
function fingerprintIcons(html: Buffer, statics: Map<string, StaticFile>): Buffer {
  const alias = [...statics.keys()].find((k) => /^icon-[0-9a-f]+\.svg$/.test(k));
  if (!alias) return html;
  return Buffer.from(html.toString("utf8").replaceAll('href="/icon.svg"', `href="/${alias}"`));
}

function isLoopback(req: IncomingMessage): boolean {
  const a = req.socket.remoteAddress ?? "";
  return a === "127.0.0.1" || a === "::1" || a === "::ffff:127.0.0.1";
}

/** `host:port`, `[::1]:port` and a bare IPv6 address all reduce to the host part. */
function hostOnly(host: string): string {
  const v6 = /^\[([^\]]+)\](?::\d+)?$/.exec(host);
  if (v6) return v6[1]!;
  const withPort = /^([^:]+):\d+$/.exec(host);
  return (withPort ? withPort[1]! : host).toLowerCase();
}

/**
 * Hosts a browser may use to reach this daemon (#65). A page can only be trusted
 * when it came from one of these: a DNS-rebinding page arrives with its own
 * domain in `Host`, and an IP that belongs to this machine cannot be rebound.
 */
function allowedHosts(daemon: Daemon, fresh = false): Set<string> {
  if (hostCache?.daemon === daemon && !fresh) return hostCache.hosts;
  const hosts = new Set<string>(["localhost", "127.0.0.1", "::1", daemon.config.host.toLowerCase()]);
  const advertise = daemon.config.advertise;
  if (advertise) hosts.add(hostOnly(advertise));
  for (const list of Object.values(networkInterfaces())) {
    for (const ni of list ?? []) if (ni.address) hosts.add(ni.address.toLowerCase());
  }
  hostCache = { daemon, hosts };
  return hosts;
}
let hostCache: { daemon: Daemon; hosts: Set<string>; at?: number } | undefined;

/**
 * An address that came up after the cache was built (a VPN, a DHCP change) is ours too. Rebuild on a
 * miss, at most once a second, so an unknown Host cannot make every request walk the interfaces.
 */
function isOurHost(daemon: Daemon, host: string): boolean {
  if (allowedHosts(daemon).has(host)) return true;
  const now = Date.now();
  if (hostCache && hostCache.daemon === daemon && hostCache.at && now - hostCache.at < 1000) return false;
  const hosts = allowedHosts(daemon, true);
  hostCache!.at = now;
  return hosts.has(host);
}

function hostAllowed(req: IncomingMessage, daemon: Daemon): boolean {
  const raw = req.headers.host;
  // HTTP/1.1 requires Host; a missing one is not a browser we can vouch for.
  if (!raw) return false;
  return isOurHost(daemon, hostOnly(raw));
}

/**
 * A browser sends `Origin` on every cross-origin write, and a page cannot forge
 * it. A request from the console/CLI/MCP has no Origin at all, so it is allowed;
 * what must never pass is a page on some other site (CSRF, #65). Same-origin means
 * the Origin names exactly the scheme + host + port the request arrived on, not
 * merely a hostname this machine answers to (#65 follow-up).
 */
function originAllowed(req: IncomingMessage, daemon: Daemon): boolean {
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
  return isOurHost(daemon, hostOnly(url.host.toLowerCase()));
}

/** `Host` header reduced to what an Origin must match: lowercase host:port, default port dropped. */
function hostOnlyPort(host: string): string {
  const lower = host.trim().toLowerCase();
  try {
    return new URL(`http://${lower}`).host;
  } catch {
    return lower;
  }
}

/**
 * A content-hashed asset name. Vite's hash is base64url-ish (`index-BZg5MLuf.js`,
 * `index-lV5otHzq.css`), not hex, so only the shape `-<8+ word chars>.<ext>` may be
 * assumed; anything else must be revalidated (#69).
 */
const HASHED_ASSET = /-[A-Za-z0-9_-]{8,}\.[a-z0-9]+$/;

/** GET/HEAD change nothing; everything else can. */
function isWrite(method: string | undefined): boolean {
  return !!method && method !== "GET" && method !== "HEAD" && method !== "OPTIONS";
}

/**
 * The caller's token. Only `Authorization: Bearer` is accepted (v4-6 §3.6): a `?token=` parameter
 * ends up in logs, shell history and every proxy along the way.
 */
function tokenOf(req: IncomingMessage): string | undefined {
  const h = req.headers.authorization;
  return h?.startsWith("Bearer ") ? h.slice(7) : undefined;
}

// Large content belongs in the separately bounded artifact upload endpoint.
const MAX_JSON_BYTES = 1024 * 1024;

async function readJson(req: IncomingMessage): Promise<any> {
  const tooLarge = () => new RpcError("body_too_large", "JSON body exceeds 1 MiB; upload large content as an attachment");
  if (Number(req.headers["content-length"]) > MAX_JSON_BYTES) throw tooLarge();
  const chunks: Buffer[] = [];
  let bytes = 0;
  // Leave the socket open long enough to deliver a 413 if a chunked request exceeds the limit.
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    const buf = chunk as Buffer;
    bytes += buf.length;
    if (bytes > MAX_JSON_BYTES) throw tooLarge();
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks, bytes).toString("utf8");
  return text ? JSON.parse(text) : {};
}

/**
 * Round 91 (#319 v8 A1): a JSON response above a floor is gzipped when the caller accepts it.
 *
 * The static assets were pre-gzipped, but every `/api/*` response was sent raw. A snapshot is ~90 KB
 * of mostly repetitive thread metadata (measured 90,834 B → 17,804 B on the live home, 5.1×); on a
 * CJK-heavy corpus the ratio is far higher. `res.req` is the request, so all 100+ call sites keep
 * their signature.
 *
 * The floor keeps small bodies (health polls, 404s) on one write without a compressor round trip:
 * below a few hundred bytes gzip neither saves much nor pays for itself.
 */
const GZIP_MIN_BYTES = 1024;

function send(res: ServerResponse, status: number, body: unknown): void {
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

const MAX_LIMIT = 1000;
const THREAD_STATUSES = ["routing", "delivering", "working", "done", "failed", "cancelled"];

/** A page-size query parameter. SQLite treats LIMIT -1 as "no limit", so nothing invalid may reach it. */
function parseLimit(raw: string | null, def: number, opts: { zeroOk?: boolean } = {}): number {
  if (raw === null || raw === "") return def;
  const n = Number(raw);
  const min = opts.zeroOk ? 0 : 1;
  if (!Number.isInteger(n) || n < min || n > MAX_LIMIT) throw new RpcError("bad_request", `invalid limit: expected integer in ${min}..${MAX_LIMIT}`);
  return n;
}

function parseBefore(raw: string | null): number | undefined {
  if (raw === null || raw === "") return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) throw new RpcError("bad_request", "invalid before: expected a positive timestamp");
  return n;
}

function parseStatus(raw: string | null): string | undefined {
  if (raw === null || raw === "") return undefined;
  if (!THREAD_STATUSES.includes(raw)) throw new RpcError("bad_request", `invalid status: expected ${THREAD_STATUSES.join("|")}`);
  return raw;
}

/** Stream an upload to disk while hashing; never buffer the whole file. */
async function readUpload(req: IncomingMessage, dest: string, maxBytes: number): Promise<{ size: number; sha256: string }> {
  const out = createWriteStream(dest);
  const hash = createHash("sha256");
  let size = 0;
  try {
    for await (const chunk of req) {
      const buf = chunk as Buffer;
      size += buf.length;
      if (size > maxBytes) throw new RpcError("attachment_too_large", `file exceeds ${Math.floor(maxBytes / 1024 / 1024)}MB`);
      hash.update(buf);
      out.write(buf);
    }
    out.end();
    await finished(out);
  } catch (err) {
    out.destroy();
    try {
      unlinkSync(dest);
    } catch {
      // already gone
    }
    throw err;
  }
  return { size, sha256: hash.digest("hex") };
}

/** Only real raster images keep their type; everything else is an opaque download. */
function artifactHeaders(a: { name: string; mime: string; size: number; sha256: string }): Record<string, string> {
  const type = /^image\/(png|jpeg|webp|gif)$/.test(a.mime) ? a.mime : "application/octet-stream";
  const name = a.name.replace(/["\r\n]/g, "_");
  return {
    "content-type": type,
    "content-length": String(a.size),
    "content-disposition": `attachment; filename="${name}"`,
    "x-content-type-options": "nosniff",
    "x-cafe-sha256": a.sha256,
    "cache-control": "private, max-age=0",
  };
}

/** Ring of recent events per daemon, for SSE Last-Event-ID resumption. */
const recentEvents = new WeakMap<Daemon, ThreadEnvelope[]>();

export interface ServerHandle {
  close(): Promise<void>;
  port: number;
  /** Port of the TLS listener (v4-6); undefined in `mode: plaintext`. */
  tlsPort?: number;
}

export interface TlsServerOptions {
  /** CA PEM used to verify peers; also the trust anchor advertised to clients. */
  ca: string;
  /**
   * The leaf to present. Called per new connection and per SNI, so a hot renewal takes effect
   * without a restart. Live connections keep theirs.
   */
  current(): { cert: string; key: string };
  currentCa?(): string;
  /** Registers a callback the daemon calls after swapping in a renewed leaf. Returns an unsubscribe. */
  onRenew?(fn: () => void): () => void;
}

/**
 * Two listeners share one request handler (v4-6 §3.1): the plaintext port (4777) serves the Web UI
 * and loopback calls; the TLS port (4778) serves the same API and `/ws` for agents, the CLI,
 * connectors and other Daemons. There is no protocol sniffing and no plaintext fallback.
 */
/**
 * #266 (round 57 note): in a source checkout the Web is served from `packages/web/dist`, and a person
 * (or tester) who pulled new code but did not run `build:web` sees an old UI while every other check
 * is green. True when any file under the sibling `src/` (or `index.html`) is newer than the built
 * `index.html`. An installed release has no `src/` next to its dist, so this is always false there.
 */
export function sourceNewerThanBuild(webDir: string): boolean {
  // Never throws: a dangling symlink or a file deleted mid-walk (an editor swap file) is skipped, so
  // /api/doctor can always answer. Entries are lstat'ed; a symlink is judged by its own mtime.
  try {
    const srcDir = join(webDir, "..", "src");
    if (!statSync(srcDir).isDirectory()) return false;
    const built = statSync(join(webDir, "index.html")).mtimeMs;
    const mtime = (p: string) => {
      try {
        return lstatSync(p).mtimeMs;
      } catch {
        return 0;
      }
    };
    const newer = (dir: string): boolean => {
      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return false;
      }
      for (const e of entries) {
        const p = join(dir, e.name);
        if (e.isDirectory() ? newer(p) : mtime(p) > built) return true;
      }
      return false;
    };
    return mtime(join(webDir, "..", "index.html")) > built || newer(srcDir);
  } catch {
    return false;
  }
}

export async function startServer(daemon: Daemon, opts: { port: number; bind?: string; webDist?: string; tlsPort?: number; tls?: TlsServerOptions }): Promise<ServerHandle> {
  const webDir = opts.webDist ?? defaultWebDist();
  const statics = loadStatic(webDir);
  // The UI is read into memory at start; remember which build that was so the page can say
  // "restart the daemon" instead of silently serving old HTML/JS. Compare *content*, not mtime:
  // `build:web` is deterministic, so an unchanged rebuild rewrites the same bytes with a new mtime
  // and used to insist on a restart that changed nothing (#105).
  const indexHtml = join(webDir, "index.html");
  const digestOf = () => {
    try {
      return `"${createHash("sha1").update(readFileSync(indexHtml)).digest("hex").slice(0, 16)}"`;
    } catch {
      return undefined;
    }
  };
  const loadedStamp = statics.get("index.html")?.etag ?? digestOf();
  // #266: the entry script of the build this daemon serves, so an open tab can tell it runs an older one.
  const servedEntry = (() => {
    const html = statics.get("index.html")?.body.toString("utf8");
    return html ? /<script\b[^>]*\btype="module"[^>]*\bsrc="([^"]+)"/.exec(html)?.[1] : undefined;
  })();
  const webStale = () => {
    if (!loadedStamp) return false;
    const current = digestOf();
    return current !== undefined && current !== loadedStamp;
  };
  // Walks packages/web/src (a source checkout only); cached briefly so a polling doctor stays cheap.
  let behindAt = 0;
  let behind = false;
  const buildBehind = () => {
    if (Date.now() - behindAt > 5_000) {
      behind = sourceNewerThanBuild(webDir);
      behindAt = Date.now();
    }
    return behind;
  };
  const wss = new WebSocketServer({ noServer: true });
  // A short ring of recent events, so an SSE client that reconnects with
  // Last-Event-ID resumes where it stopped instead of losing the gap.
  const recent: ThreadEnvelope[] = [];
  recentEvents.set(daemon, recent);
  const remember = (env: ThreadEnvelope) => {
    recent.push(env);
    if (recent.length > 500) recent.splice(0, recent.length - 500);
  };
  daemon.on("thread", remember);

  const handleRequest = async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://x");
    const path = url.pathname;
    try {
      // Any Host we do not answer to is a DNS-rebinding attempt (#65). Static files are included:
      // the page itself decides which API calls it makes, so a rebound page must not load at all.
      // Only loopback needs this: a non-loopback request still has to present the token.
      if (isLoopback(req) && !hostAllowed(req, daemon)) {
        return send(res, 403, { error: "forbidden_host", message: `this daemon does not answer to Host '${req.headers.host ?? ""}'` });
      }
      if (path.startsWith("/api/")) {
        // A cross-site page must not be able to write, even though the socket is loopback (#65).
        if (isWrite(req.method) && !originAllowed(req, daemon)) {
          return send(res, 403, { error: "forbidden_origin", message: "cross-site requests cannot change this daemon; use the Web UI or the CLI" });
        }
        // GET /api/tls is public: the CA certificate and the TLS port are what a joining Host needs
        // *before* it may send its token anywhere, and neither is secret (v4-6 §10.3).
        const publicTls = req.method === "GET" && path === "/api/tls";
        if (!publicTls && !isLoopback(req) && tokenOf(req) !== daemon.config.token) {
          return send(res, 401, { error: "unauthorized", message: "token mismatch or wrong Root address; compare `cafe config get token` on both hosts" });
        }
        return await api(daemon, req, res, url, webStale, recent, servedEntry, buildBehind);
      }
      // The CA as a file a phone or laptop can install to trust the TLS port's Web UI (v4-9). Public
      // like GET /api/tls: a CA certificate is not a secret; the key never leaves tls/ca.key.
      // Only once the Host is on the network: a temporary CA (Root unreachable) is replaced at enrolment.
      if (path === "/ca.crt" && (req.method === "GET" || req.method === "HEAD") && daemon.tlsContext?.network) {
        res.writeHead(200, {
          "content-type": "application/x-x509-ca-cert",
          "content-disposition": 'attachment; filename="cafe-ca.crt"',
          "cache-control": "no-cache",
        });
        return void res.end(req.method === "HEAD" ? undefined : daemon.tlsContext.ca);
      }
      const key = path === "/" ? "index.html" : path.slice(1);
      const file = statics.get(key);
      if (!file) {
        if (statics.size === 0 && path === "/") {
          res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
          return res.end("cafe daemon is running. Web UI not built: run `npm run build:web`.\n");
        }
        return send(res, 404, { error: "not found" });
      }
      // The HTML names the entry script, so it must be revalidated. Only a content-hashed name can be
      // cached for a year: an unhashed file (`index.js`) keeps that name across releases (#69).
      const html = key.endsWith(".html");
      const hashed = HASHED_ASSET.test(key);
      const headers: Record<string, string> = {
        "content-type": file.type,
        etag: file.etag,
        "cache-control": hashed ? "public, max-age=31536000, immutable" : "no-cache",
        vary: "accept-encoding",
      };
      if (html) headers["content-security-policy"] = CSP;
      if (req.headers["if-none-match"] === file.etag) {
        res.writeHead(304, headers);
        return res.end();
      }
      if (html) {
        // #136: an HTML body is small and must carry the fingerprinted icon URL, so it is never the
        // pre-gzipped copy.
        const body = fingerprintIcons(file.body, statics);
        res.writeHead(200, headers);
        return res.end(body);
      }
      const accepts = (req.headers["accept-encoding"] ?? "").toString();
      const useGzip = file.gz !== undefined && /\bgzip\b/.test(accepts);
      if (useGzip) headers["content-encoding"] = "gzip";
      res.writeHead(200, headers);
      res.end(useGzip ? file.gz! : file.body);
    } catch (err) {
      const e = err as RpcError;
      if (e.code === "body_too_large") {
        res.setHeader("connection", "close");
        return send(res, 413, { error: e.code, message: e.message });
      }
      if (e.code === "not_ready") return send(res, 503, { error: e.code, message: e.message });
      send(res, e.code === "not_found" ? 404 : e.code === "host_online" || e.code === "conflict" || e.code === "idempotency_conflict" ? 409 : e.code === "caller_identity_required" ? 401 : e.code === "tls_required" || e.code === "operator_required" ? 403 : 400, { error: e.code ?? "error", message: e.message });
    }
  };

  const handleUpgrade = (req: IncomingMessage, socket: import("node:stream").Duplex, head: Buffer) => {
    const url = new URL(req.url ?? "/", "http://x");
    if (url.pathname !== "/ws") return socket.destroy();
    // A browser always sends Origin on a WebSocket handshake and cannot forge it; CLI clients send
    // none. Without this a page on any site could open the socket (loopback skips the token, #65).
    // Host matters for loopback only, exactly as on the HTTP side.
    if ((isLoopback(req) && !hostAllowed(req, daemon)) || !originAllowed(req, daemon)) {
      socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      return socket.destroy();
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      const counts = daemon.streamCounts;
      counts.ws++;
      ws.on("close", () => (counts.ws = Math.max(0, counts.ws - 1)));
      // The same handler serves both listeners; only a socket from the TLS listener is encrypted (#89).
      const tls = req.socket instanceof TLSSocket ? req.socket : undefined;
      const certificate = tls?.authorized ? tls.getPeerX509Certificate() : undefined;
      daemon.accept(ws, isLoopback(req), tls?.encrypted === true, certificate);
    });
  };

  const server = createServer(handleRequest);
  server.on("upgrade", handleUpgrade);

  let tlsServer: import("node:https").Server | undefined;
  // Wait for both close callbacks before a failed startup can relinquish the Home.
  const close = async () => {
    daemon.off("thread", remember);
    for (const client of wss.clients) client.terminate();
    wss.close();
    await Promise.all([server, tlsServer].filter((listener) => listener !== undefined).map((listener) =>
      new Promise<void>((done) => {
        listener.close(() => done());
        listener.closeAllConnections();
      }),
    ));
  };
  const listen = async (listener: typeof server | NonNullable<typeof tlsServer>, port: number, key: "port" | "security.tls.port") => {
    await new Promise<void>((ready, reject) => {
      listener.once("error", (err) => reject(portInUse(err, key, port)));
      // The Promise executor also catches synchronous validation errors from listen().
      listener.listen(port, opts.bind ?? "0.0.0.0", ready);
    });
    const address = listener.address();
    return typeof address === "object" && address ? address.port : port;
  };
  try {
    const port = await listen(server, opts.port, "port");
    if (!opts.tls) return { port, close };
    // Binding TLS is required; never leave the plaintext listener open if it fails.
    tlsServer = createTlsServer(opts.tls, handleRequest, handleUpgrade);
    const tlsPort = await listen(tlsServer, opts.tlsPort ?? 0, "security.tls.port");
    return { port, tlsPort, close };
  } catch (error) {
    await close();
    throw error;
  }
}

/**
 * A bind failure in words the user can act on: which port, what it is for, and the setting that moves it
 * (a second Daemon on one machine collides on 4777 and the TLS port 4778).
 */
function portInUse(err: Error, key: "port" | "security.tls.port", port: number | undefined): Error {
  if ((err as NodeJS.ErrnoException).code !== "EADDRINUSE") return err;
  const what = key === "port" ? "port" : "TLS port";
  const out = new Error(
    `${what} ${port} is already in use (another cafe daemon on this machine, or another program). ` +
      `Stop it, or give this CAFE_HOME its own: cafe config set ${key} <free port>` +
      (key === "security.tls.port" ? " (or security.mode: plaintext for a throwaway test daemon)" : ""),
  );
  (out as NodeJS.ErrnoException).code = "EADDRINUSE";
  return out;
}

/**
 * The `https` server. The leaf is read through `tls.current()` on every new connection and in
 * `SNICallback`, so a renewed leaf is used by new connections without a restart (v4-6 §3.5); live
 * connections keep the context they negotiated.
 */
function createTlsServer(
  tls: TlsServerOptions,
  onRequest: (req: IncomingMessage, res: ServerResponse) => void,
  onUpgrade: (req: IncomingMessage, socket: import("node:stream").Duplex, head: Buffer) => void,
): import("node:https").Server {
  const credentials = () => ({ ...tls.current(), ca: tls.currentCa?.() ?? tls.ca });
  let current = createSecureContext(credentials());
  const server = createHttpsServer(
    {
      ...credentials(),
      requestCert: true,
      // HTTP, UI and Agent clients do not need certificates. Host RPC checks authorization on initialize.
      rejectUnauthorized: false,
      SNICallback: (_servername: string, cb: (err: Error | null, ctx?: SecureContext) => void) => {
        try {
          cb(null, current);
        } catch (err) {
          cb(err as Error);
        }
      },
    },
    onRequest,
  );
  /**
   * A renewed leaf becomes the context used by new connections. `setSecureContext` swaps the
   * default context `https` uses when the client sends no SNI (an IP dial sends none); a client that
   * does send SNI gets the same new context through `SNICallback`. Live connections keep the
   * context they negotiated, so renewal never interrupts them.
   */
  tls.onRenew?.(() => {
    const fresh = credentials();
    current = createSecureContext(fresh);
    server.setSecureContext(fresh);
  });
  server.on("upgrade", onUpgrade);
  // A plaintext client hitting the TLS port fails its handshake; do not let that kill the process.
  server.on("tlsClientError", (_err, socket) => (socket as { destroy(): void }).destroy());
  return server;
}

async function api(daemon: Daemon, req: IncomingMessage, res: ServerResponse, url: URL, webStale: () => boolean, recent: ThreadEnvelope[], webEntry?: string, buildBehind: () => boolean = () => false): Promise<void> {
  const path = url.pathname;
  const m = req.method ?? "GET";
  let match: RegExpExecArray | null;

  if (m === "GET" && path === "/api/health") {
    const root = daemon.isRoot
      ? {}
      : { root: daemon.config.root, rootOnline: daemon.rootOnline, rootConnected: daemon.rootConnected, rootLastSeenAt: daemon.rootLastSeen };
    return send(res, 200, { ok: true, host: daemon.host, hostId: daemon.hostId, rootHostId: daemon.rootHostId, homeId: homeId(daemon.store.home), startedAt: daemon.startedAt, tls: daemon.tlsStatus(), isRoot: daemon.isRoot, pid: process.pid, version: daemon.version, features: [...daemon.features()], ...(daemon.isRoot ? {} : { rootFeatures: daemon.rootFeatureList() }), draining: daemon.isDraining, orderRecovery: daemon.orderRecovery, finalReplyAtBackfilled: daemon.finalReplyAtBackfilled, finalReportBackfilled: daemon.finalReportBackfilled, recoveredOpenOrders: daemon.recoveredOpenOrders, recoverySkippedMirrors: daemon.recoverySkippedMirrors, ...root, ...daemon.routerStatus(), metrics: daemon.metrics() });
  }
  // Round 90 (#319 v7 A1): the expensive counters live on their own route. `eventAuthorityMetrics()`
  // answers whole-table questions (event totals, replication lag); a liveness probe that polls every
  // 100 ms must not pay for them. Same access as `/api/health`: loopback, or a caller presenting the
  // daemon token over the network (a remote `cafe status --json` keeps its numbers).
  if (m === "GET" && path === "/api/metrics") {
    if (!isLoopback(req) && tokenOf(req) !== daemon.config.token) throw new RpcError("unauthorized", "metrics require loopback access or the daemon token");
    return send(res, 200, daemon.eventAuthorityMetrics());
  }
  if (m === "GET" && path === "/api/router/models") {
    return send(res, 200, { models: await routerModels(url.searchParams.get("search") ?? undefined) });
  }
  if (m === "POST" && path === "/api/router") {
    const { model } = await readJson(req);
    if (model !== null && model !== undefined && typeof model !== "string") throw new RpcError("bad_request", "model must be a string or null");
    return send(res, 200, await daemon.setRouterModel(model ?? null));
  }
  if (m === "GET" && path === "/api/events/history") {
    const after = url.searchParams.get("after") ?? undefined;
    if (!after) return send(res, 200, { events: [], gap: false });
    const at = recent.findIndex((e) => e.eventId === after);
    return send(res, 200, at >= 0 ? { events: recent.slice(at + 1), gap: false } : { events: [], gap: true });
  }
  if (m === "GET" && path === "/api/events") return eventStream(daemon, url, req, res, recentEvents.get(daemon) ?? []);
  if (m === "GET" && path === "/api/snapshot") {
    const snap = daemon.snapshot(url.searchParams.get("channel") ?? undefined);
    snap.threads = await daemon.projectTaskMetas(snap.threads);
    return send(res, 200, { ...snap, ...(webEntry ? { webEntry } : {}), ...(webStale() ? { webStale: true } : {}) });
  }
  if (m === "POST" && path === "/api/tls/renew") {
    // Reissue this Host's leaf and swap it for new connections. The Root signs locally; a child asks
    // its Root for a leaf over TLS (#91: adding a VPN address must not need a restart on either side).
    const ca = daemon.tlsContext;
    if (!ca?.renew) return send(res, 400, { error: "tls_off", message: "TLS is off (security.mode: plaintext)" });
    const body = await readJson(req);
    const sans = Array.isArray(body.sans) ? body.sans.filter((s: unknown): s is string => typeof s === "string" && !!s) : [];
    // `cafe daemon renew-cert --san` saved these to config.yml; the running daemon adopts them so its
    // own renewal check and `cafe doctor` keep naming them.
    if (Array.isArray(body.extra)) daemon.config.security.tls.sans = body.extra.filter((s: unknown): s is string => typeof s === "string" && !!s);
    // `renew` keeps the existing key and writes through to disk: a swap that only changed memory
    // would be undone by the next restart, which then serves the stale (possibly expiring) leaf.
    await ca.renew(sans.length ? sans : undefined);
    const current = ca.current();
    // Report the certificate's own fingerprint, the value `cafe daemon renew-cert` prints.
    const fp = new (await import("node:crypto")).X509Certificate(current.cert).fingerprint256;
    return send(res, 200, { ok: true, fingerprint256: fp });
  }
  if (m === "POST" && path === "/api/tls/pins") {
    // Clear one peer's leaf-key pin so the next connection pins its current key (a deliberate
    // reinstall, or a key that was replaced out of band). Pins are a hot setting: nothing the listener
    // owns changes, so no restart is needed.
    const { peer, clear } = await readJson(req);
    if (typeof peer !== "string" || !peer) throw new RpcError("bad_request", "peer is required (host:port)");
    if (clear !== true) throw new RpcError("bad_request", "only clearing a pin is supported; set clear: true");
    delete daemon.config.security.tls.pins[peer];
    saveConfig(daemon.config, daemon.store.home);
    return send(res, 200, { ok: true, peer, pins: daemon.config.security.tls.pins });
  }
  if (m === "GET" && path === "/api/tls") {
    // The trust anchor a person or a child Host needs to enrol: the CA and its fingerprint. Public
    // on purpose (a CA certificate is not a secret); the private key never appears here.
    return daemon.tlsContext
      ? send(res, 200, {
          ca: daemon.tlsContext.ca,
          fingerprint256: daemon.tlsContext.caFingerprint,
          hostId: daemon.hostId,
          rootHostId: daemon.rootHostId,
          ...(daemon.tlsPort ? { tlsPort: daemon.tlsPort } : {}),
          // The encrypted Web addresses the leaf names (v4-9); public like the rest of this answer, so
          // the token prompt can offer them before the person has a token.
          ...(daemon.webHttps() ? { web: daemon.webHttps() } : {}),
        })
      : send(res, 200, { ca: null, fingerprint256: null, note: "TLS is off (security.mode: plaintext)" });
  }
  if (m === "POST" && path === "/api/host/join-command") {
    // #247: the Settings drawer used to print a template whose `<token>` and `CODE` placeholders
    // could not run. On the Root itself (loopback only) the person already holds both credentials,
    // so hand back a command that works; another device gets the same template, never the token.
    if (!isLoopback(req)) throw new RpcError("forbidden", "join commands are generated on the Root itself");
    if (!daemon.isRoot) throw new RpcError("not_root", "only the Root issues join commands");
    const body = await readJson(req).catch(() => ({}));
    const join = daemon.joinHint();
    // #249/#247: a loopback request may already read the token from /api/settings, and the token is
    // what authorizes enrolment — so minting the invite here adds no authority the caller lacks.
    // The command a person copies from the Web therefore runs as-is on the machine they are sitting at.
    const invite = daemon.createHostInvite({ ...(typeof body?.name === "string" && body.name ? { name: body.name } : {}) });
    const addresses = join.addresses?.length ? join.addresses : [join.address];
    const token = daemon.config.token ?? "";
    // #247: ONE one-use invite exists, so only ONE command may carry it. Repeating it on every
    // address looked like "four commands to try", and a failed attempt with the wrong address can
    // consume the redemption and strand the rest. The first address is the recommended one; the
    // others are shown without a code and say how to mint a fresh one.
    const commands = joinCommandsFor({ addresses, token, ...(invite ? { inviteCode: invite.inviteCode } : {}), ...(join.caFingerprint ? { caFingerprint: join.caFingerprint } : {}) });
    return send(res, 200, {
      commands,
      ...(invite ? { inviteExpiresAt: invite.expiresAt, inviteHost: invite.host } : {}),
      // A person without the operator credential still gets the exact shape; they only need to run
      // `cafe host invite` first for the code.
      needsInvite: !invite,
      // Several addresses, one ticket: the UI must say so and offer to mint another.
      inviteOneUse: !!invite && commands.length > 1,
      join,
    });
  }
  if (m === "POST" && path === "/api/host/invites") {
    const operatorKey = req.headers["x-cafe-operator-key"];
    if (!isLoopback(req) || typeof operatorKey !== "string" || !daemon.verifyOperatorCredential(operatorKey)) {
      return send(res, 403, { error: "operator_required", message: "run `cafe host invite` on this Root using its local operator credential" });
    }
    const body = await readJson(req);
    if (body.name !== undefined && typeof body.name !== "string") throw new RpcError("bad_request", "name must be a string");
    if (body.replaceHost !== undefined && typeof body.replaceHost !== "string") throw new RpcError("bad_request", "replaceHost must be a Host slug");
    return send(res, 200, daemon.createHostInvite({ ...(body.name ? { name: body.name } : {}), ...(body.replaceHost ? { replaceHost: body.replaceHost } : {}) }));
  }
  if (m === "POST" && path === "/api/tls/challenge") {
    if (!daemon.isRoot || (req.socket as { encrypted?: boolean }).encrypted !== true) return send(res, 403, { error: "tls_required", message: "renewal challenges are only issued over the Root's verified TLS port" });
    if (tokenOf(req) !== daemon.config.token) return send(res, 401, { error: "unauthorized", message: "a matching Root token is required" });
    const body = await readJson(req);
    if (typeof body.hostId !== "string" || !body.hostId) throw new RpcError("bad_request", "hostId is required");
    return send(res, 200, daemon.issueHostChallenge(body.hostId));
  }
  if (m === "POST" && path === "/api/tls/leaf") {
    if (!daemon.isRoot || !daemon.tlsContext?.issueHost) return send(res, 400, { error: "not_root", message: "only the Root issues enrolled Host certificates" });
    if ((req.socket as { encrypted?: boolean }).encrypted !== true) {
      return send(res, 403, { error: "tls_required", message: "Host enrollment requires the Root's verified TLS address" });
    }
    if (tokenOf(req) !== daemon.config.token) return send(res, 401, { error: "unauthorized", message: "a matching Root token is required for Host enrollment" });
    const body = await readJson(req);
    if (typeof body.hostId === "string" && typeof body.nonce === "string" && typeof body.signature === "string" && typeof body.publicKey === "string") {
      if (!Array.isArray(body.sans)) throw new RpcError("bad_request", "sans must be a string array");
      const renewed = await daemon.renewHostLeaf({ hostId: body.hostId, nonce: body.nonce, signature: body.signature, publicKey: body.publicKey, sans: body.sans });
      return send(res, 200, renewed);
    }
    if (typeof body.inviteCode !== "string" || typeof body.requestId !== "string" || typeof body.publicKey !== "string") {
      return send(res, 403, { error: "invite_required", message: "redeem a one-use invite from `cafe host invite`" });
    }
    if (!Array.isArray(body.sans) || body.sans.length === 0 || !body.sans.every((value: unknown) => typeof value === "string" && value.trim())) {
      throw new RpcError("bad_request", "sans must be a non-empty string array");
    }
    const result = await daemon.redeemHostInvite({ inviteCode: body.inviteCode, requestId: body.requestId, publicKey: body.publicKey, sans: body.sans });
    // The joining Host already owns its private key; the Root returns only its signed certificate.
    return send(res, 200, { cert: result.cert, hostId: result.hostId, host: result.host, caFingerprint: result.caFingerprint, retry: result.retry });
  }
  if (m === "GET" && path === "/api/agents") return send(res, 200, daemon.agentsView());
  if (m === "POST" && path === "/api/host") {
    const { displayName, aliases, removeAliases } = await readJson(req);
    if (displayName !== undefined && (typeof displayName !== "string" || !displayName.trim())) throw new RpcError("bad_request", "displayName must be a non-empty string");
    return send(
      res,
      200,
      daemon.setHostIdentity(
        typeof displayName === "string" ? displayName.trim() : undefined,
        Array.isArray(aliases) ? aliases.filter((a: unknown): a is string => typeof a === "string" && !!a) : [],
        Array.isArray(removeAliases) ? removeAliases.filter((a: unknown): a is string => typeof a === "string" && !!a) : [],
      ),
    );
  }
  if (m === "POST" && path === "/api/hosts/rename") {
    const { host, displayName, aliases, removeAliases } = await readJson(req);
    if (typeof host !== "string" || !host) throw new RpcError("bad_request", "host is required");
    if (displayName !== undefined && typeof displayName !== "string") throw new RpcError("bad_request", "displayName must be a string");
    const list = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && !!x) : []);
    return send(res, 200, daemon.renameHost(host, typeof displayName === "string" ? displayName : "", { aliases: list(aliases), removeAliases: list(removeAliases) }));
  }
  if (m === "POST" && path === "/api/hosts/address") {
    const { host, url } = await readJson(req);
    if (typeof host !== "string" || !host) throw new RpcError("bad_request", "host required");
    if (url !== null && (typeof url !== "string" || !url.trim())) throw new RpcError("bad_request", "url must be a host:port string or null");
    return send(res, 200, await daemon.setHostAddress(host, url === null ? null : url.trim()));
  }
  if (m === "POST" && path === "/api/hosts/forget") {
    const { host } = await readJson(req);
    if (typeof host !== "string" || !host) throw new RpcError("bad_request", "host required");
    return send(res, 200, await daemon.forgetHost(host));
  }
  if (m === "POST" && path === "/api/hosts/test") {
    const { host } = await readJson(req);
    if (typeof host !== "string" || !host) throw new RpcError("bad_request", "host required");
    return send(res, 200, await daemon.testHost(host));
  }
  if (m === "POST" && path === "/api/hosts/reconnect") {
    const { host } = await readJson(req);
    if (typeof host !== "string" || !host) throw new RpcError("bad_request", "host required");
    return send(res, 200, await daemon.reconnectHost(host));
  }
  if (m === "POST" && path === "/api/agents/rename") {
    const { address, displayName, alias, removeAlias } = await readJson(req);
    if (typeof address !== "string" || !address) throw new RpcError("bad_request", "address is required");
    if (typeof displayName === "string" && displayName.trim()) return send(res, 200, await daemon.renameAgentAny(address, displayName.trim()));
    if (typeof alias === "string" && alias.trim()) return send(res, 200, await daemon.aliasAgentAny(address, alias.trim()));
    if (typeof removeAlias === "string" && removeAlias.trim()) return send(res, 200, await daemon.removeAgentAliasAny(address, removeAlias.trim()));
    throw new RpcError("bad_request", "displayName, alias or removeAlias is required");
  }
  if (m === "GET" && path === "/api/agents/stats") {
    const since = Number(url.searchParams.get("since") ?? Date.now() - 24 * 3600_000);
    return send(res, 200, daemon.store.agentStats(since));
  }
  if (m === "GET" && path === "/api/routing/hints") return send(res, 200, { learn: daemon.config.router.learn, hints: daemon.routingHints() });
  if (m === "GET" && path === "/api/routing/stats") return send(res, 200, daemon.routingStats(parseLimit(url.searchParams.get("limit"), 200)));
  if (m === "GET" && path === "/api/daemons") return send(res, 200, daemon.daemons());
  if (m === "GET" && path === "/api/connectors") {
    res.setHeader("cache-control", "no-store");
    try {
      return send(res, 200, await connectorStatuses(daemon.store.home));
    } catch {
      return send(res, 503, { error: "unavailable", message: "connector status is unavailable" });
    }
  }
  if (m === "GET" && path === "/api/settings") {
    const token = daemon.config.token ?? "";
    const loopback = isLoopback(req);
    return send(res, 200, {
      root: daemon.config.root,
      tokenSet: !!token,
      // #249: on this machine the person can already read the token with `cafe config get token`,
      // so showing it to the local Web adds convenience, not authority. A request from another
      // device (or a rebound page) still gets only the mask.
      ...(token && loopback ? { token } : {}),
      // The last 4 characters help tell tokens apart; a short token would be shown whole, so mask it all.
      ...(token ? { tokenHint: token.length >= 12 ? `${"•".repeat(token.length - 4)}${token.slice(-4)}` : "•".repeat(8) } : {}),
      // How another machine joins this Root (#18): the address and CA pin, never the token itself.
      ...(daemon.isRoot ? { join: daemon.joinHint() } : {}),
      // Where another device opens this Web encrypted (v4-9); absent when TLS is off.
      ...(daemon.webHttps() ? { web: { https: daemon.webHttps() } } : {}),
    });
  }
  if (m === "GET" && path === "/api/config") return send(res, 200, daemon.runtimeConfig());
  if (m === "GET" && path === "/api/update") {
    // The updater is CLI-side; the daemon only reports the state file it left behind.
    const file = join(daemon.store.home, "update.json");
    const state = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>) : { updatedAt: 0, log: [] };
    return send(res, 200, { ...state, running: { version: daemon.version } });
  }
  if (m === "POST" && path === "/api/config") {
    // A small whitelist: these are restart-required values the Web Settings may edit.
    const { advertise, retentionDays } = await readJson(req);
    if (advertise !== undefined && advertise !== null && (typeof advertise !== "string" || !advertise.trim())) throw new RpcError("bad_request", "advertise must be a non-empty string or null");
    if (retentionDays !== undefined && retentionDays !== null && (typeof retentionDays !== "number" || !Number.isInteger(retentionDays) || retentionDays < 1)) throw new RpcError("bad_request", "retentionDays must be a positive integer or null");
    const cfg = loadConfig(daemon.store.home);
    if (advertise !== undefined) {
      if (advertise === null) delete cfg.advertise;
      else cfg.advertise = advertise.trim();
    }
    if (retentionDays !== undefined) {
      if (retentionDays === null) delete cfg.retention.days;
      else cfg.retention.days = retentionDays;
    }
    saveConfig(cfg, daemon.store.home);
    return send(res, 200, { ok: true, restartRequired: true, pending: daemon.runtimeConfig().pending });
  }
  if (m === "GET" && path === "/api/doctor") return send(res, 200, daemon.doctor(webStale(), buildBehind()));
  if (m === "POST" && path === "/api/artifacts") {
    const name = (url.searchParams.get("name") ?? "file").slice(0, 200);
    const mime = url.searchParams.get("mime") ?? "application/octet-stream";
    if (!name || /[\\/]/.test(name) || name.includes("..") || /[\x00-\x1f]/.test(name)) throw new RpcError("bad_request", "invalid attachment name");
    const id = ulid();
    const dest = daemon.artifacts.path({ id, name });
    daemon.artifacts.ensureDir();
    const { size, sha256 } = await readUpload(req, dest, daemon.artifacts.limits().maxBytes);
    if (size === 0) {
      try {
        unlinkSync(dest);
      } catch {
        // already gone
      }
      throw new RpcError("bad_request", "empty files are not accepted");
    }
    return send(res, 200, { attachment: daemon.artifacts.registerStaged({ id, name, mime, size, sha256 }) });
  }
  // #186: report orphan attachment blobs (read-only); DELETE removes them on explicit request.
  // Round 90 (#319 v7 B5): these must come BEFORE the generic `:id` route below, which otherwise
  // captures "orphans" as an attachment id and makes `cafe artifacts report` / `gc` (no --yes) 404.
  if (m === "GET" && path === "/api/artifacts/orphans") return send(res, 200, daemon.artifacts.orphans());
  if (m === "DELETE" && path === "/api/artifacts/orphans") return send(res, 200, daemon.artifacts.collectOrphans());
  const artifactId = /^\/api\/artifacts\/([^/]+)$/.exec(path)?.[1];
  if (m === "GET" && artifactId) {
    const id = decodeURIComponent(artifactId);
    const local = daemon.artifacts.read(id);
    if (local) {
      res.writeHead(200, artifactHeaders(local.artifact));
      createReadStream(local.path).pipe(res);
      return;
    }
    const stored = daemon.store.getArtifact(id);
    if (!stored) throw new RpcError("not_found", `unknown attachment ${id}`);
    if (stored.host === daemon.host) throw new RpcError("not_found", `attachment ${id} is no longer on this host`);
    const base = daemon.artifactOrigin(stored.host);
    if (!base) throw new RpcError("attachment_unavailable", `origin host ${stored.host} is not known`);
    const r = await fetch(`${base}/api/artifacts/${encodeURIComponent(id)}`, {
      headers: daemon.config.token ? { authorization: `Bearer ${daemon.config.token}` } : {},
      signal: AbortSignal.timeout(30_000),
    });
    if (!r.ok || !r.body) throw new RpcError("attachment_unavailable", `origin ${stored.host} returned HTTP ${r.status}`);
    res.writeHead(200, artifactHeaders(stored));
    await pipeline(Readable.fromWeb(r.body as import("node:stream/web").ReadableStream), res);
    return;
  }
  if (m === "GET" && path === "/api/threads") {
    const limit = parseLimit(url.searchParams.get("limit"), 200);
    const status = parseStatus(url.searchParams.get("status"));
    const before = parseBefore(url.searchParams.get("before"));
    const beforeId = url.searchParams.get("beforeId") ?? undefined;
    const channel = url.searchParams.get("channel");
    const parent = url.searchParams.get("parent");
    if (!parent && beforeId !== undefined && (before === undefined || !/^[a-zA-Z0-9_.-]{1,128}$/.test(beforeId))) {
      // Feed paging pairs the timestamp with the id; a child page uses `beforeId` alone (#134).
      throw new RpcError("bad_request", "beforeId requires a timestamp and a valid Thread ID");
    }
    // v4-13 (#112): the clarification/assignment sub-Threads of one Thread.
    if (parent) {
      // #134: a child page takes `beforeId` (the previous page's `nextCursor`) and reports
      // `hasMore`/`nextCursor`, so more than one page of children is reachable.
      const childBefore = url.searchParams.get("beforeId") ?? undefined;
      if (childBefore !== undefined && !/^[a-zA-Z0-9_.-]{1,128}$/.test(childBefore)) throw new RpcError("bad_request", "beforeId must be a Thread ID");
      const view = await daemon.childView(parent, limit, childBefore);
      const children = view.children.filter((r) => (!status || r.status === status) && (!channel || (r.channel ?? "default") === channel));
      return send(res, 200, url.searchParams.get("view") === "1"
        ? { children, partial: view.partial, hasMore: view.partial, ...(view.nextCursor ? { nextCursor: view.nextCursor } : {}) }
        : children);
    }
    // #255: "this Agent's conversations" is an indexed participant query, not a client-side window.
    const agent = url.searchParams.get("agent");
    if (agent !== null && !/^[a-zA-Z0-9_.:-]{1,128}$/.test(agent)) throw new RpcError("bad_request", "agent must be an Agent ID");
    const rows = agent
      ? daemon.store.listThreadsByParticipant(agent, limit, before, beforeId).filter((r) => !channel || (r.channel ?? "default") === channel)
      : channel ? daemon.store.listThreadsIn(channel, limit, status, before, beforeId) : daemon.store.listThreads(limit, status, before, beforeId);
    // v4-20: a copy waiting on an offline owner is not "working" here; filter after the projection.
    const projected = await daemon.projectTaskMetas(rows);
    return send(res, 200, status ? projected.filter((r) => r.status === status && !r.mirror) : projected);
  }
  if (m === "GET" && path === "/api/search") {
    const q = url.searchParams.get("q") ?? "";
    if (!q.trim()) throw new RpcError("bad_request", "q required");
    const limit = parseLimit(url.searchParams.get("limit"), 20, { zeroOk: true });
    const channel = url.searchParams.get("channel") ?? undefined;
    // `stats=1` adds scan/elapsed/truncated without changing the default array shape the CLI and Web use.
    if (url.searchParams.get("stats") === "1") {
      const stats = { scanned: 0, elapsedMs: 0, truncated: false };
      const results = daemon.search(q, limit, { stats, channel });
      const metas = await daemon.projectTaskMetas(results.map((result) => result.meta));
      const byId = new Map(metas.map((meta) => [meta.threadId, meta]));
      return send(res, 200, { results: results.map((result) => ({ ...result, meta: byId.get(result.meta.threadId) ?? result.meta })), ...stats });
    }
    const results = daemon.search(q, limit, { channel });
    const metas = await daemon.projectTaskMetas(results.map((result) => result.meta));
    const byId = new Map(metas.map((meta) => [meta.threadId, meta]));
    return send(res, 200, results.map((result) => ({ ...result, meta: byId.get(result.meta.threadId) ?? result.meta })));
  }
  if (m === "POST" && path === "/api/prune") {
    const { olderThanDays, dryRun } = await readJson(req);
    if (typeof olderThanDays !== "number" || olderThanDays < 1) throw new RpcError("bad_request", "olderThanDays (>= 1) required");
    return send(res, 200, daemon.prune(olderThanDays, dryRun !== false));
  }
  if (m === "GET" && path === "/api/channels") return send(res, 200, daemon.channels({ all: url.searchParams.get("all") === "1" }));
  // #119: hide a channel from the lists (never renames or deletes); new activity or a team brings it back.
  if (m === "POST" && (match = /^\/api\/channels\/([^/]+)\/hidden$/.exec(path))) {
    if (!isLoopback(req) && !(req.socket instanceof TLSSocket)) throw new RpcError("tls_required", "hiding a channel requires loopback access or HTTPS");
    const body = await readJson(req).catch(() => ({})) as { hidden?: unknown };
    if (typeof body.hidden !== "boolean") throw new RpcError("bad_request", "hidden (true or false) required");
    return send(res, 200, daemon.setChannelHidden(decodeURIComponent(match[1]!), body.hidden));
  }
  if (m === "GET" && (match = /^\/api\/channels\/([^/]+)\/threads$/.exec(path))) {
    const afterRaw = Number(url.searchParams.get("after"));
    const beforeRaw = Number(url.searchParams.get("before"));
    const cursorRaw = url.searchParams.get("cursor");
    const cursorParts = cursorRaw?.match(/^(\d+):([^:]+)$/);
    if (cursorRaw !== null && (!cursorParts || !Number.isSafeInteger(Number(cursorParts[1])))) {
      throw new RpcError("bad_request", "invalid channel page cursor");
    }
    const page = daemon.channelThreads(decodeURIComponent(match[1]!), {
      ...(cursorParts ? { cursor: { at: Number(cursorParts[1]), threadId: cursorParts[2]! } } : {}),
      ...(Number.isFinite(afterRaw) && afterRaw > 0 ? { after: afterRaw } : {}),
      ...(Number.isFinite(beforeRaw) && beforeRaw > 0 ? { before: beforeRaw } : {}),
      limit: parseLimit(url.searchParams.get("limit"), 50),
      ...(url.searchParams.get("full") === "1" ? { full: true } : {}),
    });
    const projected = await daemon.projectTaskMetas(page.threads);
    // #123: the projection adds task status but rebuilds the list summary (160-char replies); a
    // `full=1` page keeps the whole latest answer channelThreads() read from the journal.
    page.threads = projected.map((meta, i) => {
      const source = page.threads[i]!;
      if (!source.repliesFull) return meta;
      const { repliesTruncated: _clipped, repliesOmitted: _omitted, ...rest } = meta;
      return { ...rest, replies: source.replies, repliesFull: true };
    });
    return send(res, 200, page);
  }
  if (m === "GET" && (match = /^\/api\/threads\/([^/]+)$/.exec(path))) {
    const rawLimit = url.searchParams.get("limit");
    const limit = rawLimit === null ? undefined : parseLimit(rawLimit, 200);
    const before = url.searchParams.get("before") ?? undefined;
    const heartbeats = url.searchParams.get("heartbeat") === "1";
    const t = await daemon.linkedThreadDetail(match[1]!, { ...(limit !== undefined ? { limit } : {}), ...(before ? { before } : {}), heartbeats });
    if (!t) return send(res, 404, { error: "not_found" });
    // #292: the detail view keeps the whole stored result report; lists get the clipped preview.
    return send(res, 200, { ...t, meta: { ...await daemon.projectTaskMeta(t.meta), ...(t.meta.finalReport ? { finalReport: t.meta.finalReport } : {}) } });
  }
  // v4-20: set aside this Host's copy of another Host's open Order. Local only, like DELETE: the
  // shared network token is held by every joined Host and is not a person on this machine.
  if (m === "POST" && (match = /^\/api\/threads\/([^/]+)\/abandon-copy$/.exec(path))) {
    if (!isLoopback(req)) throw new RpcError("unauthorized", "setting a copy aside is local only");
    return send(res, 200, daemon.abandonCopy(decodeURIComponent(match[1]!)));
  }
  if (m === "POST" && path === "/api/mirrors/abandon") {
    if (!isLoopback(req)) throw new RpcError("unauthorized", "setting copies aside is local only");
    const body = await readJson(req).catch(() => ({})) as { host?: unknown; yes?: unknown };
    if (typeof body.host !== "string" || !body.host) throw new RpcError("bad_request", "host required");
    return send(res, 200, daemon.abandonCopies(body.host, body.yes === true));
  }
  if (m === "DELETE" && (match = /^\/api\/threads\/([^/]+)$/.exec(path))) {
    if (!isLoopback(req)) throw new RpcError("unauthorized", "deleting a Thread is local only");
    return send(res, 200, daemon.deleteThread(match[1]!));
  }
  if (m === "GET" && (match = /^\/api\/threads\/([^/]+)\/result$/.exec(path))) {
    const orderId = url.searchParams.get("orderId");
    if (!orderId) throw new RpcError("bad_request", "orderId is required");
    const result = await daemon.orderResult(match[1]!, orderId);
    return result ? send(res, 200, result) : send(res, 404, { error: "not_found" });
  }
  if (m === "GET" && (match = /^\/api\/threads\/([^/]+)\/stream$/.exec(path))) return stream(daemon, match[1]!, url.searchParams.get("orderId") ?? undefined, req, res);
  if (m === "POST" && path === "/api/orders") {
    if (!isLoopback(req) && (req.socket as { encrypted?: boolean }).encrypted !== true) {
      throw new RpcError("tls_required", "caller credentials require loopback HTTP or Root-CA-verified TLS");
    }
    const parsed = CreateOrderParams.safeParse(await readJson(req));
    if (!parsed.success) throw new RpcError("bad_request", parsed.error.message);
    const ownerKey = req.headers["x-cafe-order-owner"];
    const connectorKey = req.headers["x-cafe-connector-key"];
    if (typeof ownerKey !== "string" && typeof connectorKey !== "string") {
      throw new RpcError("caller_identity_required", "send an owner capability or an installed connector capability");
    }
    if (typeof ownerKey === "string" && typeof connectorKey === "string") {
      throw new RpcError("bad_request", "send only one caller capability");
    }
    return send(res, 200, await daemon.createOrder(
      parsed.data,
      undefined,
      typeof ownerKey === "string" ? ownerKey : undefined,
      typeof connectorKey === "string" ? { kind: "connector", credential: connectorKey } : undefined,
    ));
  }
  if (m === "POST" && (match = /^\/api\/threads\/([^/]+)\/clarifications\/([^/]+)\/answer$/.exec(path))) {
    if (!isLoopback(req) && !(req.socket instanceof TLSSocket)) throw new RpcError("tls_required", "remote clarification answers require HTTPS");
    const input = await readJson(req);
    const ownerKey = req.headers["x-cafe-order-owner"];
    await daemon.catchUpClarification(match[1]!, match[2]!);
    return send(res, 200, daemon.answerClarification(match[1]!, match[2]!, input, typeof ownerKey === "string" ? ownerKey : undefined));
  }
  if (m === "POST" && path === "/api/operator/rotate") {
    if (!isLoopback(req)) throw new RpcError("unauthorized", "operator key rotation is local only");
    const reset = req.headers["x-cafe-operator-reset"] === "1";
    const current = req.headers["x-cafe-operator-key"];
    return send(res, 200, daemon.rotateOperatorKey({ currentKey: typeof current === "string" ? current : undefined, reset }));
  }
  if (m === "POST" && (match = /^\/api\/threads\/([^/]+)\/orders\/([^/]+)\/report$/.exec(path))) {
    const loopback = isLoopback(req);
    if (!loopback && !(req.socket instanceof TLSSocket)) throw new RpcError("tls_required", "remote reports require HTTPS");
    const body = await readJson(req);
    const ownerKey = req.headers["x-cafe-order-owner"];
    const operatorKey = req.headers["x-cafe-operator-key"];
    return send(res, 200, await daemon.reportAsOwner(match[1]!, match[2]!, String(body?.text ?? ""), {
      ownerKey: typeof ownerKey === "string" ? ownerKey : undefined,
      operator: typeof operatorKey === "string",
      asMember: typeof body?.as === "string" ? body.as : undefined,
    }));
  }
  if (m === "POST" && (match = /^\/api\/threads\/([^/]+)(?:\/orders\/([^/]+))?\/cancel$/.exec(path))) {
    const loopback = isLoopback(req);
    if (!loopback && !(req.socket instanceof TLSSocket)) throw new RpcError("tls_required", "remote cancellation requires HTTPS");
    const input = match[2] ? undefined : await readJson(req);
    const orderId = match[2] ?? input?.orderId;
    const ownerKey = req.headers["x-cafe-order-owner"];
    const operatorKey = req.headers["x-cafe-operator-key"];
    const connectorKey = req.headers["x-cafe-connector-key"];
    if ([ownerKey, operatorKey, connectorKey].filter((key) => typeof key === "string").length > 1) throw new RpcError("bad_request", "send only one caller capability");
    return send(res, 200, await daemon.cancel(match[1]!, orderId, {
      loopback,
      ownerKey: typeof ownerKey === "string" ? ownerKey : undefined,
      connectorKey: typeof connectorKey === "string" ? connectorKey : undefined,
      operatorKey: typeof operatorKey === "string" ? operatorKey : undefined,
    }));
  }
  if (m === "POST" && (match = /^\/api\/threads\/([^/]+)(?:\/orders\/([^/]+))?\/reply$/.exec(path))) {
    const operatorKey = req.headers["x-cafe-operator-key"];
    if (!isLoopback(req) || typeof operatorKey !== "string" || !daemon.verifyOperatorCredential(operatorKey)) {
      throw new RpcError("operator_required", "operator replies require the local operator credential on the Order-owning Host");
    }
    const p = await readJson(req);
    const orderId = match[2] ?? p?.orderId;
    if (typeof orderId !== "string" || !orderId || typeof p?.agent !== "string" || !p.agent || typeof p.text !== "string") throw new RpcError("bad_request", "orderId, agent and text are required");
    return send(res, 200, daemon.replyAs(match[1]!, { ...p, orderId }));
  }
  if (m === "DELETE" && (match = /^\/api\/agents\/([^/]+)$/.exec(path))) {
    daemon.kick(match[1]!);
    return send(res, 200, { ok: true });
  }
  if (m !== "GET" && ["/api/baristas", "/api/teams", "/api/teams/prune", "/api/team-sync", "/api/team-relocate"].includes(path)) {
    daemon.assertSupervisorReady();
  }
  if (m === "POST" && path === "/api/team-relocate") {
    const operatorKey = req.headers["x-cafe-operator-key"];
    if (!isLoopback(req) || typeof operatorKey !== "string" || !daemon.verifyOperatorCredential(operatorKey)) {
      throw new RpcError("operator_required", "team relocation requires the local operator credential");
    }
    const input = await readJson(req);
    if (typeof input?.oldRosterDir !== "string" || !input.oldRosterDir || typeof input?.newRosterDir !== "string" || !input.newRosterDir) {
      throw new RpcError("bad_request", "oldRosterDir and newRosterDir are required");
    }
    try {
      const oldRoot = realpathSync(resolve(input.oldRosterDir));
      const newRoot = realpathSync(resolve(input.newRosterDir));
      const file = join(newRoot, ".cafe");
      const sourceFile = join(oldRoot, ".cafe");
      if (!existsSync(sourceFile)) throw new Error("source roster .cafe is missing");
      if (!existsSync(file)) throw new Error("destination roster .cafe is missing");
      const sourceSpec = readCafeFile(sourceFile).team;
      const targetSpec = readCafeFile(file).team;
      if (!sourceSpec || !targetSpec || sourceSpec.name !== targetSpec.name || sourceSpec.channel !== targetSpec.channel) {
        throw new Error("destination must retain the exact saved team and channel identity");
      }
      const targetHash = createHash("sha256").update(readFileSync(file)).digest("hex");
      const result = await daemon.relocateTeam(oldRoot, newRoot, targetSpec, targetHash);
      if (!result.relocated) return send(res, 409, { error: "stop_pending", pending: result.pending });
      return send(res, 200, { ...result, staleTuiReservations: daemon.supervisor?.staleTuiReservations().filter((entry) => entry.rosterDir === oldRoot) ?? [] });
    } catch (err) {
      if (err instanceof RpcError) throw err;
      throw new RpcError("conflict", (err as Error).message);
    }
  }
  const revokeGrant = m === "DELETE" ? /^\/api\/team-paths\/([a-zA-Z0-9-]+)$/.exec(path) : null;
  const releaseTui = m === "DELETE" ? /^\/api\/team-tui-reservations\/([a-zA-Z0-9-]+)$/.exec(path) : null;
  if (revokeGrant || releaseTui) daemon.assertSupervisorReady();
  if (revokeGrant || releaseTui || (m === "GET" && path === "/api/team-tui-reservations") ||
      ((m === "GET" || m === "POST") && path === "/api/team-paths")) {
    const operatorKey = req.headers["x-cafe-operator-key"];
    if (!isLoopback(req) || typeof operatorKey !== "string" || !daemon.verifyOperatorCredential(operatorKey)) {
      throw new RpcError("operator_required", "team path grants require the local operator credential");
    }
    try {
      if (releaseTui || path === "/api/team-tui-reservations") {
        const supervisor = daemon.supervisor;
        if (!supervisor) throw new RpcError("unavailable", "barista supervisor disabled");
        if (releaseTui) {
          if (!supervisor.releaseTuiReservation(releaseTui[1]!)) throw new RpcError("not_found", "no matching stale terminal reservation");
          return send(res, 200, { released: true });
        }
        return send(res, 200, supervisor.staleTuiReservations());
      }
      if (revokeGrant) return send(res, 200, daemon.revokeTeamPath(revokeGrant[1]!));
      if (m === "GET") {
        const dir = url.searchParams.get("rosterDir");
        const root = dir ? realpathSync(resolve(dir)) : undefined;
        return send(res, 200, daemon.localTeamPathGrants().filter((grant) => !root || grant.rosterRoot === root));
      }
      const input = await readJson(req);
      if (typeof input?.rosterDir !== "string" || !input.rosterDir || typeof input.member !== "string" || !input.member || typeof input.path !== "string" || !input.path) {
        throw new RpcError("bad_request", "rosterDir, member and path are required");
      }
      const root = realpathSync(resolve(input.rosterDir));
      const roster = readCafeFile(join(root, ".cafe"));
      if (!roster.team) throw new RpcError("bad_request", "the file does not declare a team");
      const target = realpathSync(resolve(root, input.path));
      return send(res, 200, trustMemberPath(daemon.store.home, root, roster.team.name ?? roster.name, input.member, relative(root, target)));
    } catch (err) {
      if (err instanceof RpcError) throw err;
      throw new RpcError("bad_request", (err as Error).message);
    }
  }
  if (m === "POST" && path === "/api/team-sync") {
    if (!isLoopback(req)) throw new RpcError("operator_required", "sync a team from its own Host");
    const input = await readJson(req);
    if (typeof input?.rosterDir !== "string" || !input.rosterDir) throw new RpcError("bad_request", "rosterDir is required");
    const sup = daemon.supervisor;
    if (!sup) throw new RpcError("unavailable", "barista supervisor disabled");
    const safetyOnly = input.discoverInvalidOwner === true;
    const rosterDir = safetyOnly ? daemon.savedRosterAncestor(input.rosterDir) : resolve(input.rosterDir);
    if (!rosterDir) throw new RpcError("not_found", "no saved roster owner at or above this directory");
    return sup.withRosterOperation(rosterDir, async () => {
      const file = join(rosterDir, ".cafe");
      let doc;
      const ignored: string[] = [];
      try {
        doc = readCafeFile(file, { onIgnoredTuiAccess: (member) => ignored.push(member) });
        if (!doc.team) throw new Error(`${file} has no team block`);
      } catch (error) {
        daemon.quarantineTeamRoster(rosterDir);
        const safety = await sup.stopUnsafeTeamWorkers(rosterDir);
        if (safety.pending.length) throw new RpcError("revocation_pending", `waiting for these workers to stop: ${safety.pending.join(", ")}`);
        throw new RpcError("bad_request", (error as Error).message);
      }
      if (safetyOnly) return send(res, 200, { checked: true });
      const team = doc.team!;
      daemon.assertRosterOwner(rosterDir, team);
      const result = await sup.syncTeam(rosterDir, team, () => {
        if (!sameJson(readCafeFile(file).team, team)) throw new RpcError("conflict", "the roster changed during sync; retry with the current file");
        daemon.assertRosterOwner(rosterDir, team);
      });
      if (result.pending.length) throw new RpcError("revocation_pending", `waiting for these workers to stop: ${result.pending.join(", ")}`);
      daemon.publishRoster(rosterDir, team);
      const publishPending = daemon.teamPublishPending(rosterDir);
      return send(res, 200, { published: !publishPending, publishPending, team: team.name, channel: team.channel, ignored, ...result });
    });
  }
  if (m === "GET" && path === "/api/teams") return send(res, 200, daemon.teamsWithRosterFiles());
  // v4-31 (#301/#302): this Host's running teams (the last sync) and how each .cafe file differs.
  // Loopback only: it names absolute directories and executables, and only the local CLI needs it.
  if (m === "GET" && path === "/api/team-rosters") {
    if (!isLoopback(req)) throw new RpcError("operator_required", "team rosters are read on their own Host");
    const sup = daemon.supervisor;
    if (!sup) return send(res, 200, []);
    return send(res, 200, (sup.syncedRosters?.() ?? []).map((r) => ({
      rosterDir: r.rosterDir, team: r.spec.name, channel: r.spec.channel, members: r.spec.members, ...(r.spec.agent ? { agent: r.spec.agent } : {}),
      desired: r.desired, stopped: r.stopped, held: r.held, run: r.run, file: rosterDrift(r.rosterDir, r.spec),
    })));
  }
  if (m === "DELETE" && path === "/api/teams") {
    // Removing a roster stops its managed workers. A person closes their own terminals.
    // #252 review: remove only a roster this Daemon itself published. A remote roster is owned by
    // its Host; the tombstone cannot be validated here (and could bind to the wrong record upstream).
    // A channel narrows same-named teams on one Host; ambiguous requests are refused.
    const team = url.searchParams.get("team") ?? "";
    if (!team) throw new RpcError("bad_request", "team is required");
    const host = url.searchParams.get("host") || daemon.host;
    if (host !== daemon.host) throw new RpcError("bad_request", `team '${team}' is published by ${host}; remove it on that Host`);
    const channel = url.searchParams.get("channel") || undefined;
    const all = [...daemon.allTeamRecords()].filter((t) => t.team === team && t.host === host && (!channel || t.channel === channel));
    if (!all.length) throw new RpcError("not_found", `no team '${team}' on ${host}${channel ? ` in #${channel}` : ""}`);
    // #264: removing an already removed team is an idempotent success, never not_found.
    const matches = all.filter((t) => !t.removed);
    if (!channel && matches.length > 1) {
      throw new RpcError("bad_request", `team '${team}' on ${host} exists in several channels (${matches.map((t) => `#${t.channel}`).join(", ")}); pass channel`);
    }
    if (!matches.length) {
      const releasedPins = daemon.releaseTeamPins(team, host, channel);
      for (const record of all) await daemon.removeLocalTeam(team, record.channel);
      return send(res, 200, { ok: true, removed: 0, alreadyRemoved: true, team, host, ...(releasedPins ? { releasedPins } : {}) });
    }
    return send(res, 200, { ok: true, ...await daemon.removeLocalTeam(team, matches[0]!.channel) });
  }
  if (m === "POST" && path === "/api/teams/prune") {
    // #264: a deliberate person action clears tombstones nothing still refers to. Dry run by default
    // would be safer, but the route is only reachable with the token and the CLI defaults to dry run.
    if (!isLoopback(req) && !(req.socket instanceof TLSSocket)) throw new RpcError("tls_required", "team prune requires loopback access or HTTPS");
    const body = await readJson(req).catch(() => ({}));
    if (body?.dryRun !== undefined && typeof body.dryRun !== "boolean") throw new RpcError("bad_request", "dryRun must be a boolean");
    return send(res, 200, daemon.pruneTeams({ dryRun: body?.dryRun === true }));
  }
  if (path === "/api/baristas") {
    const sup = daemon.supervisor;
    const refuseStartInDrift = (rosterDir: string) => {
      const synced = sup?.syncedSpec?.(rosterDir);
      if (!synced) return;
      const drift = rosterDrift(canonicalPathOrMissing(resolve(rosterDir)), synced);
      if (drift.state === "matches") return;
      throw new RpcError("conflict", `the .cafe file differs from the running team (${rosterDriftSummary(drift)}); run cafe team sync --dir ${rosterDir} to apply it, then start`);
    };
    if (m !== "POST" && !sup) throw new RpcError("unavailable", "barista supervisor disabled");
    if (m === "GET") return send(res, 200, sup!.list());
    if (m === "POST") {
      const body = await readJson(req);
      // Unknown fields are refused, not ignored: `bin`/`args` used to start any local executable,
      // and silently ignoring them would start the default pi instead (#65).
      const allowed = new Set(["dir", "agent", "access", "model", "tui", "thread", "member", "teamDir", "team", "members", "sync", "dryRun"]);
      const extra = Object.keys(body).filter((k) => !allowed.has(k));
      if (extra.length) throw new RpcError("bad_request", `unknown field(s): ${extra.join(", ")}; cafe only starts its own agents (pi, omp, codex, claude)`);
      const { dir, agent, access, model, tui, thread, member, teamDir, team } = body;
      if (body.dryRun !== undefined && (body.dryRun !== true || body.sync !== true || (body.members === undefined && body.team === undefined))) {
        throw new RpcError("bad_request", "dryRun requires a team sync");
      }
      // #189: `members` (names) says who to start; the roster itself is always read from disk. `team`
      // is the older, roster-shaped form of the same selection, kept for an older CLI.
      if (body.members !== undefined || body.team !== undefined) {
        // A full roster from `cafe team start`. The body only selects member NAMES: the roster on
        // disk is authoritative for the channel, agent and bin, so a network caller cannot choose
        // which executable this Host runs (#65; v4-11 review).
        if (typeof dir !== "string" || !dir) throw new RpcError("bad_request", "dir is required");
        if (!sup) throw new RpcError("unavailable", "barista supervisor disabled");
        if (body.sync === true && !isLoopback(req)) throw new RpcError("operator_required", "sync a team from its own Host");
        const rosterDir = resolve(dir);
        return sup.withRosterOperation(rosterDir, async () => {
          const file = join(rosterDir, ".cafe");
          let doc;
          try {
            doc = readCafeFile(file);
            if (!doc.team) throw new Error(`${file} has no team block`);
          } catch (err) {
            if (body.sync === true && body.dryRun !== true) {
              daemon.quarantineTeamRoster(rosterDir);
              const safety = await sup.stopUnsafeTeamWorkers(rosterDir);
              if (safety.pending.length) throw new RpcError("revocation_pending", `waiting for these workers to stop: ${safety.pending.join(", ")}`);
            }
            throw new RpcError("bad_request", (err as Error).message);
          }
          if (body.members !== undefined && (!Array.isArray(body.members) || body.members.length === 0 || !body.members.every((n: unknown) => typeof n === "string" && n))) {
            throw new RpcError("bad_request", "members must be a non-empty list of roster names");
          }
          const names: string[] = body.members !== undefined ? body.members : TeamSpec.parse(team).members.map((m) => m.name);
          const known = doc.team.members.map((m) => m.name);
          const unknown = names.filter((n) => !known.includes(n));
          if (unknown.length) throw new RpcError("bad_request", `unknown member(s): ${unknown.join(", ")}; roster: ${known.join(", ")}`);
          let reconciliation: Awaited<ReturnType<typeof sup.syncTeam>> | undefined;
          if (body.sync === true) {
            daemon.assertRosterOwner(rosterDir, doc.team);
            if (body.dryRun === true) return send(res, 200, sup.planTeamSync(rosterDir, doc.team));
            reconciliation = await sup.syncTeam(rosterDir, doc.team, () => {
              if (!sameJson(readCafeFile(file).team, doc.team)) throw new RpcError("conflict", "the roster changed during sync; retry with the current file");
              daemon.assertRosterOwner(rosterDir, doc.team!);
            });
            if (reconciliation.pending.length) throw new RpcError("revocation_pending", `waiting for these workers to stop: ${reconciliation.pending.join(", ")}`);
          }
          // v4-31: only sync applies a changed file; a start also respects safety holds.
          if (!reconciliation) {
            refuseStartInDrift(rosterDir);
            const held = sup.heldMembers(rosterDir).filter((name) => names.includes(name));
            if (held.length) throw new RpcError("conflict", `${held.join(", ")} held after a safety stop; run cafe team sync --dir ${rosterDir} first`);
          }
          daemon.publishRoster(rosterDir, doc.team);
          if (reconciliation) {
            const publishPending = daemon.teamPublishPending(rosterDir);
            return send(res, 200, { published: !publishPending, publishPending, team: doc.team.name, ...reconciliation });
          }
          // v4-24: defaults are judged against the whole roster, not the selected names.
          return send(res, 200, sup.startTeam(rosterDir, { ...doc.team, members: doc.team.members.filter((m) => names.includes(m.name)) }, true, doc.team.members));
        });
      }
      if (member !== undefined) {
        if (typeof member !== "string" || !member) throw new RpcError("bad_request", "member must be a roster name");
        if (typeof dir !== "string" || !dir) throw new RpcError("bad_request", "dir is required");
        const rosterDir = resolve(typeof teamDir === "string" && teamDir ? teamDir : dir);
        if (!sup) throw new RpcError("unavailable", "barista supervisor disabled");
        return sup.withRosterOperation(rosterDir, () => {
          const loaded = (() => {
            try {
              return loadTeamMember(rosterDir, member);
            } catch (err) {
              throw new RpcError("bad_request", (err as Error).message);
            }
          })();
          if (!sup) throw new RpcError("unavailable", "barista supervisor disabled");
          refuseStartInDrift(rosterDir);
          if (sup.heldMembers(rosterDir).includes(member)) throw new RpcError("conflict", `${member} is held after a safety stop; run \`cafe team sync --dir ${rosterDir}\` first`);
          daemon.publishRoster(rosterDir, loaded.team);
          const one = { ...loaded.team, members: loaded.team.members.filter((m) => m.name === member) };
          return send(res, 200, sup.startTeam(rosterDir, one, true, loaded.team.members));
        });
      }
      // Only cafe's own agents (#65). A free-form `bin`/`args` meant any local executable could be
      // started with any argv by any page that reached this API; `cafe barista start --agent` is the
      // supported path and it never needed more than these fields.
      if (typeof dir !== "string" || !dir) throw new RpcError("bad_request", "dir is required");
      if (agent !== undefined && !AGENT_NAMES.includes(agent)) throw new RpcError("bad_request", `agent must be one of ${AGENT_NAMES.join(", ")}`);
      if (access !== undefined && access !== "read-only" && access !== "workspace-write") throw new RpcError("bad_request", "access must be read-only or workspace-write");
      if (access === "workspace-write" && !isLoopback(req)) throw new RpcError("operator_required", "start a write-enabled worker from the local Host");
      if (model !== undefined && (typeof model !== "string" || !/^[\w./:@-]+$/.test(model))) throw new RpcError("bad_request", "bad model name");
      if (model !== undefined && agent !== "codex" && agent !== "claude") throw new RpcError("bad_request", "model is for agent codex or claude");
      if (tui !== undefined && (tui !== true || agent !== "codex")) throw new RpcError("bad_request", "tui is for agent codex");
      if (thread !== undefined && (!tui || typeof thread !== "string" || !/^[\w-]+$/.test(thread))) throw new RpcError("bad_request", "bad thread id (needs tui)");
      // pi and omp are the local extension binaries the supervisor already knows how to run.
      const native = agent === "codex" || agent === "claude" ? { agent } : agent === "omp" ? { bin: "omp" } : {};
      if (!sup) throw new RpcError("unavailable", "barista supervisor disabled");
      return send(res, 200, sup.start({ dir, ...native, ...(access ? { access } : {}), ...(model ? { model } : {}), ...(tui ? { tui } : {}), ...(thread ? { thread } : {}) }));
    }
    if (m === "DELETE") {
      const dir = url.searchParams.get("dir") ?? "";
      if (url.searchParams.get("team") === "1") return sup!.withRosterOperation(dir, () => {
        const member = url.searchParams.get("member") || undefined;
        if (member && !(sup!.syncedSpec(dir)?.members.some((entry) => entry.name === member) ||
          sup!.list().some((worker) => worker.rosterDir === canonicalPathOrMissing(dir) && worker.member === member))) {
          throw new RpcError("not_found", `${member} is not a member of this team`);
        }
        return send(res, 200, { stopped: sup!.personStop(dir, member) });
      });
      return send(res, 200, { stopped: sup!.stop(dir) });
    }
  }
  if (m === "POST" && path === "/api/root") {
    const { root } = await readJson(req);
    if (typeof root !== "string" || !root) throw new RpcError("bad_request", "root required");
    daemon.setRoot(root);
    return send(res, 200, { root });
  }
  if (m === "POST" && path === "/api/reload") {
    const fresh = loadConfig(daemon.store.home);
    daemon.config.router = fresh.router;
    const applied = await daemon.initRouter();
    if (!daemon.isRoot && fresh.root && fresh.root !== daemon.config.root) daemon.setRoot(fresh.root);
    return send(res, 200, applied);
  }
  if (m === "POST" && path === "/api/shutdown") {
    send(res, 200, { ok: true });
    setTimeout(() => process.kill(process.pid, "SIGTERM"), 50);
    return;
  }
  if (m === "POST" && path === "/api/drain") {
    const { timeoutMs } = await readJson(req).catch(() => ({}) as { timeoutMs?: number });
    return send(res, 200, await daemon.drain(typeof timeoutMs === "number" ? timeoutMs : 30_000));
  }
  send(res, 404, { error: "not_found" });
}

/** The most events an SSE `after=` resume replays; beyond that the client is told about a gap (#31). */
const SSE_AFTER_MAX = 5_000;

/** SSE: replay the Thread so far, then follow live events until it closes. */
/** One bounded writer per SSE connection; the caps can be lowered in tests. */
function newSseWriter(res: ServerResponse): SseWriter {
  const bytes = Number(process.env.CAFE_SSE_MAX_QUEUE_BYTES);
  const frames = Number(process.env.CAFE_SSE_MAX_QUEUE_FRAMES);
  return createSseWriter(res, {
    maxQueuedBytes: Number.isFinite(bytes) && bytes > 0 ? bytes : undefined,
    maxQueuedFrames: Number.isFinite(frames) && frames > 0 ? frames : undefined,
  });
}

/** The handlers own what and when to replay; the connection owns the live listener and ping. */
function openSse(daemon: Daemon, req: IncomingMessage, res: ServerResponse) {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
  const writer = newSseWriter(res);
  daemon.streamCounts.sse++;
  let finished = false;
  let live: ((env: ThreadEnvelope) => void) | undefined;
  let ping: ReturnType<typeof setInterval> | undefined;
  const detach = () => {
    if (finished) return;
    finished = true;
    if (ping) clearInterval(ping);
    if (live) daemon.off("thread", live);
    daemon.streamCounts.sse = Math.max(0, daemon.streamCounts.sse - 1);
  };
  const close = () => {
    detach();
    writer.close();
    req.off("close", close);
    res.off("close", close);
  };
  // Close can interrupt a blocked replay, even before this connection subscribes to live events.
  req.on("close", close);
  res.on("close", close);
  return {
    writer, detach,
    get finished() { return finished; },
    subscribe(listener: (env: ThreadEnvelope) => void) {
      if (finished) return;
      live = listener;
      daemon.on("thread", live);
      ping = setInterval(() => {
        if (finished) return;
        writer.writeComment("ping");
        if (writer.overflowed()) detach();
      }, Number(process.env.CAFE_SSE_PING_MS) || 15_000);
    },
  };
}

async function stream(daemon: Daemon, threadId: string, orderId: string | undefined, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const thread = daemon.thread(threadId);
  if (!thread) {
    // Without this, SSE opens a 200 stream that never closes: `cafe wait <typo>` hangs forever.
    send(res, 404, { error: "not_found", message: `no thread '${threadId}'` });
    return;
  }
  // Follow one Order (default: the Thread's latest) until it closes; earlier turns are replayed for context.
  const until = orderId ?? thread.meta.orderId;
  if (orderId !== undefined && orderId !== thread.meta.orderId && !daemon.hasOrder(threadId, orderId)) {
    send(res, 404, { error: "not_found", message: "no matching Order on this Thread" });
    return;
  }
  const connection = openSse(daemon, req, res);
  const { writer, detach } = connection;
  const write = (env: ThreadEnvelope) => {
    if (connection.finished) return;
    writer.writeEvent(env);
    if (writer.overflowed()) {
      detach();
      return;
    }
    if (env.event.type === "order.closed" && (!until || env.orderId === until)) {
      detach();
      writer.endAfterDrain();
    }
  };
  // The `seq` of the last event written is the only de-duplication this stream needs: replay and
  // live delivery are both in Thread order. A growing Set of every event id held the whole Thread's
  // history in memory for the life of a `cafe wait`/Web stream (Round 88, #319 v6 P0).
  // De-duplication across the replay/live boundary only. The old set grew for the connection's whole
  // life on live traffic; this one is capped, so a long stream holds a fixed amount of memory.
  const emitted = new Set<string>();
  const EMITTED_MAX = 4096;
  const onEvent = (env: ThreadEnvelope) => {
    if (env.threadId !== threadId || emitted.has(env.eventId)) return;
    emitted.add(env.eventId);
    if (emitted.size > EMITTED_MAX) {
      // Set iteration is insertion order: drop the oldest ids first.
      let excess = emitted.size - EMITTED_MAX;
      for (const id of emitted) {
        if (excess-- <= 0) break;
        emitted.delete(id);
      }
    }
    write(orderCloseView(env, until) ?? env);
  };
  // Only journaled events can serve as resume cursors. Replay still includes historical heartbeats.
  const onLiveEvent = (env: ThreadEnvelope) => {
    if (env.event.type !== "order.heartbeat") onEvent(env);
  };
  connection.subscribe(onLiveEvent);
  // Resume from a cursor by reading after it, not by slicing the default page: a cursor older than the
  // page would otherwise replay the page and drop everything between the cursor and the page (#31).
  // A cursor the Thread does not have (or one with more than SSE_AFTER_MAX events behind it) is
  // announced as a named `gap` event, then the page is replayed for context.
  const after = new URL(req.url ?? "/", "http://x").searchParams.get("after");
  let replay = thread.events;
  if (after) {
    const r = daemon.store.readEventsAfter(thread.meta.file, after, SSE_AFTER_MAX);
    if (r.found) replay = r.events;
    else if (!connection.finished) writer.writeFrame(`event: gap\ndata: ${JSON.stringify({ after, reason: "unknown_cursor" })}\n\n`);
  }
  for (const env of replay) {
    await writer.drain();
    if (connection.finished) break;
    onEvent(env);
  }
  // The page above is bounded: when the turn being followed closed before that page starts, its
  // `order.closed` is missing and the stream would keep the caller waiting forever (#31/#60). A replay
  // that did include the close has already finished the stream here.
  if (!connection.finished && until) {
    const closed = daemon.closingEvent(threadId, until);
    if (closed) onEvent(closed);
  }
}

/** SSE: every Thread event on the network, filtered. Heartbeats are hidden unless asked for. */
async function eventStream(daemon: Daemon, url: URL, req: IncomingMessage, res: ServerResponse, recent: ThreadEnvelope[]): Promise<void> {
  const filter = parseEventFilter(url);
  const connection = openSse(daemon, req, res);
  const { writer, detach } = connection;
  // Round 90 (#319 v7 B5): subscribe BEFORE replaying, de-duplicate by event id, exactly as the
  // per-Thread `stream()` does. The old order (replay, then subscribe) dropped any live event that
  // arrived while `await writer.drain()` yielded the event loop.
  const emitted = new Set<string>();
  const write = (env: ThreadEnvelope) => {
    if (connection.finished) return;
    if (!eventMatches(env, filter)) return;
    if (emitted.has(env.eventId)) return;
    emitted.add(env.eventId);
    if (emitted.size > 4096) emitted.clear(); // a bounded memory guard; ids older than the ring are gone
    writer.writeEvent(env, { id: true });
    if (writer.overflowed()) detach();
  };
  writer.writeComment("connected");
  if (writer.overflowed()) {
    detach();
    return;
  }
  connection.subscribe(write);
  // Resume after the last event the client saw; an id too old for the ring
  // replays nothing and the client re-syncs (the Web UI uses snapshots).
  const header = req.headers["last-event-id"];
  const lastId = Array.isArray(header) ? header[0] : (header ?? url.searchParams.get("lastEventId") ?? undefined);
  for (const env of replayAfter(recent, lastId)) {
    await writer.drain();
    if (connection.finished) break;
    write(env);
  }
}

export { Methods, stream, eventStream };
