import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { PROTOCOL_VERSION } from "../packages/protocol/src/version.ts";
import { Handover, type HandoverHost } from "../packages/daemon/src/release/handover.ts";
import { acquireMaintenanceLock } from "../packages/daemon/src/release/maintenance-lock.ts";
import { readUpdateState } from "../packages/daemon/src/release/state.ts";

// Round 172 (#27 A2, spec §3.3): the running daemon's side of an in-place update, with a fake process.
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

class Exec extends Error {
  file: string;
  args: string[];
  state: ReturnType<typeof readUpdateState>;
  constructor(file: string, args: string[], state: ReturnType<typeof readUpdateState>) {
    super("execve");
    this.file = file;
    this.args = args;
    this.state = state;
  }
}
class Exit extends Error {
  code: number;
  constructor(code: number) {
    super(`exit ${code}`);
    this.code = code;
  }
}

function setup(o: { quiet?: () => boolean; stopRequested?: () => boolean } = {}) {
  const home = mkdtempSync(join(tmpdir(), "cafe-handover-"));
  dirs.push(home);
  const db = new DatabaseSync(join(home, "cafe.db"));
  db.exec("PRAGMA user_version = 14");
  db.close();
  const dir = join(home, "releases", "0.2.1");
  mkdirSync(dir, { recursive: true });
  const calls: string[] = [];
  let ended: (e: Error) => void = () => {};
  const end = new Promise<Error>((r) => { ended = r; });
  const host: HandoverHost = {
    home, version: "0.2.0", schema: 14, fromBin: "/old/bin/cafe.js", options: ["--root"],
    quiet: o.quiet ?? (() => true),
    drain: async () => { calls.push("drain"); },
    shutdownForHandover: async (whileLeaseHeld) => { calls.push("shutdown"); whileLeaseHeld(); },
    stopRequested: o.stopRequested ?? (() => false),
    execve: (file, args) => { const e = new Exec(file, args, readUpdateState(home)); ended(e); throw e; },
    exit: (code) => { const e = new Exit(code); ended(e); throw e; },
    log: (m) => calls.push(`log ${m}`),
    sleep: async () => { calls.push("sleep"); await new Promise((r) => setTimeout(r, 1)); },
  };
  const release = { version: "0.2.1", protocol: PROTOCOL_VERSION, schema: 14, dir, handover: true };
  return { home, host, calls, end, release, handover: new Handover(host) };
}

describe("Handover", () => {
  it("stages, drains, backs up while the lease is held, records the trial last and execs the new release", async () => {
    const s = setup();
    await expect(s.handover.start(async () => s.release, { reason: "follow", waitQuiet: false })).resolves.toEqual({ to: "0.2.1" });
    const e = await s.end;
    expect(e).toBeInstanceOf(Exec);
    expect((e as Exec).args.slice(-4)).toEqual([join(s.release.dir, "bin", "cafe.js"), "daemon", "run", "--root"]);
    expect(s.calls.filter((c) => !c.startsWith("log"))).toEqual(["drain", "shutdown"]);
    const trial = (e as Exec).state.trial!;
    expect(trial).toMatchObject({ to: "0.2.1", from: "0.2.0", fromBin: "/old/bin/cafe.js", fromSchema: 14, pid: process.pid, reason: "follow", phase: "handover", options: ["--root"] });
    expect(trial.backup).toContain("0.2.1-pre-update");
  });

  it("refuses before anything stops: a second update, a release it already runs, one preflight refuses", async () => {
    const s = setup({ quiet: () => false });
    await s.handover.start(async () => s.release, { reason: "follow", waitQuiet: true });
    await expect(s.handover.start(async () => s.release, { reason: "follow", waitQuiet: true })).rejects.toThrow(/already in progress/);
    const t = setup();
    await expect(t.handover.start(async () => ({ ...t.release, version: "0.2.0" }), { reason: "apply", waitQuiet: false })).rejects.toThrow(/already runs/);
    await expect(t.handover.start(async () => ({ ...t.release, schema: 13 }), { reason: "apply", waitQuiet: false })).rejects.toThrow(/preflight_failed/);
    expect(t.handover.status.state).toBe("idle");
    expect(t.calls).toEqual([]);
  });

  it("waits for a quiet moment, then for the maintenance lock, without holding the lock meanwhile", async () => {
    let quiet = false;
    const s = setup({ quiet: () => quiet });
    await s.handover.start(async () => s.release, { reason: "follow", waitQuiet: true });
    await new Promise((r) => setTimeout(r, 10));
    expect(s.handover.status).toMatchObject({ state: "waiting", why: "busy" });
    // Another process's maintenance (a connector install) now holds the lock.
    const other = acquireMaintenanceLock(s.home);
    quiet = true;
    await new Promise((r) => setTimeout(r, 10));
    expect(s.handover.status).toMatchObject({ state: "waiting", why: "maintenance" });
    expect(s.calls).not.toContain("drain");
    other();
    expect(await s.end).toBeInstanceOf(Exec);
  });

  it("a stop asked for during the update stops instead of switching", async () => {
    let stop = false;
    const s = setup({ quiet: () => { stop = true; return false; }, stopRequested: () => stop });
    const failed: Error[] = [];
    await s.handover.start(async () => s.release, { reason: "follow", waitQuiet: true, onFailed: (e) => failed.push(e) });
    await new Promise((r) => setTimeout(r, 20));
    expect(failed[0]?.message).toMatch(/stopping/);
    expect(readUpdateState(s.home).trial).toBeUndefined();
    expect(s.handover.status.state).toBe("idle");
  });
});
