import type { OutboundGate } from "@cafe/protocol/peer";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { createSecureContext, TLSSocket, type SecureContext } from "node:tls";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { createReadStream, createWriteStream, existsSync, lstatSync, readdirSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { PassThrough, Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { dirname, extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ulid } from "ulid";
import { WebSocketServer } from "ws";
import { CreateOrderParams, DEFAULT_THREAD_PAGE, MAX_DRAIN_MS, Methods, parseUnsignedInteger, PROTOCOL_VERSION, relayUnverified, rosterDriftSummary, sameJson, unresolvedAcceptedReply, type ThreadEnvelope } from "@cafe/protocol";
import { rosterDrift } from "./team-drift.ts";
import { loadTeamMember, readCafeFile } from "@cafe/protocol/cafe-file";
import { invalidInput, RpcError } from "@cafe/protocol/peer";
import { channelWithoutHash, CUSTOMER_NAME_RULE, isChannelName, isCustomerName } from "@cafe/protocol/names";
import { ADVERTISE_REQUIREMENT, joinCommandsFor, parseAdvertiseAddress, parseRootAddress, TLS_INVITE_NEXT } from "./net/addresses.ts";
import { SAN_REQUIREMENT, validSanName } from "./tls/certs.ts";
import type { Daemon } from "./daemon.ts";
import { resumeOptions, syncRequired } from "./supervisor.ts";
import { StaleOrderWithLinkedWork } from "./order-dependencies.ts";
import { ConfigValidationError, homeId, loadConfig, parseRouterEdit, patchConfig } from "./config.ts";
import { parseSavedRootAddress, ROOT_ADDRESS_NEXT, ROOT_ADDRESS_REQUIREMENT } from "./net/addresses.ts";
import { checkEventFilter, eventMatches, parseEventFilter, replayAfter } from "./events.ts";
import { orderCloseView } from "./event-preparation.ts";
import { createSseWriter, type SseWriter } from "./sse-writer.ts";
import { envelopeJson } from "./wire.ts";
import { listRouterModels } from "./router.ts";
import { connectorStatuses } from "./connector-status.ts";
import { existingDirectory } from "./path-errors.ts";
import { canonicalPathOrMissing, trustMemberPath } from "./team-paths.ts";
import { receiveUpload } from "./api/artifact-upload.ts";
import { hostAllowed, isLoopback, isWrite, originAllowed, parseBefore, parseLimit, parseStatus, readJson, readJsonObject, send, tokenOf } from "./api/http.ts";
import { updateHealth, type UpdateHealth } from "./release/health.ts";
import { applyFile, followNow, rollbackNow } from "./release/commands.ts";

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

/** Round 91 (#319 v8 D2): the few daemon facts the host/origin checks need. */
const hostFacts = (daemon: Daemon) => ({ id: daemon, host: daemon.config.host, advertise: daemon.config.advertise });

/** After the caller's access check, take all invitation inputs from this running Root. */
function mintJoinCommands(daemon: Daemon, input: { name?: string; replaceHost?: string }) {
  if (!daemon.isRoot) throw new RpcError("not_root", "only the Root issues join commands");
  const join = daemon.joinHint();
  if (!daemon.tlsContext?.issueHost || !join.caFingerprint || !join.rootHostId) {
    throw new RpcError("tls_required", `a plaintext Root cannot issue Host invitations\nnext: ${TLS_INVITE_NEXT}`);
  }
  const addressProblem = daemon.joinAddressProblem();
  if (addressProblem) throw new RpcError("join_address_unavailable", `${addressProblem.detail}\nnext: ${addressProblem.next}`);
  const token = daemon.config.token;
  if (!token) throw new RpcError("bad_config", "the Root has no active network token\nnext: cafe daemon restart");
  const addresses = join.addresses.flatMap((address) => parseRootAddress(address) ?? []);
  if (!addresses.length) throw new RpcError("bad_config", "the Root has no usable join address\nnext: check advertise with cafe doctor");
  const invite = daemon.createHostInvite(input);
  const commands = joinCommandsFor({ addresses, token, inviteCode: invite.inviteCode, caFingerprint: join.caFingerprint });
  return { invite, commands, addresses, join: { ...join, address: addresses[0]!, addresses } };
}

/**
 * A content-hashed asset name. Vite's hash is base64url-ish (`index-BZg5MLuf.js`,
 * `index-lV5otHzq.css`), not hex, so only the shape `-<8+ word chars>.<ext>` may be assumed; anything
 * else must be revalidated (#69).
 */
const HASHED_ASSET = /-[A-Za-z0-9_-]{8,}\.[a-z0-9]+$/;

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

/** Stream an upload to disk while hashing; Node's pipeline bounds buffering under backpressure. */
async function readUpload(req: IncomingMessage, dest: string, maxBytes: number): Promise<{ size: number; sha256: string }> {
  const out = createWriteStream(dest);
  // Do not put IncomingMessage in the pipeline: its destruction would close the response socket.
  const body = new PassThrough();
  const abort = (error?: Error) => body.destroy(error ?? new Error("upload interrupted"));
  req.once("error", abort);
  req.once("aborted", abort);
  const result = receiveUpload(body, out, maxBytes);
  req.pipe(body);
  try {
    return await result;
  } catch (err) {
    try {
      unlinkSync(dest);
    } catch {
      // already gone
    }
    throw err;
  } finally {
    req.unpipe(body);
    req.off("error", abort);
    req.off("aborted", abort);
  }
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
  /** Port and address of the actual TLS listener; both absent in plaintext mode. */
  tlsPort?: number;
  tlsBind?: string;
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

/**
 * Two listeners share one request handler (v4-6 §3.1): the plaintext port (4777) serves the Web UI
 * and loopback calls; the TLS port (4778) serves the same API and `/ws` for agents, the CLI,
 * connectors and other Daemons. There is no protocol sniffing and no plaintext fallback.
 */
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
  // #319 v18 §3.A: the key an API request's latency is counted under: method + the first path
  // segment below /api, so `/api/threads/<id>` and `/api/threads` share one bounded bucket and the
  // histogram can never grow with the URL space.
  const httpMetricKey = (method: string, path: string): string => {
    const head = path.split("/")[2];
    return head ? `${method} /api/${head}` : `${method} /api`;
  };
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
    gateResponse(res, daemon.outboundGate);
    const url = new URL(req.url ?? "/", "http://x");
    const path = url.pathname;
    // #319 v18 §3.A: one histogram sample per API request, keyed by method + resource root (a bounded
    // set of keys, never the URL). Static assets are not sampled.
    const started = performance.now();
    let timed: string | undefined;
    try {
      // Any Host we do not answer to is a DNS-rebinding attempt (#65). Static files are included:
      // the page itself decides which API calls it makes, so a rebound page must not load at all.
      // Only loopback needs this: a non-loopback request still has to present the token.
      if (isLoopback(req) && !hostAllowed(req, hostFacts(daemon))) {
        return send(res, 403, { error: "forbidden_host", message: `this daemon does not answer to Host '${req.headers.host ?? ""}'` });
      }
      if (path.startsWith("/api/")) {
        // A cross-site page must not be able to write, even though the socket is loopback (#65).
        if (isWrite(req.method) && !originAllowed(req, hostFacts(daemon))) {
          return send(res, 403, { error: "forbidden_origin", message: "cross-site requests cannot change this daemon; use the Web UI or the CLI" });
        }
        // Round 171 (#27): a child fetches its hub's release with its enrolled certificate, not the token.
        if (req.method === "GET" && (path === "/api/release" || path === "/api/release.tgz")) {
          timed = httpMetricKey("GET", path);
          const release = await daemon.releaseFor(req.socket instanceof TLSSocket ? req.socket : undefined);
          if (path === "/api/release") return send(res, 200, { version: release.version, protocolVersion: release.protocolVersion, bytes: release.bytes, sha256: release.sha256 });
          res.writeHead(200, { "content-type": "application/gzip", "content-length": String(release.bytes), "cache-control": "no-store" });
          // pipeline: a missing file or a client that hangs up closes both ends (code review M2).
          return void pipeline(createReadStream(release.file), res).catch(() => {});
        }
        // GET /api/tls is public: the CA certificate and the TLS port are what a joining Host needs
        // *before* it may send its token anywhere, and neither is secret (v4-6 §10.3).
        const publicTls = req.method === "GET" && path === "/api/tls";
        if (!publicTls && !isLoopback(req) && !daemon.acceptsNetworkToken(tokenOf(req))) {
          return send(res, 401, { error: "unauthorized", message: "token mismatch or wrong Root address; compare `cafe config get token` on both hosts" });
        }
        timed = httpMetricKey(req.method ?? "GET", path);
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
      if (e.code === "not_ready" || e.code === "release_unavailable") return send(res, 503, { error: e.code, message: e.message });
      // #391: an RpcError carrying structured validation detail keeps it on the HTTP body too.
      send(res, e.code === "not_found" ? 404 : e.code === "host_online" || e.code === "conflict" || e.code === "team_sync_required" || e.code === "idempotency_conflict" ? 409 : e.code === "caller_identity_required" ? 401 : e.code === "tls_required" || e.code === "operator_required" || e.code === "host_revoked" || e.code === "host_auth_required" ? 403 : 400, { error: e.code ?? "error", message: e.message, ...(e.issues !== undefined ? { issues: e.issues } : {}) });
    } finally {
      if (timed) daemon.ops.observeHttp(timed, performance.now() - started, res.statusCode >= 400);
    }
  };

  const handleUpgrade = (req: IncomingMessage, socket: import("node:stream").Duplex, head: Buffer) => {
    const url = new URL(req.url ?? "/", "http://x");
    if (url.pathname !== "/ws") return socket.destroy();
    // A browser always sends Origin on a WebSocket handshake and cannot forge it; CLI clients send
    // none. Without this a page on any site could open the socket (loopback skips the token, #65).
    // Host matters for loopback only, exactly as on the HTTP side.
    if ((isLoopback(req) && !hostAllowed(req, hostFacts(daemon))) || !originAllowed(req, hostFacts(daemon))) {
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
  const listen = async (listener: typeof server | NonNullable<typeof tlsServer>, port: number, key: "port" | "security.tls.port", host: string) => {
    await new Promise<void>((ready, reject) => {
      const failed = (err: Error) => {
        listener.off("listening", listening);
        reject(portInUse(err, key, port));
      };
      const listening = () => { listener.off("error", failed); ready(); };
      try {
        listener.once("error", failed);
        listener.listen({ port, host, ipv6Only: false }, listening);
      } catch (err) { failed(err as Error); }
    });
    const address = listener.address();
    if (!address || typeof address === "string") throw new Error("Cafe's TCP listener did not report its bound address");
    return address;
  };
  try {
    const { port } = await listen(server, opts.port, "port", opts.bind ?? "0.0.0.0");
    if (!opts.tls) return { port, close };
    // The encrypted listener can serve both families; do not expand the plaintext listener or mask a port conflict.
    tlsServer = createTlsServer(opts.tls, handleRequest, handleUpgrade);
    const tls = await listen(tlsServer, opts.tlsPort ?? 0, "security.tls.port", opts.bind ?? "::").catch((error: NodeJS.ErrnoException) => {
      if (opts.bind || !["EAFNOSUPPORT", "EADDRNOTAVAIL", "EPROTONOSUPPORT"].includes(error.code ?? "")) throw error;
      return listen(tlsServer!, opts.tlsPort ?? 0, "security.tls.port", "0.0.0.0");
    });
    return { port, tlsPort: tls.port, tlsBind: tls.address, close };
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

/**
 * #319 group commit: an HTTP body or SSE line may reflect a write of the open group, so it leaves
 * only after that group commits. `writeHead` only buffers headers in Node, so gating `write` and
 * `end` holds the whole response; held calls run in order when the gate opens.
 */
function gateResponse(res: ServerResponse, gate: OutboundGate): void {
  const write = res.write.bind(res) as (...args: unknown[]) => boolean;
  const end = res.end.bind(res) as (...args: unknown[]) => ServerResponse;
  res.write = ((...args: unknown[]) => {
    if (!gate.held()) return write(...args);
    gate.defer(() => { write(...args); });
    return true;
  }) as ServerResponse["write"];
  res.end = ((...args: unknown[]) => {
    if (!gate.held()) return end(...args);
    gate.defer(() => { end(...args); });
    return res;
  }) as ServerResponse["end"];
}

/**
 * The caller's owner credential on a read, only over loopback or HTTPS (the transports an owner key
 * may use); elsewhere it is ignored, so a plain-HTTP page still reads the view without it.
 */
function viewerOwnerKey(req: IncomingMessage): string | undefined {
  const key = req.headers["x-cafe-order-owner"];
  return typeof key === "string" && (isLoopback(req) || req.socket instanceof TLSSocket) ? key : undefined;
}

/** An owner key a write may use: refused (not ignored) on a transport an owner key must not use. */
function ownerOverSafeTransport(req: IncomingMessage, message: string): string | undefined {
  if (!isLoopback(req) && !(req.socket instanceof TLSSocket)) throw new RpcError("tls_required", message);
  const key = req.headers["x-cafe-order-owner"];
  return typeof key === "string" ? key : undefined;
}

/**
 * The operator precondition (layer 2 of #319 v8 D): a loopback caller presenting this Host's local
 * operator credential. `message` names the operation, so each refusal stays specific.
 */
function requireOperator(daemon: Daemon, req: IncomingMessage, message: string): void {
  const operatorKey = req.headers["x-cafe-operator-key"];
  if (!isLoopback(req) || typeof operatorKey !== "string" || !daemon.verifyOperatorCredential(operatorKey)) {
    throw new RpcError("operator_required", message);
  }
}

/** Everything `api()` hands a route handler. */
interface ApiContext {
  daemon: Daemon;
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  path: string;
  m: string;
  webStale: () => boolean;
  recent: ThreadEnvelope[];
  webEntry?: string;
  buildBehind: () => boolean;
}

/**
 * One API route. `path` is an exact path or an anchored pattern whose groups reach the handler as
 * `match`; `method: "*"` takes every method (the handler dispatches on `m` itself).
 *
 * Authorisation has two layers (#319 v8 D, review C3). The transport layer in `handleRequest` is the
 * same for every route: loopback, or the daemon token (public `GET /api/tls` excepted). Operation
 * preconditions — operator credential, `isRoot`, the TLS context, body fields — are checked inside
 * the handler, because several are not expressible as a static policy (`/api/metrics` is loopback
 * OR token, `/api/orders` takes one of two credential headers, `/api/baristas` depends on the body).
 */
interface Route {
  method: string;
  path: string | RegExp;
  /**
   * v10 C6: the route needs the local operator credential; the dispatcher checks it before the
   * handler runs, with this message. Declared on the route so the set of operator routes can be read
   * from the table (`tests/api-routes.test.ts`).
   */
  operator?: string;
  handler: (c: ApiContext, match: RegExpExecArray) => unknown;
}

function assertSettingInstance(daemon: Daemon, instance: unknown): void {
  if (instance === undefined) return; // an explicitly selected daemon
  const expected = instance as { homeId?: unknown; pid?: unknown; startedAt?: unknown } | null;
  if (!expected || typeof expected !== "object" || expected.homeId !== homeId(daemon.store.home) ||
      expected.pid !== process.pid || expected.startedAt !== daemon.startedAt) {
    throw new RpcError("conflict", "the selected daemon changed; no setting was saved");
  }
}

function hostAction(path: string, run: (daemon: Daemon, host: string) => Promise<unknown>): Route {
  return { method: "POST", path, handler: async ({ daemon, req, res }) => {
    const { host } = await readJsonObject(req);
    if (typeof host !== "string" || !host) throw new RpcError("bad_request", "host required");
    return send(res, 200, await run(daemon, host));
  } };
}

function hostNameEdit({ displayName, aliases, removeAliases }: Record<string, unknown>) {
  if (displayName !== undefined && typeof displayName !== "string") throw new RpcError("bad_request", "displayName must be a string");
  const list = (value: unknown, field: string): string[] | undefined => {
    if (value === undefined) return undefined;
    if (!Array.isArray(value) || !value.every((item): item is string => typeof item === "string")) {
      throw new RpcError("bad_request", `${field} must be a string array`);
    }
    return value;
  };
  return { displayName, aliases: list(aliases, "aliases"), removeAliases: list(removeAliases, "removeAliases") };
}

/** Use only after the HTTP read gate; Agent and Observer have separate, narrower scopes. */
function wrongOrderInThread(daemon: Daemon, threadId: string, orderId: string) {
  if (!daemon.metaOf(threadId)) throw daemon.unknownThread(threadId);
  const latestOrderId = daemon.currentOrderId(threadId);
  if (!latestOrderId || latestOrderId === orderId || daemon.hasOrder(threadId, orderId)) return;
  return {
    error: "order_not_in_thread",
    message: `Order ${orderId} is not in Thread ${threadId}. Use the current Order ID ${latestOrderId} to read it, or check which turn you intended to select.`,
    latestOrderId,
  };
}

function threadNotFound(daemon: Daemon, threadId: string): { error: "not_found"; message: string } {
  return { error: "not_found", message: daemon.unknownThread(threadId).message };
}

/**
 * #415: the one reading of a channel a caller names (query or path), for every client: an optional
 * leading `#` (as lists print it), then a valid channel name. A malformed name is an error, never
 * a silently empty result.
 */
export function channelArg(raw: string | null | undefined): string | undefined {
  if (raw === null || raw === undefined || raw === "") return undefined;
  const name = channelWithoutHash(raw);
  if (!isChannelName(name)) throw new RpcError("bad_request", `invalid channel '${raw}': channel names use a-z, 0-9, _ and -, at most 64 chars`);
  return name;
}

/**
 * Round 92 (#319 v9 D): the route table, in the order the old `api()` if-chain tested them. Exact
 * paths are looked up in a map; patterns are tried in order after them — no exact path is also
 * matched by an earlier pattern, so this is the same first-match result (pinned by
 * `tests/api-routes.test.ts`).
 */
const ROUTES: Route[] = [
  { method: "GET", path: "/api/health", handler: async ({ daemon, res }) => {
    const root = {
      rootExpected: daemon.expectsRoot(),
      ...(daemon.isRoot ? {} : { root: daemon.rootAddressSetting.address, rootConfigError: daemon.rootConfigError, rootOnline: daemon.rootOnline, rootConnected: daemon.rootConnected, rootLastSeenAt: daemon.rootLastSeen, ...(daemon.rootRefusal ? { rootRefusal: daemon.rootRefusal } : {}) }),
    };
    return send(res, 200, { ok: true, host: daemon.host, hostId: daemon.hostId, rootHostId: daemon.rootHostId, homeId: homeId(daemon.store.home), startedAt: daemon.startedAt, tls: daemon.tlsStatus(), isRoot: daemon.isRoot, pid: process.pid, version: daemon.version, protocolVersion: PROTOCOL_VERSION, draining: daemon.isDraining, orderRecovery: daemon.orderRecovery, finalReplyAtBackfilled: daemon.finalReplyAtBackfilled, finalReportBackfilled: daemon.finalReportBackfilled, upgradeRepairFailed: daemon.upgradeRepairFailed, recoveredOpenOrders: daemon.recoveredOpenOrders, recoverySkippedMirrors: daemon.recoverySkippedMirrors, replication: daemon.replicationHealth(), schema: daemon.store.schemaStatus(), ...withUpdate(daemon), ...root, ...daemon.routerStatus(), metrics: daemon.metrics(), ops: daemon.opsSummary() });
  } },
  // Round 90 (#319 v7 A1): the expensive counters live on their own route. `eventAuthorityMetrics()`
  // answers whole-table questions (event totals, replication lag); a liveness probe that polls every
  // 100 ms must not pay for them. Same access as `/api/health`: loopback, or a caller presenting the
  // daemon token over the network (a remote `cafe status --json` keeps its numbers).
  { method: "GET", path: "/api/metrics", handler: async ({ daemon, req, res }) => {
    if (!isLoopback(req) && !daemon.acceptsNetworkToken(tokenOf(req))) throw new RpcError("unauthorized", "metrics require loopback access or the daemon token");
    return send(res, 200, { ...daemon.eventAuthorityMetrics(), ops: daemon.opsMetrics() });
  } },
  { method: "GET", path: "/api/router/models", handler: async ({ res, url }) => {
    return send(res, 200, { models: await routerModels(url.searchParams.get("search") ?? undefined) });
  } },
  { method: "POST", path: "/api/router", handler: async ({ daemon, req, res }) => {
    const body = await readJsonObject(req);
    if (Object.keys(body).length !== 1 || (body.model !== null && typeof body.model !== "string")) {
      throw new RpcError("bad_request", "expected only model, a string or null");
    }
    return send(res, 200, await daemon.setRouterModel(body.model));
  } },
  { method: "POST", path: "/api/router/settings", handler: async ({ daemon, req, res }) => {
    const { key, value, instance } = await readJsonObject(req);
    assertSettingInstance(daemon, instance);
    return send(res, 200, await daemon.setRouterSetting(parseRouterEdit(key, value)));
  } },
  { method: "GET", path: "/api/events/history", handler: async ({ res, url, recent }) => {
    const after = url.searchParams.get("after") ?? undefined;
    if (!after) return send(res, 200, { events: [], gap: false });
    const at = recent.findIndex((e) => e.eventId === after);
    return send(res, 200, at >= 0 ? { events: recent.slice(at + 1), gap: false } : { events: [], gap: true });
  } },
  { method: "GET", path: "/api/events", handler: async ({ daemon, req, res, url }) => {
    return eventStream(daemon, url, req, res, recentEvents.get(daemon) ?? []);
  } },
  { method: "GET", path: "/api/snapshot", handler: async ({ daemon, res, url, webStale, webEntry }) => {
    const snap = await daemon.snapshotView(channelArg(url.searchParams.get("channel")));
    return send(res, 200, { ...snap, ...(webEntry ? { webEntry } : {}), ...(webStale() ? { webStale: true } : {}) });
  } },
  { method: "POST", path: "/api/tls/renew", handler: async ({ daemon, req, res }) => {
    // Reissue this Host's leaf and swap it for new connections. The Root signs locally; a child asks
    // its Root for a leaf over TLS (#91: adding a VPN address must not need a restart on either side).
    const ca = daemon.tlsContext;
    if (!ca?.renew) return send(res, 400, { error: "tls_off", message: "TLS is off (security.mode: plaintext)" });
    const body = await readJsonObject(req);
    const names = (key: "sans" | "extra"): string[] | undefined => {
      const value = body[key];
      if (value === undefined) return;
      if (!Array.isArray(value) || !value.every((v) => typeof v === "string" && validSanName(v))) {
        throw new RpcError("bad_request", `${key}: ${SAN_REQUIREMENT}`);
      }
      return value.map((v: string) => v.trim());
    };
    const sans = names("sans"), extra = names("extra");
    // The CLI saved extra names to config.yml before this request. Only adopt them in memory
    // after the corresponding leaf can actually be served.
    await ca.renew(sans?.length ? sans : extra?.length ? [...new Set([...daemon.desiredSans(), ...extra])] : undefined);
    if (extra) daemon.config.security.tls.sans = extra;
    const current = ca.current();
    // Report the certificate's own fingerprint, the value `cafe daemon renew-cert` prints.
    const fp = new (await import("node:crypto")).X509Certificate(current.cert).fingerprint256;
    return send(res, 200, { ok: true, fingerprint256: fp });
  } },
  { method: "GET", path: "/api/tls", handler: async ({ daemon, res }) => {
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
      : send(res, 200, { ca: null, fingerprint256: null, mode: "plaintext", note: "TLS is off (security.mode: plaintext)" });
  } },
  { method: "POST", path: "/api/host/join-command", handler: async ({ daemon, req, res }) => {
    // #247: the Settings drawer used to print a template whose `<token>` and `CODE` placeholders
    // could not run. On the Root itself (loopback only) the person already holds both credentials,
    // so hand back a command that works; another device gets the same template, never the token.
    if (!isLoopback(req)) throw new RpcError("forbidden", "join commands are generated on the Root itself");
    if (!daemon.isRoot) throw new RpcError("not_root", "only the Root issues join commands");
    const body = await readJsonObject(req);
    if (body.name !== undefined && typeof body.name !== "string") throw new RpcError("bad_request", "name must be a string");
    if (body.replaceHost !== undefined && typeof body.replaceHost !== "string") throw new RpcError("bad_request", "replaceHost must be a Host slug");
    // #249/#247: a loopback request may already read the token from /api/settings, and the token is
    // what authorizes enrolment — so minting the invite here adds no authority the caller lacks.
    // The command a person copies from the Web therefore runs as-is on the machine they are sitting at.
    // A removed machine is invited back with `--replace` (its revoked binding's revision is pinned).
    // Only a revoked one: replacing an enrolled machine that is merely offline hands its Host ID and
    // name to a new key, which is the operator credential's to authorize (`/api/host/invites`).
    if (typeof body.replaceHost === "string" && body.replaceHost && !daemon.removedHosts().some((r) => r.host === body.replaceHost)) {
      throw new RpcError("operator_required", `'${body.replaceHost}' was not removed from the network; to re-key a machine, run \`cafe host invite --replace ${body.replaceHost}\` on this Root`);
    }
    const { invite, commands, join } = mintJoinCommands(daemon, body.replaceHost
      ? { replaceHost: body.replaceHost }
      : { name: body.name });
    return send(res, 200, {
      commands, inviteExpiresAt: invite.expiresAt, needsInvite: false,
      inviteOneUse: commands.length > 1, join,
    });
  } },
  { method: "POST", path: "/api/host/invites", operator: "run `cafe host invite` on this Root using its local operator credential", handler: async ({ daemon, req, res }) => {
    const body = await readJsonObject(req);
    if (body.name !== undefined && typeof body.name !== "string") throw new RpcError("bad_request", "name must be a string");
    if (body.replaceHost !== undefined && typeof body.replaceHost !== "string") throw new RpcError("bad_request", "replaceHost must be a Host slug");
    const { invite, commands, addresses } = mintJoinCommands(daemon, { name: body.name, replaceHost: body.replaceHost });
    return send(res, 200, { ...invite, command: commands[0]!, otherAddresses: addresses.slice(1) });
  } },
  { method: "POST", path: "/api/tls/challenge", handler: async ({ daemon, req, res }) => {
    if (!daemon.isRoot || (req.socket as { encrypted?: boolean }).encrypted !== true) return send(res, 403, { error: "tls_required", message: "renewal challenges are only issued over the Root's verified TLS port" });
    if (!daemon.acceptsNetworkToken(tokenOf(req))) return send(res, 401, { error: "unauthorized", message: "a matching Root token is required" });
    const body = await readJsonObject(req);
    if (typeof body.hostId !== "string" || !body.hostId) throw new RpcError("bad_request", "hostId is required");
    return send(res, 200, daemon.issueHostChallenge(body.hostId));
  } },
  { method: "POST", path: "/api/tls/leaf", handler: async ({ daemon, req, res }) => {
    if (!daemon.isRoot || !daemon.tlsContext?.issueHost) return send(res, 400, { error: "not_root", message: "only the Root issues enrolled Host certificates" });
    if ((req.socket as { encrypted?: boolean }).encrypted !== true) {
      return send(res, 403, { error: "tls_required", message: "Host enrollment requires the Root's verified TLS address" });
    }
    if (!daemon.acceptsNetworkToken(tokenOf(req))) return send(res, 401, { error: "unauthorized", message: "a matching Root token is required for Host enrollment" });
    const body = await readJsonObject(req);
    if (typeof body.hostId === "string" && typeof body.nonce === "string" && typeof body.signature === "string" && typeof body.publicKey === "string") {
      if (!Array.isArray(body.sans) || !body.sans.every((value: unknown) => typeof value === "string")) {
        throw new RpcError("bad_request", "sans must be a string array");
      }
      const renewed = await daemon.renewHostLeaf({ hostId: body.hostId, nonce: body.nonce, signature: body.signature, publicKey: body.publicKey, sans: body.sans });
      return send(res, 200, renewed);
    }
    if (typeof body.inviteCode !== "string" || typeof body.requestId !== "string" || typeof body.publicKey !== "string") {
      return send(res, 403, { error: "invite_required", message: "redeem a one-use invite from `cafe host invite`" });
    }
    if (!Array.isArray(body.sans) || body.sans.length === 0 || !body.sans.every((value: unknown) => typeof value === "string" && value.trim())) {
      throw new RpcError("bad_request", "sans must be a non-empty string array");
    }
    if (typeof body.hostId !== "string" || typeof body.host !== "string" || typeof body.settled !== "boolean" || typeof body.signature !== "string") {
      throw new RpcError("bad_request", "the joining machine runs an older cafe that does not send its identity; update cafe on this machine, then run the command again");
    }
    const result = await daemon.redeemHostInvite({
      inviteCode: body.inviteCode, requestId: body.requestId, publicKey: body.publicKey, sans: body.sans,
      hostId: body.hostId, host: body.host, settled: body.settled, signature: body.signature,
    });
    // The joining Host already owns its private key; the Root returns only its signed certificate.
    return send(res, 200, { cert: result.cert, hostId: result.hostId, host: result.host, caFingerprint: result.caFingerprint, retry: result.retry });
  } },
  { method: "GET", path: "/api/agents", handler: async ({ daemon, res }) => {
    return send(res, 200, daemon.agentsView());
  } },
  { method: "POST", path: "/api/host", handler: async ({ daemon, req, res }) => {
    const { displayName, aliases, removeAliases } = hostNameEdit(await readJsonObject(req));
    return send(res, 200, daemon.setHostIdentity(displayName, aliases, removeAliases));
  } },
  { method: "POST", path: "/api/hosts/rename", handler: async ({ daemon, req, res }) => {
    const body = await readJsonObject(req);
    if (typeof body.host !== "string" || !body.host) throw new RpcError("bad_request", "host is required");
    const { displayName, ...edit } = hostNameEdit(body);
    return send(res, 200, daemon.renameHost(body.host, displayName, edit));
  } },
  { method: "POST", path: "/api/hosts/address", handler: async ({ daemon, req, res }) => {
    const { host, url } = await readJsonObject(req);
    if (typeof host !== "string" || !host) throw new RpcError("bad_request", "host required");
    if (url !== null && (typeof url !== "string" || !url.trim())) throw new RpcError("bad_request", "url must be a host:port string or null");
    return send(res, 200, await daemon.setHostAddress(host, url === null ? null : url.trim()));
  } },
  hostAction("/api/hosts/forget", (daemon, host) => daemon.forgetHost(host)),
  { method: "GET", path: "/api/hosts/removed", handler: async ({ daemon, res }) => send(res, 200, daemon.removedHosts()) },
  hostAction("/api/hosts/test", (daemon, host) => daemon.testHost(host)),
  hostAction("/api/hosts/reconnect", (daemon, host) => daemon.reconnectHost(host)),
  { method: "POST", path: "/api/agents/rename", handler: async ({ daemon, req, res }) => {
    const { address, displayName, alias, removeAlias } = await readJsonObject(req);
    if (typeof address !== "string" || !address) throw new RpcError("bad_request", "address is required");
    if (typeof displayName === "string" && displayName.trim()) return send(res, 200, await daemon.renameAgentAny(address, displayName.trim()));
    if (typeof alias === "string" && alias.trim()) return send(res, 200, await daemon.aliasAgentAny(address, alias.trim()));
    if (typeof removeAlias === "string" && removeAlias.trim()) return send(res, 200, await daemon.removeAgentAliasAny(address, removeAlias.trim()));
    throw new RpcError("bad_request", "displayName, alias or removeAlias is required");
  } },
  { method: "GET", path: "/api/agents/stats", handler: async ({ daemon, res, url }) => {
    const since = Number(url.searchParams.get("since") ?? Date.now() - 24 * 3600_000);
    return send(res, 200, daemon.store.agents.stats(since));
  } },
  { method: "GET", path: "/api/routing/hints", handler: async ({ daemon, res }) => {
    return send(res, 200, { learn: daemon.config.router.learn, hints: daemon.hints.current() });
  } },
  { method: "GET", path: "/api/routing/stats", handler: async ({ daemon, res, url }) => {
    return send(res, 200, daemon.routingStats(parseLimit(url.searchParams.get("limit"), 200)));
  } },
  { method: "GET", path: "/api/daemons", handler: async ({ daemon, res }) => {
    return send(res, 200, daemon.daemonsForPeople());
  } },
  { method: "GET", path: "/api/connectors", handler: async ({ daemon, res }) => {
    res.setHeader("cache-control", "no-store");
    try {
      return send(res, 200, await connectorStatuses(daemon.store.home));
    } catch {
      return send(res, 503, { error: "unavailable", message: "connector status is unavailable" });
    }
  } },
  { method: "GET", path: "/api/settings", handler: async ({ daemon, req, res }) => {
    const token = daemon.config.token ?? "";
    const loopback = isLoopback(req);
    const addressProblem = daemon.isRoot && daemon.tlsContext?.issueHost ? daemon.joinAddressProblem() : undefined;
    const https = daemon.webHttps();
    return send(res, 200, {
      root: daemon.config.root,
      tokenSet: !!token,
      // #249 / ADR-0008: a loopback caller is the same system user, who can already read the token
      // with `cafe config get token`; showing it to the local Web adds convenience, not authority. A request from another
      // device (or a rebound page) still gets only the mask.
      ...(token && loopback ? { token } : {}),
      // The last 4 characters help tell tokens apart; a short token would be shown whole, so mask it all.
      ...(token ? { tokenHint: token.length >= 12 ? `${"•".repeat(token.length - 4)}${token.slice(-4)}` : "•".repeat(8) } : {}),
      // How another machine joins this Root (#18): the address and CA pin, never the token itself.
      ...(daemon.isRoot ? !daemon.tlsContext?.issueHost ? { joinUnavailable: "tls_required" }
        : addressProblem ? { joinUnavailable: "join_address_unavailable", joinAddressProblem: addressProblem }
        : { join: daemon.joinHint() } : {}),
      // Where another device opens this Web encrypted (v4-9); absent when TLS is off.
      ...(https?.length ? { web: { https } } : {}),
    });
  } },
  { method: "GET", path: "/api/config", handler: async ({ daemon, res }) => {
    return send(res, 200, daemon.runtimeConfig());
  } },
  { method: "GET", path: "/api/update", handler: async ({ daemon, res }) => {
    // The updater is CLI-side; the daemon only reports the state file it left behind.
    const file = join(daemon.store.home, "update.json");
    const state = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>) : { updatedAt: 0, log: [] };
    return send(res, 200, { ...state, running: { version: daemon.version } });
  } },
  { method: "POST", path: "/api/config", handler: async ({ daemon, req, res }) => {
    // A small whitelist: these are restart-required values the Web Settings may edit.
    const { advertise, retentionDays } = await readJsonObject(req);
    const address = typeof advertise === "string" ? parseAdvertiseAddress(advertise) : undefined;
    if (advertise !== undefined && advertise !== null && !address) throw new RpcError("bad_request", ADVERTISE_REQUIREMENT);
    if (retentionDays !== undefined && retentionDays !== null && (typeof retentionDays !== "number" || !Number.isInteger(retentionDays) || retentionDays < 1)) throw new RpcError("bad_request", "retentionDays must be a positive integer or null");
    patchConfig(daemon.store.home, [
      ...(advertise === undefined ? [] : [[["advertise"], address]] as const),
      ...(retentionDays === undefined ? [] : [[["retention", "days"], retentionDays ?? undefined]] as const),
    ]);
    try { return send(res, 200, { ok: true, restartRequired: true, pending: daemon.runtimeConfig().pending }); }
    catch (error) {
      if (!(error instanceof ConfigValidationError)) throw error;
      return send(res, 200, { ok: true, restartRequired: true, pending: null, configError: error.message });
    }
  } },
  { method: "GET", path: "/api/doctor", handler: async ({ daemon, res, webStale, buildBehind }) => {
    return send(res, 200, daemon.doctor(webStale(), buildBehind()));
  } },
  { method: "POST", path: "/api/artifacts/preflight", handler: async ({ daemon, req, res }) => {
    const body = await readJsonObject(req);
    const sizes = body.sizes;
    if (!Array.isArray(sizes) || !sizes.every((size): size is number => typeof size === "number" && Number.isSafeInteger(size) && size >= 0)) {
      throw new RpcError("bad_request", "sizes must be an array of non-negative integers");
    }
    if (body.threadId !== undefined && typeof body.threadId !== "string") throw new RpcError("bad_request", "threadId must be a string");
    daemon.artifacts.checkSizes(sizes, body.threadId);
    return send(res, 200, { ok: true });
  } },
  { method: "POST", path: "/api/artifacts", handler: async ({ daemon, req, res, url }) => {
    const name = (url.searchParams.get("name") ?? "file").slice(0, 200);
    const mime = url.searchParams.get("mime") ?? "application/octet-stream";
    if (!name || /[\\/]/.test(name) || name.includes("..") || /[\x00-\x1f]/.test(name)) throw new RpcError("bad_request", "invalid attachment name");
    const id = ulid();
    const dest = daemon.artifacts.path({ id, name });
    daemon.artifacts.ensureDir();
    const uploaded = await readUpload(req, dest, daemon.artifacts.limits().maxBytes).catch((error) => {
      if (!req.complete && !res.destroyed) res.setHeader("connection", "close");
      throw error;
    });
    const { size, sha256 } = uploaded;
    if (size === 0) {
      try {
        unlinkSync(dest);
      } catch {
        // already gone
      }
      throw new RpcError("bad_request", "empty files are not accepted");
    }
    return send(res, 200, { attachment: daemon.artifacts.registerStaged({ id, name, mime, size, sha256 }) });
  } },
  // #186: report orphan attachment blobs (read-only); DELETE removes them on explicit request.
  // Round 90 (#319 v7 B5): these must come BEFORE the generic `:id` route below, which otherwise
  // captures "orphans" as an attachment id and makes `cafe artifacts report` / `gc` (no --yes) 404.
  { method: "GET", path: "/api/artifacts/orphans", handler: async ({ daemon, res }) => {
    return send(res, 200, daemon.artifacts.orphans());
  } },
  { method: "DELETE", path: "/api/artifacts/orphans", handler: async ({ daemon, res }) => {
    return send(res, 200, daemon.artifacts.collectOrphans());
  } },
  { method: "GET", path: /^\/api\/artifacts\/([^/]+)$/, handler: async ({ daemon, res }, match) => {
    const artifactId = match[1]!;
    const id = decodeURIComponent(artifactId);
    const local = daemon.artifacts.read(id);
    if (local) {
      res.writeHead(200, artifactHeaders(local.artifact));
      void pipeline(createReadStream(local.path), res).catch(() => {});
      return;
    }
    const stored = daemon.store.artifacts.get(id);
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
  } },
  // Spec 2026-12-19 one person §4.2: link a browser to the person on this Home. Minting needs the
  // local operator credential and the CLI owner key, on loopback; redeeming needs only the browser's
  // own key (loopback or HTTPS), and the Web asks its user before it redeems.
  { method: "POST", path: "/api/owner/pair-codes", handler: async ({ daemon, req, res }) => {
    requireOperator(daemon, req, "linking a browser requires the local operator credential (run `cafe web` on this machine)");
    const owner = req.headers["x-cafe-order-owner"];
    const { remote } = await readJsonObject(req);
    if (remote !== undefined && typeof remote !== "boolean") throw new RpcError("bad_request", "remote must be a boolean");
    const https = remote ? daemon.webHttps()?.[0] : undefined;
    const token = remote ? daemon.config.token : undefined;
    if (remote && (!https || !token)) {
      throw new RpcError("tls_required", "no encrypted address with an active network token: a link for another device requires HTTPS\nnext: cafe doctor");
    }
    const grant = daemon.mintPairCode(typeof owner === "string" ? owner : undefined);
    const url = https && token ? new URL(https) : undefined;
    if (url && token) url.hash = new URLSearchParams({ token, pair: grant.code }).toString();
    return send(res, 200, { ...grant, ...(url ? { url: url.toString() } : {}) });
  } },
  { method: "POST", path: "/api/owner/pair", handler: async ({ daemon, req, res }) => {
    const key = ownerOverSafeTransport(req, "linking a browser remotely requires HTTPS");
    const { code } = await readJsonObject(req);
    return send(res, 200, daemon.redeemPairCode(code, key));
  } },
  { method: "DELETE", path: "/api/owner/pair", handler: async ({ daemon, req, res }) => {
    return send(res, 200, daemon.unlinkDevice(ownerOverSafeTransport(req, "unlinking a browser remotely requires HTTPS")));
  } },
  { method: "POST", path: "/api/owner/unlink-all", handler: async ({ daemon, req, res }) => {
    requireOperator(daemon, req, "unlinking devices requires the local operator credential (run `cafe web --unlink-all` on this machine)");
    const owner = req.headers["x-cafe-order-owner"];
    return send(res, 200, daemon.unlinkAllDevices(typeof owner === "string" ? owner : undefined));
  } },
  { method: "GET", path: "/api/owner", handler: async ({ daemon, req, res }) => {
    return send(res, 200, daemon.ownerStatus(ownerOverSafeTransport(req, "reading this browser's link remotely requires HTTPS")));
  } },
  // #397: the caller's inbox. It carries an owner credential, so it travels only over loopback or HTTPS.
  { method: "GET", path: "/api/inbox", handler: async ({ daemon, req, res, url }) => {
    const owner = ownerOverSafeTransport(req, "reading an inbox remotely requires HTTPS");
    const cursorArg = url.searchParams.get("cursor");
    let cursor: { createdAt: number; threadId: string } | undefined;
    if (cursorArg !== null) {
      const m = /^(\d{1,16}):([a-zA-Z0-9_.-]{1,128})$/.exec(cursorArg);
      if (!m) throw new RpcError("bad_request", "cursor must be the previous page's nextCursor");
      cursor = { createdAt: Number(m[1]), threadId: m[2]! };
    }
    const asName = url.searchParams.get("as");
    if (asName !== null && !isCustomerName(asName)) throw new RpcError("bad_request", `as: ${CUSTOMER_NAME_RULE}`);
    return send(res, 200, await daemon.inbox(owner, { limit: parseLimit(url.searchParams.get("limit"), 50), ...(cursor ? { cursor } : {}), ...(asName ? { asName } : {}) }));
  } },
  { method: "GET", path: "/api/threads", handler: async ({ daemon, req, res, url }) => {
    const limit = parseLimit(url.searchParams.get("limit"), 200);
    const status = parseStatus(url.searchParams.get("status"));
    const before = parseBefore(url.searchParams.get("before"));
    const beforeId = url.searchParams.get("beforeId") ?? undefined;
    const channel = channelArg(url.searchParams.get("channel"));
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
      if (url.searchParams.get("view") !== "1") return send(res, 200, children);
      // Spec 2026-12-19 one person §4.3: which of these questions this viewer can answer.
      const viewerKey = viewerOwnerKey(req);
      return send(res, 200, {
        children, partial: view.partial, hasMore: view.partial, ...(view.nextCursor ? { nextCursor: view.nextCursor } : {}),
        ...(viewerKey ? { answerable: daemon.answerableChildren(children, viewerKey) } : {}),
      });
    }
    // #255: "this Agent's conversations" is an indexed participant query, not a client-side window.
    const agent = url.searchParams.get("agent");
    if (agent !== null && !/^[a-zA-Z0-9_.:-]{1,128}$/.test(agent)) throw new RpcError("bad_request", "agent must be an Agent ID");
    const rows = agent
      ? daemon.store.threads.listByParticipant(agent, limit, before, beforeId).filter((r) => !channel || (r.channel ?? "default") === channel)
      : channel ? daemon.store.threads.listIn(channel, limit, status, before, beforeId) : daemon.store.threads.list(limit, status, before, beforeId);
    // v4-20: a copy waiting on an offline owner is not "working" here; filter after the projection.
    const projected = await daemon.projectTaskMetas(rows);
    return send(res, 200, status ? projected.filter((r) => r.status === status && !r.mirror) : projected);
  } },
  { method: "GET", path: "/api/search", handler: async ({ daemon, res, url }) => {
    const q = url.searchParams.get("q") ?? "";
    if (!q.trim()) throw new RpcError("bad_request", "q required");
    const limit = parseLimit(url.searchParams.get("limit"), 20, { zeroOk: true });
    const channel = channelArg(url.searchParams.get("channel"));
    // `stats=1` adds scan/elapsed/truncated without changing the default array shape the CLI and Web use.
    if (url.searchParams.get("stats") === "1") {
      const stats = { scanned: 0, elapsedMs: 0, truncated: false };
      const results = daemon.retention.search(q, limit, { stats, channel });
      const metas = await daemon.projectTaskMetas(results.map((result) => result.meta));
      const byId = new Map(metas.map((meta) => [meta.threadId, meta]));
      return send(res, 200, { results: results.map((result) => ({ ...result, meta: byId.get(result.meta.threadId) ?? result.meta })), ...stats });
    }
    const results = daemon.retention.search(q, limit, { channel });
    const metas = await daemon.projectTaskMetas(results.map((result) => result.meta));
    const byId = new Map(metas.map((meta) => [meta.threadId, meta]));
    return send(res, 200, results.map((result) => ({ ...result, meta: byId.get(result.meta.threadId) ?? result.meta })));
  } },
  { method: "POST", path: "/api/prune", handler: async ({ daemon, req, res }) => {
    const { olderThanDays, dryRun } = await readJsonObject(req);
    if (typeof olderThanDays !== "number" || olderThanDays < 1) throw new RpcError("bad_request", "olderThanDays (>= 1) required");
    return send(res, 200, daemon.prune(olderThanDays, dryRun !== false));
  } },
  { method: "GET", path: "/api/channels", handler: async ({ daemon, res, url }) => {
    return send(res, 200, daemon.channels({ all: url.searchParams.get("all") === "1" }));
  } },
  // #119: hide a channel from the lists (never renames or deletes); new activity or a team brings it back.
  { method: "POST", path: /^\/api\/channels\/([^/]+)\/hidden$/, handler: async ({ daemon, req, res }, match) => {
    if (!isLoopback(req) && !(req.socket instanceof TLSSocket)) throw new RpcError("tls_required", "hiding a channel requires loopback access or HTTPS");
    const body = await readJsonObject(req);
    if (typeof body.hidden !== "boolean") throw new RpcError("bad_request", "hidden (true or false) required");
    return send(res, 200, daemon.setChannelHidden(channelArg(decodeURIComponent(match[1]!))!, body.hidden));
  } },
  { method: "GET", path: /^\/api\/channels\/([^/]+)\/threads$/, handler: async ({ daemon, res, url }, match) => {
    const timestamp = (name: "after" | "before"): number | undefined => {
      const raw = url.searchParams.get(name);
      if (raw === null) return undefined;
      const value = parseUnsignedInteger(raw, 0);
      if (value === undefined) throw new RpcError("bad_request", `invalid ${name}: expected a nonnegative integer timestamp`);
      return value || undefined; // Legacy after=0 or before=0 means no bound.
    };
    const after = timestamp("after");
    const before = timestamp("before");
    const cursorRaw = url.searchParams.get("cursor");
    const cursorParts = cursorRaw?.match(/^(\d+):([^:]+)$/);
    if (cursorRaw !== null && (!cursorParts || !Number.isSafeInteger(Number(cursorParts[1])))) {
      throw new RpcError("bad_request", "invalid channel page cursor");
    }
    const channel = channelArg(decodeURIComponent(match[1]!))!;
    const page = daemon.channelThreads(channel, {
      ...(cursorParts ? { cursor: { at: Number(cursorParts[1]), threadId: cursorParts[2]! } } : {}),
      ...(after !== undefined ? { after } : {}),
      ...(before !== undefined ? { before } : {}),
      limit: parseLimit(url.searchParams.get("limit"), 50),
    });
    // #123/#292: `full=1` carries the latest reply's whole body and the unclipped report (`threadView`).
    page.threads = await daemon.projectTaskMetas(page.threads, url.searchParams.get("full") === "1" ? "full" : "list");
    return send(res, 200, { ...page, channel });
  } },
  { method: "GET", path: /^\/api\/threads\/([^/]+)$/, handler: async ({ daemon, req, res, url }, match) => {
    const rawLimit = url.searchParams.get("limit");
    const limit = rawLimit === null ? undefined : parseLimit(rawLimit, 200);
    const before = url.searchParams.get("before") ?? undefined;
    if (before === "") throw new RpcError("bad_request", "empty history cursor; omit before to start at the latest page");
    const heartbeats = url.searchParams.get("heartbeat") === "1";
    const t = await daemon.linkedThreadDetail(match[1]!, { ...(limit !== undefined ? { limit } : {}), ...(before ? { before } : {}), heartbeats });
    if (!t) return send(res, 404, threadNotFound(daemon, match[1]!));
    const { cursorStatus, ...detail } = t;
    if (cursorStatus === "missing") throw new RpcError("bad_request", "history cursor not found in this Thread here; omit before to start at the latest page");
    if (cursorStatus === "unverified") throw new RpcError("unavailable", "history cursor could not be verified here; check on the Thread's Host or omit before");
    // #292: the detail view keeps the whole stored result report; lists get the clipped preview.
    // Spec 2026-12-19 one person §4.3: what this viewer may do, computed here and never forwarded.
    const viewerKey = viewerOwnerKey(req);
    return send(res, 200, { ...detail, meta: await daemon.projectTaskMeta(t.meta, true, "detail"), ...(viewerKey ? { viewer: daemon.viewerOf(t.meta, viewerKey) } : {}) });
  } },
  // v4-20: set aside this Host's copy of another Host's open Order. Local only, like DELETE: the
  // shared network token is held by every joined Host and is not a person on this machine.
  { method: "POST", path: /^\/api\/threads\/([^/]+)\/abandon-copy$/, handler: async ({ daemon, req, res }, match) => {
    if (!isLoopback(req)) throw new RpcError("unauthorized", "setting a copy aside is local only");
    return send(res, 200, daemon.abandonCopy(decodeURIComponent(match[1]!)));
  } },
  { method: "POST", path: "/api/mirrors/abandon", handler: async ({ daemon, req, res }) => {
    if (!isLoopback(req)) throw new RpcError("unauthorized", "setting copies aside is local only");
    const body = await readJsonObject(req);
    if (typeof body.host !== "string" || !body.host) throw new RpcError("bad_request", "host required");
    return send(res, 200, daemon.abandonCopies(body.host, body.yes === true));
  } },
  { method: "DELETE", path: /^\/api\/threads\/([^/]+)$/, handler: async ({ daemon, req, res }, match) => {
    if (!isLoopback(req)) throw new RpcError("unauthorized", "deleting a Thread is local only");
    return send(res, 200, daemon.deleteThread(match[1]!));
  } },
  { method: "GET", path: /^\/api\/threads\/([^/]+)\/result$/, handler: async ({ daemon, res, url }, match) => {
    const orderId = url.searchParams.get("orderId");
    if (!orderId) throw new RpcError("bad_request", "orderId is required");
    const result = await daemon.orderResult(match[1]!, orderId);
    if (result) {
      const taskStop = daemon.taskStopOf(match[1]!, orderId, undefined, true);
      return send(res, 200, taskStop ? { ...result, taskStop } : result);
    }
    const wrong = wrongOrderInThread(daemon, match[1]!, orderId);
    if (wrong) return send(res, 400, wrong);
    return send(res, 404, daemon.metaOf(match[1]!) ? { error: "not_found", message: `Order ${orderId} in Thread ${match[1]} has no result yet` } : threadNotFound(daemon, match[1]!));
  } },
  { method: "GET", path: /^\/api\/threads\/([^/]+)\/stream$/, handler: async ({ daemon, req, res, url }, match) => {
    return stream(daemon, match[1]!, url.searchParams.get("orderId") ?? undefined, req, res);
  } },
  { method: "POST", path: "/api/orders", handler: async ({ daemon, req, res }) => {
    if (!isLoopback(req) && (req.socket as { encrypted?: boolean }).encrypted !== true) {
      throw new RpcError("tls_required", "caller credentials require loopback HTTP or Root-CA-verified TLS");
    }
    const raw = await readJson(req) as Record<string, unknown> | undefined;
    // #415: `channel` reads as every other channel argument does (`#name` or `name`).
    // The Order schema validates it, so a bad name is reported with the other field issues (#383).
    if (raw && typeof raw === "object" && typeof raw.channel === "string") raw.channel = channelWithoutHash(raw.channel);
    const parsed = CreateOrderParams.safeParse(raw);
    if (!parsed.success) throw invalidInput(parsed.error.issues);
    const ownerKey = req.headers["x-cafe-order-owner"];
    const connectorKey = req.headers["x-cafe-connector-key"];
    if (typeof ownerKey !== "string" && typeof connectorKey !== "string") {
      throw new RpcError("caller_identity_required", "send an owner capability or an installed connector capability");
    }
    if (typeof ownerKey === "string" && typeof connectorKey === "string") {
      throw new RpcError("bad_request", "send only one caller capability");
    }
    const hint = req.headers["x-cafe-roster-hint"];
    return send(res, 200, await daemon.createOrder(
      parsed.data,
      undefined,
      typeof ownerKey === "string" ? ownerKey : undefined,
      typeof connectorKey === "string" ? { kind: "connector", credential: connectorKey } : undefined,
      isLoopback(req) && typeof ownerKey === "string" && typeof hint === "string" && /^[0-9a-f]{64}$/.test(hint) ? hint : undefined,
    ));
  } },
  { method: "POST", path: /^\/api\/threads\/([^/]+)\/clarifications\/([^/]+)\/answer$/, handler: async ({ daemon, req, res }, match) => {
    if (!isLoopback(req) && !(req.socket instanceof TLSSocket)) throw new RpcError("tls_required", "remote clarification answers require HTTPS");
    const { clarificationOrderId, text } = await readJsonObject(req);
    const ownerKey = req.headers["x-cafe-order-owner"];
    return send(res, 200, await daemon.answerClarification(match[1]!, match[2]!, { clarificationOrderId, text }, typeof ownerKey === "string" ? ownerKey : undefined));
  } },
  { method: "POST", path: "/api/operator/rotate", handler: async ({ daemon, req, res }) => {
    if (!isLoopback(req)) throw new RpcError("unauthorized", "operator key rotation is local only");
    const reset = req.headers["x-cafe-operator-reset"] === "1";
    const current = req.headers["x-cafe-operator-key"];
    return send(res, 200, daemon.rotateOperatorKey({ currentKey: typeof current === "string" ? current : undefined, reset }));
  } },
  { method: "POST", path: /^\/api\/threads\/([^/]+)\/orders\/([^/]+)\/report$/, handler: async ({ daemon, req, res }, match) => {
    const loopback = isLoopback(req);
    if (!loopback && !(req.socket instanceof TLSSocket)) throw new RpcError("tls_required", "remote reports require HTTPS");
    const body = await readJson(req);
    const ownerKey = req.headers["x-cafe-order-owner"];
    const operatorKey = req.headers["x-cafe-operator-key"];
    if (operatorKey !== undefined) requireOperator(daemon, req, "operator reports require the local operator credential on the Order's Host");
    const wrong = wrongOrderInThread(daemon, match[1]!, match[2]!);
    if (wrong) return send(res, 400, wrong);
    return send(res, 200, await daemon.reportAsOwner(match[1]!, match[2]!, String(body?.text ?? ""), {
      ownerKey: typeof ownerKey === "string" ? ownerKey : undefined,
      operator: typeof operatorKey === "string",
      asMember: typeof body?.as === "string" ? body.as : undefined,
    }));
  } },
  { method: "POST", path: /^\/api\/threads\/([^/]+)(?:\/orders\/([^/]+))?\/cancel$/, handler: async ({ daemon, req, res }, match) => {
    const loopback = isLoopback(req);
    if (!loopback && !(req.socket instanceof TLSSocket)) throw new RpcError("tls_required", "remote cancellation requires HTTPS");
    const input = match[2] ? undefined : await readJson(req);
    const orderId = match[2] ?? input?.orderId;
    const ownerKey = req.headers["x-cafe-order-owner"];
    const operatorKey = req.headers["x-cafe-operator-key"];
    const connectorKey = req.headers["x-cafe-connector-key"];
    if ([ownerKey, operatorKey, connectorKey].filter((key) => typeof key === "string").length > 1) throw new RpcError("bad_request", "send only one caller capability");
    if (typeof orderId === "string" && orderId) {
      const wrong = wrongOrderInThread(daemon, match[1]!, orderId);
      if (wrong) return send(res, 400, wrong);
    }
    try {
      return send(res, 200, await daemon.cancel(match[1]!, orderId, {
        loopback,
        ownerKey: typeof ownerKey === "string" ? ownerKey : undefined,
        connectorKey: typeof connectorKey === "string" ? connectorKey : undefined,
        operatorKey: typeof operatorKey === "string" ? operatorKey : undefined,
      }));
    } catch (error) {
      if (error instanceof StaleOrderWithLinkedWork) {
        return send(res, 400, { error: error.code, message: error.message, linkedWork: error.linkedWork });
      }
      throw error;
    }
  } },
  // #410: how far a stop of this Order's task got (404 when the task was not stopped).
  { method: "GET", path: /^\/api\/threads\/([^/]+)\/orders\/([^/]+)\/stop$/, handler: async ({ daemon, res }, match) => {
    const view = daemon.taskStopOf(match[1]!, match[2]!, undefined, true);
    if (!view) throw new RpcError("not_found", "this task was not stopped");
    return send(res, 200, view);
  } },
  // #410: stop the whole task this Order belongs to (its root, linked work and later wakes).
  { method: "POST", path: /^\/api\/threads\/([^/]+)\/orders\/([^/]+)\/stop$/, handler: async ({ daemon, req, res }, match) => {
    const loopback = isLoopback(req);
    if (!loopback && !(req.socket instanceof TLSSocket)) throw new RpcError("tls_required", "stopping a task remotely requires HTTPS");
    const ownerKey = req.headers["x-cafe-order-owner"];
    const operatorKey = req.headers["x-cafe-operator-key"];
    const connectorKey = req.headers["x-cafe-connector-key"];
    if ([ownerKey, operatorKey, connectorKey].filter((key) => typeof key === "string").length > 1) throw new RpcError("bad_request", "send only one caller capability");
    const wrong = wrongOrderInThread(daemon, match[1]!, match[2]!);
    if (wrong) return send(res, 400, wrong);
    return send(res, 200, await daemon.stopTask(match[1]!, match[2]!, {
      loopback,
      ownerKey: typeof ownerKey === "string" ? ownerKey : undefined,
      connectorKey: typeof connectorKey === "string" ? connectorKey : undefined,
      operatorKey: typeof operatorKey === "string" ? operatorKey : undefined,
    }));
  } },
  { method: "POST", path: /^\/api\/threads\/([^/]+)(?:\/orders\/([^/]+))?\/reply$/, operator: "operator replies require the local operator credential on the Order-owning Host", handler: async ({ daemon, req, res }, match) => {
    const p = await readJson(req);
    const orderId = match[2] ?? p?.orderId;
    if (typeof orderId !== "string" || !orderId || typeof p?.agent !== "string" || !p.agent || typeof p.text !== "string") throw new RpcError("bad_request", "orderId, agent and text are required");
    const wrong = wrongOrderInThread(daemon, match[1]!, orderId);
    if (wrong) return send(res, 400, wrong);
    return send(res, 200, daemon.replyAs(match[1]!, { ...p, orderId }));
  } },
  { method: "DELETE", path: /^\/api\/agents\/([^/]+)$/, handler: async ({ daemon, res }, match) => {
    daemon.kick(match[1]!);
    return send(res, 200, { ok: true });
  } },
  { method: "POST", path: "/api/team-relocate", operator: "team relocation requires the local operator credential", handler: async ({ daemon, req, res }) => {
    const input = await readJsonObject(req);
    if (typeof input.oldRosterDir !== "string" || !input.oldRosterDir || typeof input.newRosterDir !== "string" || !input.newRosterDir) {
      throw new RpcError("bad_request", "oldRosterDir and newRosterDir are required");
    }
    try {
      const oldRoot = existingDirectory(resolve(input.oldRosterDir));
      const newRoot = existingDirectory(resolve(input.newRosterDir));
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
  } },
  { method: "DELETE", path: /^\/api\/team-paths\/([a-zA-Z0-9-]+)$/, handler: teamPathGrants },
  { method: "DELETE", path: /^\/api\/team-tui-reservations\/([a-zA-Z0-9-]+)$/, handler: teamPathGrants },
  { method: "GET", path: "/api/team-tui-reservations", handler: teamPathGrants },
  { method: "GET", path: "/api/team-paths", handler: teamPathGrants },
  { method: "POST", path: "/api/team-paths", handler: teamPathGrants },
  { method: "POST", path: "/api/team-sync", handler: async ({ daemon, req, res }) => {
    if (!isLoopback(req)) throw new RpcError("operator_required", "sync a team from its own Host");
    const input = await readJsonObject(req);
    if (typeof input.rosterDir !== "string" || !input.rosterDir) throw new RpcError("bad_request", "rosterDir is required");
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
      await daemon.rosterPublished(rosterDir);
      const publishPending = daemon.teamPublishPending(rosterDir);
      return send(res, 200, { published: !publishPending, publishPending, team: team.name, channel: team.channel, ignored, ...result });
    });
  } },
  { method: "GET", path: "/api/teams", handler: async ({ daemon, res }) => {
    return send(res, 200, daemon.teamsWithRosterFiles());
  } },
  // v4-31 (#301/#302): this Host's running teams (the last sync) and how each .cafe file differs.
  // Loopback only: it names absolute directories and executables, and only the local CLI needs it.
  { method: "GET", path: "/api/team-rosters", handler: async ({ daemon, req, res }) => {
    if (!isLoopback(req)) throw new RpcError("operator_required", "team rosters are read on their own Host");
    const sup = daemon.supervisor;
    if (!sup) return send(res, 200, []);
    return send(res, 200, (sup.syncedRosters?.() ?? []).map((r) => ({
      rosterDir: r.rosterDir, team: r.spec.name, channel: r.spec.channel, members: r.spec.members, ...(r.spec.agent ? { agent: r.spec.agent } : {}),
      desired: r.desired, stopped: r.stopped, held: r.held, run: r.run, file: rosterDrift(r.rosterDir, r.spec),
      ...(r.restoreFailures ? { restoreFailures: r.restoreFailures } : {}),
      ...(r.syncRecovery ? { syncRecovery: r.syncRecovery } : {}),
    })));
  } },
  { method: "DELETE", path: "/api/teams", handler: async ({ daemon, res, url }) => {
    // Removing a roster stops its managed workers. A person closes their own terminals.
    // #252 review: remove only a roster this Daemon itself published. A remote roster is owned by
    // its Host; the tombstone cannot be validated here (and could bind to the wrong record upstream).
    // A channel narrows same-named teams on one Host; ambiguous requests are refused.
    const team = url.searchParams.get("team") ?? "";
    if (!team) throw new RpcError("bad_request", "team is required");
    const host = url.searchParams.get("host") || daemon.host;
    if (host !== daemon.host) throw new RpcError("bad_request", `team '${team}' is published by ${host}; remove it on that Host`);
    const channel = channelArg(url.searchParams.get("channel"));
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
  } },
  { method: "POST", path: "/api/teams/prune", handler: async ({ daemon, req, res }) => {
    // #264: a deliberate person action clears tombstones nothing still refers to. Dry run by default
    // would be safer, but the route is only reachable with the token and the CLI defaults to dry run.
    if (!isLoopback(req) && !(req.socket instanceof TLSSocket)) throw new RpcError("tls_required", "team prune requires loopback access or HTTPS");
    const body = await readJsonObject(req);
    if (body.dryRun !== undefined && typeof body.dryRun !== "boolean") throw new RpcError("bad_request", "dryRun must be a boolean");
    return send(res, 200, daemon.pruneTeams({ dryRun: body.dryRun === true }));
  } },
  { method: "*", path: "/api/baristas", handler: async ({ daemon, req, res, url, m }) => {
    const sup = daemon.supervisor;
    const refuseStartInDrift = (rosterDir: string) => {
      const synced = sup?.syncedSpec?.(rosterDir);
      if (!synced) return;
      const drift = rosterDrift(canonicalPathOrMissing(resolve(rosterDir)), synced);
      if (drift.state === "matches") return;
      throw syncRequired(`the .cafe file differs from the running team (${rosterDriftSummary(drift)}); apply it first, then start`, rosterDir);
    };
    if (m !== "POST" && !sup) throw new RpcError("unavailable", "barista supervisor disabled");
    if (m === "GET") return send(res, 200, sup!.list());
    if (m === "POST") {
      const body = await readJsonObject(req);
      // Unknown fields are refused, not ignored: `bin`/`args` used to start any local executable,
      // and silently ignoring them would start the default pi instead (#65).
      const allowed = new Set(["dir", "agent", "access", "model", "tui", "thread", "member", "teamDir", "members", "sync", "dryRun"]);
      const extra = Object.keys(body).filter((k) => !allowed.has(k));
      if (extra.length) throw new RpcError("bad_request", `unknown field(s): ${extra.join(", ")}; cafe only starts its own agents (pi, omp, codex, claude)`);
      const { dir, thread, member, teamDir } = body;
      if (body.dryRun !== undefined && (body.dryRun !== true || body.sync !== true || body.members === undefined)) {
        throw new RpcError("bad_request", "dryRun requires a team sync");
      }
      // #189: `members` (names) says who to start; the roster itself is always read from disk.
      if (body.members !== undefined) {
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
          if (!Array.isArray(body.members) || body.members.length === 0 || !body.members.every((n: unknown) => typeof n === "string" && n)) {
            throw new RpcError("bad_request", "members must be a non-empty list of roster names");
          }
          const names: string[] = body.members as string[];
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
            if (held.length) throw syncRequired(`${held.join(", ")} held after a safety stop`, rosterDir);
          }
          daemon.publishRoster(rosterDir, doc.team, undefined, { preserveCommittedWriterIdentity: !reconciliation });
          if (reconciliation) {
            await daemon.rosterPublished(rosterDir);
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
          if (sup.heldMembers(rosterDir).includes(member)) throw syncRequired(`${member} is held after a safety stop`, rosterDir);
          daemon.publishRoster(rosterDir, loaded.team, undefined, { preserveCommittedWriterIdentity: true });
          const one = { ...loaded.team, members: loaded.team.members.filter((m) => m.name === member) };
          return send(res, 200, sup.startTeam(rosterDir, one, true, loaded.team.members).filter((worker) => worker.member === member));
        });
      }
      // Only cafe's own agents (#65). A free-form `bin`/`args` meant any local executable could be
      // started with any argv by any page that reached this API; `cafe barista start --agent` is the
      // supported path and it never needed more than these fields.
      if (typeof dir !== "string" || !dir) throw new RpcError("bad_request", "dir is required");
      // #461/#469 (specs 2026-12-20 remembered agents §7.6, one agent per .cafe §2.2): the runtime
      // defaults to the one this agent last ran with; with no option at all it starts exactly as last
      // time, where it last ran. Then the one validation below. No await from here to sup.start: a stop
      // cannot interleave with the lookup.
      const remembered = sup?.remembered(dir);
      const { dir: runDir, agent, access, model, tui } = resumeOptions({ dir, agent: body.agent, access: body.access, model: body.model, tui: body.tui, thread }, remembered);
      if (agent !== undefined && !AGENT_NAMES.some((name) => name === agent)) throw new RpcError("bad_request", `agent must be one of ${AGENT_NAMES.join(", ")}`);
      if (access !== undefined && access !== "read-only" && access !== "workspace-write") throw new RpcError("bad_request", "access must be read-only or workspace-write");
      if (access === "workspace-write" && !isLoopback(req)) {
        throw new RpcError("operator_required", body.access === undefined
          ? "this agent last ran with write access: start it from its own Host, or pass --agent to start it read-only"
          : "start a write-enabled worker from the local Host");
      }
      if (model !== undefined && (typeof model !== "string" || !/^[\w./:@-]+$/.test(model))) throw new RpcError("bad_request", "bad model name");
      if (model !== undefined && agent !== "codex" && agent !== "claude") throw new RpcError("bad_request", "model is for agent codex or claude");
      if (tui !== undefined && (tui !== true || agent !== "codex")) throw new RpcError("bad_request", "tui is for agent codex");
      if (thread !== undefined && (!tui || typeof thread !== "string" || !/^[\w-]+$/.test(thread))) throw new RpcError("bad_request", "bad thread id (needs tui)");
      // pi and omp are the local extension binaries the supervisor already knows how to run.
      const native = agent === "codex" || agent === "claude" ? { agent } as const : agent === "omp" ? { bin: "omp" } : {};
      if (!sup) throw new RpcError("unavailable", "barista supervisor disabled");
      // Validate the directory the daemon will actually give to spawn, including a remembered one.
      let cwdProblem: "does not exist" | "is not a directory" | "cannot be accessed" | undefined;
      try {
        if (!statSync(resolve(runDir)).isDirectory()) cwdProblem = "is not a directory";
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT") cwdProblem = "does not exist";
        else if (code === "ENOTDIR") cwdProblem = "is not a directory";
        else if (code === "EACCES" || code === "EPERM" || code === "ELOOP") cwdProblem = "cannot be accessed";
        else throw error;
      }
      // A remembered write scope cannot move or widen. The remembered directory must still
      // belong to the same agent, even when the requested and remembered paths both exist (#469).
      if (runDir !== dir && (cwdProblem || sup.agentKey(runDir) !== sup.agentKey(dir))) {
        const why = cwdProblem === "does not exist" ? "no longer exists" : cwdProblem ?? "now belongs to another agent";
        const next = `pass an option to start it here (e.g. --agent ${agent}${access === "workspace-write" ? " --write" : ""})`;
        throw new RpcError("bad_request", `this agent last ran in ${runDir}, which ${why}${cwdProblem ? "\nnext: " : "; "}${next}`);
      }
      if (cwdProblem) {
        throw new RpcError("bad_request", `working directory ${cwdProblem}: ${runDir}\nnext: check that --dir points to a directory accessible on the daemon's Host`);
      }
      return send(res, 200, sup.start({ dir: runDir, ...native, ...(access ? { access } : {}), ...(model ? { model } : {}), ...(tui ? { tui } : {}), ...(thread ? { thread } : {}) }));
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
      const stopped = sup!.stop(dir);
      if (stopped === 0 && dir) {
        const rosterDir = canonicalPathOrMissing(dir);
        const hasRosterFile = () => {
          try { return !!readCafeFile(join(rosterDir, ".cafe")).team; } catch { return false; }
        };
        if (sup!.syncedSpec(rosterDir) || sup!.list().some((worker) => worker.rosterDir === rosterDir) || hasRosterFile()) {
          throw new RpcError("bad_request", `${rosterDir} is a team roster\nnext: use cafe team stop with --dir pointing to the roster; add a member name to stop just that member`);
        }
      }
      return send(res, 200, { stopped });
    }
  } },
  // #461: agents a person stopped, with how they last ran (an older daemon answers 404: none).
  { method: "GET", path: "/api/baristas/stopped", handler: async ({ daemon, res }) => {
    if (!daemon.supervisor) throw new RpcError("unavailable", "barista supervisor disabled");
    return send(res, 200, daemon.supervisor.stoppedAgents());
  } },
  // Round 162: a Codex TUI session started or ended (its hook, via `cafe codex session`); spec 2026-12-19
  // codex session join §3.3. Local only: it starts nothing `/api/baristas` could not.
  { method: "POST", path: "/api/codex-session", handler: async ({ daemon, req, res }) => {
    if (!isLoopback(req)) throw new RpcError("forbidden", "Codex sessions join from their own Host");
    const sup = daemon.supervisor;
    if (!sup) throw new RpcError("unavailable", "barista supervisor disabled");
    const { event, thread, dir, at, parent } = await readJsonObject(req) as { event?: unknown; thread?: unknown; dir?: unknown; at?: unknown; parent?: { pid?: unknown; lstart?: unknown } };
    if (event !== "start" && event !== "end") throw new RpcError("bad_request", "event must be start or end");
    if (typeof thread !== "string" || !/^[\w-]+$/.test(thread)) throw new RpcError("bad_request", "bad thread id");
    if (typeof dir !== "string" || !dir.startsWith("/")) throw new RpcError("bad_request", "dir must be an absolute path");
    if (typeof at !== "number" || !Number.isFinite(at)) throw new RpcError("bad_request", "at must be a time in ms");
    if (parent !== undefined && (typeof parent?.pid !== "number" || typeof parent?.lstart !== "string" || !parent.lstart)) throw new RpcError("bad_request", "parent must be {pid, lstart}");
    return send(res, 200, sup.codexSession({ event, thread, dir, at, ...(parent ? { parent: { pid: parent.pid as number, lstart: parent.lstart as string } } : {}) }));
  } },
  { method: "POST", path: "/api/root", handler: async ({ daemon, req, res }) => {
    const { root } = await readJsonObject(req);
    if (typeof root !== "string" || !root) throw new RpcError("bad_request", "root required");
    return send(res, 200, { root: daemon.setRoot(root) });
  } },
  { method: "POST", path: "/api/root/settings", handler: async ({ daemon, req, res }) => {
    const { root, instance } = await readJsonObject(req);
    assertSettingInstance(daemon, instance);
    if (typeof root !== "string") throw new RpcError("bad_request", "root is required");
    return send(res, 200, { root: daemon.setRoot(root), applied: true });
  } },
  { method: "POST", path: "/api/reload", handler: async ({ daemon, req, res }) => {
    const { key } = await readJsonObject(req);
    // Apply the saved Root synchronously; an unrelated model load cannot postpone it.
    let rootApplied = false;
    if ((key === undefined || key === "root") && !daemon.isRoot) {
      const saved = loadConfig(daemon.store.home).root;
      const root = saved ? parseSavedRootAddress(saved) : undefined;
      if (saved && !root) throw new RpcError("bad_request", `${ROOT_ADDRESS_REQUIREMENT}\nnext: ${ROOT_ADDRESS_NEXT}`);
      if (root && root !== daemon.rootAddressSetting.address) {
        daemon.setRoot(root, { alreadySaved: true });
        rootApplied = true;
      }
    }
    if (typeof key === "string" && key !== "router" && !key.startsWith("router.")) return send(res, 200, { ok: true, ...daemon.routerStatus(), ...(rootApplied ? { rootApplied } : {}) });
    return send(res, 200, { ...await daemon.applySavedRouter(), ...(rootApplied ? { rootApplied } : {}) });
  } },
  { method: "POST", path: "/api/shutdown", handler: async ({ daemon, req, res }) => {
    const expectedPid = req.headers["x-cafe-expected-pid"];
    const expectedHome = req.headers["x-cafe-expected-home"];
    const id = expectedPid !== undefined || expectedHome !== undefined ? homeId(daemon.store.home) : undefined;
    if (id !== undefined && (expectedPid !== String(process.pid) || expectedHome !== id)) {
      throw new RpcError("conflict", "the daemon changed before shutdown; no shutdown was scheduled");
    }
    daemon.stopRouterChanges();
    send(res, 200, id === undefined ? { ok: true } : { ok: true, pid: process.pid, homeId: id });
    setTimeout(() => process.kill(process.pid, "SIGTERM"), 50);
    return;
  } },
  // Round 172 (#27 A2, spec §3.7): updates run in the daemon. 202 once the release passed its preflight:
  // this process is about to be replaced, so the CLI waits for the outcome on /api/health.
  { method: "POST", path: "/api/update/follow", handler: async ({ daemon, req, res }) => {
    requireOperator(daemon, req, "updating this machine requires the local operator credential");
    const outcome = await followNow(updateHost(daemon));
    return send(res, outcome.kind === "started" ? 202 : 200, outcome);
  } },
  { method: "POST", path: "/api/update/apply", handler: async ({ daemon, req, res }) => {
    requireOperator(daemon, req, "updating this machine requires the local operator credential");
    const body = await readJsonObject(req);
    if (typeof body.file !== "string" || !body.file) throw new RpcError("bad_request", "file is required");
    if (body.sha256 !== undefined && (typeof body.sha256 !== "string" || !/^[0-9a-fA-F]{64}$/.test(body.sha256))) throw new RpcError("bad_request", "sha256 must be 64 hex characters");
    return send(res, 202, await applyFile(updateHost(daemon), body.file, body.sha256 as string | undefined));
  } },
  { method: "POST", path: "/api/update/rollback", handler: async ({ daemon, req, res }) => {
    requireOperator(daemon, req, "updating this machine requires the local operator credential");
    return send(res, 202, await rollbackNow(updateHost(daemon)));
  } },
  { method: "POST", path: "/api/drain", handler: async ({ daemon, req, res }) => {
    const body = await readJsonObject(req);
    const timeoutMs = "timeoutMs" in body ? body.timeoutMs : 30_000;
    if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs < 0 || timeoutMs > MAX_DRAIN_MS) {
      throw new RpcError("bad_request", `timeoutMs must be a finite duration from 0 to ${MAX_DRAIN_MS} milliseconds`);
    }
    // Older clients multiplied decimal seconds directly. Ceil preserves their integer-clock wait.
    return send(res, 200, await daemon.drain(Math.ceil(timeoutMs)));
  } },
];

