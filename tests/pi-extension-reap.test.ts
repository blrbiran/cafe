import { spawn } from "node:child_process";
import { expect, it } from "vitest";
import { elapsedSeconds, reapRunGroups, runGroups, trackShellGroups } from "../packages/pi-extension/src/reap.ts";

/** #425: after a task stop ends a run, the commands that run started do not outlive it. */
it("reads ps elapsed times", () => {
  expect(elapsedSeconds("00:07")).toBe(7);
  expect(elapsedSeconds("01:02:03")).toBe(3723);
  expect(elapsedSeconds("2-00:00:01")).toBe(172_801);
  expect(elapsedSeconds("bad")).toBeUndefined();
});

it("picks only the run's own command groups: children of this process, group leaders, young, not ours", () => {
  const ps = [
    "  101   50  101 00:03", // the run's command: child, leader, 3 s old
    "  102   50   50 00:02", // a child in this process's group (not a detached command)
    "  103   50  103 05:00", // started before the run (an MCP server)
    "  104   77  104 00:01", // someone else's child
    "  105   50  105 00:01", // the daemon starter this extension spawned
  ].join("\n");
  expect(runGroups(ps, 50, 10, new Set([105]))).toEqual([101]);
});

it("does not certify cleanup when a recorded shell's leader has already exited", async () => {
  const tracked = trackShellGroups();
  const command = spawn("/bin/sh", ["-c", tracked.wrap("sleep 15 </dev/null >/dev/null 2>&1 &")], { detached: true, stdio: "ignore" });
  try {
    await new Promise<void>((resolve, reject) => { command.once("error", reject); command.once("exit", (code) => code === 0 ? resolve() : reject(new Error(`fixture shell exited ${code}`))); });
    expect(() => process.kill(-command.pid!, 0)).not.toThrow();
    await expect(tracked.verify(75)).rejects.toThrow(/still present/);
    expect(() => process.kill(-command.pid!, 0)).not.toThrow(); // an automatic probe never signals
  } finally {
    try { process.kill(-command.pid!, "SIGKILL"); } catch { /* gone */ }
    tracked.dispose();
  }
});

it("ends a detached command started during the run, and leaves an older one", async () => {
  const older = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
  await new Promise((r) => setTimeout(r, 2_100));
  const runStartedAt = Date.now();
  const command = spawn("sh", ["-c", "sleep 30"], { detached: true, stdio: "ignore" });
  const exited = new Promise((r) => command.once("exit", r));
  try {
    await new Promise((r) => setTimeout(r, 200));
    const reaped = await reapRunGroups(runStartedAt, 200);
    expect(reaped).toContain(command.pid);
    expect(reaped).not.toContain(older.pid);
    await exited;
    expect(older.exitCode).toBeNull();
  } finally {
    try { process.kill(-older.pid!, "SIGKILL"); } catch { /* gone */ }
    try { process.kill(-command.pid!, "SIGKILL"); } catch { /* gone */ }
  }
}, 15_000);
