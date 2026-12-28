import { execFile } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { startDaemon, tempDir, useCleanup } from "./helpers.ts";

const cleanup = useCleanup();
const exec = promisify(execFile);
const run = (d: { addr: string; home: string }, cwd: string, ...args: string[]) => exec(process.execPath, [resolve(import.meta.dirname, "../packages/cli/bin/cafe.js"), ...args], { cwd, env: { ...process.env, CAFE_HOME: d.home, CAFE_DAEMON: d.addr } });

it("previews just the selected member in text and JSON without changing the team", async () => {
  const d = await startDaemon("start-preview", { mode: "root", noSupervisor: false });
  cleanup.push(d.stop);
  const dir = tempDir(cleanup, "cafe-preview-roster-");
  const write = (description: string) => writeFileSync(join(dir, ".cafe"), `name: preview\ndescription: ${description}\nteam:\n  members:\n    - name: orch\n      duty: orchestrator\n      description: ${description}\n      mode: tui\n    - name: dev\n      dir: dev\n    - name: rev\n      dir: rev\n      mode: tui\n      access: write\n`);
  for (const name of ["dev", "rev"]) mkdirSync(join(dir, name));
  write("Before");
  const args = ["team", "start", "orch"];
  const before = await run(d, dir, ...args, "--dry-run");
  expect(before.stdout).toMatch(/start in a terminal: orch/i);
  expect(before.stdout).not.toMatch(/"rosterDir"|\bdev\b|\brev\b/);
  expect(before.stderr).not.toMatch(/\bdev\b|\brev\b/);
  const { stdout } = await run(d, dir, ...args, "--dry-run", "--json");
  expect(JSON.parse(stdout)).toEqual({ rosterDir: expect.any(String), team: "preview", channel: "preview", present: [], start: [], tui: ["orch"] });
  expect(await (await fetch(`http://${d.addr}/api/teams`)).json()).toEqual([]);
  await run(d, dir, ...args);
  write("After the running team was applied");
  await expect(run(d, dir, ...args, "--dry-run", "--json")).rejects.toMatchObject({ stdout: expect.stringContaining("team sync") });
  expect(await (await fetch(`http://${d.addr}/api/baristas`)).json()).toEqual([]);
}, 20_000);
