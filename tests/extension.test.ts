import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { describePiInstall, installPiExtension, ompExtensionCommand, piExtensionState, removePiExtension, summarizeProcessError } from "../packages/cli/src/extension.ts";
import { ompExtensionCheck, piExtensionCheck, terminalMembers } from "../packages/cli/src/doctor.ts";

const dirs: string[] = [];
function temp(): string {
  const d = mkdtempSync(join(tmpdir(), "cafe-ext-home-"));
  dirs.push(d);
  return d;
}
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("pi extension settings", () => {
  it("adds the extension once and preserves other settings", () => {
    const home = temp();
    mkdirSync(join(home, ".pi/agent"), { recursive: true });
    writeFileSync(join(home, ".pi/agent/settings.json"), JSON.stringify({ defaultModel: "x", extensions: ["/other/one.ts"] }));
    const source = "/repo/packages/pi-extension/src/cafe.ts";

    const first = installPiExtension(home, source);
    expect(first).toMatchObject({ changed: true, alreadyInstalled: false });
    const settings = JSON.parse(readFileSync(join(home, ".pi/agent/settings.json"), "utf8"));
    expect(settings.defaultModel).toBe("x");
    expect(settings.extensions).toEqual(["/other/one.ts", source]);
    expect(piExtensionState(home, source).installed).toBe(true);

    const second = installPiExtension(home, source);
    expect(second).toMatchObject({ changed: false, alreadyInstalled: true });
    expect(JSON.parse(readFileSync(join(home, ".pi/agent/settings.json"), "utf8")).extensions).toHaveLength(2);
  });

  it("does not write on --dry-run", () => {
    const home = temp();
    const source = "/repo/ext.js";
    const r = installPiExtension(home, source, { dryRun: true });
    expect(r).toMatchObject({ changed: true, dryRun: true });
    expect(piExtensionState(home, source).installed).toBe(false);
  });

  it("removes only the cafe entry", () => {
    const home = temp();
    mkdirSync(join(home, ".pi/agent"), { recursive: true });
    writeFileSync(join(home, ".pi/agent/settings.json"), JSON.stringify({ extensions: ["/other/one.ts", "/repo/ext.js"] }));
    removePiExtension(home, "/repo/ext.js");
    expect(JSON.parse(readFileSync(join(home, ".pi/agent/settings.json"), "utf8")).extensions).toEqual(["/other/one.ts"]);
  });
});

describe("omp extension", () => {
  it("uses the host's own install/link command, with dry-run and the right source", () => {
    expect(ompExtensionCommand("install", "/repo/packages/pi-extension", { dryRun: true })).toEqual([
      "omp",
      "install",
      "/repo/packages/pi-extension",
      "--dry-run",
      "--json",
    ]);
    expect(ompExtensionCommand("uninstall", "/repo/ext.js", {})).toEqual(["omp", "uninstall", "/repo/ext.js", "--json"]);
  });

  it("summarizes a crashed host's stderr in one actionable line (#53)", () => {
    const stderr = [
      "    at process.<anonymous> (file:///repo/loader-state.js:10:3)",
      "Error: Failed to load pi_natives native addon",
      "    at load (file:///repo/native.js:42:1)",
      "Bun v1.4.4",
    ].join("\n");
    expect(summarizeProcessError(stderr)).toBe("Error: Failed to load pi_natives native addon");
  });
});

describe("extension freshness advice (#222)", () => {
  it("separates manual TUI restarts from supervisor respawns", async () => {
    const { freshnessAdvice } = await import("../packages/cli/src/extension.ts");
    expect(freshnessAdvice({ mtime: 1000 }, [
      { mode: "tui", startedAt: 500 },
      { mode: "tui", startedAt: 500 },
      { mode: "headless", startedAt: 500 },
      { mode: "tui", startedAt: 2000 },
    ])).toBe("2 terminal member(s) started before this extension; restart them to load it; 1 headless member(s) will pick it up when the daemon respawns them");
  });

  it("says nothing when every member is newer than the file", async () => {
    const { freshnessAdvice } = await import("../packages/cli/src/extension.ts");
    expect(freshnessAdvice({ mtime: 1000 }, [{ mode: "tui", startedAt: 1500 }])).toBeUndefined();
  });
});

