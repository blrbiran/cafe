import { execFile } from "node:child_process";

/**
 * #425: a task stop aborts the run working on it, and the runtime's tools are expected to end their
 * commands. "Stopped" must hold for a running command whatever the runtime does, so after such a run
 * ends the extension ends what that run left behind: this process's own child process groups (a
 * shell tool spawns each command as a detached group leader) that were born during the run.
 * Long-lived helpers started before the run (MCP servers, language servers) are left alone.
 */

/** Process groups this extension started itself (the daemon starter): never reaped. */
export const ownGroups = new Set<number>();

/** `ps` elapsed time `[[dd-]hh:]mm:ss` in seconds; undefined when unreadable. */
export function elapsedSeconds(etime: string): number | undefined {
  const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(etime.trim());
  if (!m) return undefined;
  const [, d, h, min, s] = m;
  return Number(d ?? 0) * 86_400 + Number(h ?? 0) * 3_600 + Number(min) * 60 + Number(s);
}

/**
 * From `ps -A -o pid=,ppid=,pgid=,etime=` output: the process groups led by a child of `parent`
 * that started at most `runSeconds` ago. `ps` floors ages to whole seconds and a command is never
 * older than its run, so the run's age rounded up bounds every command of it.
 */
export function runGroups(psOutput: string, parent: number, runSeconds: number, exclude: ReadonlySet<number> = ownGroups): number[] {
  const groups: number[] = [];
  for (const line of psOutput.split("\n")) {
    const [pid, ppid, pgid, etime] = line.trim().split(/\s+/);
    if (!pid || Number(ppid) !== parent || pid !== pgid || exclude.has(Number(pid))) continue;
    const age = elapsedSeconds(etime ?? "");
    if (age !== undefined && age <= runSeconds) groups.push(Number(pid));
  }
  return groups;
}

function ps(): Promise<string> {
  return new Promise((resolve) => {
    execFile("ps", ["-A", "-o", "pid=,ppid=,pgid=,etime="], { timeout: 5_000 }, (err, stdout) => resolve(err ? "" : stdout));
  });
}

const alive = (pgid: number) => { try { process.kill(-pgid, 0); return true; } catch { return false; } };

/**
 * End the command process groups the run that started at `runStartedAt` left running: SIGTERM,
 * then SIGKILL for any still alive after `graceMs`. Returns the groups found. Not on Windows.
 */
export async function reapRunGroups(runStartedAt: number, graceMs = 1_000, now = Date.now()): Promise<number[]> {
  if (process.platform === "win32") return [];
  const groups = runGroups(await ps(), process.pid, Math.ceil((now - runStartedAt) / 1000));
  for (const g of groups) try { process.kill(-g, "SIGTERM"); } catch { /* gone */ }
  if (groups.some(alive)) {
    await new Promise((r) => setTimeout(r, graceMs));
    for (const g of groups) if (alive(g)) try { process.kill(-g, "SIGKILL"); } catch { /* gone */ }
  }
  return groups;
}
