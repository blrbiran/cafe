import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PROTOCOL_VERSION } from "@cafe/protocol/version";
import { runDoctor } from "../packages/cli/src/doctor.ts";
import { homeId } from "../packages/daemon/src/config.ts";
import { startDaemon, tempDir, useCleanup } from "./helpers.ts";

const cleanup = useCleanup();
afterEach(() => vi.unstubAllEnvs());

async function rootCheck(opts: { expected?: boolean; selected?: boolean; base?: string; savedHubMode?: boolean } = {}) {
  const home = tempDir(cleanup, "cafe-doctor-hub-");
  vi.stubEnv("PATH", home); // No native runtime discovery is needed for this check.
  if (opts.savedHubMode) writeFileSync(join(home, "config.yml"), "mode: root\n");
  const base = opts.base ?? "http://127.0.0.1:1";
  const requested: string[] = [];
  const fetchImpl: typeof fetch = async (input) => {
    const path = new URL(String(input)).pathname;
    requested.push(path);
    switch (path) {
      case "/api/health":
        return Response.json({ host: "edge", homeId: homeId(home), protocolVersion: PROTOCOL_VERSION, isRoot: false, rootOnline: false, rootExpected: opts.expected });
      case "/api/doctor":
        return Response.json({ checks: [{ name: "root", level: "warn", detail: "hub offline" }] });
      default:
        return Response.json([]);
    }
  };
  const { checks } = await runDoctor({ home, cwd: home, userHome: home, base, verifyHome: opts.selected ? undefined : home, fetchImpl });
  expect(requested).not.toContain("/api/snapshot");
  const roots = checks.filter((c) => c.name === "root");
  expect(roots).toHaveLength(1);
  return roots[0]!;
}

it("health exposes the same Hub expectation before and after a verified uplink is remembered", async () => {
  const daemon = await startDaemon("health-root-expected", { config: { discovery: false } });
  cleanup.push(daemon.stop);
  const health = async () => (await fetch(`http://${daemon.addr}/api/health`)).json();
  expect(await health()).toMatchObject({ isRoot: false, rootOnline: false, rootExpected: false });
  daemon.daemon.rootAddresses.connected("remembered:4777");
  expect(await health()).toMatchObject({ isRoot: false, rootOnline: false, rootExpected: true });
});

it("Web Settings health does not warn before this daemon expects a Hub", async () => {
  const daemon = await startDaemon("doctor-root-expected", { config: { discovery: false } });
  cleanup.push(daemon.stop);
  const root = async () => {
    const response = await fetch(`http://${daemon.addr}/api/doctor`);
    expect(response.status).toBe(200);
    return (await response.json()).checks.find((check: { name: string }) => check.name === "root");
  };
  expect(await root()).toEqual({ name: "root", level: "ok", detail: "this machine only; local agents can talk without a hub" });
  daemon.daemon.rootAddresses.connected("remembered:4777");
  expect(await root()).toMatchObject({ level: "warn", detail: expect.stringContaining("hub unreachable") });
});

describe("doctor Hub status (#384)", () => {
  it("is neutral for a verified standalone daemon and offers an optional hub setup", async () => {
    const check = await rootCheck({ expected: false });
    expect(check).toMatchObject({ level: "ok", detail: expect.stringContaining("this machine only") });
    expect(check.next).toContain("Optional for a multi-machine setup");
    expect(check.next).toContain("`cafe config set mode root` followed by `cafe daemon restart`");
  });

  it("identifies an expected Hub as unreachable without requiring a configured address", async () => {
    expect(await rootCheck({ expected: true })).toEqual({ name: "root", level: "warn", detail: "hub unreachable; local agents can still talk" });
  });

  it("leaves a legacy daemon's Hub status unknown without positive evidence", async () => {
    const check = await rootCheck();
    expect(check).toMatchObject({ level: "warn", detail: expect.stringContaining("hub status unknown") });
    expect(check).not.toHaveProperty("next");
  });

  it.each([{ selected: true }, { base: "http://remote.invalid:1" }])("omits promotion advice without verified local targeting (%j)", async (target) => {
    const check = await rootCheck({ expected: false, ...target });
    expect(check.level).toBe("ok");
    expect(check).not.toHaveProperty("next");
  });

  it("reports the running standalone state even when hub mode has already been saved", async () => {
    const check = await rootCheck({ expected: false, savedHubMode: true });
    expect(check).toMatchObject({ level: "ok", next: "run `cafe daemon restart` to apply the saved hub mode" });
  });
});
