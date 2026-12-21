import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { PROTOCOL_VERSION } from "../packages/protocol/src/version.ts";
import { cafeHomeOf } from "../packages/protocol/src/home.ts";
import { homeLinkPaths } from "../packages/cli/src/home-links.ts";
import { startDaemon, useCleanup } from "./helpers.ts";

/**
 * Round 171 (#27): the cross-version contract (version.ts, spec §3.3). An OLDER cafe's updater and
 * launcher drive a NEWER release, so these shapes must not change with a protocol. The parts with
 * their own tests: the raw-first protocol read (versions.test.ts), GET /api/release(.tgz)
 * (release-route.test.ts), the launcher's reading of the Home (launch.test.ts), the Home links
 * (home-links.test.ts) and the whole flow on real releases (scripts/check-hub-follow.ts). Round 172's
 * handover (items 7–8): the trial record (release-handover.test.ts), the launcher's rule 1
 * (launch.test.ts), the own-PID marker and execve (handover-exec.test.ts), the trial (release-trial.test.ts).
 */
const cleanup = useCleanup();
const bin = resolve(import.meta.dirname, "../packages/cli/bin/cafe.js");

describe("the cross-version contract", () => {
  it("the release probes print one line each", () => {
    const env = { ...process.env, CAFE_HOME: "/nonexistent/cafe-contract-home" };
    for (const [args, pattern] of [[["--version"], /^\d+\.\d+\.\d+\S*$/], [["protocol-version"], new RegExp(`^${PROTOCOL_VERSION}$`)], [["schema-version"], /^\d+$/]] as const) {
      const r = spawnSync(process.execPath, [bin, ...args], { env, encoding: "utf8" });
      expect(r.status, `${args.join(" ")}: ${r.stderr}`).toBe(0);
      expect(r.stdout.trim().split("\n")).toHaveLength(1);
      expect(r.stdout.trim()).toMatch(pattern);
    }
  });

  it("health carries version, pid and homeId", async () => {
    const d = await startDaemon("contract", { mode: "root", version: "0.9.9+abcdef12" });
    cleanup.push(d.stop);
    const h = await (await fetch(`http://${d.addr}/api/health`)).json() as Record<string, unknown>;
    expect(h.version).toBe("0.9.9+abcdef12");
    expect(typeof h.pid).toBe("number");
    expect(typeof h.homeId).toBe("string");
    expect(h.protocolVersion).toBe(PROTOCOL_VERSION);
  });

  it("names the Home and its links the same way", () => {
    expect(cafeHomeOf({ CAFE_HOME: "/h" })).toBe("/h");
    expect(cafeHomeOf({ HOME: "/u" })).toMatch(/\.cafe$/);
    expect(homeLinkPaths("/h")).toEqual({ extensionDir: join("/h", "extension"), extension: join("/h", "extension", "cafe.js"), skill: join("/h", "skill") });
  });
});
