import { existsSync, lstatSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { canonicalPathOrMissing } from "../team-paths.ts";
import { acquireSidecarLock } from "../writer-lease.ts";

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

/** How many maintenance locks this process holds (its own update must not wait for itself). */
let heldHere = 0;

/** Serialize cooperating Home mutations independently of the daemon's lifetime lease. */
export function acquireMaintenanceLock(home: string): () => void {
  // A starter's `maintenanceHeld` probe holds the lock for an instant (code review M4); a short retry
  // keeps that probe from failing a real update with update_busy.
  let held = acquireSidecarLock(home, "maintenance-lock.db", "maintenance lock");
  for (let i = 0; !held && i < 10; i++) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    held = acquireSidecarLock(home, "maintenance-lock.db", "maintenance lock");
  }
  if (!held) throw new Error(`update_busy: another Home maintenance operation is in progress for ${home}`);
  heldHere++;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    heldHere--;
    held();
  };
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

/**
 * Round 172 (#27 A2): one non-blocking attempt at the maintenance lock (inside the daemon, which must
 * not block its event loop), or undefined when another process holds it. `execve` releases it.
 */
export function tryMaintenanceLock(home: string): (() => void) | undefined {
  const held = acquireSidecarLock(home, "maintenance-lock.db", "maintenance lock");
  if (!held) return undefined;
  heldHere++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    heldHere--;
    held();
  };
}

/**
 * Round 171 (#27 review C4/N1): true while ANOTHER process holds this Home's maintenance lock (an
 * update, a follow, a connector install). A daemon starter waits for it instead of bringing the old
 * daemon back in the middle of an update. Never true for this process's own lock.
 */
export function maintenanceHeld(home: string): boolean {
  if (heldHere > 0 || !existsSync(join(home, "maintenance-lock.db"))) return false;
  const release = acquireSidecarLock(home, "maintenance-lock.db", "maintenance lock");
  if (!release) return true;
  release();
  return false;
}

/** True while no process holds the daemon writer lease for this Home. */
export function daemonLeaseFree(home: string): boolean {
  const release = acquireSidecarLock(home, "daemon-lease.db", "daemon lease");
  if (!release) return false;
  release();
  return true;
}

/**
 * Hold the daemon writer lease for this Home. `waitDaemonLeaseFree` only proves the lease was free at
 * one instant; an update or install that must decide and act while no daemon can write (the schema
 * preflight, the `current` switch) holds it across both.
 */
export function acquireDaemonLease(home: string): () => void {
  const release = acquireSidecarLock(home, "daemon-lease.db", "daemon lease");
  if (!release) throw new Error(`writer_still_active: a daemon still holds the writer lease for ${home}`);
  return release;
}

/**
 * Wait until the stopped daemon has released its writer lease. HTTP silence is not stop proof:
 * a starting or wedged daemon can hold the lease without answering. Callers must not back up,
 * switch `current`, or install over a Home while a writer is still active.
 */
export async function waitDaemonLeaseFree(home: string, timeoutMs = 10_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (daemonLeaseFree(home)) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  if (!daemonLeaseFree(home)) throw new Error(`writer_still_active: a daemon still holds the writer lease for ${home}`);
}
