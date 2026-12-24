import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Supervisor } from "@cafe/daemon";
import { TeamSpec } from "@cafe/protocol";
import { leftoverProcesses } from "../packages/daemon/src/proc/leftover.ts";
import { tempDir, useCleanup, waitFor } from "./helpers.ts";

const cleanup = useCleanup();
const children: ChildProcess[] = [];
afterEach(() => { for (const c of children.splice(0)) c.kill("SIGKILL"); });

/** A process as a member's shell would leave it: its own group, the member's environment. */
async function leave(script: string, env: Record<string, string>, ...args: string[]): Promise<number> {
  const child = spawn(process.execPath, [script, ...args], { env: { ...process.env, ...env }, detached: true, stdio: ["ignore", "pipe", "ignore"] });
  children.push(child);
  await new Promise((r) => child.stdout!.once("data", r)); // running, so its environment is readable
  return child.pid!;
}

describe("what a stopped member left running (#553)", () => {
  it("lists only that team's background members' processes, without their arguments or environment", async () => {
    const root = realpathSync(tempDir(cleanup, "cafe left over-"));
    const script = join(tempDir(cleanup), "preview.js");
    writeFileSync(script, "console.log('up'); setInterval(() => {}, 1000)");
    const member = (name: string, dir = root) => ({ CAFE_HEADLESS: "1", CAFE_DAEMON: "127.0.0.1:1", CAFE_TEAM_DIR: dir, CAFE_TEAM_MEMBER: name, SECRET_FOR_TEST: "hunter2" });
    const mine = await leave(script, member("dev"), "--token", "hunter2");
    await leave(script, member("rev"));
    await leave(script, member("dev", `${root}-other`));
    // Another daemon that runs the same roster still has its member at work.
    await leave(script, { ...member("dev"), CAFE_DAEMON: "127.0.0.1:2" });
    // A terminal opened for the same member has the same team variables, but is not a background worker.
    const { CAFE_HEADLESS: _, ...terminal } = member("dev");
    await leave(script, { ...terminal, CAFE_HEADLESS: "" });

    const found = await leftoverProcesses(root, ["dev"], "127.0.0.1:1");
    expect(found).toEqual([{ member: "dev", pid: mine, command: "node preview.js" }]);
    expect(JSON.stringify(found)).not.toContain("hunter2");
    expect((await leftoverProcesses(root, ["dev", "rev"], "127.0.0.1:1"))?.map((p) => p.member).sort()).toEqual(["dev", "rev"]);
    expect(await leftoverProcesses(root, ["orch"], "127.0.0.1:1")).toEqual([]);
  });

  it("reports a server a stopped member's shell left behind, not the member itself", async () => {
    const root = realpathSync(tempDir(cleanup));
    const home = tempDir(cleanup);
    const left = join(root, "left.pid");
    writeFileSync(join(root, "preview.js"), "console.log('up'); setInterval(() => {}, 1000)");
    // Like pi's bash tool: the command gets a process group of its own.
    const runtime = join(root, "fake-runtime.mjs");
    writeFileSync(runtime, `#!/usr/bin/env node
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const child = spawn(process.execPath, [${JSON.stringify(join(root, "preview.js"))}], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
child.stdout.once("data", () => { child.stdout.destroy(); child.unref(); writeFileSync(${JSON.stringify(left)}, String(child.pid)); });
setInterval(() => {}, 1000);
`);
    chmodSync(runtime, 0o755);
    const sup = new Supervisor({ home, daemonAddr: "127.0.0.1:1", piBin: runtime, extension: "/dev/null", trustUnverifiedRuntime: true, graceMs: 2_000 });
    cleanup.push(() => sup.shutdown());
    sup.startTeam(root, TeamSpec.parse({ name: "lab", channel: "lab", members: [{ name: "dev", dir: "." }] }));
    await waitFor(() => existsSync(left) && readFileSync(left, "utf8") !== "", 10_000);
    const pid = Number(readFileSync(left, "utf8"));
    cleanup.push(() => { try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } });
    expect(sup.personStop(root, "dev")).toBe(1);
    expect(await sup.leftover(root, ["dev"])).toEqual([{ member: "dev", pid, command: "node preview.js" }]);
  });

  it("does not repeat an argument that is not a script's path", async () => {
    const ps = join(tempDir(cleanup), "ps");
    writeFileSync(ps, `#!/bin/sh
printf '77 curl https://user:hunter2@host'
[ "$1" = axeww ] && printf ' CAFE_HEADLESS=1 CAFE_DAEMON=a CAFE_TEAM_DIR=/t CAFE_TEAM_MEMBER=dev'
echo
`, { mode: 0o755 });
    expect(await leftoverProcesses("/t", ["dev"], "a", ps)).toEqual([{ member: "dev", pid: 77, command: "curl" }]);
  });

  it("says it does not know when the process table cannot be read", async () => {
    expect(await leftoverProcesses("/nowhere", ["dev"], "127.0.0.1:1", "/nonexistent/ps")).toBeUndefined();
  });
});
