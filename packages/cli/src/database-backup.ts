import { chmodSync, closeSync, fsyncSync, linkSync, lstatSync, mkdtempSync, openSync, realpathSync, rmSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { CliError } from "./errors.ts";

const OS_CODE = (error: unknown) => (error as NodeJS.ErrnoException).code;

function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function outputPath(home: string, target: string): string {
  const name = basename(target);
  if (!name || name === "." || name === ".." || target.endsWith(sep)) {
    throw new CliError("backup_destination_invalid", "--to must name a new file");
  }
  const parent = dirname(target);
  let directory: string;
  try {
    directory = realpathSync(parent);
    if (!statSync(directory).isDirectory()) throw new CliError("backup_destination_invalid", `backup parent is not a directory: ${parent}`);
  } catch (error) {
    if (OS_CODE(error) === "ENOENT") throw new CliError("backup_destination_invalid", `backup parent does not exist: ${parent}\nnext: create that directory or choose an existing one`);
    throw error;
  }
  if (inside(home, directory) && !inside(join(home, "backups"), directory)) {
    throw new CliError("backup_destination_invalid", "choose a file outside CAFE_HOME or in its backups directory");
  }
  return join(directory, name);
}

const alreadyExists = (file: string) => new CliError("backup_destination_exists", `backup destination already exists: ${file}`);

function syncPath(path: string): void {
  const fd = openSync(path, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function versionOf(db: DatabaseSync): number {
  return db.prepare("PRAGMA user_version").get()!.user_version as number;
}

async function snapshot(source: string, staged: string): Promise<number> {
  const db = new DatabaseSync(source, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout=5000; BEGIN");
    const version = versionOf(db); // Fix the snapshot before a multi-step backup can see new writes.
    await backup(db, staged);
    return version;
  } finally { db.close(); }
}

function verifySnapshot(file: string, schemaVersion: number): void {
  const db = new DatabaseSync(file);
  try {
    // SQLite copies the source journal mode. A detached backup must also open in a read-only directory.
    const mode = db.prepare("PRAGMA journal_mode=DELETE").get()?.journal_mode;
    const check = db.prepare("PRAGMA quick_check(1)").get()?.quick_check;
    if (mode !== "delete" || check !== "ok" || versionOf(db) !== schemaVersion) {
      throw new CliError("backup_verification_failed", "the staged database did not pass verification; no backup was published");
    }
  } finally { db.close(); }
}

/** #364: an independent, local snapshot; no daemon IPC or access to the Store migration path. */
export async function backupDatabase(home: string, target: string): Promise<{ file: string; schemaVersion: number }> {
  try {
    const source = join(home, "cafe.db");
    const stat = statSync(source, { throwIfNoEntry: false });
    if (!stat) throw new CliError("backup_source_missing", `no cafe.db in CAFE_HOME: ${home}`);
    if (!stat.isFile() || stat.size === 0) throw new CliError("backup_source_invalid", `cafe.db is not a nonempty database file: ${source}`);
    const canonicalSource = realpathSync(source);
    const file = outputPath(realpathSync(home), target);
    if (["", "-wal", "-shm", "-journal"].some((suffix) => canonicalSource + suffix === file)) {
      throw new CliError("backup_destination_invalid", "the database and its sidecar paths cannot be backup destinations");
    }
    if (lstatSync(file, { throwIfNoEntry: false })) throw alreadyExists(file);
    const directory = dirname(file);
    const scratch = mkdtempSync(join(directory, ".cafe-backup-"));
    try {
      const staged = join(scratch, "snapshot.db");
      const schemaVersion = await snapshot(canonicalSource, staged);
      verifySnapshot(staged, schemaVersion);
      chmodSync(staged, 0o600);
      if ((statSync(staged).mode & 0o777) !== 0o600) throw new CliError("backup_destination_invalid", "the destination filesystem cannot keep the backup private (mode 0600)");
      syncPath(staged);
      try { linkSync(staged, file); } catch (error) {
        if (OS_CODE(error) === "EEXIST") throw alreadyExists(file);
        throw error;
      }
      try { syncPath(directory); } catch (error) {
        throw new CliError("backup_durability_unknown", `a complete file was published at ${file}, but syncing the destination directory failed: ${(error as Error).message}`);
      }
      return { file, schemaVersion };
    } finally {
      // Only our own scratch path. A cleanup problem can't erase a published backup or replace its receipt.
      try { rmSync(scratch, { recursive: true, force: true }); } catch { /* private staging may remain */ }
    }
  } catch (error) {
    if (error instanceof CliError) throw error;
    throw new CliError("backup_failed", `${(error as Error).message}; no backup was published`);
  }
}
