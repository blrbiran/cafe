import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { backupDatabase } from "../packages/cli/src/database-backup.ts";
import { runCafe } from "./cli-runner.ts";
import { tempDir, useCleanup } from "./helpers.ts";

// Use the actual SQLite backup engine, with a deterministic boundary between its page batches.
const hook = vi.hoisted(() => ({ afterFirstBatch: undefined as (() => void) | undefined }));
vi.mock("node:sqlite", async (load) => {
  const sqlite = await load<typeof import("node:sqlite")>();
  return { ...sqlite, backup: (db: DatabaseSync, file: string) => sqlite.backup(db, file, {
    rate: 1,
    progress({ remainingPages }) {
      if (remainingPages === 0) return;
      const write = hook.afterFirstBatch;
      hook.afterFirstBatch = undefined;
      write?.();
    },
  }) };
});

const cleanup = useCleanup();
const cli = (home: string, target: string) => runCafe(["--json", "daemon", "backup", "--to", target], {
  home, env: { CAFE_DAEMON: "http://127.0.0.1:1", CAFE_TOKEN: "unused" },
});

function writer(home: string) {
  const db = new DatabaseSync(join(home, "cafe.db"));
  cleanup.push(() => db.close());
  db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE evidence (body TEXT); PRAGMA user_version=12; INSERT INTO evidence VALUES ('only in WAL');");
  return db;
}

it("exports committed WAL data as a standalone private snapshot without contacting a daemon", async () => {
  const home = tempDir(cleanup);
  const parent = tempDir(cleanup);
  writer(home);
  const source = join(home, "cafe.db");
  const initialMain = readFileSync(source);
  expect(initialMain.includes("only in WAL")).toBe(false);
  const result = await cli(home, join(parent, "archive.db"));
  expect(result.status, result.stderr || result.stdout).toBe(0);
  const { file, schemaVersion } = JSON.parse(result.stdout);
  expect(schemaVersion).toBe(12);
  expect(lstatSync(file).mode & 0o777).toBe(0o600);
  chmodSync(parent, 0o500);
  try {
    const copy = new DatabaseSync(file, { readOnly: true });
    try {
      expect(copy.prepare("PRAGMA journal_mode").get()).toMatchObject({ journal_mode: "delete" });
      expect(copy.prepare("SELECT rowid, body FROM evidence").all()).toEqual([{ rowid: 1, body: "only in WAL" }]);
    } finally { copy.close(); }
  } finally { chmodSync(parent, 0o700); }
  for (const suffix of ["-wal", "-shm", "-journal"]) expect(existsSync(file + suffix)).toBe(false);
  expect(readFileSync(source)).toEqual(initialMain);
});

it("refuses existing files and dangling destination symlinks without modifying them", async () => {
  const home = tempDir(cleanup);
  const parent = tempDir(cleanup);
  writer(home);
  const existing = join(parent, "existing.db");
  const link = join(parent, "dangling.db");
  writeFileSync(existing, "keep me");
  symlinkSync(join(parent, "absent"), link);
  for (const target of [existing, link]) {
    const result = await cli(home, target);
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout).error).toBe("backup_destination_exists");
  }
  expect(readFileSync(existing, "utf8")).toBe("keep me");
  expect(lstatSync(link).isSymbolicLink()).toBe(true);
  expect(existsSync(join(parent, "absent"))).toBe(false);
});

it("rejects active Home paths even through an external alias and allows the backup directory", async () => {
  const home = tempDir(cleanup);
  const parent = tempDir(cleanup);
  writer(home);
  symlinkSync(home, join(parent, "alias"));
  const result = await cli(home, join(parent, "alias", "config.yml"));
  expect(result.status).toBe(1);
  expect(JSON.parse(result.stdout).error).toBe("backup_destination_invalid");
  expect(existsSync(join(home, "config.yml"))).toBe(false);
  mkdirSync(join(home, "backups"));
  const saved = await cli(home, join(home, "backups", "copy.db"));
  expect(saved.status, saved.stderr || saved.stdout).toBe(0);
});

it("pins both schema and rows while a separate SQLite writer commits during the copy", async () => {
  const home = tempDir(cleanup);
  const parent = tempDir(cleanup);
  const db = writer(home);
  db.exec("CREATE TABLE padding (data BLOB); INSERT INTO padding VALUES (zeroblob(1048576))");
  cleanup.push(() => { hook.afterFirstBatch = undefined; });
  hook.afterFirstBatch = () => db.exec("BEGIN; PRAGMA user_version=13; INSERT INTO evidence VALUES ('after the pin'); COMMIT");
  const result = await backupDatabase(home, join(parent, "copy.db"));
  expect(db.prepare("PRAGMA user_version").get()).toMatchObject({ user_version: 13 });
  expect(result.schemaVersion).toBe(12);
  const copy = new DatabaseSync(result.file, { readOnly: true });
  cleanup.push(() => copy.close());
  expect(copy.prepare("PRAGMA user_version").get()).toMatchObject({ user_version: 12 });
  expect(copy.prepare("SELECT body FROM evidence").all()).toEqual([{ body: "only in WAL" }]);
});

it("never replaces a destination that appeared while SQLite was copying", async () => {
  const home = tempDir(cleanup);
  const parent = tempDir(cleanup);
  const target = join(parent, "copy.db");
  writer(home);
  cleanup.push(() => { hook.afterFirstBatch = undefined; });
  hook.afterFirstBatch = () => writeFileSync(target, "other writer", { flag: "wx" });
  await expect(backupDatabase(home, target)).rejects.toMatchObject({ code: "backup_destination_exists" });
  expect(readFileSync(target, "utf8")).toBe("other writer");
  expect(readdirSync(parent)).toEqual(["copy.db"]);
});

it("does not publish a malformed source or leave a staging file", async () => {
  const home = tempDir(cleanup);
  const parent = tempDir(cleanup);
  writeFileSync(join(home, "cafe.db"), "this is not a database");
  const result = await cli(home, join(parent, "not-created.db"));
  expect(result.status).toBe(1);
  expect(JSON.parse(result.stdout).message).toMatch(/no backup was published/);
  expect(readdirSync(parent)).toEqual([]);
});

it("does not create a database or publish a destination when the source is missing", async () => {
  const home = tempDir(cleanup);
  const target = join(tempDir(cleanup), "not-created.db");
  const result = await cli(home, target);
  expect(result.status).toBe(1);
  expect(JSON.parse(result.stdout).error).toBe("backup_source_missing");
  expect(existsSync(target)).toBe(false);
  expect(existsSync(join(home, "cafe.db"))).toBe(false);
});

// Round 171 (walkthrough P2-6): the upgrade recipe's "back up each Home" is one command.
it("without --to writes a new file under the Home's backups, named by release and time", async () => {
  const home = tempDir(cleanup);
  writer(home);
  const result = await runCafe(["--json", "daemon", "backup"], { home, env: { CAFE_DAEMON: "http://127.0.0.1:1", CAFE_TOKEN: "unused" } });
  expect(result.status, result.stderr || result.stdout).toBe(0);
  const { file } = JSON.parse(result.stdout) as { file: string };
  expect(file.startsWith(join(realpathSync(home), "backups"))).toBe(true);
  expect(file).toMatch(/[\\/]\d+\.\d+\.\d+[^/\\]*-\d{8}-\d{6}\.db$/);
  expect(lstatSync(file).mode & 0o777).toBe(0o600);
});