/**
 * Team path grants and stale terminal reservations: one operator-only handler behind five routes
 * (it was one combined branch; the shared operator check and error mapping stay together).
 */
async function teamPathGrants({ daemon, req, res, url, path, m }: ApiContext): Promise<unknown> {
  const revokeGrant = m === "DELETE" ? /^\/api\/team-paths\/([a-zA-Z0-9-]+)$/.exec(path) : null;
  const releaseTui = m === "DELETE" ? /^\/api\/team-tui-reservations\/([a-zA-Z0-9-]+)$/.exec(path) : null;
  if (revokeGrant || releaseTui) daemon.assertSupervisorReady();
  requireOperator(daemon, req, "team path grants require the local operator credential");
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
      const root = dir ? existingDirectory(resolve(dir)) : undefined;
      return send(res, 200, daemon.localTeamPathGrants().filter((grant) => !root || grant.rosterRoot === root));
    }
    const input = await readJsonObject(req);
    if (typeof input.rosterDir !== "string" || !input.rosterDir || typeof input.member !== "string" || !input.member || typeof input.path !== "string" || !input.path) {
      throw new RpcError("bad_request", "rosterDir, member and path are required");
    }
    const root = existingDirectory(resolve(input.rosterDir));
    const roster = readCafeFile(join(root, ".cafe"));
    if (!roster.team) throw new RpcError("bad_request", "the file does not declare a team");
    const target = existingDirectory(resolve(root, input.path));
    return send(res, 200, trustMemberPath(daemon.store, root, roster.team.name ?? roster.name, input.member, relative(root, target)));
  } catch (err) {
    if (err instanceof RpcError) throw err;
    throw new RpcError("bad_request", (err as Error).message);
  }
}

