import { spawn } from "node:child_process";
import { once } from "node:events";
import { statSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { serviceJob, withServiceJob } from "../packages/cli/src/service-job.ts";
import { tempDir, useCleanup, waitFor } from "./helpers.ts";

const cleanup = useCleanup();
const entry = join(import.meta.dirname, "../packages/cli/src/service-job.ts");

it("two Homes that share one service job serialize on the same lock", async () => {
  const accountHome = tempDir(cleanup);
  const job = serviceJob("/Users/a/.cafe", { platform: "darwin", accountHome, uid: 501, file: join(accountHome, "job.plist") })!;
  const other = serviceJob("/Users/b/.cafe", { platform: "darwin", accountHome, uid: 501, file: join(accountHome, "job.plist") })!;
  const linux = serviceJob("/Users/c/.cafe", { platform: "linux", accountHome, uid: 501, file: join(accountHome, "cafe.service") })!;
  expect(other.label).toBe(job.label);
  expect(other.domain).toBe(job.domain);
  expect(linux.label).not.toBe(job.label);

  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import { serviceJob, lockServiceJob } from ${JSON.stringify(entry)};
    const job = serviceJob(process.argv[1], { platform: "darwin", accountHome: process.argv[2], uid: 501, file: process.argv[2] + "/job.plist" });
    const { release } = lockServiceJob(job);
    process.stdout.write("held\\n");
    process.on("SIGTERM", () => { release(); process.exit(0); });
    setInterval(() => {}, 1000);
  `, "/Users/a/.cafe", accountHome], { stdio: ["ignore", "pipe", "inherit"] });
  const exit = once(child, "exit");
  let output = "";
  child.stdout.on("data", (data) => { output += data; });
  const lockFile = join(accountHome, "Library", "Application Support", "cafe", "service-jobs", "darwin-501-dev.cafe.daemon.db");
  try {
    await waitFor(() => output.includes("held"), 5_000);
    const before = statSync(lockFile).ino;
    await expect(withServiceJob(other, async () => undefined)).rejects.toThrow(/service_job_busy/);
    await withServiceJob(linux, async () => undefined);
    child.kill("SIGKILL");
    await exit;
    await withServiceJob(other, async () => {
      expect(statSync(lockFile).ino).toBe(before);
      await Promise.resolve();
      await expect(withServiceJob(job, async () => undefined)).rejects.toThrow(/service_job_busy/);
    });
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exit;
  }
});