/**
 * Round 160 (spec 2026-12-19 one Customer entry §3.4): an agent host gets cafe through the CLI and the
 * cafe skill. This module is everything `cafe skill install|uninstall` and `cafe doctor` need to know
 * about the hosts:
 * - the skill links (`~/.claude/skills/cafe`, `~/.agents/skills/cafe`);
 * - the Codex rule that lets cafe's Customer commands leave Codex's sandbox without a prompt (the
 *   sandbox blocks loopback TCP and Unix sockets, so the CLI cannot reach the daemon from inside it);
 * - the retired `cafe mcp` registrations to remove.
 * Paths and the process runner are injected so the tests never touch the person's real homes.
 */
import { lstatSync, mkdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";

export type Runner = (argv: string[]) => { error?: Error; status: number | null; stdout?: string; stderr?: string };

/** Runs a host's own CLI against `userHome` (so `codex` reads that home's config, never another one). */
export function hostRunner(userHome: string, env: Record<string, string | undefined>): Runner {
  const childEnv = { ...env, HOME: userHome, CODEX_HOME: env.CODEX_HOME || join(userHome, ".codex") };
  return (argv) => spawnSync(argv[0]!, argv.slice(1), { encoding: "utf8", timeout: 10_000, env: childEnv });
}

// ---- skill links ----

export function skillLinkTargets(userHome: string): string[] {
  return [join(userHome, ".claude/skills/cafe"), join(userHome, ".agents/skills/cafe")];
}

function lstatSafe(p: string) {
  try {
    return lstatSync(p);
  } catch {
    return undefined;
  }
}

/** Link `src` at each target. A stale link to another checkout is repointed; anything else needs --force. */
export function linkSkill(src: string, userHome: string, o: { dryRun?: boolean; force?: boolean } = {}): string[] {
  const done: string[] = [];
  for (const t of skillLinkTargets(userHome)) {
    const existing = lstatSafe(t);
    if (existing) {
      const isLink = existing.isSymbolicLink();
      const target = isLink ? readlinkSync(t) : undefined;
      if (target === src) {
        done.push(`${t} (already linked)`);
        continue;
      }
      if (isLink || o.force) {
        if (!o.dryRun) {
          rmSync(t, { recursive: !isLink, force: true });
          symlinkSync(src, t);
        }
        done.push(`${t} -> ${src} (${o.dryRun ? "would replace" : "replaced"} ${isLink ? `link to ${target}` : "a directory"})`);
        continue;
      }
      done.push(`${t} (exists, skipped — rerun with --force to replace)`);
      continue;
    }
    if (!o.dryRun) {
      mkdirSync(dirname(t), { recursive: true });
      symlinkSync(src, t);
    }
    done.push(o.dryRun ? `${t} -> ${src} (dry run)` : `${t} -> ${src}`);
  }
  return done;
}

/** Remove only links that point at this skill. */
export function unlinkSkill(src: string, userHome: string, o: { dryRun?: boolean } = {}): string[] {
  const done: string[] = [];
  for (const t of skillLinkTargets(userHome)) {
    const existing = lstatSafe(t);
    if (!existing) continue;
    if (!existing.isSymbolicLink() || readlinkSync(t) !== src) {
      done.push(`${t} (not cafe's link, left alone)`);
      continue;
    }
    if (!o.dryRun) rmSync(t, { force: true });
    done.push(`${t} ${o.dryRun ? "would be removed" : "removed"}`);
  }
  return done;
}

// ---- Codex rule ----

export const CODEX_RULE_HEADER = "# managed by cafe skill install";

/** Allowed outside the sandbox without a prompt: the Customer commands that only ask and read. */
export const CODEX_ALLOWED = ["agents", "ask", "wait", "thread", "threads", "inbox", "search", "stats", "status"] as const;

export const CODEX_RULES = `${CODEX_RULE_HEADER}
# cafe's Customer commands reach the local cafe daemon on 127.0.0.1, which Codex's sandbox blocks.
# Only commands that ask and read are allowed without a prompt; answer, cancel, stop, delete,
# reply, report and every admin command keep Codex's normal approval. Remove with: cafe skill uninstall
prefix_rule(
    pattern = ["cafe", [${CODEX_ALLOWED.map((c) => JSON.stringify(c)).join(", ")}]],
    decision = "allow",
    justification = "cafe Customer commands talk to the local cafe daemon on 127.0.0.1",
    match = ["cafe agents --json", "cafe ask \\"where do the tests live?\\"", "cafe thread T1 --order O1"],
    not_match = ["cafe answer T1 C1 yes", "cafe cancel T1", "cafe delete T1", "cafe daemon stop", "cafe config set token x", "cafe reply T1 --agent a x"],
)
`;

/** `$CODEX_HOME`, else `~/.codex`; undefined when Codex was never set up here. */
export function codexHome(env: Record<string, string | undefined>, userHome: string): string | undefined {
  const dir = env.CODEX_HOME || join(userHome, ".codex");
  try {
    return lstatSync(dir).isDirectory() ? dir : undefined;
  } catch {
    return undefined;
  }
}

export const codexRulePath = (home: string) => join(home, "rules", "cafe.rules");

export type RuleState = "missing" | "ours" | "stale" | "foreign";

export function codexRuleState(home: string): RuleState {
  let text: string;
  try {
    text = readFileSync(codexRulePath(home), "utf8");
  } catch {
    return "missing";
  }
  if (!text.startsWith(CODEX_RULE_HEADER)) return "foreign";
  return text === CODEX_RULES ? "ours" : "stale";
}

export function writeCodexRule(home: string, o: { dryRun?: boolean; force?: boolean } = {}): string {
  const path = codexRulePath(home);
  const state = codexRuleState(home);
  if (state === "ours") return `${path} (up to date)`;
  if (state === "foreign" && !o.force) return `${path} (exists and is not cafe's, skipped — rerun with --force to replace)`;
  if (o.dryRun) return `${path} (would ${state === "missing" ? "write" : "rewrite"})`;
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, CODEX_RULES, { mode: 0o644 });
  renameSync(tmp, path);
  return `${path} (${state === "missing" ? "written" : "rewritten"}; restart open Codex sessions to load it)`;
}

