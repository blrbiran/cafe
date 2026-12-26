#!/usr/bin/env node
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Command, CommanderError } from "commander";
import { CafeFileError } from "@cafe/protocol/cafe-file";
import { RpcError } from "@cafe/protocol/peer";
import { closeNames } from "@cafe/protocol/suggest";
import { ConfigValidationError } from "../../daemon/src/config.ts";
// The `cafe` entry: builds the command tree (./program.ts), checks the first positional, and parses.
import { initEntry, jsonOut } from "./context.ts";
import { AskSubmittedError, CliError, cancelLinkedWorkLines, formatApiError, PlainCliError, splitNext, type AskReceipt } from "./errors.ts";
import { buildProgram } from "./program.ts";

const here = dirname(fileURLToPath(import.meta.url));
initEntry({ main: fileURLToPath(import.meta.url), here });

const program = buildProgram();

// An error can precede preAction (for example a misspelt command). After -- the words are data.
const argv = process.argv.slice(2);
const endOfOptions = argv.indexOf("--");
const WANTS_JSON = (endOfOptions < 0 ? argv : argv.slice(0, endOfOptions)).includes("--json");

/** Under --json every failure is one JSON object on stdout (#87); otherwise text on stderr. */
function fail(error: string, message: string, extra: { suggestions?: string[]; hint?: string; issues?: unknown; exitCode?: number; receipt?: AskReceipt; linkedWork?: CliError["linkedWork"] } = {}): void {
  const code = extra.exitCode ?? 1;
  if (WANTS_JSON || jsonOut()) {
    // Round 166: the next step is its own field, so an agent reads it without parsing the message.
    const split = splitNext(message);
    const data = JSON.stringify({ error, message: split.message, ...(split.next ? { next: split.next } : {}), ...(extra.issues !== undefined ? { issues: extra.issues } : {}), ...(extra.suggestions ? { suggestions: extra.suggestions } : {}), ...(extra.linkedWork ? { linkedWork: extra.linkedWork } : {}), ...extra.receipt });
    // A pipe can buffer the whole error, including its receipt, past this turn.
    process.stdout.write(`${data}\n`, () => process.exit(code));
    return;
  }
  // The next step stays the last line, after any hint (did-you-mean, linked work to cancel).
  const split = extra.hint ? splitNext(message) : { message };
  console.error(`cafe: ${split.message}${extra.hint ? `\n${extra.hint}` : ""}${split.next ? `\nnext: ${split.next}` : ""}`);
  process.exit(code);
}

// Commander falls back to the top-level help (exit 0) for `cafe <typo> --help`.
// Check the first positional ourselves so a misspelt command always fails.
const commandNames = new Set(program.commands.flatMap((c) => [c.name(), ...c.aliases()]));
const firstCommand = process.argv.slice(2).find((arg) => !arg.startsWith("-"));
const invalidCommand = firstCommand !== undefined && firstCommand !== "help" && !commandNames.has(firstCommand);
if (invalidCommand) {
  const suggestions = closeNames(firstCommand, program.commands.map((c) => c.name()), { prefix: true });
  // #460: the next step lives in the message like every other error, so --json carries it too.
  fail("unknown_command", `unknown command '${firstCommand}'\nnext: cafe --help`, {
    suggestions,
    ...(suggestions.length ? { hint: `  did you mean: ${suggestions.map((n) => `cafe ${n}`).join(", ")}` } : {}),
  });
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

/** Codes scripts already know from cafe itself; every other parse error keeps Commander's own. */
const PARSE_CODES: Record<string, string> = { "commander.unknownCommand": "unknown_command", "commander.conflictingOption": "conflicting_options", "commander.missingMandatoryOptionValue": "missing_option" };

/** `cafe barista` for `barista lsit …`: the deepest known command the arguments name. */
function commandPath(args: string[]): string {
  const path = ["cafe"];
  let at: Command = program;
  for (const arg of args) {
    if (arg.startsWith("-")) continue;
    const sub = at.commands.find((c) => c.name() === arg || c.aliases().includes(arg));
    if (!sub) break;
    path.push(sub.name());
    at = sub;
  }
  return path.join(" ");
}

// Accept the documented `thread show <id>` spelling alongside `thread <id>`.
const commandIndex = argv.findIndex((arg) => !arg.startsWith("-"));
if (argv[commandIndex] === "thread" && argv[commandIndex + 1] === "show") argv.splice(commandIndex + 1, 1);
if (!invalidCommand) program.parseAsync(argv, { from: "user" }).catch((err) => {
  if (err instanceof CommanderError) {
    if (err.exitCode === 0) process.exit(0); // --help / --version under exitOverride
    const raw = err.message.replace(/^error: /, "");
    // #460: a parse error's next step is the help of the command that was being parsed.
    const message = `${raw.split("\n")[0]}\nnext: ${commandPath(argv)} --help`;
    const suggestions = [...raw.matchAll(/Did you mean (?:one of )?([^?]+)\?/g)].flatMap((m) => m[1].split(",").map((x) => x.trim()));
    return fail(PARSE_CODES[err.code] ?? err.code.replace(/^commander\./, ""), message, {
      ...(suggestions.length ? { suggestions } : {}),
      ...(err.code === "commander.conflictingArgument" ? { exitCode: err.exitCode } : {}),
    });
  }
  const receipt = err instanceof AskSubmittedError ? err.receipt : undefined;
  if (err instanceof AskSubmittedError) err = err.cause;
  if (err instanceof CliError || err instanceof RpcError || err instanceof ConfigValidationError) {
    const json = WANTS_JSON || jsonOut();
    let message = json || err instanceof PlainCliError || err instanceof CafeFileError ? err.message : formatApiError({ error: err.code, message: err.message }, 0);
    // Whoever refuses a value need not know the command it came from; its help is the step that always exists.
    if ((err.code === "bad_request" || err.code === "not_found") && !splitNext(message).next) message += `\nnext: ${commandPath(argv)} --help`;
    const linkedWork = err instanceof CliError ? err.linkedWork : undefined;
    const advice = json ? [] : cancelLinkedWorkLines(linkedWork);
    return fail(err.code, message, { issues: "issues" in err ? err.issues : undefined, receipt, linkedWork, hint: advice.join("\n") });
  }
  fail("failed", (err as Error).message, { receipt });
});
