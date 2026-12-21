import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PROTOCOL_VERSION } from "../packages/protocol/src/version.ts";
import { FollowController, type FollowHost } from "../packages/daemon/src/release/follow.ts";
import { HubError, type HubRelease } from "../packages/daemon/src/release/hub-client.ts";
import { readUpdateState, writeUpdateState } from "../packages/daemon/src/release/state.ts";
import { updateCheck, updateLines } from "../packages/cli/src/update-line.ts";
import type { Handover } from "../packages/daemon/src/release/handover.ts";

// Round 172 (#27 A2, spec §3.5): a child follows its hub's release by itself.
const dirs: string[] = [];
const controllers: FollowController[] = [];
afterEach(() => {
  for (const c of controllers.splice(0)) c.stop();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function setup(hub: Partial<HubRelease> | (() => Promise<HubRelease>), o: Partial<FollowHost> = {}) {
  const home = mkdtempSync(join(tmpdir(), "cafe-follow-"));
  dirs.push(home);
  const started: { reason: string; waitQuiet: boolean }[] = [];
  const handover = {
    status: { state: "idle" },
    start: async (prepare: () => Promise<unknown>, opts: { reason: string; waitQuiet: boolean }) => {
      started.push({ reason: opts.reason, waitQuiet: opts.waitQuiet });
      return { to: release().version };
    },
  } as unknown as Handover;
  const release = (): HubRelease => ({ version: "0.2.1", protocolVersion: PROTOCOL_VERSION, bytes: 1, sha256: "0".repeat(64), ...(typeof hub === "function" ? {} : hub) });
  let reads = 0;
  const c = new FollowController({
    home, version: "0.2.0", protocol: PROTOCOL_VERSION, handover,
    blocked: () => undefined,
    hub: async () => ({ address: "hub:4778", rootHostId: "h", tls: { ca: "", cert: "", key: "" } }),
    log: () => {},
    read: async () => { reads++; return typeof hub === "function" ? hub() : release(); },
    fetch: async (_h, _r, file) => { writeFileSync(file, "x"); },
    ...o,
  });
  controllers.push(c);
  return { c, home, started, reads: () => reads };
}

describe("FollowController", () => {
  it("follows a newer hub release: now across a protocol change, when idle on the same protocol", async () => {
    const same = setup({});
    expect(await same.c.check("handshake")).toMatchObject({ kind: "started", to: "0.2.1" });
    expect(same.started).toEqual([{ reason: "follow", waitQuiet: true }]);
    const proto = setup({ version: "0.3.0", protocolVersion: PROTOCOL_VERSION + 1 });
    expect(await proto.c.check("refused")).toMatchObject({ kind: "started" });
    expect(proto.started).toEqual([{ reason: "follow", waitQuiet: false }]);
  });

  it("does nothing for the release it runs or an older hub, and says why", async () => {
    expect(await setup({ version: "0.2.0" }).c.check("handshake")).toMatchObject({ kind: "current" });
    expect(await setup({ version: "0.1.9" }).c.check("handshake")).toMatchObject({ kind: "newer_here" });
    expect(await setup({ protocolVersion: PROTOCOL_VERSION - 1, version: "0.3.0" }).c.check("handshake")).toMatchObject({ kind: "newer_here" });
  });

  it("skips a held release by itself; a person's follow tries it again", async () => {
    const s = setup({});
    writeUpdateState(s.home, { updatedAt: 0, log: [], hold: { version: "0.2.1", reason: "rolled_back", at: 1 } });
    expect(await s.c.check("handshake")).toMatchObject({ kind: "held" });
    expect(await s.c.check("manual")).toMatchObject({ kind: "started" });
  });

  it("backs off after a transient failure, not reset by a new handshake, and retries by itself", async () => {
    let fail = true;
    const s = setup(async () => {
      if (fail) throw new HubError("hub_unreachable", "could not reach the hub", true);
      return { version: "0.2.1", protocolVersion: PROTOCOL_VERSION, bytes: 1, sha256: "0".repeat(64) };
    });
    expect(await s.c.check("handshake")).toMatchObject({ kind: "failed", transient: true });
    expect(await s.c.check("handshake")).toMatchObject({ kind: "busy" });
    expect(s.reads()).toBe(1);
    expect(readUpdateState(s.home).hold).toBeUndefined();
    fail = false;
    expect(await s.c.check("manual")).toMatchObject({ kind: "started" });
  });

  it("holds a hub release that cannot be installed here", async () => {
    const s = setup({}, {});
    const c = new FollowController({
      home: s.home, version: "0.2.0", protocol: PROTOCOL_VERSION, log: () => {}, blocked: () => undefined,
      hub: async () => ({ address: "hub:4778", rootHostId: "h", tls: { ca: "", cert: "", key: "" } }),
      read: async () => ({ version: "0.2.1", protocolVersion: PROTOCOL_VERSION, bytes: 1, sha256: "0".repeat(64) }),
      fetch: async (_h, _r, file) => { writeFileSync(file, "x"); },
      handover: { status: { state: "idle" }, start: async () => { throw new Error("preflight_failed: this database is at schema 15"); } } as unknown as Handover,
    });
    controllers.push(c);
    expect(await c.check("handshake")).toMatchObject({ kind: "failed", transient: false });
    expect(readUpdateState(s.home).hold).toMatchObject({ version: "0.2.1", reason: "failed", error: expect.stringContaining("schema 15") });
  });

  it("never starts another update while a handover or an unpromoted trial is recorded", async () => {
    const s = setup({});
    writeUpdateState(s.home, { updatedAt: 0, log: [], trial: { to: "0.2.0", from: "0.2.1", fromBin: "", fromSchema: 14, pid: process.pid, reason: "rollback", phase: "running", at: 1, options: [] } });
    expect(await s.c.check("handshake")).toEqual({ kind: "busy" });
    expect(s.reads()).toBe(0);
  });

  it("checks a refusing hub at most once a minute; a blocked machine never asks it", async () => {
    const s = setup({ version: "0.2.0" });
    await s.c.check("refused");
    await s.c.check("refused");
    expect(s.reads()).toBe(1);
    const b = setup({}, { blocked: () => "this network is not encrypted" });
    expect(await b.c.check("handshake")).toEqual({ kind: "blocked", reason: "this network is not encrypted" });
    expect(b.reads()).toBe(0);
  });
});

describe("FollowController failures", () => {
  it("never holds a release for a failure before this check read the hub's release", async () => {
    const s = setup({}, { hub: async () => { throw new Error("getaddrinfo ENOTFOUND hub"); } });
    writeUpdateState(s.home, { updatedAt: 0, log: [] });
    expect(await s.c.check("handshake")).toMatchObject({ kind: "failed", transient: true });
    expect(readUpdateState(s.home).hold).toBeUndefined();
  });

  it("does not fetch again while a handover waits for a quiet moment", async () => {
    const s = setup({});
    (s.c as unknown as { host: { handover: { status: unknown } } }).host.handover.status = { state: "waiting", to: "0.2.1", why: "busy", since: 1 };
    expect(await s.c.check("handshake")).toEqual({ kind: "busy" });
    expect(s.reads()).toBe(0);
  });
});

describe("update status lines", () => {
  it("says what the update is doing in plain words, and nothing when there is nothing", () => {
    expect(updateLines(undefined)).toEqual([]);
    expect(updateLines({ updating: { to: "0.2.1", state: "waiting", why: "busy" } })[0]).toContain("once no agent here is working");
    expect(updateLines({ hold: { version: "0.2.1", reason: "failed", at: 1, error: "boom" } })[0]).toContain("cafe update follow");
    expect(updateCheck({ hold: { version: "0.2.1", reason: "failed", at: 1, error: "boom" } })).toMatchObject({ name: "update", level: "warn" });
    expect(updateCheck({ hold: { version: "0.2.1", reason: "rolled_back", at: 1 } })).toBeUndefined();
    expect(updateCheck({ hold: { version: "0.2.1", reason: "kept", at: 1, error: "kept" } })?.next).toContain("rollback --restore");
    expect(updateCheck({ staleSession: { at: 1, version: "0.2.0" } })?.next).toContain("restart");
  });
});