// #314: pi loads an extension from `extensions[]` and from `packages[]` (a package whose
// package.json has `pi.extensions`); package sources are relative to ~/.pi/agent. "Installed for pi"
// is the union, and uninstall removes cafe's own entries from both — never anyone else's.
describe("pi extension via extensions[] and packages[] (#314)", () => {
  function fixture() {
    const home = temp();
    const pkg = join(home, "code/cafe/packages/pi-extension");
    mkdirSync(join(pkg, "src"), { recursive: true });
    writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "@cafe/pi-extension", pi: { extensions: ["./src/cafe.ts"] } }));
    writeFileSync(join(pkg, "src/cafe.ts"), "export default () => {};\n");
    const source = join(pkg, "src/cafe.ts");
    const agentDir = join(home, ".pi/agent");
    mkdirSync(agentDir, { recursive: true });
    const settingsFile = join(agentDir, "settings.json");
    const write = (s: unknown) => writeFileSync(settingsFile, JSON.stringify(s));
    const read = () => JSON.parse(readFileSync(settingsFile, "utf8"));
    return { home, pkg, source, agentDir, write, read };
  }

  it("reports installed via packages when only a relative package source loads cafe", () => {
    const f = fixture();
    f.write({ packages: ["../../code/cafe/packages/pi-extension", "npm:other-pkg"] });
    const s = piExtensionState(f.home, f.source);
    expect(s.installed).toBe(true);
    expect(s.via).toEqual(["packages"]);
  });

  it("reports both ways when cafe is in extensions[] and packages[]", () => {
    const f = fixture();
    f.write({ extensions: [f.source], packages: [{ source: f.pkg }] });
    expect(piExtensionState(f.home, f.source).via).toEqual(["extensions", "packages"]);
  });

  it("uninstall removes cafe from both arrays and leaves other entries verbatim", () => {
    const f = fixture();
    const other = join(f.home, "other/pkg");
    f.write({ extensions: ["/other/one.ts", f.source], packages: ["../../code/cafe/packages/pi-extension", "npm:other-pkg", other, { source: "~/code/cafe/packages/pi-extension" }] });
    const r = removePiExtension(f.home, f.source);
    expect(r.changed).toBe(true);
    expect(r.removed).toEqual({ extensions: 1, packages: 2 });
    const after = f.read();
    expect(after.extensions).toEqual(["/other/one.ts"]);
    expect(after.packages).toEqual(["npm:other-pkg", other]);
    expect(piExtensionState(f.home, f.source).installed).toBe(false);
  });

  it("uninstall with only extensions[] keeps others' packages[] untouched", () => {
    const f = fixture();
    f.write({ extensions: [f.source], packages: ["npm:other-pkg"] });
    expect(removePiExtension(f.home, f.source)).toMatchObject({ changed: true, removed: { extensions: 1, packages: 0 } });
    expect(f.read()).toEqual({ extensions: [], packages: ["npm:other-pkg"] });
  });

  it("status and doctor say which way pi loads it, and point an old entry at install", () => {
    const f = fixture();
    f.write({ packages: [f.pkg] });
    const viaPackages = piExtensionState(f.home, f.source);
    expect(describePiInstall(viaPackages)).toBe("installed via packages");
    expect(piExtensionCheck(viaPackages)).toMatchObject({ level: "ok", detail: `pi: installed via packages in ${viaPackages.settingsPath}` });
    f.write({ extensions: [f.source], packages: [f.pkg] });
    expect(describePiInstall(piExtensionState(f.home, f.source))).toBe("installed via extensions and packages");
    f.write({ extensions: [join(f.pkg, "src/index.ts")] });
    const old = piExtensionState(f.home, f.source);
    expect(piExtensionCheck(old)).toMatchObject({ level: "warn", next: "cafe extension install --agent pi" });
    expect(piExtensionCheck(old).detail).toContain("src/index.ts");
    f.write({});
    // Walkthrough P2-5: headless pi Baristas get the extension from the daemon; only terminal members need it.
    expect(piExtensionCheck(piExtensionState(f.home, f.source))).toMatchObject({ level: "ok", detail: "the cafe extension for pi is not installed (optional: lets pi sessions you open in a terminal join cafe)" });
    expect(piExtensionCheck(piExtensionState(f.home, f.source), ["lab/dev"])).toMatchObject({ level: "warn", detail: "the cafe extension for pi is not installed; the terminal member lab/dev cannot join without it" });
  });

  it("a missing omp extension is optional unless a terminal member needs it; an installed or absent omp says nothing (Round 166)", () => {
    const missing = { available: true, installed: false, detail: "not listed by omp plugin list" };
    expect(ompExtensionCheck(missing)).toMatchObject({
      level: "ok", detail: "the cafe extension for omp is not installed (optional: lets omp sessions you open in a terminal join cafe)", next: "cafe extension install --agent omp",
    });
    expect(ompExtensionCheck(missing, ["lab/a", "lab/b"])).toMatchObject({
      level: "warn", detail: "the cafe extension for omp is not installed (not listed by omp plugin list); the terminal members lab/a, lab/b cannot join without it", next: "cafe extension install --agent omp",
    });
    expect(ompExtensionCheck({ available: true, installed: true, detail: "listed by omp plugin list" })).toBeUndefined();
    expect(ompExtensionCheck({ available: false, installed: false, detail: "omp not found on PATH" })).toBeUndefined();
  });

  it("finds the terminal members of running teams by the runtime they use", () => {
    const rosters = [
      { team: "lab", rosterDir: "/lab", members: [
        { name: "a", mode: "tui" }, { name: "b", mode: "headless" }, { name: "c", mode: "tui", bin: "omp" }, { name: "d", mode: "tui", agent: "codex" },
      ] },
      { rosterDir: "/ops", agent: "omp", members: [{ name: "e", mode: "tui" }] },
    ] as never;
    expect(terminalMembers(rosters, "pi")).toEqual(["lab/a"]);
    expect(terminalMembers(rosters, "omp")).toEqual(["lab/c", "/ops/e"]);
  });

  it("install never adds a second copy when the package form is present", () => {
    const f = fixture();
    f.write({ packages: ["../../code/cafe/packages/pi-extension"] });
    const r = installPiExtension(f.home, f.source);
    expect(r).toMatchObject({ changed: false, alreadyInstalled: true, via: ["packages"] });
    expect(f.read()).toEqual({ packages: ["../../code/cafe/packages/pi-extension"] });
  });
});

