import { mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { homeLinkPaths, refreshHomeLinks } from "../packages/cli/src/home-links.ts";
import { installPiExtension, piExtensionState } from "../packages/cli/src/extension.ts";

// Round 171 (#27): terminal pi/omp sessions and the skill load stable paths in the Home that the
// daemon points at the release it runs, so a Home that moves to another release moves them too.
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "cafe-links-")); dirs.push(d); return d; };

function release(root: string, name: string) {
  const dir = join(root, name);
  mkdirSync(join(dir, "dist"), { recursive: true });
  mkdirSync(join(dir, "skills", "cafe"), { recursive: true });
  writeFileSync(join(dir, "dist", "pi-extension.js"), "export default () => {};\n");
  return { extension: join(dir, "dist", "pi-extension.js"), skill: join(dir, "skills", "cafe"), version: name };
}

describe("refreshHomeLinks", () => {
  it("creates the links and an omp-installable package, then reports no change", () => {
    const home = tmp();
    const r = release(tmp(), "0.3.0+aaaa1111");
    expect(refreshHomeLinks(home, r)).toBe(true);
    const p = homeLinkPaths(home);
    expect(readlinkSync(p.extension)).toBe(r.extension);
    expect(readlinkSync(p.skill)).toBe(r.skill);
    expect(JSON.parse(readFileSync(join(p.extensionDir, "package.json"), "utf8"))).toEqual({ name: "@cafe/pi-extension", version: "0.3.0+aaaa1111", type: "module", pi: { extensions: ["./cafe.js"] } });
    expect(refreshHomeLinks(home, r)).toBe(false);
  });

  it("repoints every link at another release", () => {
    const home = tmp();
    const root = tmp();
    refreshHomeLinks(home, release(root, "0.3.0"));
    const next = release(root, "0.4.0");
    expect(refreshHomeLinks(home, next)).toBe(true);
    expect(readlinkSync(homeLinkPaths(home).extension)).toBe(next.extension);
    expect(readlinkSync(homeLinkPaths(home).skill)).toBe(next.skill);
  });
});

describe("pi settings name this Home's link", () => {
  it("replaces another install's entry in place, keeping the person's order", () => {
    const user = tmp();
    const home = tmp();
    const root = tmp();
    const old = release(root, "old-install");
    const cur = release(root, "this-install");
    refreshHomeLinks(home, cur);
    const settings = join(user, ".pi", "agent", "settings.json");
    mkdirSync(join(user, ".pi", "agent"), { recursive: true });
    writeFileSync(settings, JSON.stringify({ extensions: ["/x/first.ts", old.extension, "/x/last.ts"] }));
    const link = homeLinkPaths(home).extension;
    expect(installPiExtension(user, cur.extension, { entry: link })).toMatchObject({ changed: true, migratedFrom: old.extension });
    expect(JSON.parse(readFileSync(settings, "utf8")).extensions).toEqual(["/x/first.ts", link, "/x/last.ts"]);
    // The link resolves to this install's extension, so pi loads the current cafe.
    expect(piExtensionState(user, cur.extension).installed).toBe(true);
    expect(installPiExtension(user, cur.extension, { entry: link }).changed).toBe(false);
  });
});