/** Mutating calls that need a ready Barista supervisor, whatever route answers them. */
const SUPERVISED_WRITES = new Set(["/api/baristas", "/api/codex-session", "/api/teams", "/api/teams/prune", "/api/team-sync", "/api/team-relocate"]);

const EXACT_ROUTES = new Map<string, Route>();
const PATTERN_ROUTES: Route[] = [];
for (const route of ROUTES) {
  if (typeof route.path !== "string") PATTERN_ROUTES.push(route);
  else if (!EXACT_ROUTES.has(`${route.method} ${route.path}`)) EXACT_ROUTES.set(`${route.method} ${route.path}`, route);
}

const updateHost = (daemon: Daemon) => ({ home: daemon.store.home, handover: daemon.handover, follow: daemon.follow });

/** Round 172 (#27 A2): the `update` block of /api/health, present only when it has something to say. */
function withUpdate(daemon: Daemon): { update?: UpdateHealth } {
  const update = updateHealth(daemon.store.home, daemon.handover, daemon.follow, daemon.refusedSession);
  return update ? { update } : {};
}

/** `method path` for every route, in table order (for the route-set regression test). */
export function apiRouteList(): string[] {
  return ROUTES.map((route) => `${route.method} ${typeof route.path === "string" ? route.path : route.path.source}`);
}

