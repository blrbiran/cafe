import { describe, expect, it } from "vitest";
import { compareVersions, releaseVersion } from "../packages/protocol/src/version.ts";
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
