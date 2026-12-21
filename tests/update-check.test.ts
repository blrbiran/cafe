import { describe, expect, it } from "vitest";
import { compareVersions, preferRelease, releaseVersion } from "../packages/protocol/src/version.ts";
import { describeUpdateCheck } from "../packages/cli/src/update.ts";

// Round 171 (walkthrough P1-1): `cafe update check` compared strings and offered 0.1.5 to a 0.2.0 machine.
describe("compareVersions", () => {
  it("orders by major, minor and patch as numbers", () => {
    expect(compareVersions("0.2.0", "0.1.5")).toBeGreaterThan(0);
    expect(compareVersions("0.10.0", "0.9.9")).toBeGreaterThan(0);
    expect(compareVersions("1.0.0", "1.0.0")).toBe(0);
    expect(compareVersions("0.1.5", "0.2.0")).toBeLessThan(0);
  });
  it("puts a prerelease before its release and ignores build metadata", () => {
    expect(compareVersions("0.3.0-rc.1", "0.3.0")).toBeLessThan(0);
    expect(compareVersions("0.3.0-rc.10", "0.3.0-rc.9")).toBeGreaterThan(0);
    expect(compareVersions("0.3.0-rc.1", "0.3.0-rc.1.1")).toBeLessThan(0);
    expect(compareVersions("0.2.0+3f9a1c2e", "0.2.0")).toBe(0);
    expect(releaseVersion("0.2.0+3f9a1c2e")).toBe("0.2.0");
  });
});

describe("describeUpdateCheck", () => {
  it("on a child, compares with the hub's release, not npm (walkthrough P3-9)", () => {
    const same = describeUpdateCheck({ running: "0.2.1", hub: "0.2.1", latest: "0.2.0" }, { usesHub: true });
    expect(same).toContain("hub:     0.2.1");
    expect(same).toContain("runs its hub's release");
    expect(same).not.toContain("newer than the latest on npm");
    expect(describeUpdateCheck({ running: "0.2.0", hub: "0.2.1", latest: "0.2.1" }, { usesHub: true })).toContain("will follow the hub to 0.2.1 by itself");
    expect(describeUpdateCheck({ running: "0.2.1", hub: "0.2.1", latest: "0.3.0" }, { usesHub: true })).toContain("0.3.0 is on npm: upgrade the hub");
  });

  it("never offers an older release", () => {
    const text = describeUpdateCheck({ running: "0.2.0", latest: "0.1.5" }, { usesHub: false });
    expect(text).toContain("newer than the latest on npm (0.1.5)");
    expect(text).not.toContain("0.1.5 is available");
    expect(text).not.toContain("update apply");
  });
  it("names the install command for a newer release", () => {
    expect(describeUpdateCheck({ running: "0.2.0", latest: "0.3.0" }, { usesHub: false }))
      .toContain("npm install -g @blrbiran/cafe@0.3.0");
  });
  it("names git pull for a Git checkout", () => {
    const text = describeUpdateCheck({ running: "0.2.0", latest: "0.3.0" }, { usesHub: false, checkout: true });
    expect(text).toContain("git pull && npm ci");
    expect(text).not.toContain("npm install -g");
  });
  it("sends a machine that uses a hub to the hub", () => {
    const text = describeUpdateCheck({ running: "0.2.0", latest: "0.3.0" }, { usesHub: true });
    expect(text).toContain("upgrade the hub");
    expect(text).not.toContain("npm install");
  });
  it("is up to date on the same version, with or without build metadata", () => {
    expect(describeUpdateCheck({ running: "0.2.0+3f9a1c2e", latest: "0.2.0" }, { usesHub: false })).toContain("up to date");
  });
  it("says when npm or the daemon cannot be asked", () => {
    expect(describeUpdateCheck({ running: "0.2.0" }, { usesHub: false })).toContain("npm unreachable");
    expect(describeUpdateCheck({ latest: "0.2.0" }, { usesHub: false })).toContain("not running");
  });
});

// Round 172 (#27 A2): one rule for "should this release run instead": the launcher and the follow trigger.
describe("preferRelease", () => {
  const r = (version: string, protocol = 10) => ({ version, protocol });
  it("prefers a newer version or a newer protocol, never an older or the same one", () => {
    expect(preferRelease(r("0.2.1"), r("0.2.0"))).toBe(true);
    expect(preferRelease(r("0.3.0", 11), r("0.2.0", 10))).toBe(true);
    expect(preferRelease(r("0.2.0"), r("0.2.0"))).toBe(false);
    expect(preferRelease(r("0.1.5"), r("0.2.0"))).toBe(false);
    expect(preferRelease(r("0.3.0", 9), r("0.2.0", 10))).toBe(false);
  });
  it("prefers another build of the same version only where the hub decides (builds)", () => {
    expect(preferRelease(r("0.2.0+ab12cd34"), r("0.2.0"), { builds: true })).toBe(true);
    expect(preferRelease(r("0.2.0"), r("0.2.0+ab12cd34"), { builds: true })).toBe(true);
    expect(preferRelease(r("0.2.0+ab12cd34"), r("0.2.0+ef56ab78"), { builds: true })).toBe(true);
    // A hub or a developer checkout that once applied a build is never captured by it.
    expect(preferRelease(r("0.2.0+ab12cd34"), r("0.2.0"))).toBe(false);
  });
  it("cannot loop: once the candidate runs, it does not prefer what it replaced, nor itself", () => {
    const cases: [string, string][] = [["0.2.1", "0.2.0"], ["0.2.0+ab12cd34", "0.2.0"]];
    for (const [hub, install] of cases) {
      expect(preferRelease(r(hub), r(install), { builds: true })).toBe(true);
      expect(preferRelease(r(hub), r(hub), { builds: true })).toBe(false);
    }
    // A child whose install is newer than its hub runs the install and does not follow the hub.
    expect(preferRelease(r("0.2.0"), r("0.2.1"))).toBe(false);
  });
});
