import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { type AgentRecord } from "@cafe/protocol";
import { cafeHome } from "../../../daemon/src/config.ts";
import { defaultExtensionPath } from "../../../daemon/src/paths.ts";
import { homeLinkPaths, refreshHomeLinks } from "../home-links.ts";
import { hostPaths } from "./maintenance.ts";
import { PRESETS, presetCommand, serve } from "../serve.ts";
import { describePiInstall, extensionFreshness, freshnessAdvice, loadsExtension, installPiExtension, ompExtensionCommand, ompExtensionState, piExtensionState, removePiExtension, summarizeProcessError } from "../extension.ts";
import { commandsStatus, installClaudeCommand, uninstallClaudeCommand } from "../commands.ts";
import { MARKETPLACE as CLAUDE_MARKETPLACE, PLUGIN as CLAUDE_PLUGIN } from "../claude-plugin.ts";

import { api, base, cafeVersion, ensureDaemon, out } from "../context.ts";
import { entryHere } from "../context.ts";

/** Round 92 (#319 v9 E2): the `integrations` commands, registered by main.ts in their original order. */
export function registerIntegrations(program: Command): void {
  const here = entryHere();

const claudeCmd = program.command("claude").description("the cafe Claude Code plugin: running Claude Code sessions answer questions for their directory's .cafe");
claudeCmd
  .command("install")
  .description("install the cafe plugin into Claude Code (user scope, from a local marketplace in CAFE_HOME)")
  .option("--dry-run", "print what would be written and run")
  .action(async (o) => {
    const plan = (await import("../claude-plugin.ts")).claudePluginPlan(cafeHome(), [process.execPath, join(here, "..", "bin", "cafe.js")]);
    const shown = plan.commands.map((c) => c.join(" "));
    if (o.dryRun) return out([`write ${plan.marketplace} (plugin from ${(await import("../claude-plugin.ts")).pluginSource()}, cafe.json argv ${plan.argv.join(" ")})`, ...shown].join("\n"), { ...plan, dryRun: true });
    (await import("../claude-plugin.ts")).writeClaudePlugin(plan);
    const results: string[] = [`wrote ${plan.marketplace}`];
    let failed = 0;
    for (const cmd of plan.commands) {
      const r = spawnSync(cmd[0]!, cmd.slice(1), { encoding: "utf8" });
      const msg = (r.stderr || r.stdout || "").trim().split("\n").at(-1) ?? "";
      if (r.error) throw new Error(`${cmd[0]} not found; install Claude Code first`);
      const ok = r.status === 0 || /already/i.test(msg);
      if (!ok) failed++;
      results.push(`${ok ? (r.status === 0 ? "ok" : "ok (already)") : `failed: ${msg}`}  ${cmd.join(" ")}`);
    }
    if (failed) {
      // `claude plugin ...` failing means the plugin is NOT registered; a bare exit 0 hid that (#55).
      process.exitCode = 1;
      results.push(
        `${failed} of ${plan.commands.length} claude plugin command(s) failed; the plugin is not registered.`,
        "Check `claude plugin list`; if Claude Code itself is broken, reinstall it, then rerun `cafe claude install`.",
      );
    } else {
      results.push("New Claude Code sessions in a directory with a Barista .cafe now answer cafe questions; in open sessions run /reload-plugins. /cafe-barista off pauses a session.");
    }
    out(results.join("\n"), { ...plan, results, failed });
  });
claudeCmd
  .command("uninstall")
  .description("remove the cafe plugin from Claude Code")
  .action(() => {
    const results: string[] = [];
    for (const cmd of [
      ["claude", "plugin", "uninstall", `${CLAUDE_PLUGIN}@${CLAUDE_MARKETPLACE}`],
      ["claude", "plugin", "marketplace", "remove", CLAUDE_MARKETPLACE],
    ]) {
      const r = spawnSync(cmd[0]!, cmd.slice(1), { encoding: "utf8" });
      results.push(`${r.status === 0 ? "ok" : `failed: ${(r.stderr || r.stdout || String(r.error)).trim().split("\n").at(-1)}`}  ${cmd.join(" ")}`);
    }
    out(results.join("\n"), results);
  });

// Round 162 (spec 2026-12-19 codex session join): a person's Codex TUI sessions join cafe by themselves.
const codexHookArgv = () => [process.execPath, join(here, "..", "bin", "codex-hook.mjs")];
const codexCmd = program.command("codex").description("Codex sessions in a directory with a Barista .cafe answer cafe questions (a hook Codex runs)");
codexCmd
  .command("install")
  .description("add cafe's session hook to Codex ($CODEX_HOME/hooks.json); Codex asks you to trust it once")
  .option("--dry-run", "print the hooks file that would be written")
  .action(async (o) => {
    const { codexHookPlan, installCodexHook } = await import("../codex-hook.ts");
    const plan = codexHookPlan(cafeHome(), codexHookArgv());
    const r = installCodexHook(cafeHome(), plan, !!o.dryRun);
    if (o.dryRun) return out(`would write ${r.hooksFile}:\n${r.text}`, { ...r, dryRun: true });
    out([
      `added cafe's session hook to ${r.hooksFile} (${r.command})`,
      "Codex asks you to review the new hooks the next time it starts: choose Trust all and continue (or review them).",
      "A Codex session in a directory with a Barista .cafe then joins cafe at its first message and leaves when it closes.",
      "cafe barista stop --dir <dir> takes a session out; cafe codex uninstall stops sessions joining.",
    ].join("\n"), r);
  });
codexCmd
  .command("uninstall")
  .description("remove cafe's session hook from Codex")
  .action(async () => {
    const { codexHookPlan, uninstallCodexHook } = await import("../codex-hook.ts");
    const r = uninstallCodexHook(codexHookPlan(cafeHome(), codexHookArgv()));
    out(r.removed ? `removed cafe's session hook from ${r.hooksFile}` : `cafe's session hook was not in ${r.hooksFile}`, r);
  });
codexCmd
  .command("session", { hidden: true })
  .description("a Codex session started or ended (run by the Codex hook)")
  .argument("<event>", "start or end")
  .requiredOption("--thread <id>", "the Codex thread")
  .requiredOption("--dir <dir>", "the session's working directory")
  .requiredOption("--at <ms>", "when the hook ran", Number)
  .option("--parent <pid:lstart>", "the Codex process that ran the hook")
  .action(async (event: string, o) => {
    const say = (m: string) => console.log(`[${new Date().toISOString()}] ${event} ${o.thread}: ${m}`);
    if (event !== "start" && event !== "end") throw new Error("event must be start or end");
    if (event === "start") {
      // Only a person's TUI session joins: `codex exec` and cafe's own threads fire the same hook.
      const { CodexTuiEngine } = await import("../bridge/codex-tui.ts");
      const engine = new CodexTuiEngine({ dir: o.dir, access: "read-only" });
      const check = await engine.tuiSession(o.thread).finally(() => engine.close());
      if (!check.tui) return say(`${check.why}; not joining`);
    }
    const sep = typeof o.parent === "string" ? o.parent.indexOf(":") : -1;
    const parent = sep > 0 ? { pid: Number(o.parent.slice(0, sep)), lstart: o.parent.slice(sep + 1) } : undefined;
    if (!process.env.CAFE_DAEMON) await ensureDaemon();
    const r = await api<{ joined: boolean; member?: string; reason?: string }>("/api/codex-session", {
      method: "POST",
      body: JSON.stringify({ event, thread: o.thread, dir: o.dir, at: o.at, ...(parent ? { parent } : {}) }),
    });
    say(r.joined ? `joined as ${r.member}` : `${r.member ? `${r.member}: ` : ""}${r.reason ?? "no change"}`);
  });

program
  .command("serve")
  .description("be a Barista by running a command per question (prompt on stdin, answer on stdout)")
  .option("--exec <cmd>", "shell command; use {prompt_file} to get the prompt as a file instead of stdin")
  .option("--preset <name>", `ready-made command: ${Object.keys(PRESETS).join(", ")} (read-only unless --write)`)
  .option("--dir <dir>", "directory whose .cafe gives the identity (and where the command runs)", process.cwd())
  .option("--write", "with --preset: let the agent edit files in --dir (default: read-only)")
  .option("--timeout <ms>", "kill the command after this long (default: no limit)", Number)
  .action(async (o) => {
    if (o.write && !o.preset) throw new Error("--write is for --preset; a custom --exec command defines its own access");
    const cmd = o.exec ?? (o.preset ? presetCommand(o.preset, !!o.write) : undefined);
    if (!cmd) throw new Error(`pass --exec "<cmd>" or --preset ${Object.keys(PRESETS).join("|")}`);
    await ensureDaemon();
    const { stop } = await serve({ exec: cmd, dir: o.dir, daemon: base().replace(/^https?:\/\//, ""), token: process.env.CAFE_TOKEN, timeoutMs: o.timeout });
    const quit = () => {
      stop();
      process.exit(0);
    };
    process.on("SIGINT", quit);
    process.on("SIGTERM", quit);
  });

program
  .command("pi-extension-path")
  .description("print the path of the cafe pi extension (for `pi -e` / `omp -e` or the extensions list)")
  .action(() => out(defaultExtensionPath(), { path: defaultExtensionPath() }));

const extension = program.command("extension").description("install the cafe extension so new pi / omp sessions load it automatically");
extension
  .command("install")
  .description("add the extension to pi's settings and link it with omp")
  .option("--agent <name>", "pi, omp or all", "all")
  .option("--dry-run", "print what would change without writing")
  .option("--force", "reinstall / relink")
  .action((o) => {
    if (!["pi", "omp", "all"].includes(o.agent)) throw new Error("--agent must be pi, omp or all");
    const source = defaultExtensionPath();
    // Round 171 (#27): pi and omp load this Home's link, which every daemon start points at the release
    // it runs; installing writes the link first, so it works with no daemon running.
    const links = homeLinkPaths(cafeHome());
    if (!o.dryRun) refreshHomeLinks(cafeHome(), { extension: source, skill: hostPaths(entryHere()).skillSrc, version: cafeVersion() });
    const chosen = (o.agent === "all" ? ["pi", "omp"] : [o.agent]) as ("pi" | "omp")[];
    const results: string[] = [];
    for (const agent of chosen) {
      if (agent === "pi") {
        const r = installPiExtension(homedir(), source, { dryRun: o.dryRun, entry: links.extension });
        // #313: an old src/index.ts entry is replaced (or dropped when the package form already loads cafe).
        const migrate = r.migratedFrom
          ? r.alreadyInstalled
            ? `${o.dryRun ? "would remove" : "removed"} the old entry ${r.migratedFrom} from ${r.settingsPath} (already installed via ${r.via.join(" and ")})`
            : `${o.dryRun ? "would replace" : "replaced"} the old entry ${r.migratedFrom} with ${links.extension} in ${r.settingsPath}`
          : undefined;
        results.push(`pi: ${migrate ?? (r.alreadyInstalled ? `already installed via ${r.via.join(" and ")}` : o.dryRun ? `would add ${links.extension} to ${r.settingsPath}` : `added ${links.extension} to ${r.settingsPath}`)}`);
      } else {
        const cmd = ompExtensionCommand("install", links.extensionDir, { dryRun: o.dryRun, force: o.force });
        if (o.dryRun) {
          results.push(`omp: would run ${cmd.join(" ")}`);
          continue;
        }
        const r = spawnSync(cmd[0]!, cmd.slice(1), { encoding: "utf8" });
        results.push(`omp: ${r.error ? "omp not found on PATH" : r.status === 0 ? "installed" : `failed: ${summarizeProcessError(r.stderr ?? "", r.stdout ?? "")}`}`);
      }
    }
    out(results.join("\n"), results);
  });
extension
  .command("status")
  .description("show whether pi / omp load the cafe extension")
  .action(async () => {
    const source = defaultExtensionPath();
    const pi = piExtensionState(homedir(), source);
    const omp = ompExtensionState(source);
    const fresh = source ? extensionFreshness(source) : undefined;
    // #222: a terminal running an extension older than this CLI behaves like the old build; show the
    // extension's build time so that is visible rather than guessed from behaviour.
    const built = fresh && !fresh.missing && fresh.mtime ? ` (built ${new Date(fresh.mtime).toLocaleString()})` : fresh?.missing ? " (file missing)" : "";
    // #222: whether a registered member is older than the file, and what to do about it, needs the
    // members' start times — which the stale flag alone (never set here) could not tell.
    let advice: string | undefined;
    if (fresh?.mtime) {
      const agents = await api<AgentRecord[]>("/api/agents").catch(() => [] as AgentRecord[]);
      // #222/#268: the process start only; an older client without it is reported as unknown.
      advice = freshnessAdvice(fresh, agents.filter(loadsExtension).map((a) => ({ mode: a.mode, startedAt: a.processStartedAt ?? undefined })));
    }
    const lines = [
      // #314: pi loads cafe from extensions[] and/or packages[]; say which. #313: an old entry is named.
      `pi:  ${describePiInstall(pi)} (${pi.settingsPath})`,
      `omp: ${omp.available ? (omp.installed ? "installed" : "not installed") : `unavailable (${omp.detail})`}`,
      ...(omp.available ? [] : ["     next: run `omp --version`; reinstall @oh-my-pi/pi-coding-agent"]),
      ...(source ? [`extension: ${source}${built}`] : []),
      ...(advice ? [`     ${advice}`] : []),
    ];
    out(lines.join("\n"), { source, fresh, pi, omp });
  });
extension
  .command("uninstall")
  .description("remove the extension from pi's settings and unlink it from omp")
  .option("--agent <name>", "pi, omp or all", "all")
  .action((o) => {
    if (!["pi", "omp", "all"].includes(o.agent)) throw new Error("--agent must be pi, omp or all");
    const source = defaultExtensionPath();
    const links = homeLinkPaths(cafeHome());
    const chosen = (o.agent === "all" ? ["pi", "omp"] : [o.agent]) as ("pi" | "omp")[];
    const results: string[] = [];
    for (const agent of chosen) {
      if (agent === "pi") {
        const r = removePiExtension(homedir(), source);
        // #314: both lists pi loads from; naming them shows the uninstall was complete.
        const from = [...(r.removed.extensions ? ["extensions"] : []), ...(r.removed.packages ? ["packages"] : [])].join(" and ");
        results.push(`pi: ${r.changed ? `removed from ${from} in ${r.settingsPath}` : "not installed"}`);
      } else {
        const cmd = ompExtensionCommand("uninstall", links.extensionDir, {});
        const r = spawnSync(cmd[0]!, cmd.slice(1), { encoding: "utf8" });
        results.push(`omp: ${r.error ? "omp not found on PATH" : r.status === 0 ? "uninstalled" : `failed: ${(r.stderr || r.stdout).trim().split("\n").at(-1)}`}`);
      }
    }
    out(results.join("\n"), results);
  });

const commandsCmd = program.command("commands").description("slash-command entry points for pi / omp / Claude Code / Codex");
commandsCmd
  .command("status")
  .description("show each host's /cafe or $cafe entry point and whether it is installed")
  .action(async () => {
    const rows = commandsStatus({ userHome: homedir(), claudePlugin: (await import("../claude-plugin.ts")).claudePluginState() });
    out(rows.map((r) => `${r.agent.padEnd(7)} ${r.entry.padEnd(10)} ${r.status.padEnd(11)} ${r.detail}`).join("\n"), rows);
  });

commandsCmd
  .command("install")
  .description("install the /cafe command for Claude Code (agents/ask/status/thread, same as pi/omp; replaces the old /cafe-ask)")
  .requiredOption("--agent <agent>", "pi | omp | claude | codex")
  .option("--dry-run", "print what would change")
  .option("--force", "replace a command file cafe does not own")
  .action((o) => {
    if (o.agent !== "claude") {
      const hint = o.agent === "codex" ? "Codex uses the `$cafe` skill: run `cafe skill install`." : `${o.agent} gets /cafe from the cafe extension: run \`cafe extension install --agent ${o.agent}\`.`;
      out(hint, { agent: o.agent, manual: true });
      return;
    }
    const r = installClaudeCommand(homedir(), { dryRun: o.dryRun, force: o.force });
    const action = r.dryRun ? "would write" : "wrote";
    const replaced = r.replaced ? `\nreplaced:\n${r.replaced}` : "";
    out(`${action} ${r.path}${r.dryRun ? " (dry run)" : ""}${replaced}`, r);
  });

commandsCmd
  .command("uninstall")
  .description("remove the /cafe command file (never a person's own command)")
  .requiredOption("--agent <agent>", "pi | omp | claude | codex")
  .action((o) => {
    if (o.agent !== "claude") {
      out(`${o.agent} has no cafe-managed command file; ${o.agent === "codex" ? "$cafe comes from the skill" : "/cafe comes from the extension"}.`, { agent: o.agent, removed: false });
      return;
    }
    const r = uninstallClaudeCommand(homedir());
    out(r.removed ? `removed ${r.path}` : `${r.path} was not installed`, r);
  });
}
