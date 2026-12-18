import { mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { birthOf, birthTimesRecorded, captureDirIdentity, inoOf, sameDir, scopeIdentity } from "../packages/daemon/src/teams/dir-identity.ts";
import { ancestorIndex, captureWriteScope, sameWriteDirectory, writeScopesOverlap } from "../packages/daemon/src/teams/write-scope.ts";

// #335: a machine restart changes APFS's boot-time device number; the path and inode stay.
describe("team directory identity", () => {
  it("never compares the device number", () => {
    expect(inoOf("16777232:792974647")).toBe("792974647");
    expect(sameDir({ ino: "7", birth: "" }, { ino: "7", birth: "123" })).toBe(true);
    expect(sameDir({ ino: "7", birth: "123" }, { ino: "7", birth: "124" })).toBe(false);
    expect(sameDir({ ino: "7", birth: "" }, { ino: "8", birth: "" })).toBe(false);
  });

  it("treats a birth time the platform did not record as unknown", () => {
    const stat = statSync(tmpdir(), { bigint: true });
    // macOS and Linux with statx (the CI runner) record them.
    expect(birthTimesRecorded()).toBe(true);
    expect(birthOf({ ...stat, birthtimeNs: 0n }, true)).toBe("");
    // Without statx, libuv reports the ctime as the birth time: never compared.
    expect(birthOf({ ...stat, birthtimeNs: stat.ctimeNs }, false)).toBe("");
    // A directory just made has its real birth time equal to its ctime: still known.
    expect(birthOf({ ...stat, birthtimeNs: stat.ctimeNs }, true)).toBe(String(stat.ctimeNs));
    expect(birthOf({ ...stat, birthtimeNs: stat.ctimeNs - 1n }, true)).toBe(String(stat.ctimeNs - 1n));
  });

  it("matches a legacy scope captured under another device number, and not a recreated directory", () => {
    const root = mkdtempSync(join(tmpdir(), "cafe-dir-identity-"));
    const dir = join(root, "work");
    mkdirSync(dir);
    const now = captureWriteScope(dir);
    const legacy = { path: dir, ancestors: now.ancestors.map((a) => `999:${inoOf(a)}`) };
    expect(sameWriteDirectory(legacy, now)).toBe(true);
    expect(scopeIdentity(legacy)).toEqual({ ino: captureDirIdentity(dir).ino, birth: "" });
    expect(ancestorIndex(captureWriteScope(join(root)), legacy)).toBe(-1);
    mkdirSync(join(dir, "nested"));
    expect(ancestorIndex(captureWriteScope(join(dir, "nested")), legacy)).toBe(1);
    expect(writeScopesOverlap(legacy, captureWriteScope(join(dir, "nested")))).toBe(true);
    rmSync(dir, { recursive: true });
    mkdirSync(dir);
    expect(sameWriteDirectory(now, captureWriteScope(dir))).toBe(false);
    rmSync(root, { recursive: true });
  });
});
