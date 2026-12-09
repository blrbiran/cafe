import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { DEFAULT_PORT } from "./version.ts";

/**
 * #319 v10 C8: where this machine's Daemon listens, for clients that are not the `cafe` CLI (the
 * pi/omp extension, the connector SDK). `CAFE_DAEMON` wins; otherwise the port comes from the
 * person's `config.yml`, as the CLI has always read it. Both used to fall back to 4777 even when the
 * person had set another port, so a terminal pi or a hand-started connector talked to nothing.
 */
export function localDaemonAddr(env: NodeJS.ProcessEnv = process.env): string {
  if (env.CAFE_DAEMON) return env.CAFE_DAEMON;
  return `127.0.0.1:${configuredPort(env)}`;
}

function configuredPort(env: NodeJS.ProcessEnv): number {
  const home = env.CAFE_HOME ?? join(homedir(), ".cafe");
  try {
    const port = (parse(readFileSync(join(home, "config.yml"), "utf8")) as { port?: unknown } | null)?.port;
    if (typeof port === "number" && Number.isInteger(port) && port > 0 && port < 65536) return port;
  } catch { /* no config (or an unreadable one): the default port, as the daemon itself would use */ }
  return DEFAULT_PORT;
}

/**
 * Round 102 (#319): whether a process on this machine is running. EPERM means it exists under another
 * user. A non-positive or non-integer pid is never alive (`kill(0)`/`kill(-1)` would signal a group).
 * The one copy for the daemon, the CLI and the connector status reader (there were four).
 */
export function processAlive(pid: unknown): boolean {
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}
