import { mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { homeLinkPaths, refreshHomeLinks } from "../packages/cli/src/home-links.ts";
import { installPiExtension, piExtensionState, removePiExtension } from "../packages/cli/src/extension.ts";
import { piExtensionCheck } from "../packages/cli/src/doctor.ts";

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
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "@blrbiran/cafe", version: name }));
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

// Round 171 (code review I1/M8): after a Home moved to another release, an entry naming the old
// install's file is cafe's own: doctor warns, install replaces it, uninstall removes it. Another
// project's dist/pi-extension.js is never mistaken for cafe.
describe("another installation's cafe entry", () => {
  function settingsWith(entries: string[]) {
    const user = tmp();
    mkdirSync(join(user, ".pi", "agent"), { recursive: true });
    writeFileSync(join(user, ".pi", "agent", "settings.json"), JSON.stringify({ extensions: entries }));
    return user;
  }

  it("is a doctor warning that names cafe extension install", () => {
    const root = tmp();
    const old = release(root, "old-install");
    const cur = release(root, "this-install");
    const state = piExtensionState(settingsWith([old.extension]), cur.extension);
    expect(state.otherEntry).toBe(old.extension);
    expect(piExtensionCheck(state)).toMatchObject({ level: "warn", next: "cafe extension install --agent pi" });
  });

  it("is removed by uninstall", () => {
    const root = tmp();
    const old = release(root, "old-install");
    const cur = release(root, "this-install");
    const user = settingsWith([old.extension, "/x/keep.ts"]);
    expect(removePiExtension(user, cur.extension).removed.extensions).toBe(1);
    expect(JSON.parse(readFileSync(join(user, ".pi", "agent", "settings.json"), "utf8")).extensions).toEqual(["/x/keep.ts"]);
  });

  it("leaves another project's dist/pi-extension.js alone", () => {
    const root = tmp();
    const cur = release(root, "this-install");
    const other = join(root, "someone-else");
    mkdirSync(join(other, "dist"), { recursive: true });
    writeFileSync(join(other, "dist", "pi-extension.js"), "");
    writeFileSync(join(other, "package.json"), JSON.stringify({ name: "not-cafe" }));
    const user = settingsWith([join(other, "dist", "pi-extension.js")]);
    expect(piExtensionState(user, cur.extension).otherEntry).toBeUndefined();
    installPiExtension(user, cur.extension, { entry: "/h/extension/cafe.js" });
    expect(JSON.parse(readFileSync(join(user, ".pi", "agent", "settings.json"), "utf8")).extensions).toEqual([join(other, "dist", "pi-extension.js"), "/h/extension/cafe.js"]);
  });
});
