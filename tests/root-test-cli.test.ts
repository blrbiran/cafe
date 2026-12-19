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
