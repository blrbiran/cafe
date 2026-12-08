import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Store } from "../packages/daemon/src/store.ts";
import { migrateStateFiles } from "../packages/daemon/src/state-files.ts";
import { Supervisor } from "../packages/daemon/src/supervisor.ts";
import { startDaemon } from "./helpers.ts";
import { readPathGrants as readTeamPaths } from "../packages/daemon/src/team-paths.ts";

// Round 96 (#319 v12 §3.5/§3.8): the daemon's eight state files move into cafe.db once. A good file
// becomes rows and is kept as `<name>.migrated`; a bad one keeps the behaviour that file had.
const homes: string[] = [];
afterEach(() => { for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true }); });
const home = () => {
  const h = mkdtempSync(join(tmpdir(), "cafe-state-files-"));
  homes.push(h);
  return h;
};
const write = (h: string, name: string, value: unknown) => writeFileSync(join(h, name), typeof value === "string" ? value : JSON.stringify(value));

describe("state file migration", () => {
  it("moves every good file into its table once and keeps it as .migrated", () => {
    const h = home();
    write(h, "baristas.json", [{ dir: "/a" }, { dir: "/r", team: { rosterDir: "/r", spec: { members: [] } } }]);
    write(h, "baristas.runtime.json", [{ dir: "/a", slot: 1, pid: 4242 }, { dir: "/a", slot: 1, pid: -1 }]);
    write(h, "team-write-scopes.json", [{ rosterDir: "/r", member: "m", scope: { path: "/r/m", ancestors: ["1:2"] } }]);
    write(h, "team-sync.json", { "/z": { spec: { members: [] } }, "/a": { spec: { members: [] } } });
    write(h, "team-sync.dropped.json", [{ at: 5, state: { rosterDir: "/old" } }]);
    write(h, "team-relocations.json", { relocatedRoots: { "/from": "/to" } });
    write(h, "teams.json", [{ host: "h", team: "t", channel: "c", members: [] }]);
    write(h, "team-path-grants.json", [{ grantId: "g", rosterRoot: "/r", member: "m", target: "/x" }]);
    const store = new Store(h);
    const logs: string[] = [];
    migrateStateFiles(store, (m) => logs.push(m));
    expect(store.state.list("barista_specs")).toHaveLength(2);
    expect(Object.keys(store.state.map("barista_runtime"))).toEqual(["4242"]);
    expect(store.state.list("team_write_scopes")).toHaveLength(1);
    expect(store.getKv("rosterWriteScopesBootstrapped")).toBe(true);
    expect(Object.keys(store.state.map("team_sync"))).toEqual(["/z", "/a"]);
    expect(store.state.dropped()).toEqual([{ at: 5, state: { rosterDir: "/old" } }]);
    expect(store.state.map("team_relocated_roots")).toEqual({ "/from": "/to" });
    expect(Object.keys(store.state.map("team_rosters"))).toEqual(["h/t/c"]);
    expect(store.getKv("rosterBookLoaded")).toBe(true);
    expect(readTeamPaths(store)).toHaveLength(1);
    expect(readdirSync(h).filter((f) => f.endsWith(".migrated")).sort()).toHaveLength(8);
    expect(logs.filter((m) => /moved .* into cafe.db/.test(m))).toHaveLength(8);
    // Once: a file that reappears later is not read again.
    write(h, "baristas.json", []);
    migrateStateFiles(store);
    expect(store.state.list("barista_specs")).toHaveLength(2);
    store.close();
  });

  it("starts empty from an unreadable specs, runtime or roster file and keeps it aside", () => {
    const h = home();
    for (const name of ["baristas.json", "baristas.runtime.json", "teams.json"]) write(h, name, "{ not json");
    const store = new Store(h);
    migrateStateFiles(store);
    expect(store.state.list("barista_specs")).toEqual([]);
    expect(store.getKv("rosterBookLoaded")).toBeUndefined();
    expect(readdirSync(h).filter((f) => /\.corrupt-\d+$/.test(f))).toHaveLength(3);
    store.close();
  });

  it("keeps an unreadable safety file in place and fails where reading it failed, until it is fixed", () => {
    const h = home();
    write(h, "team-write-scopes.json", [{ rosterDir: 1 }]);
    const store = new Store(h);
    migrateStateFiles(store);
    expect(existsSync(join(h, "team-write-scopes.json"))).toBe(true);
    // The Supervisor refuses to start, with the file's own message, as it did.
    expect(() => new Supervisor({ home: h, store, daemonAddr: "127.0.0.1:1" })).toThrow(`invalid committed write scopes in ${join(h, "team-write-scopes.json")}`);
    // Fixed, then restarted: migrated.
    write(h, "team-write-scopes.json", []);
    migrateStateFiles(store);
    expect(() => new Supervisor({ home: h, store, daemonAddr: "127.0.0.1:1" })).not.toThrow();
    store.close();
  });

  it("fails team-sync and grant reads lazily, like the files did", async () => {
    const h = home();
    write(h, "team-sync.json", "[1, 2");
    write(h, "team-path-grants.json", { not: "a list" });
    const store = new Store(h);
    migrateStateFiles(store);
    const sup = new Supervisor({ home: h, store, daemonAddr: "127.0.0.1:1" });
    expect(sup.syncedRosters()).toEqual([]);
    await expect(sup.restore(undefined, undefined, () => true)).rejects.toThrow();
    expect(() => readTeamPaths(store)).toThrow(`invalid local path grant file: ${join(h, "team-path-grants.json")}`);
    store.close();
  });

  it("lets a daemon start on a home that still has the files, and moves them (Round 96 restart regression)", async () => {
    const h = home();
    write(h, "teams.json", [{ host: "sf", team: "t", channel: "c", members: [] }]);
    write(h, "baristas.json", []);
    const logs: string[] = [];
    const d = await startDaemon("sf", { home: h, mode: "root", log: (m) => logs.push(m) });
    try {
      expect(d.daemon.store.state.map("team_rosters")).toHaveProperty(["sf/t/c"]);
      expect(existsSync(join(h, "teams.json.migrated"))).toBe(true);
      expect(logs.some((m) => /moved teams\.json into cafe\.db/.test(m))).toBe(true);
    } finally {
      await d.stop();
    }
  });
});
