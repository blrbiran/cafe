import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { compareVersions, preferRelease, PROTOCOL_VERSION, releaseVersion } from "../packages/protocol/src/version.ts";
import { describeUpdateCheck } from "../packages/cli/src/update.ts";
import type { buildProgram } from "../packages/cli/src/program.ts";
import { homeId } from "../packages/daemon/src/config.ts";
import { writeUpdateState } from "../packages/daemon/src/release/state.ts";

vi.mock("node:child_process", async (actual) => ({
  ...await actual<typeof import("node:child_process")>(),
  execFileSync(file: string, args: string[]) {
    if (file !== "npm" || args[0] !== "view") throw new Error(`unexpected subprocess: ${file} ${args.join(" ")}`);
    return "0.3.0\n";
  },
}));

// Run the real CLI actions and formatters, with only their HTTP and npm inputs supplied by the test.
const testPort = 14999;
const testHost = `http://127.0.0.1:${testPort}`;
const health = {
  ok: true, host: "test-box", version: "0.2.0", protocolVersion: PROTOCOL_VERSION,
  rootExpected: true, isRoot: false, router: "rules", pid: 42, draining: false,
  schema: { version: 14, migrated: true, from: 13 }, tls: { mode: "tls", network: true, port: 4095 },
};
function apiReplies(overrides: Partial<typeof health> & { update?: unknown } = {}, pending: unknown[] = []) {
  vi.stubGlobal("fetch", async (input: string) => {
    const url = new URL(input);
    if (url.origin !== testHost) throw new Error(`unexpected origin: ${url.origin}`);
    switch (url.pathname) {
      case "/api/health": return Response.json({ ...health, homeId: homeId(home), ...overrides });
      case "/api/snapshot": return Response.json({ host: health.host, daemons: [], agents: [], threads: [] });
      case "/api/config": return Response.json({ pending });
      case "/api/doctor": return Response.json({ checks: pending.length ? [{ name: "config", level: "warn", detail: "pending config: port", next: "cafe daemon restart" }] : [] });
      case "/api/agents": case "/api/baristas": case "/api/team-rosters": return Response.json([]);
      case "/api/settings": return Response.json({});
      default: throw new Error(`unexpected path: ${url.pathname}`);
    }
  });
}

let home: string;
let output: string[];
let makeProgram: typeof buildProgram;
beforeEach(async () => {
  // Each CLI invocation normally starts in a fresh process with no cached protocol check.
  vi.resetModules();
  ({ buildProgram: makeProgram } = await import("../packages/cli/src/program.ts"));
  const { initEntry } = await import("../packages/cli/src/context.ts");
  home = mkdtempSync(join(tmpdir(), "cafe-cli-status-"));
  writeFileSync(join(home, "config.yml"), `port: ${testPort}\n`);
  vi.stubEnv("CAFE_HOME", home);
  vi.stubEnv("CAFE_DAEMON", testHost);
  vi.stubEnv("HOME", home);
  vi.stubEnv("PATH", "");
  output = [];
  vi.spyOn(console, "log").mockImplementation((line: string) => { output.push(line); });
  const here = join(import.meta.dirname, "../packages/cli/src");
  initEntry({ main: join(here, "main.ts"), here });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  rmSync(home, { recursive: true, force: true });
});
async function cli(...args: string[]): Promise<string> {
  await makeProgram().parseAsync(args, { from: "user" });
  return output.splice(0).join("\n");
}

