import { Command, Help, Option } from "commander";
// Round 92 (#319 v9 E2): the `cafe` command tree. Shared helpers live in ./context.ts and each command
// group in ./groups/*.ts. The groups are registered in their original order (help and the
// unknown-command suggestions follow registration order; tests/cli-command-tree.test.ts pins it).
// Group modules import heavy daemon code lazily inside their commands. Round 97: built by a function so
// the help tree can be rendered in-process (main.ts parses; the test only renders).
import { addConnectorCommands } from "./connector.ts";
import { base, cafeVersion, out, setJsonOut } from "./context.ts";
import { assertOptionsComplete, commandLine, usageError } from "./usage.ts";
import { registerSetup } from "./groups/setup.ts";
import { registerUpdate } from "./groups/update.ts";
import { registerDaemon } from "./groups/daemon.ts";
import { registerOrders } from "./groups/orders.ts";
import { registerCore } from "./groups/core.ts";
import { registerWeb } from "./groups/web.ts";
import { registerNames } from "./groups/names.ts";
import { registerRoot } from "./groups/root.ts";
import { registerConfig } from "./groups/config.ts";
import { registerBarista } from "./groups/barista.ts";
import { registerTeam } from "./groups/team.ts";
import { registerSessions } from "./groups/sessions.ts";
import { registerIntegrations } from "./groups/integrations.ts";
import { registerMaintenance } from "./groups/maintenance.ts";

/** Values a person may leave empty on purpose: a setting, and the free text of an identity. */
const MAY_BE_EMPTY = new Set(["value", "description", "tags", "scope"]);
/** A message made of words: its command says what is missing. */
const MESSAGE = new Set(["body", "text"]);

/**
 * An empty name, ID or option is most often an unset shell variable. An empty argument became a path
 * without that segment ("no such API route"); an empty option read as "not given", so `ask --to ""`
 * went to whoever the router chose. One check for every command, before it does anything.
 */
function assertNothingBlank(action: Command): void {
  const refuse = (what: string) => { throw usageError(action, `${what} must not be empty`); };
  const blank = (value: unknown): boolean => typeof value === "string" ? !value.trim() : Array.isArray(value) && value.some(blank);
  action.registeredArguments.forEach((argument, i) => {
    if (!MAY_BE_EMPTY.has(argument.name()) && !MESSAGE.has(argument.name()) && blank(action.processedArgs[i])) refuse(`<${argument.name()}>`);
  });
  for (const option of action.options) {
    const name = option.attributeName();
    if (action.getOptionValueSource(name) === "cli" && !MAY_BE_EMPTY.has(name) && blank(action.getOptionValue(name))) refuse(option.long ?? option.flags);
  }
}

export function buildProgram(): Command {
  const program = new Command("cafe")
    .description("cafe: route a message to the agent(s) on the network that can answer it")
    .enablePositionalOptions()
    .version(cafeVersion(), "-V, --version")
    .option("--json", "machine-readable output")
    .configureHelp({ subcommandTerm: (cmd) => {
      const term = Help.prototype.subcommandTerm(cmd);
      // Commander counts hidden flags in the command index. The shared JSON flag is not a local option.
      return cmd.options.length === 1 && cmd.options[0]?.hidden && cmd.options[0].long === "--json"
        ? term.replace(" [options]", "") : term;
    } })
    .hook("preAction", (_root, action) => {
      setJsonOut(!!action.optsWithGlobals().json);
      assertNothingBlank(action);
      assertOptionsComplete(action);
    });

  program.addHelpText(
    "after",
    `
Quick start:
  cafe init                                  create a .cafe identity in this directory
  cafe daemon start                          start the daemon
  cafe barista start --agent codex           an agent that answers about this directory (also pi, omp, claude)
  cafe ask --to <name> "<question>"          ask it; cafe agents lists who can answer
  cafe skill install                         let Claude Code / Codex / pi agents ask through cafe (skill + Codex sandbox rule)
  cafe extension install                     let new pi / omp sessions answer through cafe
  cafe web                                   open the web UI, linked to you
  cafe host invite --name <machine>          add another machine (this one becomes the hub)
  cafe config set router.model <provider/model>   optional: LLM routing
`,
  );

  registerSetup(program);
  registerUpdate(program);
  registerDaemon(program);
  registerOrders(program);
  registerCore(program);
  registerWeb(program);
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
  // Scope version and other flags to their command. JSON deliberately works at every level.
  function shareJsonFlag(parent: Command): void {
    for (const child of parent.commands) {
      child.addOption(new Option("--json").hideHelp());
      shareJsonFlag(child);
    }
  }
  shareJsonFlag(program);
  // A parse error ends with the same next step as every other error.
  const nameNextStep = (command: Command): void => {
    command.showHelpAfterError(`next: ${commandLine(command)} --help`);
    command.commands.forEach(nameNextStep);
  };
  nameNextStep(program);
  return program;
}
