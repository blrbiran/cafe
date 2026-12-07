import { describe, expect, it } from "vitest";
import { request } from "node:http";
import { gunzipSync } from "node:zlib";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDaemon } from "./helpers.ts";
import { enrollTestChild } from "./tls-helpers.ts";
import { pinnedRootRequest } from "../packages/cli/src/daemon-http.ts";

/**
 * Round 91 (#319 v8 A1): `/api/*` JSON is gzipped, and the pinned Root transport survives it.
 *
 * The static assets were always pre-gzipped, but the JSON routes were not. The pinned transport
 * builds a `Response` from a raw socket, and undici's `fetch` decompresses transparently while a
 * hand-built Response does not — so without the gunzip in `pinnedRootRequest`, every remote CLI
 * would receive a gzipped `/api/snapshot` as binary and fail to parse it.
 */

const cleanups: Array<() => Promise<void> | void> = [];
const cleanupAll = async () => { while (cleanups.length) await cleanups.pop()!(); };

/** A raw HTTP GET, so the bytes and `content-encoding` are visible (`fetch` would decompress). */
function raw(addr: string, path: string, headers: Record<string, string> = {}): Promise<{ status: number; headers: Record<string, string>; body: Buffer }> {
  const [, port] = addr.split(":");
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port: Number(port), path, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c as Buffer));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers as Record<string, string>, body: Buffer.concat(chunks) }));
    });
    req.on("error", reject);
    req.end();
  });
}

describe("JSON responses compress (#319 v8 A1)", () => {
  it("gzips a large JSON body when the caller accepts it", async () => {
    const root = await startDaemon("root", { mode: "root" });
    cleanups.push(root.stop);
    const { barista, customer, identity } = await import("./helpers.ts");
    const a = await barista(root.addr, identity("billing", { tags: ["invoice"] }));
    cleanups.push(() => a.client.close());
    const c = await customer(root.addr);
    cleanups.push(() => c.close());
    // Enough thread content to clear the 1 KB floor with room to spare. Awaited so the Thread rows
    // exist before the snapshot is read (an unawaited ask can still be routing).
    for (let i = 0; i < 10; i++) await c.ask({ body: `question ${i} about an invoice ${"x".repeat(300)}` });
    await new Promise((r) => setTimeout(r, 200));
    const plain = await raw(root.addr, "/api/snapshot", { "accept-encoding": "identity" });
    expect(plain.status).toBe(200);
    expect(plain.headers["content-encoding"]).toBeUndefined();
    const zipped = await raw(root.addr, "/api/snapshot", { "accept-encoding": "gzip" });
    expect(zipped.status).toBe(200);
    expect(zipped.headers["content-encoding"]).toBe("gzip");
    expect(zipped.headers.vary).toMatch(/accept-encoding/i);
    expect(zipped.body.length).toBeLessThan(plain.body.length / 2);
    // The raw body is gzip bytes by design; `fetch` (and the pinned transport) decompress it.
    expect(JSON.parse(gunzipSync(zipped.body).toString("utf8"))).toEqual(JSON.parse(plain.body.toString("utf8")));
  });

  it("serves the same body uncompressed when the caller does not accept gzip", async () => {
    const root = await startDaemon("root", { mode: "root" });
    cleanups.push(root.stop);
    const res = await raw(root.addr, "/api/health");
    expect(res.status).toBe(200);
    expect(res.headers["content-encoding"]).toBeUndefined();
    expect(JSON.parse(res.body.toString("utf8")).ok).toBe(true);
  });

  it("the pinned Root transport decompresses a gzipped response", async () => {
    const root = await startDaemon("root", { mode: "root", config: { security: { mode: "tls", tls: { port: 0 } } } });
    cleanups.push(root.stop);
    const childHome = mkdtempSync(join(tmpdir(), "cafe-pinned-"));
    cleanups.push(() => rmSync(childHome, { recursive: true, force: true }));
    const enrolled = await enrollTestChild(root, root.daemon.hostId, childHome, "child");
    const request = await pinnedRootRequest(new URL(`https://127.0.0.1:${root.server.tlsPort}`), {
      caPath: join(root.home, "tls", "ca.crt"),
      caFingerprint: enrolled.caFingerprint,
      rootHostId: enrolled.rootHostId,
    });
    const response = await request("/api/snapshot");
    // The pinned transport asks for gzip itself; the header must be consumed, and the JSON must parse.
    expect(response.headers.get("content-encoding")).toBeNull();
    const body = (await response.json()) as { host: string };
    expect(body.host).toBe("root");
  });
});
