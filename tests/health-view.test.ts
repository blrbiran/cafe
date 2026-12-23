import { describe, expect, it } from "vitest";
import { machineChecks, tlsCheck, type DoctorSnapshot, type TlsSnapshot } from "../packages/daemon/src/health.ts";
import { PROTOCOL_VERSION } from "../packages/protocol/src/version.ts";

/**
 * Round 89 (#319 v6 P1.4): `health.ts` is a pure view, so it can be tested without a Daemon.
 *
 * These cases pin the strings a person reads and the order the checks come in. They are not a
 * duplicate of the Daemon-level doctor tests: those prove the snapshot is populated, these prove
 * the rendering has no hidden dependency on a live store or clock.
 */
const tls = (over: Partial<TlsSnapshot> = {}): TlsSnapshot => ({ mode: "tls", port: 4778, network: true, caFingerprint: "abcdef1234567890", needsEnrollment: false, leafCheckIntervalMs: 60_000, leaf: { validTo: new Date(Date.now() + 90 * 86_400_000).toISOString(), missingSans: [] }, ...over });

const snap = (over: Partial<DoctorSnapshot> = {}): DoctorSnapshot => ({
  host: "root", isRoot: true, knownMachines: 1,
  router: { loading: false, runningName: "rules" }, rootOnline: true, rootExpected: false,
  pending: [], unknownConfig: [], webStale: false, webBuildBehind: false, waitingCopies: [], artifacts: { missing: [], orphanFiles: 0, orphanBytes: 0 },
  tls: tls(), legacyHosts: [], refusals: [], failedBaristas: [], offlineMachines: [], refusedForgetMs: 24 * 3_600_000, now: 1_800_000_000_000,
  ...over,
});

const names = (checks: ReturnType<typeof machineChecks>) => checks.map((c) => c.name);

describe("health view (#319 v6 P1.4)", () => {
  it("says a router still loading is loading, not failed or left unapplied", () => {
    const pending = [{ key: "router.model", mode: "hot" }];
    const loading = machineChecks(snap({ router: { configured: "p/m", loading: true, runningName: "rules" }, pending }));
    expect(loading.find((c) => c.name === "router")).toMatchObject({ level: "warn", detail: "loading p/m; Orders wait for it" });
    expect(loading.find((c) => c.name === "config")?.level).toBe("ok");
    const failed = machineChecks(snap({ router: { configured: "p/m", loading: false, runningName: "rules", lastError: "unknown model p/m" }, pending }));
    expect(failed.find((c) => c.name === "router")).toMatchObject({ level: "fail", detail: "configured p/m, running rules (unknown model p/m)" });
    expect(failed.find((c) => c.name === "config")?.level).toBe("warn");
  });

  it("renders the check order a person reads", () => {
    // The web check only exists when something is stale; its position is still fixed.
    expect(names(machineChecks(snap()))).toEqual(["daemon", "router", "root", "config", "tls", "host-auth", "tls-links", "machines"]);
    expect(names(machineChecks(snap({ webStale: true })))).toEqual(["daemon", "router", "root", "config", "web", "tls", "host-auth", "tls-links", "machines"]);
  });

  it("reports a plaintext Daemon as a warning, not a failure", () => {
    const check = tlsCheck(tls({ mode: "plaintext" }));
    expect(check).toMatchObject({ name: "tls", level: "warn" });
    expect(check.next).toContain("security.mode tls");
  });

  it("distinguishes a fingerprint mismatch from a missing invitation", () => {
    expect(tlsCheck(tls({ network: false, waiting: "CA fingerprint mismatch" })).next).toContain("cafe root show");
    expect(tlsCheck(tls({ network: false, waiting: "enrolling", needsEnrollment: true })).next).toContain("cafe host invite");
  });

  it("names the addresses a leaf does not cover", () => {
    const check = tlsCheck(tls({ leaf: { validTo: new Date(Date.now() + 90 * 86_400_000).toISOString(), missingSans: ["10.0.0.9"] } }));
    expect(check).toMatchObject({ level: "warn" });
    expect(check.detail).toContain("10.0.0.9");
  });

  it("keeps a still-trying refusal a failure and an aged one a warning with its age", () => {
    const now = 1_800_000_000_000;
    const trying = machineChecks(snap({ now, refusals: [{ host: "old", at: now - 30_000, recent: true }] })).find((c) => c.name === "tls-links")!;
    expect(trying.level).toBe("fail");
    const stopped = machineChecks(snap({ now, refusals: [{ host: "old", at: now - 29 * 60_000, recent: false }] })).find((c) => c.name === "tls-links")!;
    expect(stopped.level).toBe("warn");
    expect(stopped.detail).toContain("29m ago");
  });

  it("says how long a waiting copy's owner has been away", () => {
    const now = 1_800_000_000_000;
    const check = machineChecks(snap({ now, waitingCopies: [{ owner: "pc2", since: now - 5 * 3_600_000 }] })).find((c) => c.name === "mirrors")!;
    expect(check.detail).toContain("5 h");
    expect(check.next).toContain("cafe abandon-copy --owned-by pc2");
  });
});

// Round 171 (walkthrough P2-2): the hub names why a machine is offline when it refused that machine's protocol.
describe("machines check names a protocol refusal", () => {
  const machines = (over: Partial<DoctorSnapshot>) => machineChecks(snap(over)).find((c) => c.name === "machines")!;
  const laptop = (protocolVersion: number) => ({ host: "laptop", refused: { version: "0.1.9", protocolVersion } });

  it("says an older machine on an encrypted network follows by itself", () => {
    const c = machines({ offlineMachines: [laptop(PROTOCOL_VERSION - 1)] });
    expect(c.level).toBe("warn");
    expect(c.detail).toContain(`laptop runs cafe 0.1.9 (protocol ${PROTOCOL_VERSION - 1}), this machine protocol ${PROTOCOL_VERSION}`);
    expect(c.next).toBe("laptop installs this release by itself when it reconnects (cafe update follow on laptop does it now)");
  });

  it("asks for an install on a plaintext network, and for upgrading the hub when the machine is newer", () => {
    expect(machines({ tls: tls({ mode: "plaintext", network: false }), offlineMachines: [laptop(PROTOCOL_VERSION - 1)] }).next)
      .toBe("install the same cafe release as this machine on laptop");
    expect(machines({ offlineMachines: [laptop(PROTOCOL_VERSION + 1)] }).next).toBe("laptop runs a newer cafe: upgrade this machine");
  });

  it("keeps the plain offline line for a machine that was not refused", () => {
    const c = machines({ offlineMachines: [{ host: "desk", displayName: "Desk" }] });
    expect(c.detail).toBe("offline: Desk");
    expect(c.next).toMatch(/^start cafe there, or remove .*: cafe host forget <host>$/);
  });
});
