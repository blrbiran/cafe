import { spawnSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  agentHostProblems, CODEX_RULES, codexHome, codexRulePath, codexRuleState, installSkill, legacyMcp, linkSkill,
  removeCodexRule, removeLegacyMcp, uninstallSkill, unlinkSkill, writeCodexRule, type Runner,
} from "../packages/cli/src/agent-hosts.ts";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const temp = () => { const d = mkdtempSync(join(tmpdir(), "cafe-hosts-")); dirs.push(d); return d; };

const OURS_ARGS = ["/x/cafe/packages/cli/bin/cafe.js", "mcp"];
function claudeConfig(home: string, cafe?: { command: string; args: string[] }) {
  writeFileSync(join(home, ".claude.json"), JSON.stringify({ numStartups: 3, mcpServers: cafe ? { cafe: { type: "stdio", ...cafe, env: {} } } : {} }));
}
/** A runner that plays `codex mcp get cafe --json` and records every call. */
function runner(codexEntry?: { command: string; args: string[] }, opts: { missing?: boolean } = {}) {
  const calls: string[][] = [];
  const run: Runner = (argv) => {
    calls.push(argv);
    if (opts.missing) return { error: new Error("ENOENT"), status: null };
    if (argv.join(" ") === "codex mcp get cafe --json") {
      return codexEntry ? { status: 0, stdout: JSON.stringify({ name: "cafe", transport: { type: "stdio", ...codexEntry } }) } : { status: 1, stderr: "No MCP server named 'cafe' found." };
    }
    return { status: 0, stdout: "" };
  };
  return { run, calls };
}

describe("skill links", () => {
  it("links, repoints a stale link, skips a foreign directory unless forced, and unlinks only its own", () => {
    const home = temp();
    const src = join(home, "src");
    mkdirSync(src);
    expect(linkSkill(src, home).every((l) => l.includes(`-> ${src}`))).toBe(true);
    expect(linkSkill(src, home).every((l) => l.includes("already linked"))).toBe(true);
    const claude = join(home, ".claude/skills/cafe");
    rmSync(claude);
    symlinkSync(join(home, "old"), claude);
    expect(linkSkill(src, home)[0]).toContain("replaced link to");
    expect(readlinkSync(claude)).toBe(src);
    const agents = join(home, ".agents/skills/cafe");
    rmSync(agents);
    mkdirSync(agents);
    expect(linkSkill(src, home)[1]).toContain("skipped");
    expect(lstatSync(agents).isDirectory()).toBe(true);
    expect(unlinkSkill(src, home)).toEqual([`${claude} removed`, `${agents} (not cafe's link, left alone)`]);
    expect(linkSkill(src, home, { force: true })[1]).toContain("replaced a directory");
    expect(readlinkSync(agents)).toBe(src);
  });
});