export function removeCodexRule(home: string, o: { dryRun?: boolean } = {}): string | undefined {
  const state = codexRuleState(home);
  if (state === "missing") return undefined;
  const path = codexRulePath(home);
  if (state === "foreign") return `${path} (not cafe's, left alone)`;
  if (!o.dryRun) rmSync(path, { force: true });
  return `${path} ${o.dryRun ? "would be removed" : "removed"}`;
}

// ---- retired `cafe mcp` registrations ----

/** The test the old installer used: a command line that runs cafe's `mcp` (trailing --as/--operator allowed). */
const OURS = /cafe(\.js)?\b.*\bmcp\b/;

export interface LegacyMcp {
  host: "claude" | "codex";
  ours: boolean;
  /** The registered command line, for the report. */
  command: string;
}

function commandLine(command: unknown, args: unknown): string {
  return [typeof command === "string" ? command : "", ...(Array.isArray(args) ? args.map(String) : [])].join(" ").trim();
}

/**
 * The `cafe` MCP servers registered at user scope. Claude Code: `~/.claude.json` (reading the file does
 * not start servers, unlike `claude mcp list`). Codex: `codex mcp get cafe --json` (does not start it).
 */
export function legacyMcp(userHome: string, run: Runner): LegacyMcp[] {
  const found: LegacyMcp[] = [];
  try {
    const config = JSON.parse(readFileSync(join(userHome, ".claude.json"), "utf8")) as { mcpServers?: Record<string, { command?: unknown; args?: unknown }> };
    const entry = config.mcpServers?.cafe;
    if (entry) {
      const command = commandLine(entry.command, entry.args);
      found.push({ host: "claude", ours: OURS.test(command), command });
    }
  } catch { /* no Claude Code config, or unreadable: nothing registered that we can see */ }
  const r = run(["codex", "mcp", "get", "cafe", "--json"]);
  if (!r.error && r.status === 0) {
    try {
      const entry = JSON.parse(r.stdout ?? "") as { transport?: { command?: unknown; args?: unknown } };
      const command = commandLine(entry.transport?.command, entry.transport?.args);
      if (command) found.push({ host: "codex", ours: OURS.test(command), command });
    } catch { /* an unexpected shape: report nothing rather than guess */ }
  }
  return found;
}

