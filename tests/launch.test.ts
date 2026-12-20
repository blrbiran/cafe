import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PROTOCOL_VERSION } from "../packages/protocol/src/version.ts";
import { launchTarget } from "../packages/cli/src/launch.ts";

// Round 171 (#27): one rule for which release a `cafe` entry runs. A child that followed its hub runs
// the hub's release from `current` when it is healthy (lastGood) and speaks a newer protocol.
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function setup(opts: { protocol?: number; lastGood?: string | null; link?: boolean } = {}) {
  const home = mkdtempSync(join(tmpdir(), "cafe-launch-"));
  dirs.push(home);
  const version = "0.3.0+abcdef12";
  const release = join(home, "releases", version);
  mkdirSync(join(release, "bin"), { recursive: true });
  writeFileSync(join(release, "bin", "cafe.js"), "");
  writeFileSync(join(release, "package.json"), JSON.stringify({ version, ...(opts.protocol === undefined ? {} : { cafe: { protocol: opts.protocol } }) }));
  if (opts.link !== false) symlinkSync(release, join(home, "current"), "dir");
  if (opts.lastGood !== null) writeFileSync(join(home, "update.json"), JSON.stringify({ lastGood: opts.lastGood ?? version, log: [] }));
  const own = join(home, "own-install", "bin", "cafe.js");
  mkdirSync(join(home, "own-install", "bin"), { recursive: true });
  writeFileSync(own, "");
  return { env: { CAFE_HOME: home }, own, bin: join(release, "bin", "cafe.js") };
}

describe("launchTarget", () => {
  it("runs the Home's healthy current release when it speaks a newer protocol", () => {
    const s = setup({ protocol: PROTOCOL_VERSION + 1 });
    expect(launchTarget(s.own, s.env)).toBe(s.bin);
  });

  it("runs this install when the Home has no current, or it cannot be read", () => {
    expect(launchTarget(setup({ protocol: PROTOCOL_VERSION + 1, link: false }).own, { CAFE_HOME: "/nonexistent/cafe-home" })).toBeUndefined();
    const s = setup({ protocol: PROTOCOL_VERSION + 1, link: false });
    expect(launchTarget(s.own, s.env)).toBeUndefined();
    const noState = setup({ protocol: PROTOCOL_VERSION + 1, lastGood: null });
    expect(launchTarget(noState.own, noState.env)).toBeUndefined();
  });

  it("never runs a candidate that has not passed its health check", () => {
    const s = setup({ protocol: PROTOCOL_VERSION + 1, lastGood: "0.2.0" });
    expect(launchTarget(s.own, s.env)).toBeUndefined();
  });

  it("runs this install when current speaks the same, an older or no protocol", () => {
    for (const protocol of [PROTOCOL_VERSION, PROTOCOL_VERSION - 1, undefined]) {
      const s = setup({ protocol });
      expect(launchTarget(s.own, s.env), String(protocol)).toBeUndefined();
    }
  });

  it("hands over when the Home is reached through a symlink", () => {
    const s = setup({ protocol: PROTOCOL_VERSION + 1 });
    const alias = mkdtempSync(join(tmpdir(), "cafe-launch-alias-"));
    dirs.push(alias);
    symlinkSync(s.env.CAFE_HOME, join(alias, "home"), "dir");
    expect(launchTarget(s.own, { CAFE_HOME: join(alias, "home") })).toBeDefined();
  });

  it("does not hand over to itself", () => {
    const s = setup({ protocol: PROTOCOL_VERSION + 1 });
    expect(launchTarget(s.bin, s.env)).toBeUndefined();
  });
});
