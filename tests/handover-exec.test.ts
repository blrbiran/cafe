import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

// Round 172 (#27 A2, spec §2/§3.6): what an in-place update relies on from `process.execve`, on a real
// process: the PID stays, the new image takes the writer lease and the PID marker the old one kept,
// binds the same port, and a worker the old image started is still alive (so it is stopped first).
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const repo = resolve(import.meta.dirname, "..");

async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  const port = (s.address() as { port: number }).port;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

describe("process.execve for an in-place update", () => {
  it("keeps the PID; the new image takes the lease, the kept PID marker and the port", async () => {
    expect(typeof (process as { execve?: unknown }).execve).toBe("function");
    const work = mkdtempSync(join(tmpdir(), "cafe-exec-"));
    dirs.push(work);
    const home = join(work, "home");
    const port = await freePort();
    const imports = `import { acquireWriterLease } from ${JSON.stringify(join(repo, "packages/daemon/src/writer-lease.ts"))};
import { acquireLock } from ${JSON.stringify(join(repo, "packages/daemon/src/index.ts"))};
import { createServer } from "node:http";
import { spawn } from "node:child_process";`;
    writeFileSync(join(work, "old.ts"), `${imports}
const releaseLease = acquireWriterLease(${JSON.stringify(home)});
const releasePid = acquireLock(${JSON.stringify(home)});
if (!releaseLease || !releasePid) throw new Error("old image could not take the Home");
const worker = spawn("sleep", ["30"], { stdio: "ignore" });
const server = createServer().listen(${port}, "127.0.0.1", () => {
  server.close(() => {
    releaseLease(); // the PID marker is kept, as a handover's shutdown does
    process.execve(process.execPath, [process.execPath, ${JSON.stringify(join(work, "new.ts"))}, String(process.pid), String(worker.pid)], process.env);
  });
});
`);
    writeFileSync(join(work, "new.ts"), `${imports}
const [oldPid, workerPid] = process.argv.slice(2).map(Number);
const lease = !!acquireWriterLease(${JSON.stringify(home)});
const marker = !!acquireLock(${JSON.stringify(home)});
let worker = true; try { process.kill(workerPid, 0); process.kill(workerPid); } catch { worker = false; }
createServer().listen(${port}, "127.0.0.1", () => {
  console.log(JSON.stringify({ samePid: oldPid === process.pid, lease, marker, port: true, worker }));
  process.exit(0);
}).on("error", () => { console.log(JSON.stringify({ samePid: oldPid === process.pid, lease, marker, port: false, worker })); process.exit(0); });
`);
    const out = execFileSync(process.execPath, ["--no-warnings", join(work, "old.ts")], { encoding: "utf8", timeout: 30_000 });
    expect(JSON.parse(out.trim().split("\n").at(-1)!)).toEqual({ samePid: true, lease: true, marker: true, port: true, worker: true });
  });
});
