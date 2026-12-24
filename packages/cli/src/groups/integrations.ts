import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join, sep } from "node:path";
import { Argument, Command, Option } from "commander";
import { MAX_TIMER_MS, type AgentRecord } from "@cafe/protocol";
import { cafeHome } from "../../../daemon/src/config.ts";
import { defaultExtensionPath } from "../../../daemon/src/paths.ts";
import { findExecutable } from "../../../daemon/src/proc/executable.ts";
import { homeLinkPaths, refreshHomeLinks } from "../home-links.ts";
import { hostPaths } from "./maintenance.ts";
import { PRESETS, presetCommand, serve } from "../serve.ts";
import { replacedItself } from "../self-replace.ts";
import {
  type ExtensionAction, type ExtensionOutcome, describePiInstall, extensionFreshness, freshnessAdvice, loadsExtension,
  installPiExtension, ompExtensionState, piExtensionState, piSettingsPath, removePiExtension, summarizeProcessError, updateOmpExtension,
} from "../extension.ts";
import { COMMAND_AGENTS, commandsStatus, installClaudeCommand, uninstallClaudeCommand } from "../commands.ts";
import { MARKETPLACE as CLAUDE_MARKETPLACE, PLUGIN as CLAUDE_PLUGIN } from "../claude-plugin.ts";
import { CliError, PlainCliError } from "../errors.ts";
import { DependentOption, usageError } from "../usage.ts";
import { integerOption } from "../numeric-options.ts";

import { api, base, cafeVersion, ensureDaemon, out } from "../context.ts";
import { entryHere } from "../context.ts";

const EXTENSION_AGENTS = ["pi", "omp"] as const;

function validateAgent(agent: string, choices: readonly string[]): void {
  if (!choices.includes(agent)) {
    throw new PlainCliError("bad_request", `--agent must be ${choices.slice(0, -1).join(", ")} or ${choices.at(-1)}`);
  }
}

function updatePiExtension(action: ExtensionAction, home: string, source: string, entry: string, dryRun?: boolean): ExtensionOutcome {
  try {
    if (action === "uninstall") {
      const r = removePiExtension(home, source);
      // #314: both lists pi loads from; naming them shows the uninstall was complete.
      const from = [...(r.removed.extensions ? ["extensions"] : []), ...(r.removed.packages ? ["packages"] : [])].join(" and ");
      return { ok: true, detail: r.changed ? `removed from ${from} in ${r.settingsPath}` : "not installed" };
    }
    const r = installPiExtension(home, source, { dryRun, entry });
    // #313: replace an old entry or drop it when the package form already loads cafe.
    const installed = `already installed via ${r.via.join(" and ")}`;
    if (r.migratedFrom && r.alreadyInstalled) {
      return { ok: true, detail: `${dryRun ? "would remove" : "removed"} the old entry ${r.migratedFrom} from ${r.settingsPath} (${installed})` };
    }
    if (r.migratedFrom) {
      return { ok: true, detail: `${dryRun ? "would replace" : "replaced"} the old entry ${r.migratedFrom} with ${entry} in ${r.settingsPath}` };
    }
    return { ok: true, detail: r.alreadyInstalled ? installed : `${dryRun ? "would add" : "added"} ${entry} to ${r.settingsPath}` };
  } catch (error) {
    return {
      ok: false,
      detail: summarizeProcessError(error instanceof Error ? error.message : String(error)),
      next: `check ${piSettingsPath(home)} and its permissions, then retry`,
    };
  }
}

