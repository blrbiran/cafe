import { chmodSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { Supervisor } from "@cafe/daemon";
import { TeamSpec } from "@cafe/protocol";
import { memberLaunchHash, readCafeFile } from "@cafe/protocol/cafe-file";
import { resumeOptions } from "../packages/daemon/src/supervisor.ts";
import { runCafe } from "./cli-runner.ts";
import { barista, identity, startDaemon, tempDir, useCleanup, waitFor } from "./helpers.ts";

/**
 * #469 (spec 2026-12-20 one agent per .cafe): an agent is its `.cafe`. A worker is found by that file
 * from any directory of its tree, there is at most one per `.cafe`, and "as it last ran" includes where.
 */
const FAKE_PI = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-pi.mjs");
chmodSync(FAKE_PI, 0o755);
const cleanup = useCleanup();

function project() {
  const root = tempDir(cleanup, "cafe-one-agent-");
  const dir = realpathSync(root);
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, ".cafe"), "name: project-agent\n");
  return { dir, src: join(dir, "src") };
}

function supervisor() {
  const home = tempDir(cleanup, "cafe-one-agent-home-");
  const sup = new Supervisor({ home, daemonAddr: "127.0.0.1:1", piBin: FAKE_PI, extension: "/dev/null", trustUnverifiedRuntime: true, graceMs: 100 });
  cleanup.push(() => sup.shutdown());
  return sup;
}

describe("one worker per .cafe (§2.1)", () => {
  it("refuses a second worker for the same .cafe from another directory of its tree", () => {
    const sup = supervisor();
    const { dir, src } = project();
    sup.start({ dir: src });
    expect(() => sup.start({ dir })).toThrow(expect.objectContaining({ code: "already_running", message: expect.stringMatching(/project-agent is already running in .*src\nnext: .*cafe barista stop --dir /) }));
    expect(sup.list()).toHaveLength(1);
  });

  it("stops the agent from any directory of its tree, and says when nothing ran", () => {
    const sup = supervisor();
    const { dir, src } = project();
    sup.start({ dir: src });
    expect(sup.stop(dir)).toBe(1);
    expect(sup.list()).toHaveLength(0);
    expect(sup.stop(dir)).toBe(0);
  });

  it("still stops a worker whose directory got its own .cafe while it ran (review I2)", () => {
    const sup = supervisor();
    const { src } = project();
    sup.start({ dir: src });
    writeFileSync(join(src, ".cafe"), "name: inner\n");
    expect(sup.stop(src)).toBe(1);
  });

  it("a worker that ran after the stop is what 'last ran' means, not the older memory (branch review I1)", () => {
    const sup = supervisor();
    const { dir, src } = project();
    sup.start({ dir: src, access: "workspace-write" });
    sup.stop(src);
    expect(sup.remembered(dir)).toEqual({ dir: src, access: "workspace-write" });
    sup.start({ dir });
    (sup as unknown as { workers: Array<{ failed: boolean }> }).workers[0]!.failed = true;
    expect(sup.remembered(dir)).toEqual({ dir });
  });

  it("keeps a subdirectory with its own .cafe a separate agent", () => {
    const sup = supervisor();
    const { dir, src } = project();
    writeFileSync(join(src, ".cafe"), "name: inner\n");
    sup.start({ dir });
    sup.start({ dir: src });
    expect(sup.list()).toHaveLength(2);
    expect(sup.stop(src)).toBe(1);
    expect(sup.list().map((w) => w.dir)).toEqual([dir]);
  });
});