describe("Codex rule", () => {
  it("finds the Codex home from CODEX_HOME or ~/.codex, and none when Codex was never set up", () => {
    const home = temp();
    expect(codexHome({}, home)).toBeUndefined();
    mkdirSync(join(home, ".codex"));
    expect(codexHome({}, home)).toBe(join(home, ".codex"));
    const custom = temp();
    expect(codexHome({ CODEX_HOME: custom }, home)).toBe(custom);
  });

  it("writes once, keeps identical bytes, rewrites its own stale file, and never touches a foreign one without --force", () => {
    const codex = temp();
    expect(writeCodexRule(codex, { dryRun: true })).toContain("would write");
    expect(codexRuleState(codex)).toBe("missing");
    expect(writeCodexRule(codex)).toContain("written; restart open Codex sessions");
    expect(readFileSync(codexRulePath(codex), "utf8")).toBe(CODEX_RULES);
    const first = statSync(codexRulePath(codex)).mtimeMs;
    expect(writeCodexRule(codex)).toContain("up to date");
    expect(statSync(codexRulePath(codex)).mtimeMs).toBe(first);
    writeFileSync(codexRulePath(codex), `${CODEX_RULES}# edited\n`);
    expect(codexRuleState(codex)).toBe("stale");
    expect(writeCodexRule(codex)).toContain("rewritten");
    writeFileSync(codexRulePath(codex), "prefix_rule(pattern=[\"cafe\"])\n");
    expect(codexRuleState(codex)).toBe("foreign");
    expect(writeCodexRule(codex)).toContain("not cafe's, skipped");
    expect(removeCodexRule(codex)).toContain("not cafe's, left alone");
    expect(readFileSync(codexRulePath(codex), "utf8")).toContain("prefix_rule(pattern=[\"cafe\"])");
    expect(writeCodexRule(codex, { force: true })).toContain("rewritten");
    expect(removeCodexRule(codex, { dryRun: true })).toContain("would be removed");
    expect(removeCodexRule(codex)).toContain("removed");
    expect(codexRuleState(codex)).toBe("missing");
    expect(removeCodexRule(codex)).toBeUndefined();
  });

  const codexBin = spawnSync("codex", ["--version"], { encoding: "utf8" });
  it.skipIf(codexBin.error !== undefined || codexBin.status !== 0)("allows only the Customer commands that ask and read (codex execpolicy check)", () => {
    const codex = temp();
    writeCodexRule(codex);
    const decide = (...argv: string[]) => {
      const r = spawnSync("codex", ["execpolicy", "check", "--rules", codexRulePath(codex), ...argv], { encoding: "utf8" });
      expect(r.status, r.stderr).toBe(0);
      return (JSON.parse(r.stdout) as { decision?: string }).decision ?? "none";
    };
    for (const sub of ["agents", "ask", "wait", "thread", "threads", "inbox", "search", "stats", "status"]) expect(decide("cafe", sub, "x"), sub).toBe("allow");
    for (const sub of ["answer", "cancel", "stop", "delete", "abandon-copy", "reply", "report", "daemon", "config", "team", "skill"]) expect(decide("cafe", sub, "x"), sub).toBe("none");
    expect(decide("cafe", "--json", "agents")).toBe("none"); // the skill puts --json after the subcommand
  });
});

describe("retired cafe MCP registrations", () => {
  it("finds Claude Code's and Codex's, tells ours (with trailing flags) from a foreign server, and removes only ours", () => {
    const home = temp();
    claudeConfig(home, { command: "/usr/bin/node", args: [...OURS_ARGS, "--operator"] });
    const { run, calls } = runner({ command: "/usr/bin/node", args: ["/elsewhere/other-server.js"] });
    const found = legacyMcp(home, run);
    expect(found).toEqual([
      { host: "claude", ours: true, command: "/usr/bin/node /x/cafe/packages/cli/bin/cafe.js mcp --operator" },
      { host: "codex", ours: false, command: "/usr/bin/node /elsewhere/other-server.js" },
    ]);
    expect(removeLegacyMcp(found[0]!, run, { dryRun: true })).toContain("would remove");
    expect(removeLegacyMcp(found[1]!, run)).toContain("did not write");
    expect(removeLegacyMcp(found[0]!, run)).toBe("claude: removed the retired cafe MCP server (claude mcp remove cafe -s user)");
    expect(calls.map((c) => c.join(" "))).toEqual(["codex mcp get cafe --json", "claude mcp remove cafe -s user"]);
  });

  it("sees nothing when neither host is installed or registered", () => {
    const home = temp();
    expect(legacyMcp(home, runner(undefined, { missing: true }).run)).toEqual([]);
    claudeConfig(home);
    expect(legacyMcp(home, runner().run)).toEqual([]);
  });

  it("reports a failed removal with the command to run", () => {
    const run: Runner = () => ({ status: 1, stderr: "boom\nno such server" });
    expect(removeLegacyMcp({ host: "codex", ours: true, command: "cafe mcp" }, run)).toBe("codex: could not remove the retired cafe MCP server: no such server; run `codex mcp remove cafe`");
  });
});

