import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDaemon } from "../helpers.ts";

/**
 * Round 91 (#319 v8 F1): the recurring test setups, in one place, added alongside `helpers.ts`
 * rather than replacing it.
 *
 * The survey found the same two-process choreography in ~151 files and a hand-rolled scratch home in
 * ~126. The point of this module is not to rewrite those files — `startDaemon`'s plaintext default is
 * depended on by 168 of them — but to have one place to reach for when a suite needs the two idioms
 * that recur most: a root+child pair and a restartable Root. New tests should use these; existing
 * ones can migrate when they are touched.
 *
 * Every helper pushes its own cleanup onto the returned `close`, so a caller never has to remember
 * the order the daemons started in.
 */

export interface Harness {
  close(): Promise<void>;
}

/** A scratch `CAFE_HOME` that removes itself. The caller still owns the daemon lifecycle. */
export function tmpHome(prefix = "cafe-test-"): { home: string; remove: () => void } {
  const home = mkdtempSync(join(tmpdir(), prefix));
  return { home, remove: () => rmSync(home, { recursive: true, force: true }) };
}

/**
 * A Root and one child that joins it. The child's `root` points at the Root's plaintext address, so
 * the pair works without TLS — the same shape the e2e and replication suites hand-roll today.
 *
 * Cleanup is child first, then Root: a child that is still dialling would otherwise log a reconnect
 * against a socket the Root already closed.
 */
export async function rootChild(
  opts: { rootHost?: string; childHost?: string; childConfig?: Record<string, unknown>; rootConfig?: Record<string, unknown> } = {},
): Promise<Harness & {
  root: Awaited<ReturnType<typeof startDaemon>>;
  child: Awaited<ReturnType<typeof startDaemon>>;
}> {
  const root = await startDaemon(opts.rootHost ?? "root", { mode: "root", ...(opts.rootConfig ? { config: opts.rootConfig } : {}) });
  let child: Awaited<ReturnType<typeof startDaemon>> | undefined;
  try {
    child = await startDaemon(opts.childHost ?? "child", {
      config: { root: root.addr, ...(opts.childConfig ?? {}) },
    });
  } catch (err) {
    await root.stop();
    throw err;
  }
  const childDaemon = child;
  return {
    root,
    child: childDaemon,
    close: async () => {
      await childDaemon.stop();
      await root.stop();
    },
  };
}

/**
 * A Root that can be stopped and started on the same home and port — the shape the outage suites
 * need. `restart()` returns the new handle; `close()` stops whatever is currently running once.
 */
export async function restartableRoot(
  opts: { host?: string; home?: string; port?: number } = {},
): Promise<Harness & { home: string; addr: string; current(): Awaited<ReturnType<typeof startDaemon>>; stop(): Promise<void>; restart(): Promise<void> }> {
  const scratch = opts.home === undefined ? tmpHome(`cafe-${opts.host ?? "root"}-`) : undefined;
  const home = opts.home ?? scratch!.home;
  let running: Awaited<ReturnType<typeof startDaemon>> | undefined;
  let port = opts.port;
  const start = async () => {
    // A restart must come back on the same address; `port: 0` would hand out a new one each time.
    port ??= await freePort();
    running = await startDaemon(opts.host ?? "root", { mode: "root", home, config: { port } });
    return running;
  };
  const first = await start();
  return {
    home,
    addr: first.addr,
    current: () => running!,
    stop: async () => { await running?.stop(); running = undefined; },
    restart: async () => { await running?.stop(); running = undefined; await start(); },
    close: async () => {
      await running?.stop();
      running = undefined;
      scratch?.remove();
    },
  };
}

/** A port the OS says is free right now, for a daemon that must come back on the same address. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => (port ? resolve(port) : reject(new Error("could not reserve a port"))));
    });
  });
}