function updateExtensions(action: ExtensionAction, opts: { agent?: string; dryRun?: boolean; force?: boolean }): void {
  if (opts.agent !== undefined) validateAgent(opts.agent, [...EXTENSION_AGENTS, "all"]);
  const userHome = homedir();
  // Resolve relative PATH entries as the child process does. A Pi settings file also counts
  // as an existing setup, and --agent pi can prepare settings before Pi is on PATH.
  const cwd = process.cwd();
  const path = (process.env.PATH ?? "/usr/bin:/bin").split(delimiter)
    .map((dir) => isAbsolute(dir) ? dir : `${cwd}${sep}${dir}`)
    .join(delimiter);
  const targets = EXTENSION_AGENTS
    .filter((agent) => opts.agent === undefined || opts.agent === "all" || opts.agent === agent)
    .map((agent) => ({
      agent,
      present: (agent === "pi" && (opts.agent === "pi" || existsSync(piSettingsPath(userHome)))) || !!findExecutable(agent, path),
    }))
    .filter(({ present }) => opts.agent !== undefined || present);

  const home = cafeHome();
  const source = defaultExtensionPath();
  const links = homeLinkPaths(home);
  let preparationFailure: ExtensionOutcome | undefined;
  // Round 171 (#27): both hosts load this Home's link, which follows the daemon's release.
  if (action === "install" && !opts.dryRun && targets.some(({ present }) => present)) {
    try {
      refreshHomeLinks(home, { extension: source, skill: hostPaths(entryHere()).skillSrc, version: cafeVersion() });
    } catch (error) {
      preparationFailure = {
        ok: false,
        detail: summarizeProcessError(error instanceof Error ? error.message : String(error)),
        next: `check the Cafe Home at ${home} and its permissions, then retry`,
      };
    }
  }

  const results = targets.map(({ agent, present }) => {
    if (!present) {
      const runtime = agent === "pi" ? "Pi" : "oh-my-pi";
      return { agent, ok: false as const, detail: `${agent} not found on PATH`, next: `install ${runtime} or put ${agent} on PATH, then retry` };
    }
    if (preparationFailure) return { agent, ...preparationFailure };
    const outcome = agent === "pi"
      ? updatePiExtension(action, userHome, source, links.extension, opts.dryRun)
      : updateOmpExtension(action, links.extensionDir, opts);
    return { agent, ...outcome };
  });
  const ok = results.every((r) => r.ok);
  if (!ok) process.exitCode = 1;
  const lines = results.map((r) => r.ok ? `${r.agent}: ${r.detail}` : `${r.agent}: failed: ${r.detail}\n  next: ${r.next}`);
  out(lines.join("\n") || `No pi or omp runtime found. Nothing to ${action}.`, { ok, results, ...(opts.dryRun ? { dryRun: true } : {}) });
}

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
      if (r.error) throw new PlainCliError("claude_not_found", `${cmd[0]} not found\nnext: install Claude Code, then run this again`);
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
    let failed = 0;
    for (const cmd of [
      ["claude", "plugin", "uninstall", `${CLAUDE_PLUGIN}@${CLAUDE_MARKETPLACE}`],
      ["claude", "plugin", "marketplace", "remove", CLAUDE_MARKETPLACE],
    ]) {
      const r = spawnSync(cmd[0]!, cmd.slice(1), { encoding: "utf8" });
      if (r.error) throw new CliError("not_found", `${cmd[0]} not found on PATH, so the plugin was not removed\nnext: put ${cmd[0]} on PATH, then retry`);
      const msg = (r.stderr || r.stdout || "").trim().split("\n").at(-1) ?? "";
      // Nothing left to remove is what the person asked for.
      const ok = r.status === 0 || (r.status === 1 && /\b(?:plugin|marketplace)\b.*\bnot (?:installed|found)\b/i.test(msg));
      if (!ok) failed++;
      results.push(`${ok ? (r.status === 0 ? "ok" : "ok (already removed)") : `failed: ${msg}`}  ${cmd.join(" ")}`);
    }
    if (failed) {
      process.exitCode = 1;
      results.push("Check `claude plugin list`, then rerun `cafe claude uninstall`.");
    }
    out(results.join("\n"), { results, failed });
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
  .addArgument(new Argument("<event>").choices(["start", "end"]))
  .requiredOption("--thread <id>", "the Codex thread")
  .requiredOption("--dir <dir>", "the session's working directory")
  .requiredOption("--at <ms>", "when the hook ran", integerOption(0))
  .option("--parent <pid:lstart>", "the Codex process that ran the hook")
  .action(async (event: string, o) => {
    const say = (m: string) => console.log(`[${new Date().toISOString()}] ${event} ${o.thread}: ${m}`);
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
  .addOption(new Option("--exec <cmd>", "shell command; use {prompt_file} to get the prompt as a file instead of stdin").conflicts("preset"))
  .option("--preset <name>", `ready-made command: ${Object.keys(PRESETS).join(", ")} (read-only unless --write)`)
  .option("--dir <dir>", "directory whose .cafe gives the identity (and where the command runs)", process.cwd())
  .addOption(new DependentOption("--write", "with --preset: let the agent edit files in --dir (default: read-only)").needs("preset"))
  .option("--timeout <ms>", "kill the command after this long (0 or not given: no limit)", integerOption(0, MAX_TIMER_MS))
  .action(async (o, command: Command) => {
    const cmd = o.exec ?? (o.preset ? presetCommand(o.preset, !!o.write) : undefined);
    if (!cmd) throw usageError(command, `give --exec "<cmd>" or --preset ${Object.keys(PRESETS).join("|")}`);
    if (!replacedItself()) await ensureDaemon(); // see session-host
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
  .description("install the extension for detected pi / omp runtimes")
  .option("--agent <name>", "pi, omp or all (omit to use detected runtimes)")
  .option("--dry-run", "print what would change without writing")
  .option("--force", "reinstall / relink")
  .action((o) => updateExtensions("install", o));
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
  .description("remove the extension from detected pi / omp runtimes")
  .option("--agent <name>", "pi, omp or all (omit to use detected runtimes)")
  .action((o) => updateExtensions("uninstall", o));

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
  .requiredOption("--agent <agent>", COMMAND_AGENTS.join(" | "))
  .option("--dry-run", "print what would change")
  .option("--force", "replace a command file cafe does not own")
  .action((o) => {
    validateAgent(o.agent, COMMAND_AGENTS);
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
  .requiredOption("--agent <agent>", COMMAND_AGENTS.join(" | "))
  .action((o) => {
    validateAgent(o.agent, COMMAND_AGENTS);
    if (o.agent !== "claude") {
      out(`${o.agent} has no cafe-managed command file; ${o.agent === "codex" ? "$cafe comes from the skill" : "/cafe comes from the extension"}.`, { agent: o.agent, removed: false });
      return;
    }
    const r = uninstallClaudeCommand(homedir());
    out(r.removed ? `removed ${r.path}` : `${r.path} was not installed`, r);
  });
}
