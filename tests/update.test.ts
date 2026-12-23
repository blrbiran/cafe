import { existsSync, mkdtempSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { backUpDatabase, diskSchema, readUpdateState, writeUpdateState } from "../packages/daemon/src/release/state.ts";
import { stageRelease } from "../packages/daemon/src/release/stage.ts";
import { PROTOCOL_VERSION } from "../packages/protocol/src/version.ts";
import { switchBack, waitForUpdate } from "../packages/cli/src/update.ts";
import { acquireWriterLease } from "../packages/daemon/src/writer-lease.ts";
import { fakeRelease } from "./fake-release.ts";

// Round 172 (#27 A2): the CLI side of an update — the offline rollback and reading the outcome.
const dirs: string[] = [];
let saved: string | undefined;
beforeEach(() => { saved = process.env.CAFE_DAEMON; process.env.CAFE_DAEMON = "127.0.0.1:1"; });
afterEach(() => {
  if (saved === undefined) delete process.env.CAFE_DAEMON; else process.env.CAFE_DAEMON = saved;
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const temp = (p: string) => { const d = mkdtempSync(join(tmpdir(), p)); dirs.push(d); return d; };
function schema(file: string, v: number): void {
  const db = new DatabaseSync(file);
  db.exec(`PRAGMA user_version = ${v}`);
  db.close();
}
const own = { protocol: PROTOCOL_VERSION, ownProtocol: PROTOCOL_VERSION };

async function home(schemas: { previous: number; current: number }) {
  const h = temp("cafe-rollback-");
  const work = temp("cafe-rollback-work-");
  await stageRelease(h, { file: fakeRelease(work, "0.2.0", { schema: schemas.previous }), ...own });
  await stageRelease(h, { file: fakeRelease(work, "0.2.1", { schema: schemas.current }), ...own });
  writeUpdateState(h, { current: "0.2.1", lastGood: "0.2.1", previousGood: "0.2.0", updatedAt: 1, log: [] });
  return h;
}

describe("offline rollback", () => {
  it("switches to the previous release and holds the one it left", async () => {
    const h = await home({ previous: 14, current: 14 });
    schema(join(h, "cafe.db"), 14);
    await expect(switchBack(h)).resolves.toMatchObject({ ok: true, action: "rollback", from: "0.2.1", to: "0.2.0" });
    expect(readlinkSync(join(h, "current"))).toContain("0.2.0");
    expect(readUpdateState(h)).toMatchObject({ current: "0.2.0", lastGood: "0.2.0", hold: { version: "0.2.1", reason: "rolled_back" } });
  });

  it("refuses a database the previous release cannot open, and restores the copy from before only when asked", async () => {
    const h = await home({ previous: 14, current: 15 });
    schema(join(h, "cafe.db"), 14);
    backUpDatabase(h, "0.2.1");
    schema(join(h, "cafe.db"), 15);
    await expect(switchBack(h)).rejects.toThrow(/--restore/);
    expect(readUpdateState(h).current).toBe("0.2.1");
    await expect(switchBack(h, { restore: true })).resolves.toMatchObject({ ok: true, to: "0.2.0" });
    expect(diskSchema(join(h, "cafe.db"))).toBe(14);
  });

  it("restores the newest copy the previous release opens, not the one an earlier failed try left", async () => {
    const h = await home({ previous: 14, current: 15 });
    const db = join(h, "cafe.db");
    const write = (note: string) => { const d = new DatabaseSync(db); d.exec(`CREATE TABLE IF NOT EXISTS notes (n TEXT); INSERT INTO notes VALUES ('${note}')`); d.close(); };
    const at = (dir: string, when: number) => writeFileSync(join(dir, "backup.json"), JSON.stringify({ at: when }));
    schema(db, 14);
    write("before the first try");
    at(backUpDatabase(h, "0.2.1")!, 1);
    write("between the tries");
    at(backUpDatabase(h, "0.2.1")!, 2);
    schema(db, 15);
    at(backUpDatabase(h, "0.2.1")!, 3); // a copy the previous release cannot open does not count
    await expect(switchBack(h, { restore: true })).resolves.toMatchObject({ ok: true, to: "0.2.0" });
    const d = new DatabaseSync(db, { readOnly: true });
    expect(d.prepare("SELECT n FROM notes").all().map((row) => row.n)).toEqual(["before the first try", "between the tries"]);
    d.close();
  });

  it("after the first update, goes back to the installed cafe (removing current) and holds the release it left", async () => {
    const h = temp("cafe-rollback-install-");
    const work = temp("cafe-rollback-install-work-");
    const elsewhere = temp("cafe-install-");
    const install = await stageRelease(elsewhere, { file: fakeRelease(work, "0.2.0", { schema: 14 }), ...own });
    await stageRelease(h, { file: fakeRelease(work, "0.2.1", { schema: 14 }), ...own });
    writeUpdateState(h, { current: "0.2.1", lastGood: "0.2.1", followed: "0.2.1", updatedAt: 1, log: [] });
    schema(join(h, "cafe.db"), 14);
    const bin = join(install.dir, "bin", "cafe.js");
    await expect(switchBack(h, { installBin: bin })).resolves.toMatchObject({ ok: true, from: "0.2.1", to: "0.2.0", bin });
    expect(existsSync(join(h, "current"))).toBe(false);
    const s = readUpdateState(h);
    expect(s.current).toBeUndefined();
    expect(s.lastGood).toBeUndefined();
    expect(s.hold).toMatchObject({ version: "0.2.1", reason: "rolled_back" });
  });

  const installAt = async (version: string, schemaVersion: number) => join((await stageRelease(temp("cafe-npm-"), { file: fakeRelease(temp("cafe-npm-work-"), version, { schema: schemaVersion }), ...own })).dir, "bin", "cafe.js");

  it("after npm replaced the earlier release, puts its database back and says what to install", async () => {
    const h = temp("cafe-rollback-npm-");
    const db = join(h, "cafe.db");
    schema(db, 14);
    const copy = backUpDatabase(h, "0.3.0", "0.2.0")!;
    schema(db, 15);
    const installBin = await installAt("0.3.0", 15);
    await expect(switchBack(h, { installBin })).rejects.toThrow(copy);
    expect(diskSchema(db)).toBe(15);
    const r = await switchBack(h, { installBin, restore: true });
    expect(r).toMatchObject({ ok: true, from: "0.3.0", to: "0.2.0", next: expect.stringContaining("npm install -g @blrbiran/cafe@0.2.0") });
    expect(r.bin).toBeUndefined();
    expect(diskSchema(db)).toBe(14);
    expect(readUpdateState(h).hold).toMatchObject({ version: "0.3.0", reason: "rolled_back" });
    await expect(switchBack(h, { installBin, restore: true })).rejects.toThrow(/no earlier release/);
  });

  it("returns from a newer install to the managed release it took over from, with that release's database", async () => {
    const h = await home({ previous: 14, current: 14 });
    const db = join(h, "cafe.db");
    schema(db, 14);
    backUpDatabase(h, "0.3.0", "0.2.1");
    schema(db, 15);
    const installBin = await installAt("0.3.0", 15);
    await expect(switchBack(h, { installBin, restore: true })).resolves.toMatchObject({ ok: true, from: "0.3.0", to: "0.2.1" });
    expect(diskSchema(db)).toBe(14);
    expect(readUpdateState(h)).toMatchObject({ current: "0.2.1", hold: { version: "0.3.0" } });
  });

  it("refuses while a daemon holds this Home", async () => {
    const h = await home({ previous: 14, current: 14 });
    const lease = acquireWriterLease(h)!;
    try {
      await expect(switchBack(h)).rejects.toThrow(/writer_still_active/);
    } finally { lease(); }
    expect(existsSync(join(h, "current"))).toBe(false);
  });
});

describe("waitForUpdate", () => {
  it("reads the outcome the daemon recorded: promoted, failed trial, or held", async () => {
    const h = temp("cafe-wait-");
    const since = Date.now();
    writeUpdateState(h, { updatedAt: 1, log: [{ at: since + 1, action: "follow", ok: true, from: "0.2.0", to: "0.2.1" }] });
    await expect(waitForUpdate(h, "follow", "0.2.0", "0.2.1", since, 2_000)).resolves.toMatchObject({ ok: true });
    writeUpdateState(h, { updatedAt: 1, log: [{ at: since + 1, action: "trial", ok: false, to: "0.2.1", error: "it did not serve within 60 s" }] });
    await expect(waitForUpdate(h, "follow", "0.2.0", "0.2.1", since, 2_000)).resolves.toMatchObject({ ok: false, error: expect.stringContaining("60 s") });
    writeUpdateState(h, { updatedAt: 1, log: [], trial: { to: "0.2.1", from: "0.2.0", fromBin: "", fromSchema: 14, pid: 1, reason: "follow", phase: "running", at: since, options: [] } });
    await expect(waitForUpdate(h, "follow", "0.2.0", "0.2.1", since, 600)).resolves.toMatchObject({ ok: false, pending: true });
    writeFileSync(join(h, "update.json"), "not json");
    await expect(waitForUpdate(h, "follow", "0.2.0", "0.2.1", since, 600)).resolves.toMatchObject({ pending: true });
  });
});
