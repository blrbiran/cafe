#!/usr/bin/env node
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Command, CommanderError } from "commander";
// Round 92 (#319 v9 E2): the `cafe` entry. Shared helpers live in ./context.ts and each command group in
// ./groups/*.ts; this file builds the program, registers the groups in their original order (help and
// the unknown-command suggestions follow registration order; tests/cli-command-tree.test.ts pins it),
// and parses. Group modules import heavy daemon code lazily inside their commands.
import { addConnectorCommands } from "./connector.ts";

import { base, cafeVersion, initEntry, out, setJsonOut, similar } from "./context.ts";

import { registerSetup } from "./groups/setup.ts";
import { registerUpdate } from "./groups/update.ts";
import { registerDaemon } from "./groups/daemon.ts";
import { registerOrders } from "./groups/orders.ts";
import { registerCore } from "./groups/core.ts";
import { registerNames } from "./groups/names.ts";
import { registerRoot } from "./groups/root.ts";
import { registerConfig } from "./groups/config.ts";
import { registerBarista } from "./groups/barista.ts";
import { registerTeam } from "./groups/team.ts";
import { registerSessions } from "./groups/sessions.ts";
import { registerIntegrations } from "./groups/integrations.ts";
import { registerMaintenance } from "./groups/maintenance.ts";

const here = dirname(fileURLToPath(import.meta.url));
initEntry({ main: fileURLToPath(import.meta.url), here });

const program = new Command("cafe")
  .description("cafe: route a message to the agent(s) on the network that can answer it")
  .version(cafeVersion(), "-V, --version")
  .option("--json", "machine-readable output")
  .hook("preAction", (cmd) => {
    setJsonOut(!!cmd.opts().json);
  });

program.addHelpText(
  "after",
  `
Quick start:
  cafe init                                  create a .cafe identity in this directory
  cafe daemon start --root                   run this machine as the Root daemon
  cafe extension install                     load the cafe extension in new pi / omp sessions
  cafe skill install                         register the cafe skill for Claude Code / Codex
  cafe mcp install                           let Claude Code / Codex ask questions as a Customer
  cafe barista start --dir <dir>             a pi/omp Barista for that directory
  cafe config set router.model <provider/model>   optional: LLM routing
  open http://127.0.0.1:4777/                the web UI
`,
);

registerSetup(program);
registerUpdate(program);
registerDaemon(program);
registerOrders(program);
registerCore(program);
registerNames(program);
registerRoot(program);
registerConfig(program);
registerBarista(program);
registerTeam(program);
registerSessions(program);
registerIntegrations(program);
registerMaintenance(program);

// Out-of-process Customer connectors live in their own namespace, separate from
// the pi/omp Barista extensions (`cafe extension`).
addConnectorCommands(program, out, base);

// --json is read from argv here because an error can happen before any action's preAction hook
// sets the JSON flag (a misspelt command never reaches one).
const WANTS_JSON = process.argv.slice(2).includes("--json");

/** Under --json every failure is one JSON object on stdout (#87); otherwise text on stderr. */
function fail(error: string, message: string, extra: { suggestions?: string[]; hint?: string } = {}): never {
  if (WANTS_JSON) {
    console.log(JSON.stringify({ error, message, ...(extra.suggestions ? { suggestions: extra.suggestions } : {}) }));
  } else {
    console.error(`cafe: ${message}${extra.hint ? `\n${extra.hint}` : ""}`);
  }
  process.exit(1);
}

// Commander falls back to the top-level help (exit 0) for `cafe <typo> --help`.
// Check the first positional ourselves so a misspelt command always fails.
const commandNames = new Set(program.commands.flatMap((c) => [c.name(), ...c.aliases()]));
for (const arg of process.argv.slice(2)) {
  if (["--json", "-V", "--version", "-h", "--help"].includes(arg) || arg.startsWith("-")) continue;
  if (arg !== "help" && !commandNames.has(arg)) {
    const suggestions = similar(arg, program.commands.map((c) => c.name()));
    fail("unknown_command", `unknown command '${arg}'`, {
      suggestions,
      hint: `${suggestions.length ? `  did you mean: ${suggestions.map((n) => `cafe ${n}`).join(", ")}\n` : ""}next: cafe --help`,
    });
  }
  break;
}

// Commander's own parse errors (a misspelt subcommand, a missing argument) become JSON under
// --json instead of plain text. Text mode keeps Commander's wording, including "Did you mean".
if (WANTS_JSON) {
  const quiet = (c: Command): void => {
    c.exitOverride();
    c.configureOutput({ writeErr: () => {}, outputError: () => {} });
    c.commands.forEach(quiet);
  };
  quiet(program);
}

// Accept the documented `thread show <id>` spelling alongside `thread <id>`.
const argv = process.argv.slice(2);
const commandIndex = argv.findIndex((arg) => !arg.startsWith("-"));
if (argv[commandIndex] === "thread" && argv[commandIndex + 1] === "show") argv.splice(commandIndex + 1, 1);
program.parseAsync(argv, { from: "user" }).catch((err) => {
  if (err instanceof CommanderError) {
    if (err.exitCode === 0) process.exit(0); // --help / --version under exitOverride
    const raw = err.message.replace(/^error: /, "");
    const message = raw.split("\n")[0];
    const suggestions = [...raw.matchAll(/Did you mean (?:one of )?([^?]+)\?/g)].flatMap((m) => m[1].split(",").map((x) => x.trim()));
    fail(err.code === "commander.unknownCommand" ? "unknown_command" : err.code.replace(/^commander\./, ""), message, suggestions.length ? { suggestions } : {});
  }
  fail("failed", (err as Error).message);
});
