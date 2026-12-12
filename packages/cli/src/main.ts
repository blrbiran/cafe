#!/usr/bin/env node
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Command, CommanderError } from "commander";
import { CafeFileValidationError } from "@cafe/protocol/cafe-file";
// The `cafe` entry: builds the command tree (./program.ts), checks the first positional, and parses.
import { initEntry, similar } from "./context.ts";
import { CliError, formatApiError } from "./errors.ts";
import { buildProgram } from "./program.ts";

const here = dirname(fileURLToPath(import.meta.url));
initEntry({ main: fileURLToPath(import.meta.url), here });

const program = buildProgram();

// --json is read from argv here because an error can happen before any action's preAction hook
// sets the JSON flag (a misspelt command never reaches one).
const WANTS_JSON = process.argv.slice(2).includes("--json");

/** Under --json every failure is one JSON object on stdout (#87); otherwise text on stderr. */
function fail(error: string, message: string, extra: { suggestions?: string[]; hint?: string; issues?: unknown } = {}): never {
  if (WANTS_JSON) {
    console.log(JSON.stringify({ error, message, ...(extra.issues !== undefined ? { issues: extra.issues } : {}), ...(extra.suggestions ? { suggestions: extra.suggestions } : {}) }));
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
  if (err instanceof CafeFileValidationError) {
    fail("bad_request", WANTS_JSON ? err.validation.message : err.message, { issues: err.validation.issues });
  }
  if (err instanceof CliError) {
    const message = WANTS_JSON ? err.message : formatApiError({ error: err.code, message: err.message }, 0);
    fail(err.code, message, { issues: err.issues });
  }
  fail("failed", (err as Error).message);
});
