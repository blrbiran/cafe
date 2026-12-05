import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { X509Certificate, createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { startDaemon, waitFor } from "./helpers.ts";
import { enrollTestChild } from "./tls-helpers.ts";

/**
 * Renewal keeps the leaf's key on the child path (v4-6 §5 B): a child asking the Root for a leaf.
 * If that renewal generated a fresh key, every peer that already pinned this Host's leaf would
 * refuse the renewed certificate and, because TLS fails closed, the fleet would stop talking on
 * rotation. The Root's own `/api/tls/renew` path (same key, new certificate) is covered in
 * `tls-renew.test.ts`, which also checks the CA and the presented leaf on a fresh connection.
 */

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (await cleanup.length) await cleanup.pop()!();
});

const spkiOf = (pem: string): string =>
  createHash("sha256")
    .update(new X509Certificate(pem).publicKey.export({ type: "spki", format: "der" }))
    .digest("hex");

describe("renewal keeps the leaf key", () => {
  it("a child asking the Root for a fresh leaf keeps its existing key", async () => {
    const rootHome = mkdtempSync(join(tmpdir(), "cafe-tls-kidroot-"));
    const childHome = mkdtempSync(join(tmpdir(), "cafe-tls-kid-"));
    cleanup.push(() => rmSync(rootHome, { recursive: true, force: true }), () => rmSync(childHome, { recursive: true, force: true }));
    const root = await startDaemon("kidroot", { home: rootHome, mode: "root", config: { security: { mode: "tls", tls: { port: 0 } } } });
    cleanup.push(root.stop);
    const enrolled = await enrollTestChild(root, root.daemon.hostId, childHome, "kid");
    const rootAddr = `127.0.0.1:${root.server.tlsPort}`;
    const child = await startDaemon("kid", {
      home: childHome,
      config: { root: rootAddr, security: { mode: "tls", tls: { port: 0, caFingerprint: enrolled.caFingerprint, rootHostId: enrolled.rootHostId } } },
    });
    cleanup.push(child.stop);
    await waitFor(() => child.daemon.rootOnline, 10_000);
    const before = readFileSync(join(childHome, "tls", "kid.crt"), "utf8");

    // The child has no CA key, so its renewal is exactly the Root-issued path.
    await child.daemon.tlsContext!.renew!();
    const after = readFileSync(join(childHome, "tls", "kid.crt"), "utf8");
    expect(after).not.toBe(before);
    expect(spkiOf(after)).toBe(spkiOf(before));
  }, 40_000);
});