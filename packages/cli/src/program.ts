import { Command } from "commander";
// Round 92 (#319 v9 E2): the `cafe` command tree. Shared helpers live in ./context.ts and each command
// group in ./groups/*.ts. The groups are registered in their original order (help and the
// unknown-command suggestions follow registration order; tests/cli-command-tree.test.ts pins it).
// Group modules import heavy daemon code lazily inside their commands. Round 97: built by a function so
// the help tree can be rendered in-process (main.ts parses; the test only renders).
import { addConnectorCommands } from "./connector.ts";
import { base, cafeVersion, out, setJsonOut } from "./context.ts";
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

export function buildProgram(): Command {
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
  cafe daemon start                          start the daemon (standalone on a fresh install)
  cafe daemon start --root                   optional: use a stopped daemon as the hub
  cafe config set mode root                  to promote a running daemon, then run cafe daemon restart
  cafe extension install                     load the cafe extension in new pi / omp sessions
  cafe skill install                         register the cafe skill for Claude Code / Codex
  cafe mcp install                           let Claude Code / Codex ask questions as a Customer
  cafe barista start --dir <dir>             a pi/omp Barista for that directory
  cafe config set router.model <provider/model>   optional: LLM routing
  cafe web                                   open the web UI, linked to you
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
  return program;
}
