import { existsSync, mkdirSync, mkdtempSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { backUpDatabase, diskSchema, readUpdateState, writeUpdateState, type Trial } from "../packages/daemon/src/release/state.ts";
import { decideTrial, promote, recoverTrial } from "../packages/daemon/src/release/trial.ts";
import { runDaemon } from "../packages/daemon/src/index.ts";

// Round 172 (#27 A2, spec §3.4): a handover's trial and every way it ends.
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function home(): string {
  const h = mkdtempSync(join(tmpdir(), "cafe-trial-"));
  dirs.push(h);
  for (const v of ["0.2.0", "0.2.1"]) mkdirSync(join(h, "releases", v, "bin"), { recursive: true });
  return h;
}
function schema(h: string, v: number): void {
  const db = new DatabaseSync(join(h, "cafe.db"));
  db.exec(`PRAGMA user_version = ${v}`);
  db.close();
}
const trial = (o: Partial<Trial> = {}): Trial => ({ to: "0.2.1", from: "0.2.0", fromBin: "/old/bin/cafe.js", fromSchema: 14, pid: 4242, reason: "follow", phase: "handover", at: 1, options: [], ...o });

describe("decideTrial", () => {
  it("is this process's trial only for its own PID and version, never after a fallback or long after", () => {
    const now = 10_000_000;
    const s = { updatedAt: 0, log: [], trial: trial({ at: now }) };
    expect(decideTrial(s, 4242, "0.2.1", {}, now).kind).toBe("trial");
    expect(decideTrial(s, 4242, "0.2.0", {}, now).kind).toBe("recover");
    expect(decideTrial(s, 99, "0.2.1", {}, now).kind).toBe("recover");
    expect(decideTrial({ updatedAt: 0, log: [] }, 4242, "0.2.1", {}, now).kind).toBe("none");
    // The fallback of a failed trial in the same PID (code review I2), a stale record, a stopped one.
    expect(decideTrial(s, 4242, "0.2.1", { CAFE_TRIAL_DONE: "4242" }, now).kind).toBe("recover");
    expect(decideTrial(s, 4242, "0.2.1", {}, now + 10 * 60_000).kind).toBe("recover");
    expect(decideTrial({ ...s, trial: trial({ at: now, phase: "stopped" }) }, 4242, "0.2.1", {}, now).kind).toBe("recover");
  });
});

describe("recoverTrial", () => {
  it("clears a trial still leaving after it lost the race, or that a person stopped, without holding it", () => {
    for (const phase of ["handover", "stopped"] as const) {
      const h = home();
      writeUpdateState(h, { updatedAt: 0, log: [], trial: trial({ phase }) });
      expect(recoverTrial(h, trial({ phase }), 14, "x", () => true).kind).toBe("start");
      const s = readUpdateState(h);
      expect(s.trial).toBeUndefined();
      expect(s.hold).toBeUndefined();
      expect(s.log).toEqual([]);
    }
  });

  it("holds a trial that died before it could take the lease (a release that cannot load)", () => {
    const h = home();
    writeUpdateState(h, { updatedAt: 0, log: [], trial: trial({ phase: "handover" }) });
    expect(recoverTrial(h, trial({ phase: "handover" }), 14, "it stopped before it could serve", () => false).kind).toBe("start");
    expect(readUpdateState(h).hold).toMatchObject({ version: "0.2.1", reason: "failed" });
  });

  it("restores the pre-update copy of a trial that migrated and failed before any Host link", () => {
    const h = home();
    schema(h, 14);
    const backup = backUpDatabase(h, "0.2.1")!;
    schema(h, 15);
    writeUpdateState(h, { updatedAt: 0, log: [], trial: trial({ phase: "running", backup }) });
    const r = recoverTrial(h, trial({ phase: "running", backup }), 14, "boom");
    expect(r).toMatchObject({ kind: "start", note: expect.stringContaining("restored") });
    expect(diskSchema(join(h, "cafe.db"))).toBe(14);
    const s = readUpdateState(h);
    expect(s.hold).toMatchObject({ version: "0.2.1", reason: "failed", error: "boom" });
    expect(s.log.at(-1)).toMatchObject({ action: "trial", ok: false, to: "0.2.1" });
    expect(s.trial).toBeUndefined();
  });

  it("never restores once the trial joined the network; holds it when the previous release opens the database", () => {
    const h = home();
    schema(h, 14);
    const backup = backUpDatabase(h, "0.2.1")!;
    const r = recoverTrial(h, trial({ phase: "networked", backup }), 14);
    expect(r.kind).toBe("start");
    expect(readUpdateState(h).hold?.version).toBe("0.2.1");
  });

  it("recovers forward when the trial joined the network and only it opens the migrated database", () => {
    const h = home();
    schema(h, 14);
    const backup = backUpDatabase(h, "0.2.1")!;
    schema(h, 15);
    writeUpdateState(h, { updatedAt: 0, log: [], lastGood: "0.2.0", trial: trial({ phase: "networked", backup }) });
    const r = recoverTrial(h, trial({ phase: "networked", backup }), 14);
    expect(r).toMatchObject({ kind: "forward", to: "0.2.1" });
    expect(diskSchema(join(h, "cafe.db"))).toBe(15);
    const s = readUpdateState(h);
    expect(s).toMatchObject({ current: "0.2.1", lastGood: "0.2.1", hold: { version: "0.2.1", reason: "kept" } });
    expect(readlinkSync(join(h, "current"))).toContain("0.2.1");
  });
});

describe("a trial a person stopped", () => {
  it("is not held; its database is settled by the phase it was stopped in", () => {
    const h = home();
    schema(h, 14);
    const backup = backUpDatabase(h, "0.2.1")!;
    schema(h, 15);
    const stopped = trial({ phase: "stopped", stoppedFrom: "running", backup });
    writeUpdateState(h, { updatedAt: 0, log: [], trial: stopped });
    expect(recoverTrial(h, stopped, 14).kind).toBe("start");
    expect(diskSchema(join(h, "cafe.db"))).toBe(14);
    const s = readUpdateState(h);
    expect(s.hold).toBeUndefined();
    expect(s.trial).toBeUndefined();
  });
});

it("keeps a promoted daemon serving if the optional listener hint cannot be written", async () => {
  const h = home();
  mkdirSync(join(h, "daemon.endpoint.json"));
  writeFileSync(join(h, "config.yml"), "port: 0\ndiscovery: false\nsecurity:\n  mode: plaintext\n");
  writeUpdateState(h, { current: "0.2.0", updatedAt: 0, log: [], trial: trial({ pid: process.pid, at: Date.now() }) });
  const logs: string[] = [];
  const never = (): never => { throw new Error("unexpected exit or fallback"); };
  const running = await runDaemon({ home: h, noSupervisor: true, version: "0.2.1", log: (line) => logs.push(line),
    handover: { fromBin: "/new/bin/cafe.js", options: [], execve: never, exit: never } });
  try {
    const healthy = await fetch(`http://127.0.0.1:${running.server.port}/api/health`);
    expect(await healthy.json()).toMatchObject({ version: "0.2.1" });
    expect(readUpdateState(h)).toMatchObject({ current: "0.2.1", log: [expect.objectContaining({ action: "follow", ok: true })] });
    expect(logs.join("\n")).toContain("could not publish the daemon listener");
  } finally { await running.stop(); }
});

describe("promote", () => {
  it("makes the trial this Home's release, remembers a follow, and collects old releases", () => {
    const h = home();
    mkdirSync(join(h, "releases", "0.1.9"), { recursive: true });
    writeFileSync(join(h, "update.json"), JSON.stringify({ current: "0.2.0", lastGood: "0.2.0", previousGood: "0.1.9", hold: { version: "0.2.1", reason: "failed", at: 1 }, log: [] }));
    const s = promote(h, trial());
    expect(s).toMatchObject({ current: "0.2.1", lastGood: "0.2.1", previousGood: "0.2.0", followed: "0.2.1" });
    expect(s.hold).toBeUndefined();
    expect(s.log.at(-1)).toMatchObject({ action: "follow", ok: true, from: "0.2.0", to: "0.2.1" });
    expect(existsSync(join(h, "releases", "0.1.9"))).toBe(false);
  });

  it("holds the release a rollback left, and keeps a followed release followed", () => {
    const h = home();
    writeFileSync(join(h, "update.json"), JSON.stringify({ current: "0.2.1", lastGood: "0.2.1", previousGood: "0.2.0", install: { version: "0.2.3" }, log: [{ at: 1, action: "follow", ok: true, to: "0.2.0" }] }));
    const s = promote(h, trial({ to: "0.2.0", from: "0.2.1", reason: "rollback" }));
    expect(s).toMatchObject({ current: "0.2.0", lastGood: "0.2.0", previousGood: "0.2.1", followed: "0.2.0", hold: { version: "0.2.1", reason: "rolled_back" } });
    // The rollback is pinned over the install of that moment (code review M5); the next follow ends it.
    expect(s.pinned).toEqual({ to: "0.2.0", install: "0.2.3" });
    expect(promote(h, trial({ to: "0.2.1", from: "0.2.0" })).pinned).toBeUndefined();
  });
});
