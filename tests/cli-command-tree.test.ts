import { execFile } from "node:child_process";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";

/**
 * Round 92 (#319 v9 E2, review step 1): the gate for splitting `cli/main.ts`. Every command's
 * `--help`, recursively, in registration order, must stay byte-identical — help lists commands in
 * the order they were registered, and the unknown-command suggestions depend on that order too.
 * Paths that depend on the machine (cwd, home) are replaced by placeholders.
 */
const run = promisify(execFile);
const BIN = join(import.meta.dirname, "..", "packages", "cli", "bin", "cafe.js");
const cwd = realpathSync(mkdtempSync(join(tmpdir(), "cafe-tree-")));
const home = realpathSync(mkdtempSync(join(tmpdir(), "cafe-tree-home-")));

async function help(path: string[]): Promise<string> {
  const { stdout } = await run(process.execPath, [BIN, ...path, "--help"], {
    cwd, env: { ...process.env, COLUMNS: "160", CAFE_HOME: join(home, ".cafe"), HOME: home, NO_COLOR: "1" },
  });
  return stdout.split(cwd).join("<CWD>").split(home).join("<HOME>");
}

function subcommands(text: string): string[] {
  const at = text.indexOf("\nCommands:\n");
  if (at < 0) return [];
  const names: string[] = [];
  for (const line of text.slice(at + 11).split("\n")) {
    const m = /^ {2}([a-z][\w-]*)(?:\|[\w-]+)?\b/.exec(line);
    if (!m) { if (line.trim() === "" ) break; continue; }
    if (m[1] !== "help") names.push(m[1]!);
  }
  return names;
}

it("keeps every command's help, in registration order (#319 v9 E2)", async () => {
  const out: string[] = [];
  const walk = async (path: string[]) => {
    const text = await help(path);
    out.push(`=== cafe ${path.join(" ")}\n${text}`);
    for (const s of subcommands(text)) await walk([...path, s]);
  };
  await walk([]);
  await expect(out.join("\n")).toMatchFileSnapshot("fixtures/cli-command-tree.txt");
}, 180_000);
