import { lstatSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { canonicalPathOrMissing } from "../../daemon/src/team-paths.ts";
import { acquireSidecarLock } from "../../daemon/src/writer-lease.ts";

export function maintenancePathInside(home: string, path: string): boolean {
  const tail = relative(realpathSync(home), canonicalPathOrMissing(path));
  return !isAbsolute(tail) && tail !== ".." && !tail.startsWith(`..${sep}`);
}

/** The OS temp location can be configured to point into Cafe Home. */
export function createMaintenanceScratch(home: string, prefix: string): string {
  const roots = process.platform === "win32" ? [tmpdir()] : [tmpdir(), "/tmp"];
  for (const root of roots) {
    if (!maintenancePathInside(home, root)) return mkdtempSync(join(realpathSync(root), prefix));
  }
  throw new Error("no temporary directory outside Cafe Home is configured");
}

/** Serialize cooperating Home mutations independently of the daemon's lifetime lease. */
export function acquireMaintenanceLock(home: string): () => void {
  const release = acquireSidecarLock(home, "maintenance-lock.db", "maintenance lock");
  if (!release) throw new Error(`update_busy: another Home maintenance operation is in progress for ${home}`);
  try {
    const legacy = join(realpathSync(home), "update.lock");
    try {
      lstatSync(legacy);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return release;
      throw error;
    }
    throw new Error(`legacy_update_lock: ${legacy} may belong to an older updater. Confirm all maintenance processes have exited before removing the marker.`);
  } catch (error) {
    release();
    throw error;
  }
}
