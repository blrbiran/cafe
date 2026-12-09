import { readFileSync } from "node:fs";
import { join } from "node:path";
import { X509Certificate } from "node:crypto";
import { describe, expect, it } from "vitest";
import { enrollTestChild, httpsRequest, servedLeafFingerprint, servedLeafPem, spkiOf } from "./tls-helpers.ts";
import { daemonHttpUrl } from "@cafe/protocol/urls";
import { startDaemon, useCleanup, tempDir, waitFor } from "./helpers.ts";

/**
 * Hot renewal (v4-6 §3.5 / §5 A): a reissued leaf is used by the next connection with no restart,
 * the CA that issued it does not change, and the leaf keeps its key — a renewed certificate that
 * generated a fresh key would make every Host that pinned this leaf refuse it, and TLS fails closed.
 * The observable that survives rotation is the public key; the certificate itself must change.
 * Both paths: the Root's own `/api/tls/renew` (it holds the CA key) and a child asking the Root.
 */

const cleanup = useCleanup();


describe("leaf renewal", () => {
  it("reissues for the same key, keeps the CA, and the next connection presents the new leaf", async () => {
    const home = tempDir(cleanup, "cafe-tls-renew-");
    const d = await startDaemon("renew", { home, mode: "root", config: { security: { mode: "tls", tls: { port: 0 } } } });
    cleanup.push(d.stop);
    const caPath = join(home, "tls", "ca.crt");
    const ca = readFileSync(caPath, "utf8");
    const leafPath = join(home, "tls", "renew.crt");
    const before = readFileSync(leafPath, "utf8");
    const port = d.server.tlsPort!;

    const first = await leafFingerprint(port, ca);
    const res = await fetch(`${daemonHttpUrl(d.addr, { tls: false })}/api/tls/renew`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sans: ["127.0.0.1", "localhost", "renew"] }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { fingerprint256: string };
    expect(body.fingerprint256).not.toBe(first);

    const second = await leafFingerprint(port, ca);
    expect(second).toBe(body.fingerprint256);
    const after = readFileSync(leafPath, "utf8");
    expect(after).not.toBe(before);
    expect(new X509Certificate(after).fingerprint256).toBe(second);
    expect(spkiOf(after)).toBe(spkiOf(before));
    // The CA is the same one: renewal does not change the trust anchor.
    expect(new X509Certificate(await leafPem(port, ca)).checkIssued(new X509Certificate(ca))).toBe(true);
    // The private key on disk still matches the new certificate: TLS can terminate with it.
    const key = readFileSync(join(home, "tls", "renew.key"), "utf8");
    expect((await import("node:tls")).createSecureContext({ cert: after, key })).toBeTruthy();
  }, 40_000);

  // v4-6 §5 B: the child has no CA key, so its renewal is exactly the Root-issued path.
  it("a child asking the Root for a fresh leaf keeps its existing key", async () => {
    const rootHome = tempDir(cleanup, "cafe-tls-kidroot-");
    const childHome = tempDir(cleanup, "cafe-tls-kid-");
    const root = await startDaemon("kidroot", { home: rootHome, mode: "root", config: { security: { mode: "tls", tls: { port: 0 } } } });
    cleanup.push(root.stop);
    const enrolled = await enrollTestChild(root, root.daemon.hostId, childHome, "kid");
    const child = await startDaemon("kid", {
      home: childHome,
      config: { root: `127.0.0.1:${root.server.tlsPort}`, security: { mode: "tls", tls: { port: 0, caFingerprint: enrolled.caFingerprint, rootHostId: enrolled.rootHostId } } },
    });
    cleanup.push(child.stop);
    await waitFor(() => child.daemon.rootOnline, 10_000);
    const leafPath = join(childHome, "tls", "kid.crt");
    const before = readFileSync(leafPath, "utf8");

    await child.daemon.tlsContext!.renew!();
    const after = readFileSync(leafPath, "utf8");
    expect(after).not.toBe(before);
    expect(spkiOf(after)).toBe(spkiOf(before));
  }, 40_000);
});

const leafFingerprint = servedLeafFingerprint;
const leafPem = servedLeafPem;

export { httpsRequest };