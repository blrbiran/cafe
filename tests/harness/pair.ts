import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunOptions } from "@cafe/daemon";
import { startDaemon } from "../helpers.ts";

/**
 * Round 91 (#319 v8 F1): the recurring test setups, in one place, added alongside `helpers.ts`
 * rather than replacing it.
 *
 * The survey found the same two-process choreography in ~151 files and a hand-rolled scratch home in
 * ~126. The point of this module is not to rewrite those files — `startDaemon`'s plaintext default is
 * depended on by 168 of them — but to have one place to reach for when a suite needs the two idioms
 * that recur most: a root+child pair and a restartable Root.
 *
 * `restartableRoot()` is the way to stop and start a Root on the same home. Do not hand-roll it with
 * two `startDaemon` calls: `startDaemon` deletes a home it created when it stops, so a second start
 * on that home finds nothing (Round 99's roster-publish-ack failure). The suites that restarted a
 * Root by hand, and the plain one-child pairs, now use these helpers (#319); setups the helpers
 * cannot express (TLS, several children, a supervisor) still start their daemons directly.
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
  opts: {
    rootHost?: string;
    childHost?: string;
    childConfig?: Record<string, unknown>;
    rootConfig?: Record<string, unknown>;
    /** Both daemons' timers; `startDaemon`'s FAST when omitted. */
    timing?: RunOptions["timing"];
  } = {},
): Promise<Harness & {
  root: Awaited<ReturnType<typeof startDaemon>>;
  child: Awaited<ReturnType<typeof startDaemon>>;
}> {
  const timing = opts.timing ? { timing: opts.timing } : {};
  const root = await startDaemon(opts.rootHost ?? "root", { mode: "root", ...timing, ...(opts.rootConfig ? { config: opts.rootConfig } : {}) });
  let child: Awaited<ReturnType<typeof startDaemon>> | undefined;
  try {
    child = await startDaemon(opts.childHost ?? "child", {
      ...timing,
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
 *
 * Stopping the Root also drops Node's pooled HTTP connections (`dropPooledConnections`), so a
 * `fetch` or WebSocket handshake after the restart opens a new socket to the same address.
 */
export async function restartableRoot(
  opts: { host?: string; home?: string; port?: number; timing?: RunOptions["timing"] } = {},
): Promise<Harness & { home: string; addr: string; current(): Awaited<ReturnType<typeof startDaemon>>; stop(): Promise<void>; restart(): Promise<void> }> {
  const scratch = opts.home === undefined ? tmpHome(`cafe-${opts.host ?? "root"}-`) : undefined;
  const home = opts.home ?? scratch!.home;
  let running: Awaited<ReturnType<typeof startDaemon>> | undefined;
  let port = opts.port;
  const start = async () => {
    // A restart must come back on the same address; `port: 0` would hand out a new one each time.
    port ??= await freePort();
    running = await startDaemon(opts.host ?? "root", { mode: "root", home, config: { port }, ...(opts.timing ? { timing: opts.timing } : {}) });
    return running;
  };
  const first = await start();
  return {
    home,
    addr: first.addr,
    current: () => running!,
    stop: async () => { await running?.stop(); running = undefined; dropPooledConnections(); },
    restart: async () => { await running?.stop(); running = undefined; dropPooledConnections(); await start(); },
    close: async () => {
      await running?.stop();
      running = undefined;
      scratch?.remove();
    },
  };
}

/**
 * Replace Node's global HTTP dispatcher with a fresh one and close the old one.
 *
 * `fetch` and the global `WebSocket` share undici's global Agent, which keeps idle keep-alive sockets
 * per origin. The stopped Root closed its end of those sockets, but the client only notices when the
 * event loop next polls for I/O, and a restart can run without one (the store opens synchronously).
 * The next request to the same address then goes out on the old socket and fails with ECONNRESET.
 * The bundled Agent cannot close one origin's sockets, so the whole pool is swapped. The old Agent
 * closes gracefully: idle sockets now, requests in flight once they finish.
 */
function dropPooledConnections(): void {
  const slot = Symbol.for("undici.globalDispatcher.1"); // where Node's fetch and WebSocket find it
  type Dispatcher = { constructor: new () => Dispatcher; close(): Promise<void> };
  const g = globalThis as unknown as Record<symbol, Dispatcher | undefined>;
  const old = g[slot];
  if (!old) return;
  g[slot] = new old.constructor();
  void old.close().catch(() => {});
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
