import { closeSync, constants, fstatSync, openSync, readSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { replaceFileImage } from "./proc/file-image.ts";

export type DaemonEndpoint = { pid: number; homeId: string; startedAt: number; port: number };
const endpointPath = (home: string) => join(home, "daemon.endpoint.json");

/** An address hint, not ownership: the CLI also checks the PID marker and the answering daemon. */
export function readDaemonEndpoint(home: string): DaemonEndpoint | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(endpointPath(home), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077) !== 0 || stat.size > 512) return;
    const bytes = Buffer.alloc(513);
    const count = readSync(fd, bytes);
    if (count !== stat.size) return;
    const r = JSON.parse(bytes.toString("utf8", 0, count)) as DaemonEndpoint | null;
    if (r && Number.isSafeInteger(r.pid) && r.pid > 0 && Number.isSafeInteger(r.startedAt) && r.startedAt > 0 &&
        typeof r.homeId === "string" && /^[a-f0-9]{16}$/.test(r.homeId) && Number.isInteger(r.port) && r.port > 0 && r.port <= 65535) return r;
  } catch { /* an old installation or a stale/broken hint */ }
  finally { if (fd !== undefined) closeSync(fd); }
}

/** Publish and remove while holding the same writer lease that owns the listening daemon. */
export function publishDaemonEndpoint(home: string, record: DaemonEndpoint): () => void {
  const path = endpointPath(home);
  const { dev, ino } = replaceFileImage(path, Buffer.from(`${JSON.stringify(record)}\n`), 0o600);
  return () => {
    let fd: number | undefined;
    try {
      fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const stat = fstatSync(fd);
      if (stat.dev === dev && stat.ino === ino) unlinkSync(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    } finally { if (fd !== undefined) closeSync(fd); }
  };
}
