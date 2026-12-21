import { mkdirSync, mkdtempSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SCHEMA_VERSION } from "../packages/daemon/src/store.ts";
import { readUpdateState, writeUpdateState } from "../packages/daemon/src/release/state.ts";
import { startDaemon } from "./helpers.ts";

// Round 172 (#27 A2, code review I7): the trial path of a real runDaemon — promotion, and a start that
// fails falling back to the old code's bin with the record settled and the release held.
const dirs: string[] = [];
const stops: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const s of stops.splice(0)) await s().catch(() => {});
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

class Exec extends Error {
  file: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
  constructor(file: string, args: string[], env?: NodeJS.ProcessEnv) {
    super("execve");
    this.file = file;
    this.args = args;
    this.env = env;
  }
}

function home(version: string): string {
  const h = mkdtempSync(join(tmpdir(), "cafe-trial-run-"));
  dirs.push(h);
  mkdirSync(join(h, "releases", version, "bin"), { recursive: true });
  writeFileSync(join(h, "releases", version, "package.json"), JSON.stringify({ name: "@blrbiran/cafe", version, cafe: { protocol: 10, handover: 1 } }));
  writeUpdateState(h, {
    updatedAt: 0, log: [], lastGood: "0.9.8",
    trial: { to: version, from: "0.9.8", fromBin: "/old/bin/cafe.js", fromSchema: SCHEMA_VERSION, pid: process.pid, reason: "follow", phase: "handover", at: Date.now(), options: ["--root"] },
  });
  return h;
}
const hooks = {
  fromBin: "/this/bin/cafe.js",
  options: [],
  execve: (file: string, args: string[], env?: NodeJS.ProcessEnv): never => { throw new Exec(file, args, env); },
  exit: (code: number): never => { throw new Error(`exit ${code}`); },
};

describe("a handover's trial in runDaemon", () => {
  it("promotes itself once it serves", async () => {
    const h = home("0.9.9");
    const d = await startDaemon("trial", { home: h, version: "0.9.9", handover: hooks });
    stops.push(d.stop);
    const s = readUpdateState(h);
    expect(s).toMatchObject({ current: "0.9.9", lastGood: "0.9.9", previousGood: "0.9.8", followed: "0.9.9" });
    expect(s.trial).toBeUndefined();
    expect(readlinkSync(join(h, "current"))).toContain("0.9.9");
  });

  it("falls back to the old code's bin when it cannot start, with the record settled and the release held", async () => {
    const h = home("0.9.9");
    const error = await startDaemon("trial", { home: h, version: "0.9.9", handover: hooks, bind: "203.0.113.1" }).then(() => undefined, (e: unknown) => e);
    expect(error).toBeInstanceOf(Exec);
    const exec = error as Exec;
    expect(exec.args.slice(-4)).toEqual(["/old/bin/cafe.js", "daemon", "run", "--root"]);
    expect(exec.env?.CAFE_TRIAL_DONE).toBe(String(process.pid));
    const s = readUpdateState(h);
    expect(s.trial).toBeUndefined();
    expect(s.hold).toMatchObject({ version: "0.9.9", reason: "failed" });
    expect(s.current).toBeUndefined();
  });
});
