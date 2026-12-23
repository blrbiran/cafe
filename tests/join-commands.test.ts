import { describe, expect, it } from "vitest";
import { inviteText } from "../packages/cli/src/join-text.ts";
import { joinCommandsFor } from "../packages/daemon/src/net/addresses.ts";

// #247: the Root mints ONE one-use invite. Giving it to every address looked like four commands to
// try; the wrong pick can consume the redemption and strand the rest. Deterministic, independent of
// how many network interfaces the test machine has.
describe("join command assembly (#247)", () => {
  const addresses = ["192.168.1.5:4778", "10.0.0.9:4778", "100.64.0.2:4778"];

  it("gives the one-use invite to the first address only", () => {
    const cmds = joinCommandsFor({ addresses, token: "t", inviteCode: "a".repeat(64), caFingerprint: "sha256:F" });
    expect(cmds).toHaveLength(3);
    expect(cmds[0]).toContain(`--invite ${"a".repeat(64)}`);
    for (const cmd of cmds.slice(1)) expect(cmd).not.toContain("--invite");
    // Every command still carries the real token and the CA pin.
    for (const cmd of cmds) {
      expect(cmd).toContain("--token t");
      expect(cmd).toContain("--ca-fingerprint sha256:F");
    }
  });

  it("uses a visible placeholder for every address when no invite was minted", () => {
    const cmds = joinCommandsFor({ addresses: addresses.slice(0, 2), token: "t" });
    for (const cmd of cmds) expect(cmd).toContain("--invite <code from cafe host invite>");
  });

  it("a single address still gets its invite", () => {
    expect(joinCommandsFor({ addresses: addresses.slice(0, 1), token: "t", inviteCode: "b".repeat(64) })[0]).toContain(`--invite ${"b".repeat(64)}`);
  });
});

// #247: `cafe host invite` prints one runnable command; other addresses are named, not repeated.
describe("cafe host invite text (#247)", () => {
  it("prints one command and names the other addresses", () => {
    const text = inviteText({ name: "laptop", expiresAt: Date.now() + 1_800_000, command: "cafe connect 10.0.0.2:4778 --token t --invite abc --ca-fingerprint sha256:AA", otherAddresses: ["100.64.0.2:4778"] });
    expect(text.match(/cafe connect/g)).toHaveLength(1);
    expect(text).toContain("change it in the command to one of: 100.64.0.2:4778");
    expect(text).not.toMatch(/<[^>]+>/);
    // The invitation says it before the person runs the command: joining makes earlier conversations visible.
    expect(text).toContain("earlier conversations will also show on this hub");
    expect(text.split("\n")[0]).toMatch(/^Invitation for a machine to be called laptop \(one use; expires in 30 minutes, at .+\)$/);
  });
});
