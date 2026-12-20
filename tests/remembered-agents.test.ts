import { chmodSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { Store, Supervisor } from "@cafe/daemon";
import { resumeOptions, type RememberedAgent } from "../packages/daemon/src/supervisor.ts";
import { startDaemon, tempDir, useCleanup, waitFor } from "./helpers.ts";

/**
 * #461 (spec 2026-12-20 remembered agents): `cafe barista stop` used to forget how the agent ran, so a
 * Codex agent came back as pi after a stop and a plain `cafe barista start`.
 */
const FAKE_PI = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-pi.mjs");
chmodSync(FAKE_PI, 0o755);
const cleanup = useCleanup();

describe("resumeOptions (§7.6)", () => {
  const codex: RememberedAgent = { dir: "/p", agent: "codex", access: "workspace-write", model: "m1" };
  it("starts exactly as last time when no option is given", () => {
    expect(resumeOptions({}, codex)).toEqual({ dir: "/p", agent: "codex", access: "workspace-write", model: "m1", tui: undefined });
  });
  it("keeps the remembered runtime when only other options are given, and takes those options as given", () => {
    expect(resumeOptions({ access: "workspace-write" }, { dir: "/p", agent: "codex", model: "m1" })).toEqual({ agent: "codex", access: "workspace-write" });
    expect(resumeOptions({ model: "m2" }, codex)).toEqual({ agent: "codex", model: "m2" });
  });
  it("lets an explicit runtime win, and changes nothing without a memory", () => {
    expect(resumeOptions({ agent: "pi" }, codex)).toEqual({ agent: "pi" });
    expect(resumeOptions({}, undefined)).toEqual({});
    expect(resumeOptions({}, { dir: "/p", bin: "omp" })).toMatchObject({ agent: "omp" });
  });
});

async function daemonWithSupervisor() {
  const d = await startDaemon("remembered", { mode: "root" });
  cleanup.push(d.stop);
  const sup = new Supervisor({ home: d.home, store: d.daemon.store, daemonAddr: d.addr, piBin: FAKE_PI, extension: "/dev/null", trustUnverifiedRuntime: true, graceMs: 100 });
  d.daemon.supervisor = sup;
  cleanup.push(() => sup.shutdown());
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`http://${d.addr}${path}`, { method, headers: { authorization: "Bearer t0k", "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: res.status, body: await res.json() as any };
  };
  return { d, sup, call };
}

describe("a stopped agent comes back as it ran (#461)", () => {
  it("remembers on stop, resumes with no options, lists it while stopped and keys it by its .cafe", async () => {
    const { sup, call } = await daemonWithSupervisor();
    const root = tempDir(cleanup, "cafe-remember-");
    const agentDir = join(root, "proj");
    mkdirSync(join(agentDir, "src"), { recursive: true });
    writeFileSync(join(agentDir, ".cafe"), "name: project-agent\n");

    // Started from a subdirectory, with write access (the fake pi stands in for any runtime).
    const started = await call("POST", "/api/baristas", { dir: join(agentDir, "src"), access: "workspace-write" });
    expect(started.status, JSON.stringify(started.body)).toBe(200);
    expect(started.body[0]).toMatchObject({ access: "workspace-write" });
    expect((await call("GET", "/api/baristas/stopped")).body).toEqual([]);

    expect((await call("DELETE", `/api/baristas?dir=${encodeURIComponent(join(agentDir, "src"))}`)).body).toEqual({ stopped: 1 });
    const stopped = (await call("GET", "/api/baristas/stopped")).body;
    expect(stopped).toEqual([{ dir: join(agentDir, "src"), cafe: realpathSync(join(agentDir, ".cafe")), name: "project-agent", agent: "pi", access: "workspace-write" }]);

    // The hint names the agent's own directory; the memory is found from there too. A write-enabled
    // worker reserves its directory until it has fully stopped, so wait for that first.
    let resumed = await call("POST", "/api/baristas", { dir: agentDir });
    await waitFor(async () => {
      if (resumed.status === 200) return true;
      expect(resumed.body.message).toContain("still stopping");
      resumed = await call("POST", "/api/baristas", { dir: agentDir });
      return resumed.status === 200;
    }, 8000);
    expect(resumed.status, JSON.stringify(resumed.body)).toBe(200);
    // #469: found from the .cafe root, it runs where it last ran (its write scope never widens).
    expect(resumed.body[0]).toMatchObject({ dir: join(agentDir, "src"), access: "workspace-write" });
    expect((await call("GET", "/api/baristas/stopped")).body).toEqual([]);
    expect(sup.list()).toHaveLength(1);
  });

  it("validates a remembered configuration like an explicit one", async () => {
    const { d, call } = await daemonWithSupervisor();
    const dir = tempDir(cleanup, "cafe-remember-");
    writeFileSync(join(dir, ".cafe"), "name: solo\n");
    d.daemon.store.durably(() => d.daemon.store.state.put("barista_last", realpathSync(join(dir, ".cafe")), { dir }));
    // pi is remembered: a model alone keeps pi, which cannot take one.
    const res = await call("POST", "/api/baristas", { dir, model: "m1" });
    expect(res.status).toBe(400);
    expect(res.body.message).toContain("model is for agent codex or claude");
  });

  it("forgets an agent whose .cafe is gone, keeps one that cannot be read", async () => {
    const { d, call } = await daemonWithSupervisor();
    const gone = tempDir(cleanup, "cafe-remember-");
    const broken = tempDir(cleanup, "cafe-remember-");
    writeFileSync(join(gone, ".cafe"), "name: gone\n");
    writeFileSync(join(broken, ".cafe"), "name: [unclosed\n");
    const goneKey = realpathSync(join(gone, ".cafe"));
    d.daemon.store.durably(() => {
      d.daemon.store.state.put("barista_last", goneKey, { dir: gone, agent: "codex" });
      d.daemon.store.state.put("barista_last", realpathSync(join(broken, ".cafe")), { dir: broken, agent: "claude" });
    });
    rmSync(gone, { recursive: true, force: true });
    expect((await call("GET", "/api/baristas/stopped")).body).toEqual([{ dir: broken, cafe: realpathSync(join(broken, ".cafe")), agent: "claude" }]);
    expect(d.daemon.store.state.get("barista_last", goneKey)).toBeUndefined();
  });

  it("is still remembered after the daemon restarts, and not written by a restore", async () => {
    const home = tempDir(cleanup, "cafe-remember-home-");
    const dir = tempDir(cleanup, "cafe-remember-");
    writeFileSync(join(dir, ".cafe"), "name: solo\n");
    const first = new Supervisor({ home, daemonAddr: "127.0.0.1:1", piBin: FAKE_PI, extension: "/dev/null", trustUnverifiedRuntime: true, graceMs: 100 });
    first.start({ dir, access: "workspace-write" });
    await first.shutdown();
    // A restore brings the running one back without writing memory; a stop writes it.
    const second = new Supervisor({ home, daemonAddr: "127.0.0.1:1", piBin: FAKE_PI, extension: "/dev/null", trustUnverifiedRuntime: true, graceMs: 100 });
    cleanup.push(() => second.shutdown());
    await second.restore();
    // Nothing was written: the stored memory is still empty (remembered() reads the listed worker now).
    const stored = () => (second as unknown as { store: Store }).store.state.get("barista_last", realpathSync(join(dir, ".cafe")));
    expect(stored()).toBeUndefined();
    await waitFor(() => second.list().length === 1);
    second.stop(dir);
    expect(second.remembered(dir)).toEqual({ dir, access: "workspace-write" });
  });
});

// Walkthrough P2-4/P2-7: `cafe barista start` removes a Barista that could not start; the memory keeps why,
// so `barista list`, `agents` and `ask` address the failure instead of repeating the same start.
describe("a start that gave up", () => {
  it("is remembered with its reason, and a missing executable reads as not found", async () => {
    const home = tempDir(cleanup, "cafe-remember-home-");
    const dir = tempDir(cleanup, "cafe-remember-");
    writeFileSync(join(dir, ".cafe"), "name: project-agent\n");
    const sup = new Supervisor({ home, daemonAddr: "127.0.0.1:1", piBin: "/nonexistent-cafe-bin/pi", extension: "/dev/null", graceMs: 100 });
    cleanup.push(() => sup.shutdown());
    sup.start({ dir });
    await waitFor(() => sup.list()[0]?.state === "failed");
    expect(sup.list()[0]!.lastError).toBe("pi was not found: no '/nonexistent-cafe-bin/pi' executable on the daemon's PATH");
    sup.stop(dir);
    expect(sup.stoppedAgents()).toEqual([expect.objectContaining({
      name: "project-agent", agent: "pi", failure: { reason: "pi was not found: no '/nonexistent-cafe-bin/pi' executable on the daemon's PATH", code: "not_found" },
    })]);
  });
});

describe("a state map added after the ladder reaches an existing Home (Round 150 trap)", () => {
  it("the daemon's Store creates a missing map on open", () => {
    const home = tempDir(cleanup, "cafe-remember-home-");
    const first = new Store(home, { migrate: true });
    first.close();
    const raw = new Store(home, { migrate: false });
    raw.durably(() => (raw as unknown as { db: { exec(sql: string): void } }).db.exec("DROP TABLE state_barista_last"));
    raw.close();
    const reopened = new Store(home, { migrate: true });
    cleanup.push(() => reopened.close());
    expect(reopened.state.map("barista_last")).toEqual({});
    reopened.durably(() => reopened.state.put("barista_last", "/x/.cafe", { dir: "/x" }));
    expect(reopened.state.get("barista_last", "/x/.cafe")).toEqual({ dir: "/x" });
  });
});
