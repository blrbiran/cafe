import { X509Certificate } from "node:crypto";
import { describe, expect, it } from "vitest";
import { leafNeedsRenewal, LEAF_RENEW_BEFORE_MS } from "../packages/daemon/src/tls/store.ts";
import { fingerprintOf, generateCa, issueLeaf } from "../packages/daemon/src/tls/certs.ts";
import { spkiOf } from "./tls-helpers.ts";

/**
 * Leaf renewal, the pure part (Round 97: one file for what `tls-renewal-predicate` and
 * `tls-key-continuity` pinned separately). The daemon wiring lives in `tls-renew` (Root path),
 * `tls-renewal-keeps-key` (child path), `tls-runtime-renewal` (the timer) and `tls-lifecycle`.
 *
 * When: renewal must also run while a Daemon stays up — a start-time check alone leaves a process
 * that has been running for months with an expired (fail-closed) leaf.
 * How: renewal must not change the leaf's key (v4-6 §5 A/B). The per-peer pin names the peer's
 * identity; a fresh key would make every pinned peer refuse the renewed leaf, and with fail-closed TLS
 * the fleet would stop talking the moment its leaves rotate.
 */
describe("when a leaf is renewed", () => {
  it.each([
    ["a fresh leaf (90 days)", 90, false],
    ["a leaf inside the safety window (7 days)", 7, true],
  ])("%s", async (_name, days, renew) => {
    const ca = await generateCa();
    expect(leafNeedsRenewal((await issueLeaf(ca, ["desk"], days)).cert)).toBe(renew);
  }, 60_000);

  it("keeps the window wider than a week", () => {
    expect(LEAF_RENEW_BEFORE_MS).toBeGreaterThan(7 * 86_400_000);
  });

  it("treats an unreadable certificate as needing renewal", () => {
    expect(leafNeedsRenewal("not a certificate")).toBe(true);
  });
});

describe("how a leaf is renewed", () => {
  it("reissues for the supplied private key: same public key, new certificate, same CA", async () => {
    const ca = await generateCa();
    const first = await issueLeaf(ca, ["desk", "127.0.0.1"], 3);
    const renewed = await issueLeaf(ca, ["desk", "127.0.0.1"], 90, first.key);
    expect(spkiOf(renewed.cert)).toBe(spkiOf(first.cert));
    expect(fingerprintOf(renewed.cert)).not.toBe(fingerprintOf(first.cert));
    const before = new X509Certificate(first.cert);
    const after = new X509Certificate(renewed.cert);
    expect(after.serialNumber).not.toBe(before.serialNumber);
    expect(after.checkIssued(new X509Certificate(ca.cert))).toBe(true);
    expect(renewed.fingerprint256).not.toBe(ca.fingerprint256);
    expect((Date.parse(after.validTo) - Date.now()) / 86_400_000).toBeGreaterThan(88);
  });

  it("accepts the public key alone, so a Host that only sends its SPKI can be reissued", async () => {
    const ca = await generateCa();
    const first = await issueLeaf(ca, ["desk"], 3);
    const publicPem = new X509Certificate(first.cert).publicKey.export({ type: "spki", format: "pem" }).toString();
    expect(spkiOf((await issueLeaf(ca, ["desk"], 90, publicPem)).cert)).toBe(spkiOf(first.cert));
  });

  it("generates a new key when no key is supplied (first issuance)", async () => {
    const ca = await generateCa();
    expect(spkiOf((await issueLeaf(ca, ["desk"])).cert)).not.toBe(spkiOf((await issueLeaf(ca, ["desk"])).cert));
  });
});
