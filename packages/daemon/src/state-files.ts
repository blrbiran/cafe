import { existsSync, readFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { TeamRecord } from "@cafe/protocol";
import type { Store } from "./store.ts";
import type { StateFile } from "./store/daemon-state.ts";
import { rosterKey } from "./teams/roster-store.ts";

/**
 * Round 96 (#319 v12 §3.5/§3.8): move the daemon's state files into `cafe.db`, once per file, under
 * the writer lease (the daemon's start; a standalone Supervisor that owns its Store, in tests and
 * the fixture process, does the same for its home).
 *
 * A good file is written to its table in one transaction and renamed `<name>.migrated` (kept, never
 * deleted). A file that does not parse keeps today's behaviour for that file (review C2):
 *   - baristas.json, baristas.runtime.json, teams.json — today ignored or read as empty: the file is
 *     renamed `<name>.corrupt-<time>` and the state starts empty;
 *   - team-write-scopes.json, team-relocations.json, team-sync.json, team-sync.dropped.json,
 *     team-path-grants.json — today every read throws: the file stays where it is, the kv mark
 *     `stateFile:<name>` = `corrupt:<message>` makes every read of that state throw the same message
 *     (`DaemonState.check`), and the next start tries again (a fix takes effect on restart).
 * "The file exists" was itself state for two files; it becomes a kv mark (`rosterWriteScopesBootstrapped`,
 * `rosterBookLoaded`, review C2/I3).
 */
export function migrateStateFiles(store: Store, log: (message: string) => void = () => {}): void {
  const home = store.home;
  const state = store.state;
  const mark = (file: StateFile) => `stateFile:${file}`;
  const step = (file: StateFile, onCorrupt: "empty" | "fail", parse: (raw: unknown, path: string) => () => void) => {
    if (store.getKv<string>(mark(file)) === "migrated") return;
    const path = join(home, file);
    if (!existsSync(path)) {
      store.durably(() => store.setKv(mark(file), "migrated"));
      return;
    }
    let write: () => void;
    try {
      write = parse(JSON.parse(readFileSync(path, "utf8")), path);
    } catch (error) {
      const message = (error as Error).message;
      if (onCorrupt === "fail") {
        store.durably(() => store.setKv(mark(file), `corrupt:${message}`));
        log(`state: ${file} could not be read and stays in place (${message}); fix it and restart`);
        return;
      }
      const aside = `${path}.corrupt-${Date.now()}`;
      renameSync(path, aside);
      store.durably(() => store.setKv(mark(file), "migrated"));
      log(`state: ${file} could not be read (${message}); kept as ${aside}, starting empty`);
      return;
    }
    store.durably(() => {
      write();
      store.setKv(mark(file), "migrated");
    });
    renameSync(path, `${path}.migrated`);
    log(`state: moved ${file} into cafe.db (kept as ${file}.migrated)`);
  };
  const array = (raw: unknown, what: string): unknown[] => {
    if (!Array.isArray(raw)) throw new Error(`expected ${what}`);
    return raw;
  };

  step("baristas.json", "empty", (raw) => {
    const specs = array(raw, "saved Barista specs");
    return () => state.replaceList("barista_specs", specs);
  });
  step("baristas.runtime.json", "empty", (raw) => {
    const entries = array(raw, "saved worker groups") as Array<{ pid?: unknown }>;
    return () => {
      for (const entry of entries) {
        // reapStale skips a pid that is not a positive safe integer; a pid key cannot hold one.
        if (Number.isSafeInteger(entry?.pid) && (entry.pid as number) > 0) state.put("barista_runtime", String(entry.pid), entry);
      }
    };
  });
  step("team-write-scopes.json", "fail", (raw, path) => {
    const scopes = raw as Array<{ rosterDir?: unknown; member?: unknown; scope?: { path?: unknown; ancestors?: unknown } }>;
    if (!Array.isArray(scopes) || scopes.some((entry) =>
      typeof entry?.rosterDir !== "string" || typeof entry.member !== "string" ||
      typeof entry.scope?.path !== "string" || !Array.isArray(entry.scope.ancestors) || entry.scope.ancestors.length === 0)) {
      throw new Error(`invalid committed write scopes in ${path}`);
    }
    return () => {
      state.replaceList("team_write_scopes", scopes);
      store.setKv("rosterWriteScopesBootstrapped", true);
    };
  });
  step("team-sync.json", "fail", (raw, path) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`invalid team sync state in ${path}`);
    return () => state.replaceMap("team_sync", raw as Record<string, unknown>);
  });
  step("team-sync.dropped.json", "fail", (raw) => {
    const entries = array(raw, "an archive of dropped team states") as Array<{ at?: unknown; state?: unknown }>;
    return () => { for (const entry of entries) state.appendDropped(typeof entry?.at === "number" ? entry.at : 0, entry?.state ?? null); };
  });
  step("team-relocations.json", "fail", (raw, path) => {
    const value = raw as { pending?: unknown; relocatedRoots?: unknown };
    if (!value || typeof value.relocatedRoots !== "object" || value.relocatedRoots === null || Array.isArray(value.relocatedRoots)) {
      throw new Error(`invalid team relocation state in ${path}`);
    }
    return () => {
      state.replaceMap("team_relocated_roots", value.relocatedRoots as Record<string, unknown>);
      if (value.pending) store.setKv("teamRelocationPending", value.pending);
    };
  });
  step("teams.json", "empty", (raw) => {
    const records = array(raw, "saved team records").map((record) => TeamRecord.parse(record));
    return () => {
      for (const record of records) state.put("team_rosters", rosterKey(record), record);
      store.setKv("rosterBookLoaded", true);
    };
  });
  step("team-path-grants.json", "fail", (raw, path) => {
    const grants = raw as Array<{ grantId?: unknown; rosterRoot?: unknown; member?: unknown; target?: unknown }>;
    if (!Array.isArray(grants) || grants.some((grant) => !grant || typeof grant.grantId !== "string" || typeof grant.rosterRoot !== "string" || typeof grant.member !== "string" || typeof grant.target !== "string")) {
      throw new Error(`invalid local path grant file: ${path}`);
    }
    return () => state.replaceList("team_path_grants", grants);
  });
}
