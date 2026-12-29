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
  return new Promise((resolve, reject) => {
    execFile("ps", ["-A", "-o", "pid=,ppid=,pgid=,etime="], { timeout: 5_000 }, (err, stdout) => {
      if (err) reject(err); else resolve(stdout);
    });
  });
}

const alive = (pgid: number) => {
  try { process.kill(-pgid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
};
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function groupsForRun(runStartedAt: number, now = Date.now()): Promise<number[]> {
  if (process.platform === "win32") throw new Error("command group cleanup is unavailable");
  return runGroups(await ps(), process.pid, Math.ceil((now - runStartedAt) / 1000));
}

/** An automatic deadline may wait for cooperation, but the age scan alone must not signal anything. */
export async function verifyRunGroups(runStartedAt: number, graceMs = 1_000): Promise<void> {
  const groups = await groupsForRun(runStartedAt);
  const until = Date.now() + graceMs;
  while (groups.some(alive) && Date.now() < until) await pause(25);
  if (groups.some(alive)) throw new Error("interrupted command groups are still present");
}

/**
 * End the command process groups the run that started at `runStartedAt` left running: SIGTERM,
 * then SIGKILL for any still alive after `graceMs`. Returns the groups found only once they are
 * gone; an unavailable check or a surviving group leaves settlement unconfirmed.
 */
export async function reapRunGroups(runStartedAt: number, graceMs = 1_000, now = Date.now()): Promise<number[]> {
  const groups = await groupsForRun(runStartedAt, now);
  for (const g of groups) try { process.kill(-g, "SIGTERM"); } catch { /* checked below */ }
  if (groups.some(alive)) {
    await pause(graceMs);
    for (const g of groups) if (alive(g)) try { process.kill(-g, "SIGKILL"); } catch { /* checked below */ }
    const until = Date.now() + graceMs;
    while (groups.some(alive) && Date.now() < until) await pause(25);
  }
  if (groups.some(alive)) throw new Error("interrupted command groups are still present");
  return groups;
}
