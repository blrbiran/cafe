// T3 (#319): heavy test jobs run one at a time on the shared machine.
//
// The full suite, the multi-Host stress run and the page gate take one advisory lock file in the
// user's temp directory. A second heavy job waits and says who holds the lock; a lock whose PID is
// gone is taken over. Light runs (an explicit file list, `test:changed`) never take it.
//
//   import { acquireHeavyLock } from "./heavy-lock.mjs";
//   const release = await acquireHeavyLock("perf-p99 --pages");
//   try { ... } finally { release(); }
//
// A child of a holder (for example `npm test` started by `gate:release`) sees
// CAFE_HEAVY_LOCK_HELD=<holder pid> in its environment and does not wait for its own parent.
import { closeSync, openSync, readFileSync, unlinkSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const HEAVY_LOCK_PATH = join(tmpdir(), "cafe-heavy-test.lock");

function readLock(path) {
  try {
    const text = readFileSync(path, "utf8");
    try {
      return { text, holder: JSON.parse(text) };
    } catch {
      return { text, holder: null };
    }
  } catch (err) {
    if (err.code === "ENOENT") return null;
    throw err;
  }
}

function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}

function describe(holder) {
  if (!holder) return "an unreadable lock";
  const mins = Math.round((Date.now() - Date.parse(holder.startedAt)) / 60_000);
  return `pid ${holder.pid} (${holder.command}), running ${Number.isFinite(mins) ? mins : "?"} min`;
}

function tryCreate(path, holder) {
  try {
    const fd = openSync(path, "wx");
    writeSync(fd, JSON.stringify(holder));
    closeSync(fd);
    return true;
  } catch (err) {
    if (err.code === "EEXIST") return false;
    throw err;
  }
}

/**
 * Wait for the heavy-job lock and take it. Resolves to a release function; the lock is also
 * released when the process exits or is interrupted.
 */
export async function acquireHeavyLock(command, { path = HEAVY_LOCK_PATH, pollMs = 5_000, log = (m) => console.error(m) } = {}) {
  const inherited = Number(process.env.CAFE_HEAVY_LOCK_HELD);
  const current = readLock(path);
  if (inherited && current?.holder?.pid === inherited && alive(inherited)) {
    log(`heavy-lock: held by parent pid ${inherited}; not waiting`);
    return () => {};
  }

  const holder = { pid: process.pid, startedAt: new Date().toISOString(), command };
  let lastSaid = 0;
  for (;;) {
    if (tryCreate(path, holder)) break;
    const seen = readLock(path);
    if (!seen) continue; // released between our create and our read
    // Stale: the holder is gone. An unreadable lock counts as stale only once it has had time to be
    // written (a holder writes its JSON right after creating the file).
    const unreadableAndOld = !seen.holder && (await settledUnreadable(path, seen.text));
    if ((seen.holder && !alive(seen.holder.pid)) || unreadableAndOld) {
      const again = readLock(path);
      if (again && again.text === seen.text) {
        try {
          unlinkSync(path);
        } catch (err) {
          if (err.code !== "ENOENT") throw err;
        }
        log(`heavy-lock: took over a stale lock from ${describe(seen.holder)}`);
      }
      continue;
    }
    if (Date.now() - lastSaid >= 60_000) {
      log(`heavy-lock: waiting — another heavy test job holds ${path}: ${describe(seen.holder)}`);
      lastSaid = Date.now();
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }

  process.env.CAFE_HEAVY_LOCK_HELD = String(process.pid);
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    const seen = readLock(path);
    if (seen?.holder?.pid === process.pid) {
      try {
        unlinkSync(path);
      } catch {}
    }
    if (process.env.CAFE_HEAVY_LOCK_HELD === String(process.pid)) delete process.env.CAFE_HEAVY_LOCK_HELD;
  };
  process.once("exit", release);
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.once(signal, () => {
      release();
      process.kill(process.pid, signal);
    });
  }
  return release;
}

async function settledUnreadable(path, text) {
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  const again = readLock(path);
  return !!again && !again.holder && again.text === text;
}