describe("cafe skill install / uninstall and the doctor's view", () => {
  it("installs links and the rule, migrates the MCP registrations, and the doctor is then quiet", () => {
    const home = temp();
    const src = join(home, "skill");
    mkdirSync(src);
    mkdirSync(join(home, ".codex"));
    claudeConfig(home, { command: "/usr/bin/node", args: OURS_ARGS });
    const codex = runner({ command: "cafe", args: ["mcp"] });
    const paths = { skillSrc: src, userHome: home, env: {}, run: codex.run };
    // Walkthrough P2-5: no skill for Codex yet, so a missing rule is not a problem of its own.
    expect(agentHostProblems(paths).map((p) => p.name)).toEqual(["mcp", "mcp"]);
    mkdirSync(join(home, ".agents/skills/cafe"), { recursive: true });
    expect(agentHostProblems(paths).map((p) => p.name)).toEqual(["mcp", "mcp", "rule"]);
    rmSync(join(home, ".agents/skills/cafe"), { recursive: true });
    const dry = installSkill(paths, { dryRun: true });
    expect(dry.join("\n")).toMatch(/would write[\s\S]*claude: would remove[\s\S]*codex: would remove/);
    expect(codexRuleState(join(home, ".codex"))).toBe("missing");
    const lines = installSkill(paths);
    expect(lines.join("\n")).toContain("claude: removed the retired cafe MCP server");
    expect(lines.join("\n")).toContain("codex: removed the retired cafe MCP server");
    expect(codexRuleState(join(home, ".codex"))).toBe("ours");
    // After removal the hosts no longer list it.
    claudeConfig(home);
    expect(agentHostProblems({ ...paths, run: runner().run })).toEqual([]);
    expect(uninstallSkill(paths)).toEqual([
      `${join(home, ".claude/skills/cafe")} removed`,
      `${join(home, ".agents/skills/cafe")} removed`,
      `${codexRulePath(join(home, ".codex"))} removed`,
    ]);
  });

  it("writes no rule where Codex was never set up", () => {
    const home = temp();
    const src = join(home, "skill");
    mkdirSync(src);
    const lines = installSkill({ skillSrc: src, userHome: home, env: {}, run: runner(undefined, { missing: true }).run });
    expect(lines).toContain("Codex: not set up here (no ~/.codex), no rule written");
  });
});

describe("cafe doctor", () => {
  it("warns about the retired MCP registration and the missing Codex rule, with cafe skill install as the next step", async () => {
    const { runDoctor } = await import("../packages/cli/src/doctor.ts");
    const home = temp();
    mkdirSync(join(home, ".codex"));
    // The skill is linked for Codex, so the rule it needs is missing.
    mkdirSync(join(home, ".agents/skills/cafe"), { recursive: true });
    claudeConfig(home, { command: "/usr/bin/node", args: OURS_ARGS });
    const fetchImpl = async () => { throw new Error("down"); };
    const { checks } = await runDoctor({ base: "http://127.0.0.1:1", home, userHome: home, cwd: home, fetchImpl, env: {}, run: runner().run });
    const warned = checks.filter((c) => c.name === "mcp" || c.name === "rule");
    expect(warned.map((c) => [c.name, c.level, c.next])).toEqual([
      ["mcp", "warn", "cafe skill install"],
      ["rule", "warn", "cafe skill install"],
    ]);
  });

  // Walkthrough P2-5: a clean machine that only runs headless Baristas has nothing to warn about.
  it("calls a missing skill, rule and pi extension optional (ok), not warnings", async () => {
    const { runDoctor } = await import("../packages/cli/src/doctor.ts");
    const home = temp();
    mkdirSync(join(home, ".codex"));
    mkdirSync(join(home, ".pi"));
    const fetchImpl = async () => { throw new Error("down"); };
    const { checks } = await runDoctor({ base: "http://127.0.0.1:1", home, userHome: home, cwd: home, fetchImpl, env: {}, run: runner().run, source: join(home, "ext.js") });
    expect(checks.find((c) => c.name === "rule")).toBeUndefined();
    expect(checks.find((c) => c.name === "skill")).toMatchObject({ level: "ok", detail: expect.stringContaining("optional"), next: "cafe skill install" });
    expect(checks.find((c) => c.name === "extension")).toMatchObject({ level: "ok", detail: expect.stringMatching(/^the cafe extension for pi is not installed \(optional: lets pi sessions you open in a terminal join cafe\)$/) });
  });
});
