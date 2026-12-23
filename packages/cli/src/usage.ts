import { type Command, Option } from "commander";
import { PlainCliError } from "./errors.ts";

/** `cafe host address`: what a person typed to reach this command. */
export function commandLine(command: Command): string {
  const path: string[] = [];
  for (let at: Command | null = command; at; at = at.parent) path.unshift(at.name());
  return path.join(" ");
}

/**
 * The command was called wrongly in a way only its own code can see: it depends on a value, or on an
 * argument. Options that exclude each other are declared with `conflicts()`, options that need another
 * one with `needs()`; both are checked before the command does anything.
 */
export function usageError(command: Command, message: string, code = "bad_request"): PlainCliError {
  return new PlainCliError(code, `${message}\nnext: ${commandLine(command)} --help`);
}

/** Commander declares what an option excludes; this adds what it is useless without. */
export class DependentOption extends Option {
  needed: string[] = [];
  /** Attribute names, as in `conflicts()`; every one of them must be given. */
  needs(...names: string[]): this {
    this.needed = names;
    return this;
  }
}

export function assertOptionsComplete(command: Command): void {
  for (const option of command.options) {
    if (!(option instanceof DependentOption) || command.getOptionValueSource(option.attributeName()) !== "cli") continue;
    const missing = command.options.filter((o) => option.needed.includes(o.attributeName()) && command.getOptionValueSource(o.attributeName()) !== "cli");
    if (missing.length) throw usageError(command, `${option.long} needs ${missing.map((o) => o.flags.replace(/^-\w, /, "")).join(" and ")}`, "missing_option");
  }
}
