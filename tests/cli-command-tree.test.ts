import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Command } from "commander";
import { expect, it } from "vitest";

/**
 * Round 92 (#319 v9 E2, review step 1): the gate for splitting `cli/main.ts`. Every command's
 * `--help`, recursively, in registration order, must stay byte-identical — help lists commands in
 * the order they were registered, and the unknown-command suggestions depend on that order too.
 * Paths that depend on the machine (cwd, home) are replaced by placeholders.
 *
 * Round 97: rendered in-process from `buildProgram()` (118 `node bin/cafe.js --help` spawns took
 * 22 s); one spawn checks that the real entry prints the same root help.
 */
const run = promisify(execFile);
const BIN = join(import.meta.dirname, "..", "packages", "cli", "bin", "cafe.js");
/**
 * Help is wrapped before the placeholders go in, so a path's length moves the line breaks (macOS's
 * temp directory is three times as long as Linux's `/tmp`). Both paths are padded to one length.
 */
const PATH_LENGTH = 96;
function fixedLength(prefix: string): string {
  const base = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  const pad = PATH_LENGTH - base.length - 1;
  if (pad < 1) throw new Error(`temp directory too long for this test: ${base}`);
  const path = join(base, "p".repeat(pad));
  mkdirSync(path);
  return path;
}
const cwd = fixedLength("cafe-tree-");
const home = fixedLength("cafe-tree-home-");
const env = { COLUMNS: "160", CAFE_HOME: join(home, ".cafe"), HOME: home, NO_COLOR: "1" };
const scrub = (text: string) => text.split(cwd).join("<CWD>").split(home).join("<HOME>");

async function inProcessTree(): Promise<Command> {
  // Defaults that name the cwd or home are computed when the program is built.
  Object.assign(process.env, env);
  process.chdir(cwd);
  const src = join(import.meta.dirname, "..", "packages", "cli", "src");
  (await import("../packages/cli/src/context.ts")).initEntry({ main: join(src, "main.ts"), here: src });
  const { buildProgram } = await import("../packages/cli/src/program.ts");
  return buildProgram();
}

function help(cmd: Command): string {
  let text = "";
  const capture = (c: Command): void => {
    c.configureOutput({ writeOut: (s) => { text += s; }, getOutHelpWidth: () => undefined as unknown as number });
  };
  capture(cmd);
  cmd.outputHelp();
  return scrub(text);
}

it("keeps every command's help, in registration order (#319 v9 E2)", async () => {
  const program = await inProcessTree();
  const out: string[] = [];
  const walk = (cmd: Command, path: string[]) => {
    out.push(`=== cafe ${path.join(" ")}\n${help(cmd)}`);
    for (const sub of cmd.commands) if (sub.name() !== "help" && !(sub as unknown as { _hidden?: boolean })._hidden) walk(sub, [...path, sub.name()]);
  };
  walk(program, []);
  await expect(out.join("\n")).toMatchFileSnapshot("fixtures/cli-command-tree.txt");
});

it("prints the same root help from the real entry", async () => {
  const { stdout } = await run(process.execPath, [BIN, "--help"], { cwd, env: { ...process.env, ...env } });
  const program = await inProcessTree();
  expect(scrub(stdout)).toBe(help(program));
});