/** The route a request resolves to, as `method path` (test surface for the dispatch order). */
export function apiRouteFor(method: string, path: string): string | undefined {
  const route = EXACT_ROUTES.get(`${method} ${path}`) ?? EXACT_ROUTES.get(`* ${path}`)
    ?? PATTERN_ROUTES.find((r) => (r.method === method || r.method === "*") && (r.path as RegExp).test(path));
  return route && `${route.method} ${typeof route.path === "string" ? route.path : route.path.source}`;
}

async function api(daemon: Daemon, req: IncomingMessage, res: ServerResponse, url: URL, webStale: () => boolean, recent: ThreadEnvelope[], webEntry?: string, buildBehind: () => boolean = () => false): Promise<void> {
  const path = url.pathname;
  const m = req.method ?? "GET";
  const c: ApiContext = { daemon, req, res, url, path, m, webStale, recent, webEntry, buildBehind };
  if (m !== "GET" && SUPERVISED_WRITES.has(path)) daemon.assertSupervisorReady();
  const exact = EXACT_ROUTES.get(`${m} ${path}`) ?? EXACT_ROUTES.get(`* ${path}`);
  let match: RegExpExecArray | null = null;
  const route = exact ?? PATTERN_ROUTES.find((r) => (r.method === m || r.method === "*") && (match = (r.path as RegExp).exec(path)) !== null);
  if (route?.operator) requireOperator(daemon, req, route.operator);
  if (route) await route.handler(c, match ?? ([path] as unknown as RegExpExecArray));
  // A handler that declines a method it does not serve (`/api/baristas` takes `*`) writes nothing; the
  // if-chain then fell through to its final 404, and so does this.
  if (!res.headersSent && !res.writableEnded) send(res, 404, { error: "not_found", message: `no such API route: ${m} ${path}` });
}

