import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PROTOCOL_VERSION } from "../packages/protocol/src/version.ts";
import { launchTarget } from "../packages/cli/src/launch.ts";

// Round 171/172 (#27): the launcher is the one place that decides which release runs on a Home.
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

type Opts = { version?: string; protocol?: number; lastGood?: string | null; link?: boolean; install?: string; followed?: string; handover?: boolean; pinned?: { to: string; install?: string } };

function release(home: string, version: string, protocol: number | undefined, handover = true): string {
  const dir = join(home, "releases", version);
  mkdirSync(join(dir, "bin"), { recursive: true });
  writeFileSync(join(dir, "bin", "cafe.js"), "");
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "@blrbiran/cafe", version, cafe: { ...(protocol === undefined ? {} : { protocol }), ...(handover ? { handover: 1 } : {}) } }));
  return dir;
}

function setup(opts: Opts = {}) {
  const home = mkdtempSync(join(tmpdir(), "cafe-launch-"));
  dirs.push(home);
  const version = opts.version ?? "0.3.0+abcdef12";
  const dir = release(home, version, "protocol" in opts ? opts.protocol : PROTOCOL_VERSION + 1, opts.handover ?? true);
  if (opts.link !== false) symlinkSync(dir, join(home, "current"), "dir");
  const state = { ...(opts.lastGood === null ? {} : { lastGood: opts.lastGood ?? version }), ...(opts.followed ? { followed: opts.followed } : {}), ...(opts.pinned ? { pinned: opts.pinned } : {}), log: [] };
  writeFileSync(join(home, "update.json"), JSON.stringify(state));
  const install = join(home, "own-install");
  mkdirSync(join(install, "bin"), { recursive: true });
  writeFileSync(join(install, "bin", "cafe.js"), "");
  writeFileSync(join(install, "package.json"), JSON.stringify({ name: "@blrbiran/cafe", version: opts.install ?? "0.2.0" }));
  return { home, env: { CAFE_HOME: home }, own: join(install, "bin", "cafe.js"), bin: join(dir, "bin", "cafe.js") };
}

describe("launchTarget", () => {
  it("runs the Home's healthy current release when it is newer than this install", () => {
    const s = setup();
    expect(launchTarget(s.own, s.env)).toBe(s.bin);
    // A newer version on the same protocol (a same-protocol follow) also wins (A2).
    const same = setup({ protocol: PROTOCOL_VERSION, version: "0.2.1", install: "0.2.0" });
    expect(launchTarget(same.own, same.env)).toBe(same.bin);
  });

  it("runs this install when the Home has no current, or it cannot be read", () => {
    expect(launchTarget(setup({ link: false }).own, { CAFE_HOME: "/nonexistent/cafe-home" })).toBeUndefined();
    const s = setup({ link: false });
    expect(launchTarget(s.own, s.env)).toBeUndefined();
    const noState = setup({ lastGood: null });
    expect(launchTarget(noState.own, noState.env)).toBeUndefined();
  });

  it("never runs a candidate that has not passed its health check", () => {
    const s = setup({ lastGood: "0.2.0" });
    expect(launchTarget(s.own, s.env)).toBeUndefined();
  });

  it("runs this install when current is older, the same, or speaks an older or no protocol", () => {
    for (const o of [{ protocol: PROTOCOL_VERSION - 1 }, { protocol: undefined }, { protocol: PROTOCOL_VERSION, version: "0.1.5" }, { protocol: PROTOCOL_VERSION, version: "0.2.0" }]) {
      const s = setup(o);
      expect(launchTarget(s.own, s.env), JSON.stringify(o)).toBeUndefined();
    }
  });

  it("keeps a chosen rollback over a newer install until the install changes (code review M5)", () => {
    const pinned = setup({ protocol: PROTOCOL_VERSION, version: "0.2.1", install: "0.2.3", pinned: { to: "0.2.1", install: "0.2.3" } });
    expect(launchTarget(pinned.own, pinned.env)).toBe(pinned.bin);
    // A person installed another cafe since: the ordinary rules apply again.
    const reinstalled = setup({ protocol: PROTOCOL_VERSION, version: "0.2.1", install: "0.2.4", pinned: { to: "0.2.1", install: "0.2.3" } });
    expect(launchTarget(reinstalled.own, reinstalled.env)).toBeUndefined();
    // An unknown install at the rollback never pins.
    const unknown = setup({ protocol: PROTOCOL_VERSION, version: "0.2.1", install: "0.2.3", pinned: { to: "0.2.1" } });
    expect(launchTarget(unknown.own, unknown.env)).toBeUndefined();
  });

  it("lets another build of the same version win only when this Home followed it", () => {
    const stale = setup({ protocol: PROTOCOL_VERSION, version: "0.2.0+abcdef12", install: "0.2.0" });
    expect(launchTarget(stale.own, stale.env), "a hub or checkout is never captured by a build").toBeUndefined();
    const followed = setup({ protocol: PROTOCOL_VERSION, version: "0.2.0+abcdef12", install: "0.2.0", followed: "0.2.0+abcdef12" });
    expect(launchTarget(followed.own, followed.env)).toBe(followed.bin);
  });

  it("runs a handover's trial release in that process only, even when it is older than current", () => {
    const s = setup();
    const trial = release(s.home, "0.1.9", PROTOCOL_VERSION);
    writeFileSync(join(s.home, "update.json"), JSON.stringify({ lastGood: "0.3.0+abcdef12", trial: { pid: 4242, to: "0.1.9" }, log: [] }));
    expect(launchTarget(s.own, s.env, 4242)).toBe(join(trial, "bin", "cafe.js"));
    // The trial's own launcher does not send it on to the newer current (review C1).
    expect(launchTarget(join(trial, "bin", "cafe.js"), s.env, 4242)).toBeUndefined();
    expect(launchTarget(s.own, s.env, 4243), "another process").toBe(s.bin);
    // The fallback of a failed trial in that same process never goes back into it (code review I2).
    expect(launchTarget(s.own, { ...s.env, CAFE_TRIAL_DONE: "4242" }, 4242)).toBe(s.bin);
  });

  it("ignores a trial whose release does not declare the handover", () => {
    const s = setup();
    release(s.home, "0.1.8", PROTOCOL_VERSION, false);
    writeFileSync(join(s.home, "update.json"), JSON.stringify({ lastGood: "0.3.0+abcdef12", trial: { pid: 4242, to: "0.1.8" }, log: [] }));
    expect(launchTarget(s.own, s.env, 4242)).toBe(s.bin);
  });

  it("hands over when the Home is reached through a symlink", () => {
    const s = setup();
    const alias = mkdtempSync(join(tmpdir(), "cafe-launch-alias-"));
    dirs.push(alias);
    symlinkSync(s.env.CAFE_HOME, join(alias, "home"), "dir");
    expect(launchTarget(s.own, { CAFE_HOME: join(alias, "home") })).toBeDefined();
  });

  it("does not hand over to itself", () => {
    const s = setup();
    expect(launchTarget(s.bin, s.env)).toBeUndefined();
  });
});
