import { readlinkSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { createConnection } from "node:net";
import { loadConfig } from "../../daemon/src/config.ts";
import { assertFileImage, readFileImage } from "../../daemon/src/proc/file-image.ts";
import type { LockedServiceJob } from "./service-job.ts";
import { serviceFile, servicePath } from "./service.ts";

export type UpdateHealth = { version?: string; pid?: number; draining?: boolean; homeId?: string };

/** An observation of this apply's own activation, not a persisted startup identity. */
export function witnessRecovery(home: string, version: string, job: LockedServiceJob, pid: number) {
  const observed = job.inspect(home);
  const bin = join(home, "current", "bin", "cafe.js");
  if (job.job.platform !== "darwin" || observed.kind !== "owned" || !observed.loaded || !observed.active ||
      !observed.enabled || observed.bin !== bin || observed.mainPid !== pid) return;
  const definition = readFileImage(job.job.file);
  const generated = serviceFile({ platform: "darwin", node: observed.node ?? process.execPath, bin, cafeHome: home,
    path: observed.path ?? servicePath(process.env.PATH), home: job.job.accountHome, label: job.job.label });
  if (!definition?.bytes.equals(Buffer.from(generated.content))) return;
  const configPath = join(home, "config.yml");
  const config = readFileImage(configPath);
  const { port } = loadConfig(home);
  const current = join(home, "current");
  const target = readlinkSync(current);
  const directory = join(realpathSync(home), "releases", version);
  if (realpathSync(current) !== directory) return;
  const identity = statSync(directory, { bigint: true });
  if (!identity.isDirectory()) return;
  const verifySelection = () => {
    assertFileImage(job.job.file, definition);
    assertFileImage(configPath, config);
    const now = statSync(directory, { bigint: true });
    if (readlinkSync(current) !== target || realpathSync(current) !== directory || now.ino !== identity.ino || now.dev !== identity.dev) {
      throw new Error("the selected candidate changed during rollback; no recovery start was requested");
    }
  };
  const inspect = (deadline: number) => {
    verifySelection();
    const observed = job.inspect(home, deadline);
    if (observed.kind !== "owned" || !observed.loaded || !observed.enabled || observed.bin !== bin) {
      throw new Error("the candidate's loaded job changed during rollback; no recovery start was requested");
    }
    return observed;
  };
  return { pid, port, verifySelection, inspect, start: (deadline: number) => job.startIdleLaunchd(home, definition, verifySelection, deadline) };
}

export type RecoveryWitness = NonNullable<ReturnType<typeof witnessRecovery>>;

function portRefusesConnection(port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    const done = (refused: boolean) => { socket.destroy(); resolve(refused); };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once("connect", () => done(false));
    socket.once("error", (error: NodeJS.ErrnoException) => done(error.code === "ECONNREFUSED"));
  });
}

async function confirmSnapshot(base: string, timeoutMs: number): Promise<string | undefined> {
  try {
    const res = await fetch(`${base}/api/snapshot`, { redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok || !res.body) {
      await res.body?.cancel();
      return `snapshot returned HTTP ${res.status}`;
    }
    // Check complete delivery without accumulating the potentially large snapshot.
    const stream = res.body.getReader();
    try {
      while (!(await stream.read()).done) { /* discard data, not the readiness proof */ }
    } finally { stream.releaseLock(); }
  } catch (error) { return `snapshot failed: ${(error as Error).message}`; }
}

/** Called with the maintenance/job locks but not the writer lease: the new process needs it. */
export async function restoreOnline(witness: RecoveryWitness, opts: { base: string; version: string; homeId: string; timeoutMs: number },
  readHealth: (timeoutMs: number) => Promise<UpdateHealth | undefined>): Promise<{ pid: number } | { error: string }> {
  const deadline = performance.now() + opts.timeoutMs;
  const budget = () => Math.max(1, Math.floor(deadline - performance.now()));
  let started = false;
  let last = "no confirmed replacement PID";
  const matches = (health: UpdateHealth | undefined, pid: number) => !!health &&
    health.homeId === opts.homeId && health.version === opts.version && health.draining === false && health.pid === pid;
  while (performance.now() < deadline) {
    try {
      const observed = witness.inspect(deadline);
      if (observed.mainPid !== witness.pid) {
        const health = await readHealth(Math.min(2000, budget()));
        if (health && health.homeId !== opts.homeId) return { error: "a different Home is answering on the daemon endpoint" };
        const pid = observed.mainPid;
        if (observed.active && pid && matches(health, pid) && performance.now() < deadline) {
          const failed = await confirmSnapshot(opts.base, Math.min(3000, budget()));
          if (failed) last = failed;
          else if (performance.now() < deadline) {
            const confirmation = await readHealth(Math.min(2000, budget()));
            const current = witness.inspect(deadline);
            if (performance.now() < deadline && matches(confirmation, pid) && current.active && current.mainPid === pid) return { pid };
            last = "the candidate changed while confirming readiness";
          }
        } else if (!health && observed.launchdIdle && !started && performance.now() < deadline) {
          if (await portRefusesConnection(witness.port, Math.min(500, budget()))) started = witness.start(deadline);
          else last = "the candidate's loopback port was not proven free";
        }
      }
    } catch (error) {
      // A failed job read or a start with uncertain completion must not authorize a competing start.
      return { error: (error as Error).message };
    }
    await new Promise((resolve) => setTimeout(resolve, Math.min(300, budget())));
  }
  return { error: last };
}
