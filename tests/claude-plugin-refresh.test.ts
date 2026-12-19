import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { claudePluginPlan, pluginSource, refreshClaudePlugin, writeClaudePlugin } from "../packages/cli/src/claude-plugin.ts";

// Round 161 (spec 2026-12-19 member failure truth §2.3): Claude Code loads the plugin in place from
// <CAFE_HOME>/claude-marketplace/cafe, and only `cafe claude install` wrote it, so every plugin fix after
// an install stayed out of real sessions. The daemon refreshes the copy at start.

const temp = () => mkdtempSync(join(tmpdir(), "cafe-plugin-refresh-"));
const plugin = (home: string) => join(home, "claude-marketplace", "cafe");
const files = (dir: string): string[] =>
  readdirSync(dir, { recursive: true, withFileTypes: true }).filter((d) => d.isFile()).map((d) => join(d.parentPath, d.name).slice(dir.length + 1)).sort();

/** An argv whose two files exist, as an install's [node, cafe.js]. */
function liveArgv(home: string, name: string): string[] {
  const js = join(home, `${name}.js`);
  writeFileSync(js, "");
  return [process.execPath, js];
}

describe("refreshClaudePlugin", () => {
  it("does nothing when the plugin was never installed", () => {
    const home = temp();
    expect(refreshClaudePlugin(home, liveArgv(home, "a"))).toBe("absent");
    expect(existsSync(join(home, "claude-marketplace"))).toBe(false);
  });

  it("rewrites a stale copy, drops files the source no longer has, and stamps a content version", () => {
    const home = temp();
    const argv = liveArgv(home, "a");
    writeClaudePlugin(claudePluginPlan(home, argv));
    writeFileSync(join(plugin(home), "hooks", "register.ts"), "// the 2026-12-02 copy\n");
    writeFileSync(join(plugin(home), "hooks", "old.ts"), "// gone from the source\n");

    expect(refreshClaudePlugin(home, argv)).toBe("updated");
    expect(readFileSync(join(plugin(home), "hooks", "register.ts"), "utf8")).toBe(readFileSync(join(pluginSource(), "hooks", "register.ts"), "utf8"));
    expect(existsSync(join(plugin(home), "hooks", "old.ts"))).toBe(false);
    const version = JSON.parse(readFileSync(join(plugin(home), ".claude-plugin", "plugin.json"), "utf8")).version as string;
    expect(version).toMatch(/^\d+\.\d+\.\d+\+[0-9a-f]{8}$/);
    // No temp file is left behind, including one an interrupted refresh left.
    writeFileSync(join(plugin(home), "hooks", "register.ts.tmp-1-abcd"), "x");
    writeFileSync(join(plugin(home), "hooks", "register.ts"), "// stale again\n");
    expect(refreshClaudePlugin(home, argv)).toBe("updated");
    expect(files(plugin(home)).filter((f) => f.includes(".tmp-"))).toEqual([]);
  });

  it("leaves an up-to-date copy untouched", () => {
    const home = temp();
    const argv = liveArgv(home, "a");
    writeClaudePlugin(claudePluginPlan(home, argv));
    const before = files(plugin(home)).map((f) => [f, statSync(join(plugin(home), f)).mtimeMs]);
    expect(refreshClaudePlugin(home, argv)).toBe("unchanged");
    expect(files(plugin(home)).map((f) => [f, statSync(join(plugin(home), f)).mtimeMs])).toEqual(before);
  });

  it("keeps a working argv from another install, and replaces a broken one", () => {
    const home = temp();
    const installed = liveArgv(home, "release");
    writeClaudePlugin(claudePluginPlan(home, installed));
    const argvOf = () => JSON.parse(readFileSync(join(plugin(home), "cafe.json"), "utf8")).argv as string[];

    // A dev checkout or another release starting the daemon does not take the plugin over.
    refreshClaudePlugin(home, liveArgv(home, "checkout"));
    expect(argvOf()).toEqual(installed);

    // A pruned release: its cafe.js is gone, so sessions could not start session-host; this install's argv wins.
    writeFileSync(join(plugin(home), "cafe.json"), JSON.stringify({ argv: [process.execPath, join(home, "pruned.js")] }));
    const now = liveArgv(home, "current");
    expect(refreshClaudePlugin(home, now)).toBe("updated");
    expect(argvOf()).toEqual(now);
  });
});
