import { probeGroup, readProcessGroup, readProcessStart, signalGroup } from "./processStart.ts";

/**
 * Round 92 (#319 v9): killing and awaiting a worker's process group, only when the pid is still the
 * process we started. Moved unchanged from `supervisor.ts`.
 */
export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * SIGKILL a worker's process group, but only when the pid still names the process we started.
 *
 * Round 90 (#319 v7 B2): `startedAt` is filled in asynchronously right after spawn (`ps -o lstart`).
 * A stop within those first milliseconds used to skip the SIGKILL entirely (`!startedAt` -> false),
 * so a worker ignoring SIGTERM survived. The caller now passes `ownChild`: only when it still holds
 * the live ChildProcess handle for this pid may we SIGKILL without a start-time proof, and even then
 * `readProcessGroup(child.pid) === child.pid` confirms the pid is still the group we created and was
 * not recycled. `reapStale` (no live handle) keeps the strict start-time check.
 */
export async function killVerifiedGroup(pid: number, startedAt?: string, ownChild = false): Promise<boolean> {
  if (probeGroup(pid) !== "present") return false;
  if (startedAt) {
    if (await readProcessStart(pid) !== startedAt.trim()) return false;
  } else if (ownChild) {
    if (await readProcessGroup(pid) !== pid) return false;
  } else {
    return false;
  }
  signalGroup(pid, "SIGKILL");
  return true;
}

export async function waitGone(pgid: number, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() <= deadline) {
    if (probeGroup(pgid) === "gone") return true;
    await sleep(50);
  }
  return probeGroup(pgid) === "gone";
}
