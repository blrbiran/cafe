import { spawn } from "node:child_process";
import { once } from "node:events";
import { statSync, symlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { acquireMaintenanceLock, daemonLeaseFree, waitDaemonLeaseFree } from "../packages/daemon/src/release/maintenance-lock.ts";
import { acquireSidecarLock } from "../packages/daemon/src/writer-lease.ts";
import { tempDir, useCleanup, waitFor } from "./helpers.ts";

const cleanup = useCleanup();
const entry = resolve(import.meta.dirname, "../packages/daemon/src/release/maintenance-lock.ts");

it("serializes aliases across processes and reuses the same lock inode after SIGKILL", async () => {
  const home = tempDir(cleanup);
  const alias = join(tempDir(cleanup), "alias");
  const other = tempDir(cleanup);
  symlinkSync(home, alias, "dir");
  const file = join(home, "maintenance-lock.db");
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import { acquireMaintenanceLock } from ${JSON.stringify(entry)};
    const release = acquireMaintenanceLock(process.argv[1]);
    process.on("SIGTERM", () => { release(); process.exit(0); });
    process.stdout.write("held\\n");
    process.stdin.resume();
  `, alias], { stdio: ["pipe", "pipe", "inherit"] });
  const exit = once(child, "exit");
  let output = "";
  child.stdout.on("data", (data) => { output += data; });
  let inode: number;
  try {
    await waitFor(() => output.includes("held"), 5_000);
    inode = statSync(file).ino;
    expect(() => acquireMaintenanceLock(home)).toThrow(/update_busy/);
    acquireMaintenanceLock(other)();
  } finally {
    child.kill("SIGKILL");
    await exit;
  }
  acquireMaintenanceLock(home)();
  expect(statSync(file).ino).toBe(inode);
});

it("does not treat a Home as stopped while its daemon writer lease is held", async () => {
  const home = tempDir(cleanup);
  const lease = acquireSidecarLock(home, "daemon-lease.db", "daemon lease");
  expect(lease).toBeDefined();
  try {
    expect(daemonLeaseFree(home)).toBe(false);
    await expect(waitDaemonLeaseFree(home, 150)).rejects.toThrow(/writer_still_active/);
  } finally {
    lease!();
  }
  await waitDaemonLeaseFree(home, 500);
  expect(daemonLeaseFree(home)).toBe(true);
});
