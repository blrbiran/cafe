import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const cli = join(import.meta.dirname, "../packages/cli/bin/cafe.js");
const fixtures: string[] = [];
afterEach(() => {
  for (const path of fixtures.splice(0)) rmSync(path, { recursive: true, force: true });
});

function fixture() {
  const home = mkdtempSync(join(tmpdir(), "cafe-extension-cli-"));
  fixtures.push(home);
  const bin = join(home, "bin");
  const cafeHome = join(home, ".cafe");
  const extensionDir = join(cafeHome, "extension");
  const entry = join(extensionDir, "cafe.js");
  const source = join(home, "test-extension.js");
  const piSettings = join(home, ".pi/agent/settings.json");
  const ompCalls = join(home, "omp-calls");
  let executablePath = bin;
  mkdirSync(bin);
  writeFileSync(source, "export default () => {};\n");
  return {
    cafeHome,
    extensionDir,
    entry,
    piSettings,
    ompCalls,
    piExecutable() {
      writeFileSync(join(bin, "pi"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    },
    setPiSettings(settings: unknown) {
      mkdirSync(dirname(piSettings), { recursive: true });
      writeFileSync(piSettings, JSON.stringify(settings));
    },
    ompExecutable(body = "exit 0") {
      writeFileSync(join(executablePath, "omp"), `#!/bin/sh\nprintf '%s\\n' "$*" >> "$OMP_CALLS"\n${body}\n`, { mode: 0o755 });
    },
    symlinkedOmpExecutable() {
      const target = join(home, "elsewhere/bin");
      const pathAlias = join(home, "path-alias");
      mkdirSync(join(home, "elsewhere/deeper"), { recursive: true });
      mkdirSync(pathAlias, { recursive: true });
      mkdirSync(target, { recursive: true });
      writeFileSync(join(target, "omp"), `#!/bin/sh\nprintf '%s\\n' "$*" >> "$OMP_CALLS"\n`, { mode: 0o755 });
      symlinkSync(join(home, "elsewhere/deeper"), join(pathAlias, "link"), "dir");
      executablePath = target;
      return `${pathAlias}/link/../bin`;
    },
    brokenOmpLauncher() {
      writeFileSync(join(bin, "omp"), `#!${join(bin, "missing-interpreter")}\n`, { mode: 0o755 });
    },
    runWithPath(runtimePath: string, ...args: string[]) {
      const result = spawnSync(process.execPath, [cli, ...args], {
        cwd: home,
        env: {
          HOME: home,
          PATH: runtimePath,
          CAFE_HOME: cafeHome,
          CAFE_PI_EXTENSION: source,
          CAFE_DAEMON: "127.0.0.1:1",
          OMP_CALLS: ompCalls,
        },
        encoding: "utf8",
        timeout: 10_000,
      });
      if (result.error) throw result.error;
      return result;
    },
    run(...args: string[]) {
      return this.runWithPath(bin, ...args);
    },
  };
}

const actions = ["install", "uninstall"] as const;

describe("extension runtime selection and results (#527)", () => {
  it("uses the installed Pi alone by default and remembers its settings for uninstall off PATH", () => {
    const f = fixture();
    f.piExecutable();
    const installed = f.run("extension", "install", "--json");
    expect(installed.status).toBe(0);
    expect(JSON.parse(installed.stdout)).toMatchObject({ ok: true, results: [{ agent: "pi", ok: true }] });
    expect(JSON.parse(readFileSync(f.piSettings, "utf8")).extensions).toEqual([f.entry]);

    const offPath = fixture();
    offPath.setPiSettings({ extensions: [offPath.entry, "/other/extension.js"] });
    const uninstalled = offPath.run("extension", "uninstall", "--json");
    expect(uninstalled.status).toBe(0);
    expect(JSON.parse(uninstalled.stdout)).toMatchObject({ ok: true, results: [{ agent: "pi", ok: true }] });
    expect(JSON.parse(readFileSync(offPath.piSettings, "utf8")).extensions).toEqual(["/other/extension.js"]);
  });

  it("uses OMP alone by default and runs each requested operation once", () => {
    const f = fixture();
    f.ompExecutable();
    const install = f.run("extension", "install", "--force", "--json");
    const uninstall = f.run("extension", "uninstall", "--json");
    expect(install.status).toBe(0);
    expect(uninstall.status).toBe(0);
    expect(JSON.parse(install.stdout)).toMatchObject({ ok: true, results: [{ agent: "omp", ok: true }] });
    expect(JSON.parse(uninstall.stdout)).toMatchObject({ ok: true, results: [{ agent: "omp", ok: true }] });
    expect(existsSync(f.piSettings)).toBe(false);
    expect(readFileSync(f.ompCalls, "utf8").trimEnd().split("\n")).toEqual([
      `install ${f.extensionDir} --force --json`,
      `uninstall ${f.extensionDir} --json`,
    ]);
  });

  it("finds OMP through a PATH component with a symlink before ..", () => {
    const f = fixture();
    const pathEntry = f.symlinkedOmpExecutable();
    const result = f.runWithPath(pathEntry, "extension", "install");
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("omp: installed");
    expect(readFileSync(f.ompCalls, "utf8")).toContain(`install ${f.extensionDir} --json`);
  });

  it("does not create a Cafe Home or Pi settings when no runtime is present", () => {
    const f = fixture();
    const result = f.run("extension", "install", "--json");
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: true, results: [] });
    expect(existsSync(f.cafeHome)).toBe(false);
    expect(existsSync(f.piSettings)).toBe(false);
  });

  it("lets an explicit Pi install preconfigure settings without Pi on PATH", () => {
    const f = fixture();
    f.ompExecutable();
    const result = f.run("extension", "install", "--agent", "pi");
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`added ${f.entry} to ${f.piSettings}`);
    expect(existsSync(f.ompCalls)).toBe(false);
  });

  it("shows an install plan without launching OMP or writing either profile", () => {
    const f = fixture();
    f.piExecutable();
    f.ompExecutable();
    const result = f.run("extension", "install", "--agent", "all", "--dry-run");
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`would add ${f.entry} to ${f.piSettings}`);
    expect(result.stdout).toContain(`would run omp install ${f.extensionDir} --dry-run --json`);
    expect(existsSync(f.piSettings)).toBe(false);
    expect(existsSync(f.cafeHome)).toBe(false);
    expect(existsSync(f.ompCalls)).toBe(false);
  });

  it.each(actions)("fails explicit %s when OMP is missing", (action) => {
    const f = fixture();
    const result = f.run("extension", action, "--agent", "omp", "--json");
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, results: [{ agent: "omp", ok: false, detail: expect.stringMatching(/not found on PATH/), next: expect.stringMatching(/PATH/) }] });
    expect(existsSync(f.cafeHome)).toBe(false);
  });

  it.each(actions)("reports an OMP %s child failure with bounded text and a next step", (action) => {
    const f = fixture();
    f.ompExecutable(`printf '%s\\n' '    at setup (omp.js:1)' 'OMP rejected the extension ${"x".repeat(500)}' >&2\nexit 3`);
    const result = f.run("extension", action, "--agent", "omp");
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("omp: failed: OMP rejected the extension");
    expect(result.stdout).toMatch(/next: .*omp --version/);
    expect(result.stdout).not.toContain("at setup");
    expect(result.stdout.length).toBeLessThan(400);
  });

  it("reports a launch failure when an OMP executable is present but cannot start", () => {
    const f = fixture();
    f.brokenOmpLauncher();
    const result = f.run("extension", "uninstall", "--json");
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, results: [{ agent: "omp", ok: false, detail: expect.stringMatching(/could not start omp/), next: expect.any(String) }] });
  });

  it.each(actions)("preserves Pi's %s result when OMP exits nonzero", (action) => {
    const f = fixture();
    if (action === "uninstall") f.setPiSettings({ extensions: [f.entry, "/other/extension.js"] });
    else f.piExecutable();
    f.ompExecutable("printf '%s\\n' 'OMP rejected the extension' >&2\nexit 3");
    const result = f.run("extension", action, "--agent", "all", "--json");
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({
      ok: false,
      results: [
        { agent: "pi", ok: true },
        { agent: "omp", ok: false, exitCode: 3, detail: expect.stringContaining("OMP rejected the extension"), next: expect.any(String) },
      ],
    });
    expect(JSON.parse(readFileSync(f.piSettings, "utf8")).extensions).toEqual([action === "install" ? f.entry : "/other/extension.js"]);
  });

  it("continues with OMP when the Pi settings cannot be written", () => {
    const f = fixture();
    f.ompExecutable();
    mkdirSync(f.piSettings, { recursive: true });
    const result = f.run("extension", "install", "--agent", "all", "--json");
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({
      ok: false,
      results: [{ agent: "pi", ok: false, next: expect.any(String) }, { agent: "omp", ok: true }],
    });
  });

  it("keeps target failures structured when extension Home preparation fails", () => {
    const f = fixture();
    f.piExecutable();
    mkdirSync(f.cafeHome, { recursive: true });
    writeFileSync(join(f.cafeHome, "extension"), "blocks the package directory");
    const result = f.run("extension", "install", "--agent", "all", "--json");
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({
      ok: false,
      results: [
        { agent: "pi", ok: false, next: expect.stringContaining("retry") },
        { agent: "omp", ok: false, detail: expect.stringMatching(/not found on PATH/) },
      ],
    });
  });

  it("treats all as an explicit selection even when Pi is missing", () => {
    const f = fixture();
    f.ompExecutable();
    const result = f.run("extension", "install", "--agent", "all", "--json");
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({
      ok: false,
      results: [{ agent: "pi", ok: false }, { agent: "omp", ok: true }],
    });
    expect(existsSync(f.piSettings)).toBe(false);
  });
});

describe("commands agent selection (#521)", () => {
  it.each(actions)("rejects an unknown agent in commands %s", (action) => {
    const f = fixture();
    const result = f.run("commands", action, "--agent", "bogus", "--json");
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({ error: "bad_request", message: expect.stringMatching(/--agent must be pi, omp, claude or codex/) });
  });

  it.each(["pi", "omp", "codex"])("keeps the setup hint for %s", (agent) => {
    const f = fixture();
    const result = f.run("commands", "install", "--agent", agent, "--json");
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ agent, manual: true });
  });
});