/** The most events an SSE `after=` resume replays; beyond that the client is told about a gap (#31). */
const SSE_AFTER_MAX = 5_000;
const SSE_WAIT_PARTIAL = 'event: wait-evidence-partial\ndata: {}\n\n';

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
  const url = new URL(req.url ?? "/", "http://x");
  const waitEvidence = url.searchParams.get("waitEvidence") === "1";
  const legacy = waitEvidence ? undefined : daemon.thread(threadId);
  const meta = waitEvidence ? daemon.metaOf(threadId) : legacy?.meta;
  if (!meta) {
    // Without this, SSE opens a 200 stream that never closes: `cafe wait <typo>` hangs forever.
    send(res, 404, threadNotFound(daemon, threadId));
    return;
  }
  const until = orderId ?? meta.orderId;
  const wrong = orderId !== undefined ? wrongOrderInThread(daemon, threadId, orderId) : undefined;
  if (wrong) {
    if (waitEvidence) send(res, 400, wrong);
    else send(res, 404, { error: "not_found", message: "no matching Order on this Thread" });
    return;
  }
  const after = url.searchParams.get("after");
  const resumed = after ? daemon.store.readEventsAfter(meta.file, after, SSE_AFTER_MAX) : undefined;
  const page = resumed?.found ? undefined : legacy ?? daemon.store.readEventsPage(meta.file, DEFAULT_THREAD_PAGE, undefined, { heartbeats: false });
  const replay = page?.events ?? resumed!.events;
  // Snapshot before subscribing and before the first await: any later publication belongs to live.
  const terminal = waitEvidence && until ? daemon.closingEvent(threadId, until) : undefined;
  const prefix = waitEvidence && until && page?.hasMore && replay[0]
    ? daemon.store.readWaitAnswerPrefix(meta.file, until, replay[0].eventId, terminal?.eventId) : undefined;
  if (waitEvidence) {
    res.setHeader("x-cafe-wait-evidence", "1");
    // The current Order's displayed relay keeps its warning even if its creation is off-page.
    if (meta.orderId === until && relayUnverified(meta)) {
      const relay = meta.via?.address ?? meta.from.address;
      if (relay) res.setHeader("x-cafe-wait-unverified-relay", Buffer.from(relay).subarray(0, 512).toString("base64url"));
    }
  }
  const connection = openSse(daemon, req, res);
  const { writer, detach } = connection;
  const write = (env: ThreadEnvelope, cursor: boolean) => {
    if (connection.finished) return;
    // Journaled rows can be cursors. A synthesized close or an out-of-window close is not one.
    const id = cursor && env.event.type !== "order.heartbeat" && !env.eventId.endsWith(":previous");
    if (waitEvidence && env.orderId === until && unresolvedAcceptedReply(env.event)) {
      writer.writeFrame(`${id ? `id: ${env.eventId}\n` : ""}${SSE_WAIT_PARTIAL}`);
    } else writer.writeEvent(env, { id });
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
  const onEvent = (env: ThreadEnvelope, cursor = true) => {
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
    write(orderCloseView(env, until) ?? env, cursor);
  };
  // Opted-in waits cannot allow a live close or a new cursor to overtake the snapshotted page.
  // Bound publications held while backpressure delays replay. End on overflow so the reader resumes
  // from its own last complete frame, not from any position we have merely queued.
  const pending = new Map<string, { env: ThreadEnvelope; bytes: number }>();
  let pendingBytes = 0;
  let replaying = waitEvidence;
  connection.subscribe((env) => {
    if (env.threadId !== threadId || env.event.type === "order.heartbeat") return;
    if (!replaying) { onEvent(env); return; }
    if (pending.has(env.eventId)) return;
    const bytes = Buffer.byteLength(envelopeJson(env)) + Buffer.byteLength(env.eventId) + 13;
    if (!writer.fitsQueue(pendingBytes + bytes, pending.size + 1)) {
      writer.writeFrame('event: gap\ndata: {"reason":"slow_consumer"}\n\n');
      detach();
      writer.endAfterDrain();
      pending.clear();
      return;
    }
    pendingBytes += bytes;
    pending.set(env.eventId, { env, bytes });
  });
  const cursorGap = after && !resumed?.found;
  if (waitEvidence && (prefix?.partial || cursorGap)) writer.writeFrame(SSE_WAIT_PARTIAL);
  if (cursorGap) writer.writeFrame(`event: gap\ndata: ${JSON.stringify({ after, reason: "unknown_cursor" })}\n\n`);
  for (const json of prefix?.answers ?? []) {
    await writer.drain();
    if (connection.finished) return;
    writer.writeFrame(`data: ${json}\n\n`);
  }
  for (const env of replay) {
    await writer.drain();
    if (connection.finished) return;
    onEvent(env);
  }
  if (connection.finished) return;
  // A terminal outside the page closes the selected wait without moving its resume position.
  const closed = waitEvidence ? terminal : until && daemon.closingEvent(threadId, until);
  if (closed) {
    if (waitEvidence) await writer.drain();
    onEvent(closed, !waitEvidence);
  }
  while (pending.size && !connection.finished) {
    await writer.drain();
    if (connection.finished) return;
    const first = pending.values().next().value!;
    pending.delete(first.env.eventId);
    pendingBytes -= first.bytes;
    onEvent(first.env);
  }
  replaying = false;
}

/** SSE: every Thread event on the network, filtered. Heartbeats are hidden unless asked for. */
async function eventStream(daemon: Daemon, url: URL, req: IncomingMessage, res: ServerResponse, recent: ThreadEnvelope[]): Promise<void> {
  const filter = parseEventFilter(url);
  checkEventFilter(filter, {
    hosts: () => [...new Set([daemon.host, ...daemon.daemons().map((d) => d.host)])],
    missingThread: (id) => daemon.metaOf(id) !== undefined ? undefined : daemon.unknownThread(id),
  });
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