export function removeLegacyMcp(entry: LegacyMcp, run: Runner, o: { dryRun?: boolean } = {}): string {
  const argv = entry.host === "claude" ? ["claude", "mcp", "remove", "cafe", "-s", "user"] : ["codex", "mcp", "remove", "cafe"];
  const shown = argv.join(" ");
  if (!entry.ours) return `${entry.host}: an MCP server named cafe that cafe did not write (${entry.command}), left alone`;
  if (o.dryRun) return `${entry.host}: would remove the retired cafe MCP server (${shown})`;
  const r = run(argv);
  if (r.error || r.status !== 0) {
    return `${entry.host}: could not remove the retired cafe MCP server: ${(r.stderr || r.stdout || String(r.error ?? "")).trim().split("\n").at(-1)}; run \`${shown}\``;
  }
  return `${entry.host}: removed the retired cafe MCP server (${shown})`;
}

// ---- the two commands ----

export interface HostPaths {
  skillSrc: string;
  userHome: string;
  env: Record<string, string | undefined>;
  run: Runner;
}

/** `cafe skill install`: links, the Codex rule, and the retired MCP registrations removed. */
export function installSkill(p: HostPaths, o: { dryRun?: boolean; force?: boolean } = {}): string[] {
  const lines = linkSkill(p.skillSrc, p.userHome, o);
  const codex = codexHome(p.env, p.userHome);
  lines.push(codex ? writeCodexRule(codex, o) : "Codex: not set up here (no ~/.codex), no rule written");
  for (const entry of legacyMcp(p.userHome, p.run)) lines.push(removeLegacyMcp(entry, p.run, o));
  return lines;
}

/** `also`: other sources a link may still point at (links made before Round 171 point at an install's skill). */
export function uninstallSkill(p: HostPaths, o: { dryRun?: boolean } = {}, also: string[] = []): string[] {
  const lines = [p.skillSrc, ...also].flatMap((src) => unlinkSkill(src, p.userHome, o));
  const codex = codexHome(p.env, p.userHome);
  const rule = codex ? removeCodexRule(codex, o) : undefined;
  if (rule) lines.push(rule);
  return lines.length ? lines : ["nothing to remove"];
}

/** `cafe doctor`: what still needs `cafe skill install`. */
export function agentHostProblems(p: Omit<HostPaths, "skillSrc">): Array<{ name: string; detail: string }> {
  const problems: Array<{ name: string; detail: string }> = [];
  for (const entry of legacyMcp(p.userHome, p.run)) {
    if (entry.ours) problems.push({ name: "mcp", detail: `${entry.host} still registers the retired cafe MCP server; agents now use the cafe skill` });
  }
  const codex = codexHome(p.env, p.userHome);
  if (codex) {
    const state = codexRuleState(codex);
    // Walkthrough P2-5: the rule serves the skill (Codex sessions running cafe); without the skill for
    // Codex a missing rule changes nothing, and the doctor's optional skill line already says how to add both.
    if (state === "stale" || (state === "missing" && lstatSafe(skillLinkTargets(p.userHome)[1]!))) {
      problems.push({ name: "rule", detail: `Codex rule ${state === "missing" ? "missing" : "out of date"} (${codexRulePath(codex)}): Codex's sandbox cannot reach the cafe daemon without it` });
    }
  }
  return problems;
}