describe("update commands read back daemon and disk facts (#475)", () => {
  it("keeps npm as a reference when the child's hub release is unknown", async () => {
    const lastError = { at: 42, error: "this hub's files changed since its daemon started" };
    apiReplies({ update: { lastError } });
    const text = await cli("update", "check");
    expect(text).toContain("hub:     (unknown)");
    expect(text).toContain(lastError.error);
    expect(text).toContain("npm:     0.3.0");
    expect(text).not.toMatch(/up to date|newer than the latest on npm|npm install -g/);
    expect(JSON.parse(await cli("update", "check", "--json"))).toMatchObject({ source: "hub", upToDate: null, update: { lastError } });
  });

  it("uses the configured hub when the daemon is not running", async () => {
    writeFileSync(join(home, "config.yml"), "root: 127.0.0.1:4321\n");
    vi.stubGlobal("fetch", async () => new Response(null, { status: 503 }));
    const text = await cli("update", "check");
    expect(text).toContain("hub:     (unknown)");
    expect(text).toContain("cafe daemon start");
    expect(JSON.parse(await cli("update", "check", "--json"))).toMatchObject({ source: "hub", upToDate: null });
  });

  it("labels a cached hub release as last known after a failed check", async () => {
    apiReplies({ update: { hub: { version: "0.2.0", protocolVersion: PROTOCOL_VERSION }, lastError: { at: 42, error: "hub not reachable" } } });
    const text = await cli("update", "check");
    expect(text).toContain("hub:     0.2.0 (last known)");
    expect(text).toContain("hub not reachable");
    expect(text).not.toContain("runs its hub's release");
    expect(JSON.parse(await cli("update", "check", "--json"))).toMatchObject({ hub: "0.2.0", upToDate: null });
  });

  it("compares different builds at the same version against the hub, not npm", async () => {
    apiReplies({ version: "0.2.0+1234abcd", update: { hub: { version: "0.2.0+5678abcd", protocolVersion: PROTOCOL_VERSION } } });
    const text = await cli("update", "check");
    expect(text).toContain("will follow the hub to 0.2.0+5678abcd by itself");
    expect(text).not.toContain("runs its hub's release");
    expect(JSON.parse(await cli("update", "check", "--json"))).toMatchObject({ hub: "0.2.0+5678abcd", upToDate: false });
  });

  it("does not offer a downgrade to an older hub protocol, even with a newer version string", async () => {
    apiReplies({ update: { hub: { version: "0.2.1", protocolVersion: PROTOCOL_VERSION - 1 } } });
    const text = await cli("update", "check");
    expect(text).toContain(`protocol ${PROTOCOL_VERSION - 1}`);
    expect(text).toContain("upgrade the hub");
    expect(text).not.toMatch(/will follow|cafe update follow/);
  });

  it("follows a newer hub protocol even when the version string looks older", async () => {
    apiReplies({ update: { hub: { version: "0.1.5", protocolVersion: PROTOCOL_VERSION + 1 } } });
    const text = await cli("update", "check");
    expect(text).toContain(`will follow the hub to 0.1.5 (protocol ${PROTOCOL_VERSION + 1}) by itself`);
    expect(text).not.toContain("once no agent here is working");
  });

  it("does not promise to automatically reinstall a build held after rollback", async () => {
    const hub = { version: "0.2.0+6375f11d", protocolVersion: PROTOCOL_VERSION };
    const hold = { version: hub.version, reason: "rolled_back", at: 42 };
    apiReplies({ update: { hub, hold } });
    const text = await cli("update", "check");
    expect(text).toContain("was rolled back here");
    expect(text).toContain("cafe update follow");
    expect(text).not.toContain("will follow the hub");
    expect(JSON.parse(await cli("update", "check", "--json"))).toMatchObject({ hub: hub.version, hubRelation: "held", upToDate: false, update: { hold } });
  });

  it("reports a failed hold on the last-known hub build instead of calling it a connection problem", async () => {
    const hub = { version: "0.2.1", protocolVersion: PROTOCOL_VERSION };
    const lastError = { at: 42, error: "the release did not pass its start check" };
    const hold = { ...lastError, version: hub.version, reason: "failed" };
    apiReplies({ update: { hub, lastError, hold } });
    const text = await cli("update", "check");
    expect(text).toContain("hub:     0.2.1 (last known)");
    expect(text).toContain("the update to cafe 0.2.1 failed");
    expect(text).toContain("next: cafe update follow retries it");
    expect(text).not.toMatch(/check the hub connection|will follow the hub/);
    expect(JSON.parse(await cli("update", "check", "--json"))).toMatchObject({ hubRelation: "held", upToDate: null, update: { lastError, hold } });
  });

  it("describes a handover already in progress rather than suggesting another follow", async () => {
    const hub = { version: "0.2.1", protocolVersion: PROTOCOL_VERSION };
    const updating = { state: "committing", to: hub.version };
    apiReplies({ update: { hub, updating } });
    const text = await cli("update", "check");
    expect(text).toContain("updating to cafe 0.2.1 now");
    expect(text).not.toContain("cafe update follow does it now");
    expect(JSON.parse(await cli("update", "check", "--json"))).toMatchObject({ hub: hub.version, hubRelation: "updating", update: { updating } });
  });

  it("shows the installed cafe and the recorded rollback without saying it never updated", async () => {
    apiReplies();
    expect(await cli("update", "status")).toContain("no update has run on this machine");
    writeUpdateState(home, { updatedAt: 42, log: [{ at: 42, action: "rollback", from: "0.2.0+6375f11d", to: "0.2.0", ok: true }] });
    const text = await cli("update", "status");
    expect(text).toMatch(/^current: +the installed cafe$/m);
    expect(text).toContain("last:     rollback 0.2.0+6375f11d → 0.2.0 ok");
    expect(text).not.toContain("no update has run on this machine");
  });

  it("does not claim a fresh install when preflight recorded only a hold", async () => {
    apiReplies({ update: { lastError: { at: 42, error: "did not pass preflight" } } });
    writeUpdateState(home, { updatedAt: 42, hold: { version: "0.2.1", reason: "failed", at: 42, error: "did not pass preflight" }, log: [] });
    const text = await cli("update", "status");
    expect(text).toMatch(/^current: +the installed cafe$/m);
    expect(text).toContain("the update to cafe 0.2.1 failed");
    expect(text).not.toContain("no update has run on this machine");
  });
});

