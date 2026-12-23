import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export interface SchemaShape {
  tables: Record<string, { columns: string[]; withoutRowid: number; keys: string[] }>;
  indexes: Record<string, string>;
}

/** A database's structure, without what does not change its meaning: column order, layout, comments. */
export function schemaShape(home: string): SchemaShape {
  const db = new DatabaseSync(join(home, "cafe.db"), { readOnly: true });
  try {
    const all = (sql: string) => db.prepare(sql).all() as Array<Record<string, string | number | null>>;
    const tables: SchemaShape["tables"] = {};
    for (const { name } of all("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")) {
      tables[name as string] = {
        columns: all(`PRAGMA table_xinfo("${name}")`).map((c) => [c.name, c.type, c.notnull, String(c.dflt_value ?? "").replaceAll('"', "'"), c.pk, c.hidden].join("|")).sort(),
        withoutRowid: all(`PRAGMA table_list("${name}")`)[0]!.wr as number,
        // Primary keys and UNIQUE constraints; named indexes are listed below.
        keys: all(`PRAGMA index_list("${name}")`).filter((i) => i.origin !== "c").map((i) => `${i.origin}:${all(`PRAGMA index_info("${i.name}")`).map((c) => c.name).join(",")}`).sort(),
      };
    }
    const indexes: SchemaShape["indexes"] = {};
    for (const r of all("SELECT type, name, sql FROM sqlite_master WHERE type IN ('index', 'trigger', 'view') AND sql IS NOT NULL ORDER BY name")) {
      indexes[r.name as string] = (r.sql as string).replace(/--.*$/gm, "").replace("IF NOT EXISTS ", "").replace(/\s+/g, " ").trim();
    }
    return { tables, indexes };
  } finally {
    db.close();
  }
}

export const BRIDGE_FILES = ["baristas.json", "baristas.runtime.json", "team-write-scopes.json", "team-sync.json", "team-sync.dropped.json", "team-relocations.json", "teams.json", "team-path-grants.json"];

/** Put a closed Home this release made back to schema 14, as cafe 0.2.0 leaves one it opened. */
export function toBridgeHome(home: string, sql = ""): void {
  const db = new DatabaseSync(join(home, "cafe.db"));
  try {
    db.exec(`
      CREATE TABLE journal_export (thread_id TEXT PRIMARY KEY, file TEXT NOT NULL, updated_at INTEGER NOT NULL);
      INSERT INTO kv(key, value) VALUES ('journalMirror', '1'), ('participantsPruned', 'true'), ('originAppliedBuilt', 'true'), ('followupAtClose', '1'),
        ${BRIDGE_FILES.map((f) => `('stateFile:${f}', '"migrated"')`).join(", ")};
      ${sql}
      PRAGMA user_version = 14;
    `);
  } finally {
    db.close();
  }
}
