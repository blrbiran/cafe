import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { Command } from "commander";
import { cafeHome, loadConfig } from "../../../daemon/src/config.ts";

import { api, base, cafeVersion, ensureDaemon, isLocalDaemon, out } from "../context.ts";
import { entryHere } from "../context.ts";
import { hostRunner, installSkill, uninstallSkill, type HostPaths } from "../agent-hosts.ts";

/** Round 92 (#319 v9 E2): the `maintenance` commands, registered by main.ts in their original order. */
export function registerMaintenance(program: Command): void {
  const here = entryHere();

const artifacts = program
  .command("artifacts")
  .description("report and collect attachment blobs no Thread points at");
type OrphanReport = { dir: string; files: string[]; bytes: number; waiting: { files: number; bytes: number } };
const waitingLine = (r: OrphanReport) => r.waiting.files
  ? `\n${r.waiting.files} upload(s) from the last hour, ${r.waiting.bytes} bytes, are not part of a conversation yet; if they are never sent, the daemon removes them by itself` : "";
artifacts
  .command("report")
  .description("list orphan attachment files (read-only)")
  .action(async () => {
    await ensureDaemon();
    const r = await api<OrphanReport>("/api/artifacts/orphans");
    out((r.files.length ? `${r.files.length} orphan file(s), ${r.bytes} bytes under ${r.dir}\n${r.files.join("\n")}` : `no orphan attachment files under ${r.dir}`) + waitingLine(r), r);
  });
artifacts
  .command("gc")
  .description("delete orphan attachment files an explicit person asked to reclaim")
  .option("--yes", "actually delete (without it, only reports)")
  .action(async (o) => {
    await ensureDaemon();
    if (!o.yes) {
      const r = await api<OrphanReport>("/api/artifacts/orphans");
      out((r.files.length ? `${r.files.length} orphan file(s), ${r.bytes} bytes would be removed; re-run with --yes` : "no orphan attachment files to remove") + waitingLine(r), r);
      return;
    }
    const r = await api<{ removed: number; bytes: number }>("/api/artifacts/orphans", { method: "DELETE" });
    out(`removed ${r.removed} orphan file(s), ${r.bytes} bytes`, r);
  });

program
  .command("doctor")
  .description("check daemon, identity, extension, skill and root; print the next command")
  .action(async () => {
    // #382: only an implicit target has to prove it is this Home's daemon; CAFE_DAEMON is a choice.
    const verifyHome = process.env.CAFE_DAEMON || !isLocalDaemon() ? undefined : cafeHome();
    const res = await (await import("../doctor.ts")).runDoctor({ base: base(), home: cafeHome(), verifyHome, cwd: process.cwd(), token: process.env.CAFE_TOKEN ?? loadConfig().token });
    const lines = res.checks.map((c) => `${c.level.padEnd(4)} ${c.name.padEnd(9)} ${c.detail}${c.next ? `\n     next: ${c.next}` : ""}`);
    lines.push((await import("../doctor.ts")).doctorSummary(res.checks));
    out(lines.join("\n"), { ok: res.ok, checks: res.checks });
    if (!res.ok) process.exitCode = 1;
  });

const skill = program
  .command("skill")
  .description("the cafe skill: how agents (Claude Code, Codex, Pi) use cafe through the CLI");
skill
  .command("install")
  .description("link it into ~/.claude/skills/cafe and ~/.agents/skills/cafe, let Codex run cafe's Customer commands outside its sandbox, and remove the retired cafe MCP server")
  .option("--dry-run", "print what would change")
  .option("--force", "replace an existing link, directory or Codex rule file cafe did not create")
  .action(async (o) => {
    // Round 171 (#27): the links point at this Home's skill link, which every daemon start repoints at
    // the release it runs; writing it first makes the install work with no daemon running.
    const paths = hostPaths(here);
    const { homeLinkPaths, refreshHomeLinks } = await import("../home-links.ts");
    const { defaultExtensionPath } = await import("../../../daemon/src/paths.ts");
    if (!o.dryRun) refreshHomeLinks(cafeHome(), { extension: defaultExtensionPath(), skill: paths.skillSrc, version: cafeVersion() });
    const lines = installSkill({ ...paths, skillSrc: homeLinkPaths(cafeHome()).skill }, { dryRun: !!o.dryRun, force: !!o.force });
    out(lines.join("\n"), { results: lines, dryRun: !!o.dryRun });
  });
skill
  .command("uninstall")
  .description("remove cafe's skill links and its Codex rule")
  .option("--dry-run", "print what would change")
  .action(async (o) => {
    const paths = hostPaths(here);
    const { homeLinkPaths } = await import("../home-links.ts");
    const lines = uninstallSkill({ ...paths, skillSrc: homeLinkPaths(cafeHome()).skill }, { dryRun: !!o.dryRun }, [paths.skillSrc]);
    out(lines.join("\n"), { results: lines, dryRun: !!o.dryRun });
  });
}

/** The skill shipped with this CLI: published package dist/cli.js → ../skills/cafe; repo packages/cli/src → ../../../skills/cafe. */
export function hostPaths(here: string): HostPaths {
  const skillSrc = [resolve(here, "../skills/cafe"), resolve(here, "../../../skills/cafe")].find((d) => existsSync(join(d, "SKILL.md")))!;
  const userHome = homedir();
  return { skillSrc, userHome, env: process.env, run: hostRunner(userHome, process.env) };
}
