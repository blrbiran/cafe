import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { startDaemon, tempDir, useCleanup, waitFor } from "./helpers.ts";
import { startEnrolledChild } from "./tls-helpers.ts";

/**
 * Round 166 walkthrough: on a TLS network a child may keep the hub's main (plaintext-port) address
 * as `root` — the daemon learns it from the hub and upgrades it by asking for the TLS port. `cafe
 * root test` dialled that address over TLS directly and failed (ERR_SSL_WRONG_VERSION_NUMBER) while
 * the daemon and doctor said the hub was online.
 */
const cleanup = useCleanup();
const cli = join(import.meta.dirname, "..", "packages", "cli", "bin", "cafe.js");
const rootTest = (env: Record<string, string>) =>
  promisify(execFile)(process.execPath, [cli, "root", "test"], { env: { ...process.env, CAFE_DISCOVERY: "0", CAFE_TOKEN: "t0k", ...env }, timeout: 15_000 })
    .then((r) => ({ failed: false, stdout: r.stdout, stderr: r.stderr }), (err: { stdout?: string; stderr?: string }) => ({ failed: true, stdout: String(err.stdout), stderr: String(err.stderr) }));

it("root test agrees with the daemon about a hub saved by its main address", async () => {
  const temp = tempDir(cleanup, "cafe-root-test-");
  const home = (name: string) => { const dir = join(temp, name); mkdirSync(dir, { recursive: true }); return dir; };
  const root = await startDaemon("rt-hub", { mode: "root", home: home("hub"), config: { security: { mode: "tls", tls: { port: 0 } } } });
  cleanup.push(root.stop);
  const childHome = home("child");
  const child = await startEnrolledChild(root, "rt-child", { home: childHome });
  cleanup.push(child.stop);
  await waitFor(() => child.daemon.rootOnline);

  // While this Home's daemon runs, its link is the answer (as for doctor, #428).
  const viaDaemon = await rootTest({ CAFE_HOME: childHome, CAFE_DAEMON: `http://${child.addr}` });
  expect(viaDaemon.failed, viaDaemon.stderr).toBe(false);
  expect(viaDaemon.stdout).toContain("online (this machine's daemon is connected to it)");

  // With the daemon stopped, the probe resolves the main address to the TLS port, as the daemon does.
  await child.stop();
  const probed = await rootTest({ CAFE_HOME: childHome });
  expect(probed.failed, probed.stderr).toBe(false);
  expect(probed.stdout).toMatch(new RegExp(`^root ${root.addr.replace(/\./g, "\\.")} online \\(rt-hub, root`));
});

// #459: root test handled only "online" and "refused" and called everything else "no root configured" —
// on the hub itself, on a machine that has no hub, and on a stopped hub. It now says what doctor says.
const rootTestJson = (env: Record<string, string>) =>
  promisify(execFile)(process.execPath, [cli, "root", "test", "--json"], { env: { ...process.env, CAFE_DISCOVERY: "0", CAFE_TOKEN: "t0k", ...env }, timeout: 15_000 })
    .then((r) => ({ code: 0, json: JSON.parse(r.stdout) }), (err: { code?: number; stdout?: string }) => ({ code: err.code ?? 1, json: JSON.parse(String(err.stdout)) }));

it("root test on the hub, on a machine without one, and on a stopped hub agrees with doctor", async () => {
  const temp = tempDir(cleanup, "cafe-root-test-");
  const home = (name: string) => { const dir = join(temp, name); mkdirSync(dir, { recursive: true }); return dir; };
  const hub = await startDaemon("rt-self", { mode: "root", home: home("hub") });
  cleanup.push(hub.stop);
  const selfRun = await rootTest({ CAFE_HOME: hub.home, CAFE_DAEMON: `http://${hub.addr}` });
  expect(selfRun.failed, selfRun.stderr).toBe(false);
  expect(selfRun.stdout).toBe("this machine is the hub\n");
  expect((await rootTestJson({ CAFE_HOME: hub.home, CAFE_DAEMON: `http://${hub.addr}` })).json).toEqual({ hub: "self", ok: true, detail: "this machine is the hub" });
  await hub.stop();
  const stopped = await rootTest({ CAFE_HOME: hub.home });
  expect(stopped.failed, stopped.stderr).toBe(false);
  expect(stopped.stdout).toBe("this machine is the hub (its daemon is not running; cafe daemon start)\n");

  const alone = await startDaemon("rt-alone", { home: home("alone") });
  cleanup.push(alone.stop);
  const running = await rootTest({ CAFE_HOME: alone.home, CAFE_DAEMON: `http://${alone.addr}` });
  expect(running.failed, running.stderr).toBe(false);
  expect(running.stdout).toBe("this machine only; local agents can talk without a hub\n");
  await alone.stop();
  const quiet = await rootTest({ CAFE_HOME: alone.home });
  expect(quiet.failed, quiet.stderr).toBe(false);
  expect(quiet.stdout).not.toContain("no root configured");
  expect(quiet.stdout).toContain("this machine only");
});

it("root test on a stopped child that knows its hub only by Host ID says to start the daemon", async () => {
  const childHome = tempDir(cleanup, "cafe-root-test-");
  const { writeFileSync } = await import("node:fs");
  writeFileSync(join(childHome, "config.yml"), "host: pinned\ntoken: t0k\nsecurity:\n  mode: tls\n  tls:\n    rootHostId: H-PINNED-0001\n");
  const r = await rootTestJson({ CAFE_HOME: childHome });
  expect(r.code).toBe(1);
  expect(r.json.message).not.toContain("no root configured");
  expect(r.json).toMatchObject({ error: "failed", next: "cafe daemon start, then cafe root test" });
});

// Review I3: right after upgrading the CLI, the running daemon may be older and not report whether it
// expects a hub (rootExpected); the configuration says so instead of "hub status unknown".
it("root test reads the configuration when an older daemon does not say whether it expects a hub", async () => {
  const http = await import("node:http");
  const server = http.createServer((_req, res) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ ok: true, host: "old", pid: 1, isRoot: false, version: "0.1.5" })); });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  cleanup.push(() => new Promise<void>((r) => server.close(() => r())));
  const home = tempDir(cleanup, "cafe-root-test-");
  const { writeFileSync } = await import("node:fs");
  writeFileSync(join(home, "config.yml"), "host: old\ntoken: t0k\n");
  const r = await rootTest({ CAFE_HOME: home, CAFE_DAEMON: `http://127.0.0.1:${(server.address() as { port: number }).port}` });
  expect(r.failed, r.stderr).toBe(false);
  expect(r.stdout).toBe("this machine only; local agents can talk without a hub\n");
});