describe("resume includes the directory (§2.2)", () => {
  it("restores the remembered dir only when no runtime option is given", () => {
    const last = { dir: "/p/src", agent: "codex" as const, access: "workspace-write" as const };
    expect(resumeOptions({ dir: "/p" }, last)).toMatchObject({ dir: "/p/src", agent: "codex", access: "workspace-write" });
    expect(resumeOptions({ dir: "/p", agent: "pi" }, last)).toEqual({ dir: "/p", agent: "pi" });
    expect(resumeOptions({ dir: "/p", model: "m" }, last)).toEqual({ dir: "/p", agent: "codex", model: "m" });
  });

  async function daemonWithSupervisor() {
    const d = await startDaemon("one-agent", { mode: "root" });
    cleanup.push(d.stop);
    const sup = new Supervisor({ home: d.home, store: d.daemon.store, daemonAddr: d.addr, piBin: FAKE_PI, extension: "/dev/null", trustUnverifiedRuntime: true, graceMs: 100 });
    d.daemon.supervisor = sup;
    cleanup.push(() => sup.shutdown());
    const call = async (method: string, path: string, body?: unknown) => {
      const res = await fetch(`http://${d.addr}${path}`, { method, headers: { authorization: "Bearer t0k", "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
      return { status: res.status, body: await res.json() as any };
    };
    // A write-enabled worker reserves its directory until it has fully stopped.
    const startWhenFree = async (body: unknown) => {
      let res = await call("POST", "/api/baristas", body);
      await waitFor(async () => {
        if (res.status === 200 || !String(res.body.message).includes("still stopping")) return true;
        res = await call("POST", "/api/baristas", body);
        return false;
      }, 8000);
      return res;
    };
    const run = (...args: string[]) => runCafe(args, { addr: d.addr, home: d.home });
    return { d, sup, call, run, startWhenFree };
  }

  it.each([["missing", /working directory does not exist/i], ["plain-file", /working directory is not a directory/i], ["plain-file/subdir", /working directory is not a directory/i]])(
    "reports an invalid working directory (%s) before spawning (#490)", async (name, message) => {
      const { sup, run } = await daemonWithSupervisor();
      const dir = tempDir(cleanup, "cafe-barista-cwd-");
      writeFileSync(join(dir, "plain-file"), "not a directory");
      const target = join(dir, name);
      const result = await run("--json", "barista", "start", "--dir", target);
      expect(result.status, result.stdout).toBe(1);
      expect(JSON.parse(result.stdout)).toMatchObject({ message: expect.stringMatching(message), next: expect.stringContaining("--dir") });
      expect(result.stdout).toContain(target);
      expect(result.stdout).not.toMatch(/spawn|ENOENT/);
      expect(sup.list()).toEqual([]);
    },
  );

  it("still starts and stops a plain directory without a .cafe (#490)", async () => {
    const { call } = await daemonWithSupervisor();
    const dir = tempDir(cleanup, "cafe-barista-no-identity-");
    const start = await call("POST", "/api/baristas", { dir });
    expect(start.status, JSON.stringify(start.body)).toBe(200);
    expect(start.body).toEqual([expect.objectContaining({ dir })]);
    const stop = await call("DELETE", `/api/baristas?dir=${encodeURIComponent(dir)}`);
    expect(stop.body).toEqual({ stopped: 1 });
  });

  it("lists team members distinctly and directs a plain stop to team stop (#486)", async () => {
    const { sup, call, run } = await daemonWithSupervisor();
    const root = realpathSync(tempDir(cleanup, "cafe-barista-targets-"));
    const red = join(root, "red team");
    const green = join(root, "green");
    const plain = join(root, "plain");
    for (const dir of [red, green, plain]) mkdirSync(dir);
    const mon = { name: "mon", dir: "." };
    sup.startTeam(red, TeamSpec.parse({ name: "red", channel: "red", members: [mon, { name: "dev", dir: "." }] }));
    mkdirSync(join(green, "work"));
    sup.startTeam(green, TeamSpec.parse({ name: "green", channel: "green", members: [mon, { name: "..", dir: "work" }] }));
    sup.start({ dir: plain });

    const list = await run("barista", "list");
    const refused = await run("barista", "stop", "--dir", red);
    expect((await call("DELETE", `/api/baristas?${new URLSearchParams({ dir: red, team: "1" })}`)).status).toBe(400);
    const stop = await call("POST", "/api/team-stop", { rosterDir: red, members: ["mon"] });
    const remaining = await call("GET", "/api/baristas");
    expect(list.status, list.stderr).toBe(0);
    for (const label of ["red team/mon", "red team/dev", "green/mon", `green/.. (roster: ${green}; cwd: ${join(green, "work")})`, `${plain}#1`]) expect.soft(list.stdout).toContain(label);
    expect.soft(refused.status, refused.stdout).toBe(1);
    expect(refused.stderr).toMatch(/team roster[\s\S]*cafe team stop/);
    expect(stop.body).toEqual({ team: "red", channel: "red", stopped: 1, members: ["mon"], stillOnline: [], leftover: [] });
    expect(remaining.body).toEqual(expect.arrayContaining([
      expect.objectContaining({ rosterDir: red, member: "dev", running: true }),
      expect.objectContaining({ rosterDir: green, member: "mon", running: true }),
      expect.objectContaining({ dir: plain, running: true }),
    ]));
    expect(remaining.body).not.toEqual(expect.arrayContaining([expect.objectContaining({ rosterDir: red, member: "mon", running: true })]));
  });

  it("a team stop names the members still open in a terminal, and does not mark them stopped", async () => {
    const { d, sup, call } = await daemonWithSupervisor();
    const root = realpathSync(tempDir(cleanup, "cafe-team-stop-tui-"));
    for (const dir of ["a", "b"]) mkdirSync(join(root, dir));
    writeFileSync(join(root, ".cafe"), JSON.stringify({ name: "shop", team: { name: "shop", channel: "shop", members: [{ name: "orch", duty: "orchestrator", mode: "tui", dir: "a" }, { name: "dev", dir: "b" }] } }));
    const synced = await call("POST", "/api/team-sync", { rosterDir: root });
    expect(synced.status, JSON.stringify(synced.body)).toBe(200);
    const team = readCafeFile(join(root, ".cafe")).team!;
    const orch = await barista(d.addr, identity("orch", { mode: "tui", member: "orch", team: "shop", teamChannel: "shop", channels: ["shop"], cwd: join(root, "a"), memberLaunchHash: memberLaunchHash(root, team, team.members[0]!) }));
    cleanup.push(() => orch.client.close());
    expect((await call("POST", "/api/team-stop", { team: "shop", channel: "shop", members: ["orch"] })).body).toEqual({ team: "shop", channel: "shop", stopped: 0, members: [], stillOnline: ["orch"], leftover: [] });
    expect(sup.syncedRosters()[0]!.run?.orch).not.toBe("stopped");
    expect((await call("POST", "/api/team-stop", { rosterDir: root })).body).toMatchObject({ members: ["dev"], stillOnline: ["orch"] });
    expect((await call("POST", "/api/team-stop", { rosterDir: join(root, "a") })).body.error).toBe("not_found");
  });

  it("directs a plain stop at a roster file to team stop even with no worker running (#486)", async () => {
    const { run } = await daemonWithSupervisor();
    const dir = tempDir(cleanup, "cafe-idle-roster-");
    writeFileSync(join(dir, ".cafe"), "name: idle\nteam:\n  channel: idle\n  members:\n    - name: orch\n      duty: orchestrator\n      dir: .\n");
    const result = await run("--json", "barista", "stop", "--dir", dir);
    expect(result.status, result.stdout).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({ message: expect.stringContaining("team roster"), next: expect.stringContaining("cafe team stop") });
  });

  it("a write agent started in a subdirectory comes back there, never widened to the .cafe root", async () => {
    const { sup, call, startWhenFree } = await daemonWithSupervisor();
    const { dir, src } = project();
    expect((await call("POST", "/api/baristas", { dir: src, access: "workspace-write" })).status).toBe(200);
    expect((await call("DELETE", `/api/baristas?dir=${encodeURIComponent(dir)}`)).body).toEqual({ stopped: 1 });
    const resumed = await startWhenFree({ dir });
    expect(resumed.status, JSON.stringify(resumed.body)).toBe(200);
    expect(resumed.body[0]).toMatchObject({ dir: src, cwd: src, access: "workspace-write" });
    expect(sup.list()).toHaveLength(1);
  });

  it("an agent started at the root comes back at the root when resumed from a subdirectory", async () => {
    const { call, startWhenFree } = await daemonWithSupervisor();
    const { dir, src } = project();
    expect((await call("POST", "/api/baristas", { dir })).status).toBe(200);
    expect((await call("DELETE", `/api/baristas?dir=${encodeURIComponent(src)}`)).body).toEqual({ stopped: 1 });
    const resumed = await startWhenFree({ dir: src });
    expect(resumed.body[0]).toMatchObject({ dir });
  });

  it("any option starts where asked, read-only unless --write is given", async () => {
    const { call, startWhenFree } = await daemonWithSupervisor();
    const { dir, src } = project();
    expect((await call("POST", "/api/baristas", { dir: src, access: "workspace-write" })).status).toBe(200);
    await call("DELETE", `/api/baristas?dir=${encodeURIComponent(src)}`);
    const moved = await startWhenFree({ dir, agent: "pi" });
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);
    expect(moved.body[0].dir).toBe(dir);
    expect(moved.body[0].access).toBeUndefined();
  });

  it("refuses when the remembered directory is gone instead of starting somewhere wider", async () => {
    const { call, startWhenFree } = await daemonWithSupervisor();
    const { dir, src } = project();
    expect((await call("POST", "/api/baristas", { dir: src, access: "workspace-write" })).status).toBe(200);
    await call("DELETE", `/api/baristas?dir=${encodeURIComponent(src)}`);
    rmSync(src, { recursive: true, force: true });
    const res = await startWhenFree({ dir });
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/last ran in .*src, which no longer exists/);
  });

  it("refuses when a file replaced the remembered working directory (#490)", async () => {
    const { sup, call, run } = await daemonWithSupervisor();
    const { dir, src } = project();
    expect((await call("POST", "/api/baristas", { dir: src })).status).toBe(200);
    await call("DELETE", `/api/baristas?dir=${encodeURIComponent(dir)}`);
    rmSync(src, { recursive: true, force: true });
    writeFileSync(src, "a file replaced the directory");
    const result = await run("--json", "barista", "start", "--dir", dir);
    expect(result.status, result.stdout).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({ message: expect.stringContaining(`last ran in ${src}, which is not a directory`), next: expect.stringContaining("--agent") });
    expect(sup.list()).toEqual([]);
  });

  it("keeps the start-here guidance when the remembered path cannot be accessed (#490)", async () => {
    const { sup, call } = await daemonWithSupervisor();
    const { dir, src } = project();
    expect((await call("POST", "/api/baristas", { dir: src })).status).toBe(200);
    await call("DELETE", `/api/baristas?dir=${encodeURIComponent(dir)}`);
    rmSync(src, { recursive: true, force: true });
    symlinkSync("src", src);
    const result = await call("POST", "/api/baristas", { dir });
    expect(result.status, JSON.stringify(result.body)).toBe(400);
    expect(result.body.message).toContain(`last ran in ${src}`);
    expect(result.body.message).toContain("next: pass an option to start it here");
    expect(sup.list()).toEqual([]);
  });

  it("refuses when the remembered directory now belongs to another agent (review I1)", async () => {
    const { call, startWhenFree } = await daemonWithSupervisor();
    const { dir, src } = project();
    expect((await call("POST", "/api/baristas", { dir: src, access: "workspace-write" })).status).toBe(200);
    await call("DELETE", `/api/baristas?dir=${encodeURIComponent(src)}`);
    writeFileSync(join(src, ".cafe"), "name: inner\n");
    const res = await startWhenFree({ dir });
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/now belongs to another agent; pass an option to start it here \(e\.g\. --agent pi --write\)/);
  });
});
