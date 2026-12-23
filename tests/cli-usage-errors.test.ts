import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { expect, it } from "vitest";
import { runCafe } from "./cli-runner.ts";
import { tempDir, useCleanup } from "./helpers.ts";

const cleanup = useCleanup();
async function closedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as { port: number };
  await new Promise((r) => server.close(r));
  return port;
}

/** Nothing listens on its port: a command that got past its own arguments would say so instead. */
function runner(port = 1) {
  const home = tempDir(cleanup, "cafe-usage-");
  writeFileSync(join(home, "config.yml"), `port: ${port}\nautostart: false\n`);
  const run = (args: string[]) => runCafe(args, { home, cwd: home, env: { CAFE_DAEMON: "" } });
  return async (...args: string[]) => {
    const r = await run([...args, "--json"]);
    return { status: r.status, ...JSON.parse(r.stdout) as { error: string; message: string; next?: string } };
  };
}

it.each([
  ["conflicting_options", ["ask", "--broadcast", "--to", "x", "hi"]],
  ["conflicting_options", ["ask", "--delegate", "--to", "x", "--parent-thread", "T", "--thread", "U", "hi"]],
  ["conflicting_options", ["ask", "--timeout", "5", "--wait-timeout", "5", "hi"]],
  ["missing_option", ["ask", "--delegate", "--to", "x", "hi"]],
  ["missing_option", ["ask", "--replace", "hi"]],
  ["bad_request", ["ask", "--origin", "robot", "hi"]],
  ["conflicting_options", ["thread", "T", "--order", "O", "--children"]],
  ["missing_option", ["thread", "T", "--out", "x"]],
  ["missing_option", ["cancel", "T", "--operator"]],
  ["bad_request", ["abandon-copy"]],
  ["missing_option", ["abandon-copy", "T", "--yes"]],
  ["missing_option", ["operator", "rotate", "--yes"]],
  ["conflicting_options", ["web", "--link", "--print"]],
  ["conflicting_options", ["web", "--unlink-all", "--print"]],
  ["conflicting_options", ["barista", "start", "--agent", "codex", "--tui", "--write"]],
  ["conflicting_options", ["barista", "run", "--agent", "codex", "--tui", "--model", "m"]],
  ["missing_option", ["barista", "start", "--agent", "codex", "--thread", "x"]],
  ["bad_request", ["barista", "start", "--agent", "pi", "--model", "m"]],
  ["bad_request", ["barista", "run", "--agent", "pi"]],
  ["bad_request", ["serve"]],
  ["missing_option", ["serve", "--exec", "cat", "--write"]],
  ["bad_request", ["host", "address", "pc1"]],
  ["bad_request", ["host", "address", "pc1", "1.2.3.4:4777", "--clear"]],
  ["bad_request", ["team", "paths", ".", "--stale"]],
] as const)("%s: cafe %j says which command's help to read, before it does anything", async (error, args) => {
  const r = await runner()(...args);
  expect(r).toMatchObject({ status: 1, error, next: expect.stringMatching(/^cafe [a-z -]+ --help$/) });
});

it("commands that need the running daemon say it is stopped and how to start it", async () => {
  const cafe = runner(await closedPort());
  for (const args of [["host", "identity"], ["host", "forget", "x"], ["host", "removed"], ["host", "address", "x", "--clear"], ["config", "apply"]]) {
    expect(await cafe(...args)).toMatchObject({ status: 1, error: "daemon_stopped", next: "cafe daemon start" });
  }
  expect(await cafe("operator", "rotate", "--reset")).toMatchObject({ error: "confirmation_required", next: "cafe operator rotate --reset --yes" });
  // #492: a script can test it, as with `cafe status`.
  expect(await cafe("daemon", "status")).toMatchObject({ status: 1, running: false });
  expect(await cafe("team", "relocate", ".", ".", "--yes")).toMatchObject({ error: "no_roster", next: expect.any(String) });
});

it("text mode ends a parse error with the same next step", async () => {
  const home = tempDir(cleanup, "cafe-usage-");
  const r = await runCafe(["ask", "--broadcast", "--to", "x", "hi"], { home, env: { CAFE_DAEMON: "" } });
  expect(r.stderr).toBe("error: option '--broadcast' cannot be used with option '--to <address>'\nnext: cafe ask --help\n");
});

/** A bare Error reaches a script as `failed`, which it cannot act on (#530, #531). */
it("no command group fails without a code", () => {
  const dir = join(import.meta.dirname, "../packages/cli/src");
  const files = [...readdirSync(join(dir, "groups")).map((f) => join("groups", f)), "join.ts"];
  const bare = files.flatMap((f) => readFileSync(join(dir, f), "utf8").split("\n").flatMap((line, i) => /throw new Error\(/.test(line) ? [`${f}:${i + 1} ${line.trim()}`] : []));
  expect(bare).toEqual([]);
});
