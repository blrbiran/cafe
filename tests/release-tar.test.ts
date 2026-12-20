import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { tarRelease } from "../packages/daemon/src/release-tar.ts";

// Round 171 (#27): the archive a hub serves is plain ustar, byte-stable, and refuses what it cannot encode.
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "cafe-tar-")); dirs.push(d); return d; };

function tree() {
  const root = tmp();
  mkdirSync(join(root, "bin"), { recursive: true });
  writeFileSync(join(root, "package.json"), '{"name":"@blrbiran/cafe"}\n');
  writeFileSync(join(root, "bin", "cafe.js"), "#!/usr/bin/env node\n");
  chmodSync(join(root, "bin", "cafe.js"), 0o755);
  const deep = join(root, "web", "assets", "a".repeat(60), "b".repeat(60));
  mkdirSync(deep, { recursive: true });
  writeFileSync(join(deep, `${"c".repeat(80)}.js`), "x".repeat(1000));
  return { root, deep };
}

describe("tarRelease", () => {
  it("unpacks with the system tar to the same files, modes kept to 0644/0755", async () => {
    const { root, deep } = tree();
    const out = tmp();
    const archive = join(out, "r.tgz");
    writeFileSync(archive, await tarRelease(root));
    const unpacked = join(out, "u");
    mkdirSync(unpacked);
    execFileSync("tar", ["-xzf", archive, "-C", unpacked, "--strip-components=1"]);
    expect(readFileSync(join(unpacked, "package.json"), "utf8")).toBe('{"name":"@blrbiran/cafe"}\n');
    expect(statSync(join(unpacked, "bin", "cafe.js")).mode & 0o777).toBe(0o755);
    expect(statSync(join(unpacked, "package.json")).mode & 0o777).toBe(0o644);
    const rel = deep.slice(root.length + 1);
    expect(readFileSync(join(unpacked, rel, `${"c".repeat(80)}.js`), "utf8")).toBe("x".repeat(1000));
    const listing = execFileSync("tar", ["-tzf", archive], { encoding: "utf8" });
    expect(listing).not.toMatch(/\._|PaxHeader|LIBARCHIVE/);
  });

  it("gives the same bytes for the same tree", async () => {
    const { root } = tree();
    expect((await tarRelease(root)).equals(await tarRelease(root))).toBe(true);
  });

  it("refuses a link instead of following or dropping it", async () => {
    const { root } = tree();
    symlinkSync("/etc/hosts", join(root, "bin", "evil"));
    await expect(tarRelease(root)).rejects.toThrow(/release_unpackable/);
  });

  it("packs only what the filter keeps", async () => {
    const { root } = tree();
    mkdirSync(join(root, "node_modules", "x"), { recursive: true });
    writeFileSync(join(root, "node_modules", "x", "i.js"), "");
    const listing = (archive: Buffer) => {
      const f = join(tmp(), "r.tgz");
      writeFileSync(f, archive);
      return execFileSync("tar", ["-tzf", f], { encoding: "utf8" });
    };
    expect(listing(await tarRelease(root, (rel) => !rel.startsWith("node_modules")))).not.toContain("node_modules");
  });
});
