import { spawn } from "node:child_process";
import { once } from "node:events";
import { statSync, symlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { acquireMaintenanceLock } from "../packages/cli/src/maintenance-lock.ts";
import { tempDir, useCleanup, waitFor } from "./helpers.ts";

const cleanup = useCleanup();
const entry = resolve(import.meta.dirname, "../packages/cli/src/maintenance-lock.ts");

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
