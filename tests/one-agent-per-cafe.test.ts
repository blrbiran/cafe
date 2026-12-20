import { chmodSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { Supervisor } from "@cafe/daemon";
import { resumeOptions } from "../packages/daemon/src/supervisor.ts";
import { startDaemon, tempDir, useCleanup, waitFor } from "./helpers.ts";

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
    expect(() => sup.start({ dir })).toThrow(/project-agent is already running in .*src/);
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
    return { sup, call, startWhenFree };
  }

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
