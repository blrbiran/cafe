import { describe, expect, it } from "vitest";
import { enrollFingerprint, normalizeFingerprint, readTlsConfig } from "../packages/daemon/src/tls/trust.ts";

/**
 * Trust bootstrap (v4-6 §3.3). The CA fingerprint authenticates the trust **anchor** at enrolment;
 * the per-peer check is the Host ID + key binding recorded at enrolment (the leaf TOFU pin was
 * removed in #319 v10 B2).
 */

describe("TLS config surface", () => {
  it("defaults to TLS on port 4778", () => {
    expect(readTlsConfig({})).toEqual({ mode: "tls", port: 4778 });
  });

  it("honours plaintext and a custom port", () => {
    expect(readTlsConfig({ security: { mode: "plaintext" } })).toMatchObject({ mode: "plaintext" });
    expect(readTlsConfig({ security: { tls: { port: 9999 } } })).toMatchObject({ mode: "tls", port: 9999 });
  });

  it("carries the CA path and the CA pin through and ignores a legacy peer pin", () => {
    const cfg = readTlsConfig({
      security: { tls: { ca: "/tmp/ca.crt", caFingerprint: "AA:BB", pins: { "desk:4778": "CC:DD" } } },
    });
    expect(cfg).toEqual({ mode: "tls", port: 4778, ca: "/tmp/ca.crt", caFingerprint: "AA:BB" });
  });
});

describe("fingerprint normalisation", () => {
  it("accepts the colon form and a bare hex string and compares case-insensitively", () => {
    expect(normalizeFingerprint("aa:bb:cc")).toBe("AA:BB:CC");
    expect(normalizeFingerprint("aabbcc")).toBe("AA:BB:CC");
    expect(normalizeFingerprint("aa:bb:cc")).toBe(normalizeFingerprint("AA:BB:CC"));
  });

  it("tolerates a leading sha256: label", () => {
    expect(normalizeFingerprint("sha256:aa:bb")).toBe("AA:BB");
  });
});

describe("CA enrolment (TOFU with an explicit pin)", () => {
  const ca = "AA:BB:CC";

  it("enrols on first contact when no fingerprint is expected", () => {
    expect(enrollFingerprint(ca, undefined)).toEqual({ ok: true, firstSeen: true });
  });

  it("accepts a matching explicit fingerprint", () => {
    expect(enrollFingerprint(ca, "aabbcc")).toEqual({ ok: true, firstSeen: false });
  });

  it("refuses a mismatch unconditionally and names both fingerprints", () => {
    const r = enrollFingerprint(ca, "DD:EE:FF");
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/AA:BB:CC/);
    expect(r.reason).toMatch(/DD:EE:FF/);
  });
});
