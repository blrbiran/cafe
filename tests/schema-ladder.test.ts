import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { tempDir, useCleanup } from "./helpers.ts";
import { SCHEMA_VERSION, Store } from "../packages/daemon/src/store.ts";

const cleanup = useCleanup();

const indexExists = (home: string, name: string): boolean => {
  const db = new DatabaseSync(join(home, "cafe.db"));
  try {
    return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?").get(name);
  } finally {
    db.close();
  }
};

const raw = (home: string, sql: string): void => {
  const db = new DatabaseSync(join(home, "cafe.db"));
  try { db.exec(sql); } finally { db.close(); }
};

describe("schema ladder (#319 v14 §3.F)", () => {
  it("records the version on a new home and skips every step on the next open", () => {
    const home = tempDir(cleanup, "cafe-ladder-");
    new Store(home).close();
    const db = new DatabaseSync(join(home, "cafe.db"));
    expect((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(SCHEMA_VERSION);
    db.close();

    // A step that ran would recreate this index; at the top version nothing runs.
    raw(home, "DROP INDEX threads_created_id");
    new Store(home).close();
    expect(indexExists(home, "threads_created_id")).toBe(false);
  });

  it("upgrades a home below the version through its idempotent steps", () => {
    const home = tempDir(cleanup, "cafe-ladder-old-");
    new Store(home).close();
    raw(home, "DROP INDEX threads_created_id; PRAGMA user_version = 0");
    new Store(home).close();
    expect(indexExists(home, "threads_created_id")).toBe(true);
  });

  it("refuses a database written by a newer cafe", () => {
    const home = tempDir(cleanup, "cafe-ladder-new-");
    new Store(home).close();
    raw(home, `PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
    expect(() => new Store(home)).toThrow(/newer than this cafe/);
  });
});