// #313: the entry used to be src/index.ts, so omp named the extension `src` (and disabled every
// other `src/index.ts` with it). An install that still points at the old file is migrated.
describe("pi extension entry rename migration (#313)", () => {
  function fixture() {
    const home = temp();
    const pkg = join(home, "code/cafe/packages/pi-extension");
    mkdirSync(join(pkg, "src"), { recursive: true });
    writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "@cafe/pi-extension" }));
    const source = join(pkg, "src/cafe.ts");
    writeFileSync(source, "");
    mkdirSync(join(home, ".pi/agent"), { recursive: true });
    const file = join(home, ".pi/agent/settings.json");
    return { home, pkg, source, old: join(pkg, "src/index.ts"), write: (s: unknown) => writeFileSync(file, JSON.stringify(s)), read: () => JSON.parse(readFileSync(file, "utf8")) };
  }

  it("install replaces cafe's old src/index.ts entry with the new entry in place", () => {
    const f = fixture();
    f.write({ extensions: ["/other/one.ts", f.old, "/other/two.ts"] });
    const before = piExtensionState(f.home, f.source);
    expect(before.installed).toBe(false);
    expect(before.legacyEntry).toBe(f.old);
    expect(installPiExtension(f.home, f.source, { dryRun: true })).toMatchObject({ changed: true, dryRun: true, migratedFrom: f.old });
    expect(f.read().extensions).toContain(f.old);
    expect(installPiExtension(f.home, f.source)).toMatchObject({ changed: true, alreadyInstalled: false, migratedFrom: f.old });
    expect(f.read().extensions).toEqual(["/other/one.ts", f.source, "/other/two.ts"]);
    expect(piExtensionState(f.home, f.source)).toMatchObject({ installed: true, via: ["extensions"] });
  });

  it("an old entry next to the package form is dropped, not duplicated", () => {
    const f = fixture();
    f.write({ extensions: [f.old], packages: [f.pkg] });
    expect(installPiExtension(f.home, f.source)).toMatchObject({ changed: true, alreadyInstalled: true, migratedFrom: f.old });
    expect(f.read()).toEqual({ extensions: [], packages: [f.pkg] });
  });

  it("uninstall also removes the old src/index.ts entry", () => {
    const f = fixture();
    f.write({ extensions: [f.old] });
    expect(removePiExtension(f.home, f.source)).toMatchObject({ changed: true, removed: { extensions: 1, packages: 0 } });
  });

  it("recognizes the old entry written through a symlinked path, although the old file is gone", () => {
    const f = fixture();
    const link = join(f.home, "link");
    symlinkSync(f.pkg, link);
    f.write({ extensions: [join(link, "src/index.ts")] });
    expect(installPiExtension(f.home, f.source)).toMatchObject({ changed: true, migratedFrom: join(link, "src/index.ts") });
    expect(f.read().extensions).toEqual([f.source]);
  });

  it("recognizes the published package directory in packages[] (its pi.extensions is the bundled file)", () => {
    const f = fixture();
    const release = join(f.home, "release");
    mkdirSync(join(release, "dist"), { recursive: true });
    writeFileSync(join(release, "package.json"), JSON.stringify({ name: "published-cafe", pi: { extensions: ["./dist/pi-extension.js"] } }));
    const bundled = join(release, "dist/pi-extension.js");
    writeFileSync(bundled, "");
    f.write({ packages: [release, f.home] });
    expect(piExtensionState(f.home, bundled).via).toEqual(["packages"]);
    removePiExtension(f.home, bundled);
    expect(f.read().packages).toEqual([f.home]);
  });

  it("the package's own entry is src/cafe.ts, so omp and pi derive the name cafe", () => {
    const manifest = JSON.parse(readFileSync(join(import.meta.dirname, "../packages/pi-extension/package.json"), "utf8"));
    expect(manifest.pi.extensions).toEqual(["./src/cafe.ts"]);
    expect(manifest.exports["."]).toBe("./src/cafe.ts");
  });
});