describe("drain status (#479)", () => {
  it("reports a manual drain and the same recovery step in status, daemon status and doctor", async () => {
    apiReplies({ draining: true });
    for (const args of [["status"], ["daemon", "status"], ["doctor"]]) {
      const text = await cli(...args);
      expect(text).toContain("draining");
      expect(text).toMatch(/next:\s+cafe daemon restart/);
    }
    expect(await cli("update", "status")).toContain("[draining]");
    const doctor = JSON.parse(await cli("doctor", "--json"));
    expect(doctor.ok).toBe(true);
    expect(doctor.checks).toContainEqual(expect.objectContaining({ name: "daemon", level: "warn", next: "cafe daemon restart" }));
  });

  it("asks the person to wait for a handover drain instead of restarting", async () => {
    // A pending config change must not override the drain's next step.
    apiReplies({ draining: true, update: { updating: { state: "committing", to: "0.2.1" } } }, [{ key: "port", mode: "restart" }]);
    for (const args of [["status"], ["daemon", "status"], ["doctor"]]) {
      const text = await cli(...args);
      expect(text).toContain("draining");
      expect(text).toContain("wait for the update");
      expect(text).not.toContain("cafe daemon restart");
    }
  });

  it("keeps handover advice when the older daemon cannot serve a snapshot to this CLI", async () => {
    const update = { updating: { state: "committing", to: "0.2.1" } };
    apiReplies({ draining: true, update, protocolVersion: PROTOCOL_VERSION - 1 });
    const text = await cli("status");
    expect(text).toContain("draining for the update");
    expect(text).toContain("wait for the update");
    expect(text).not.toContain("cafe daemon restart");
    expect(JSON.parse(await cli("status", "--json"))).toMatchObject({ running: true, health: { draining: true, update } });
  });

  it("retains the usual protocol mismatch guidance when there is no active handover", async () => {
    apiReplies({ protocolVersion: PROTOCOL_VERSION - 1 });
    await expect(cli("status", "--json")).rejects.toMatchObject({
      code: "protocol_mismatch", message: expect.stringContaining("cafe daemon restart"),
    });
  });

  it("keeps health fields in daemon status JSON without dropping the snapshot", async () => {
    const update = { updating: { state: "committing", to: "0.2.1" } };
    apiReplies({ draining: true, update });
    const result = JSON.parse(await cli("daemon", "status", "--json"));
    expect(result).toMatchObject({ running: true, host: "test-box", threads: 0, version: "0.2.0", protocolVersion: PROTOCOL_VERSION, schema: { version: 14, migrated: true, from: 13 }, draining: true, tls: { mode: "tls" }, update });
    expect(JSON.parse(await cli("status", "--json")).health.draining).toBe(true);
  });

  it("does not give drain advice after the daemon is accepting Orders again", async () => {
    apiReplies();
    for (const args of [["status"], ["daemon", "status"], ["doctor"], ["update", "status"]]) {
      expect(await cli(...args)).not.toContain("draining");
    }
    expect(JSON.parse(await cli("daemon", "status", "--json")).draining).toBe(false);
  });
});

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

describe("cafe update check release advice", () => {
  it("considers a child on its hub's exact release current, even when npm is newer", async () => {
    apiReplies({ update: { hub: { version: "0.2.0", protocolVersion: PROTOCOL_VERSION } } });
    const text = await cli("update", "check");
    expect(text).toContain("hub:     0.2.0");
    expect(text).toContain("runs its hub's release");
    expect(text).toContain("0.3.0 is on npm: upgrade the hub");
    expect(JSON.parse(await cli("update", "check", "--json"))).toMatchObject({ hub: "0.2.0", upToDate: true });
  });

  it("on the hub, never offers an older release", async () => {
    apiReplies({ isRoot: true, rootExpected: false, version: "0.3.1" });
    const text = await cli("update", "check");
    expect(text).toContain("newer than the latest on npm (0.3.0)");
    expect(text).not.toContain("npm install -g");
    expect(text).not.toContain("update apply");
  });
  it("names the install command for a newer release", () => {
    expect(describeUpdateCheck({ source: "npm", running: "0.2.0", latest: "0.3.0", upToDate: false }))
      .toContain("npm install -g @blrbiran/cafe@0.3.0");
  });
  it("names git pull for a Git checkout", () => {
    const text = describeUpdateCheck({ source: "npm", running: "0.2.0", latest: "0.3.0", upToDate: false }, { checkout: true });
    expect(text).toContain("git pull && npm ci");
    expect(text).not.toContain("npm install -g");
  });
  it("on the hub, is up to date on the same version, with or without build metadata", async () => {
    apiReplies({ isRoot: true, rootExpected: false, version: "0.3.0+3f9a1c2e" });
    expect(await cli("update", "check")).toContain("up to date");
    expect(JSON.parse(await cli("update", "check", "--json"))).toMatchObject({ source: "npm", upToDate: true });
  });
  it("says when npm or the daemon cannot be asked", () => {
    expect(describeUpdateCheck({ source: "npm", running: "0.2.0", upToDate: false })).toContain("npm unreachable");
    expect(describeUpdateCheck({ source: "npm", latest: "0.2.0", upToDate: false })).toContain("not running");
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
