import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { PROTOCOL_VERSION } from "../packages/protocol/src/version.ts";
import { collectReleases, preflight, satisfiesEngine, stageRelease } from "../packages/daemon/src/release/stage.ts";
import { readUpdateState, updateState, writeUpdateState } from "../packages/daemon/src/release/state.ts";
import { fakeRelease } from "./fake-release.ts";

// Round 172 (#27 A2, spec §3.2): staging and preflight run inside the daemon, before anything stops.
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const temp = (p: string) => { const d = mkdtempSync(join(tmpdir(), p)); dirs.push(d); return d; };
const own = { protocol: PROTOCOL_VERSION, ownProtocol: PROTOCOL_VERSION };

describe("stageRelease", () => {
  it("stages a checked release under releases/<version> and reuses an identical one", async () => {
    const home = temp("cafe-stage-");
    const file = fakeRelease(temp("cafe-stage-work-"), "0.2.1");
    const sha256 = createHash("sha256").update(readFileSync(file)).digest("hex");
    const r = await stageRelease(home, { file, sha256, ...own });
    expect(r).toMatchObject({ version: "0.2.1", protocol: PROTOCOL_VERSION, schema: 14, handover: true, dir: join(home, "releases", "0.2.1") });
    expect(r.warning).toBeUndefined();
    expect(existsSync(join(home, "releases", "0.2.1", "bin", "cafe.js"))).toBe(true);
    await expect(stageRelease(home, { file, ...own })).resolves.toMatchObject({ version: "0.2.1", warning: expect.stringContaining("sha256") });
  });

  it("reports missing and unreadable release archives without a process exit code", async () => {
    const home = temp("cafe-stage-");
    const file = join(temp("cafe-stage-work-"), "broken.tgz");
    await expect(stageRelease(home, { file, ...own })).rejects.toMatchObject({ code: "release_file_not_found" });
    writeFileSync(file, "not a tarball");
    await expect(stageRelease(home, { file, ...own })).rejects.toMatchObject({ code: "bad_package", message: expect.stringContaining("archive") });
    expect(existsSync(join(home, "releases"))).toBe(false);
  });

  it("names the Node requirement before trying the release CLI", async () => {
    const home = temp("cafe-stage-");
    const file = fakeRelease(temp("cafe-stage-work-"), "0.2.1", { engines: ">=99.0" });
    await expect(stageRelease(home, { file, ...own })).rejects.toMatchObject({ code: "preflight_failed", message: expect.stringContaining("needs Node >=99.0") });
    expect(existsSync(join(home, "releases"))).toBe(false);
  });

  it("refuses a wrong checksum, another package, or another protocol than asked", async () => {
    const home = temp("cafe-stage-");
    const work = temp("cafe-stage-work-");
    await expect(stageRelease(home, { file: fakeRelease(work, "0.2.1"), sha256: "0".repeat(64), ...own })).rejects.toMatchObject({ code: "checksum_mismatch" });
    await expect(stageRelease(home, { file: fakeRelease(work, "0.2.2", { name: "other-package" }), ...own })).rejects.toMatchObject({ code: "bad_package" });
    await expect(stageRelease(home, { file: fakeRelease(work, "0.3.0", { protocol: PROTOCOL_VERSION + 1 }), ...own })).rejects.toMatchObject({ code: "protocol_mismatch", message: expect.stringContaining("cafe update apply") });
    // A follow asks for the hub's protocol instead.
    await expect(stageRelease(home, { file: fakeRelease(work, "0.3.1", { protocol: PROTOCOL_VERSION + 1 }), protocol: PROTOCOL_VERSION + 1, ownProtocol: PROTOCOL_VERSION })).resolves.toMatchObject({ version: "0.3.1" });
    expect(existsSync(join(home, "releases", "0.2.1"))).toBe(false);
  });
});

describe("preflight", () => {
  const release = (o: Partial<{ handover: boolean; schema: number; engines: string }> = {}) => ({ version: "0.2.1", protocol: PROTOCOL_VERSION, schema: 14, dir: "/x", handover: true, ...o });
  it("refuses a release that cannot take a handover, open this database, or run on this Node", () => {
    const home = temp("cafe-preflight-");
    const db = new DatabaseSync(join(home, "cafe.db"));
    db.exec("PRAGMA user_version = 14");
    db.close();
    expect(() => preflight(home, release())).not.toThrow();
    expect(() => preflight(home, release({ handover: false }))).toThrow(/predates in-place updates/);
    expect(() => preflight(home, release({ schema: 13 }))).toThrow(/schema 14/);
    expect(() => preflight(home, release({ engines: ">=99.0" }))).toThrow(/needs Node/);
  });
  it("reads the simple engines forms it can check", () => {
    expect(satisfiesEngine(">=22.19", "22.19.0")).toBe(true);
    expect(satisfiesEngine(">=22.19.0", "22.18.9")).toBe(false);
    expect(satisfiesEngine(undefined, "1.0.0")).toBe(true);
    expect(satisfiesEngine("^22 || ^24", "1.0.0")).toBe(true);
  });
});

describe("update.json and collection", () => {
  it("writes atomically, drops unset fields, and keeps only current, lastGood and previousGood", () => {
    const home = temp("cafe-collect-");
    for (const v of ["0.1.0", "0.2.0", "0.2.1", "0.2.2"]) {
      mkdirSync(join(home, "releases", v), { recursive: true });
      mkdirSync(join(home, "backups", `${v}-pre-update`), { recursive: true });
    }
    mkdirSync(join(home, "backups", "0.1.0-pre-update-ab12"), { recursive: true });
    writeFileSync(join(home, "backups", "manual.db"), "");
    writeUpdateState(home, { current: "0.2.2", lastGood: "0.2.2", previousGood: "0.2.1", trial: undefined, updatedAt: 1, log: [] });
    expect(readFileSync(join(home, "update.json"), "utf8")).not.toContain("trial");
    expect(collectReleases(home, readUpdateState(home)).sort()).toEqual(["0.1.0", "0.2.0"]);
    expect(existsSync(join(home, "releases", "0.2.1"))).toBe(true);
    expect(existsSync(join(home, "backups", "0.1.0-pre-update-ab12"))).toBe(false);
    expect(existsSync(join(home, "backups", "0.2.2-pre-update"))).toBe(true);
    expect(existsSync(join(home, "backups", "manual.db"))).toBe(true);
    expect(updateState(home, (s) => ({ ...s, followed: "0.2.2" })).followed).toBe("0.2.2");
  });
});
