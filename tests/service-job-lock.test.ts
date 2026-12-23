import { spawn } from "node:child_process";
import { once } from "node:events";
import { statSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { defaultRunner, lockServiceJob, serviceJob, withServiceJob } from "../packages/cli/src/service-job.ts";
import { tempDir, useCleanup, waitFor } from "./helpers.ts";

const cleanup = useCleanup();
const entry = join(import.meta.dirname, "../packages/cli/src/service-job.ts");

it("verifies a fresh systemd install when is-enabled exits nonzero with only not-found on stdout", () => {
  const accountHome = tempDir(cleanup);
  const job = serviceJob(accountHome, { platform: "linux", accountHome })!;
  vi.stubEnv("XDG_RUNTIME_DIR", undefined);
  vi.stubEnv("DBUS_SESSION_BUS_ADDRESS", undefined);
  const { locked, release } = lockServiceJob(job, {
    runner: (cmd) => cmd[2] === "is-enabled"
      ? defaultRunner([process.execPath, "-e", 'console.log("not-found"); process.exitCode = 4'])
      : { ok: true, stdout: `Id=${job.label}\nLoadState=not-found\nActiveState=inactive\nMainPID=0\nUnitFileState=\nFragmentPath=\nDropInPaths=\nNeedDaemonReload=no\nJob=\n`, stderr: "" },
  });
  try {
    expect(locked.inspectLinuxInstall(accountHome, undefined)).toEqual({ loaded: false, enablement: "not-found", quiescent: true });
  } finally {
    release();
    vi.unstubAllEnvs();
  }
});

it("keeps the execution failure when a timed-out command wrote stdout before exiting", () => {
  const result = defaultRunner([process.execPath, "-e", `
    process.on("SIGTERM", () => process.exit(4));
    console.log("not-found");
    setInterval(() => {}, 1000);
  `]);
  expect(result).toMatchObject({ ok: false, stdout: "not-found\n" });
  expect(result.stderr).toContain("ETIMEDOUT");
});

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
    await expect(withServiceJob(other, async () => undefined, { lockWaitMs: 0 })).rejects.toThrow(/service_job_busy/);
    await withServiceJob(linux, async () => undefined);
    child.kill("SIGKILL");
    await exit;
    await withServiceJob(other, async () => {
      expect(statSync(lockFile).ino).toBe(before);
      await Promise.resolve();
      await expect(withServiceJob(job, async () => undefined, { lockWaitMs: 0 })).rejects.toThrow(/service_job_busy/);
    });
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exit;
  }
});

it("a Home waits for another Home's short operation on the same job instead of failing", async () => {
  const accountHome = tempDir(cleanup);
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import { serviceJob, lockServiceJob } from ${JSON.stringify(entry)};
    const job = serviceJob("/Users/a/.cafe", { platform: "darwin", accountHome: process.argv[1], uid: 501 });
    const { release } = lockServiceJob(job);
    process.stdout.write("held\\n");
    setTimeout(release, 500);
  `, accountHome], { stdio: ["ignore", "pipe", "inherit"] });
  const exit = once(child, "exit");
  await once(child.stdout, "data");
  const job = serviceJob("/Users/b/.cafe", { platform: "darwin", accountHome, uid: 501 })!;
  await expect(withServiceJob(job, async () => "ran")).resolves.toBe("ran");
  await exit;
});
