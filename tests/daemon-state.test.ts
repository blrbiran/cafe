import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Store } from "../packages/daemon/src/store.ts";

// Round 96 (#319 v12 §3): the daemon's own state lives in cafe.db, one table per kind, and every
// write to it is committed before the caller goes on to spawn or kill a process (`durably`).
const homes: string[] = [];
const open = () => {
  const home = mkdtempSync(join(tmpdir(), "cafe-state-"));
  homes.push(home);
  return new Store(home);
};
afterEach(() => { for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true }); });

describe("daemon state tables", () => {
  it("keeps list order and duplicates, and map insertion order across rewrites", () => {
    const store = open();
    store.durably(() => store.state.replaceList("team_write_scopes", [{ member: "a" }, { member: "a", stale: true }, { member: "b" }]));
    expect(store.state.list("team_write_scopes")).toEqual([{ member: "a" }, { member: "a", stale: true }, { member: "b" }]);
    store.durably(() => store.state.replaceMap("team_sync", { "/z": 1, "/a": 2 }));
    store.durably(() => store.state.replaceMap("team_sync", { "/z": 3, "/a": 2, "/m": 4 }));
    expect(Object.entries(store.state.map("team_sync"))).toEqual([["/z", 3], ["/a", 2], ["/m", 4]]);
    store.durably(() => store.state.replaceMap("team_sync", { "/a": 2 }));
    expect(store.state.map("team_sync")).toEqual({ "/a": 2 });
    store.durably(() => { store.state.appendDropped(1, { x: 1 }); store.state.appendDropped(2, { x: 2 }); });
    expect(store.state.dropped()).toEqual([{ at: 1, state: { x: 1 } }, { at: 2, state: { x: 2 } }]);
    store.close();
  });

  it("commits before it returns, also between two units of an open group", () => {
    const store = open();
    store.group(() => store.setKv("a", 1));
    expect(store.inGroup).toBe(true);
    store.durably(() => store.state.put("team_rosters", "k", { v: 1 }));
    expect(store.inGroup).toBe(false);
    expect(store.inTransaction).toBe(false);
    store.close();
    const reopened = new Store(homes[0]!);
    expect(reopened.getKv("a")).toBe(1);
    expect(reopened.state.get("team_rosters", "k")).toEqual({ v: 1 });
    reopened.close();
  });

  it("refuses inside a transaction body, and rolls back with the transaction it is part of", () => {
    const store = open();
    expect(() => store.transaction(() => store.durably(() => store.state.put("team_sync", "/x", 1)))).toThrow(/inside an open transaction body/);
    expect(() => store.group(() => store.durably(() => store.state.put("team_sync", "/x", 1)))).toThrow(/inside an open transaction body/);
    store.commitGroup();
    expect(() => store.durably(() => {
      store.state.replaceList("team_write_scopes", [{ member: "a" }]);
      store.state.put("team_relocated_roots", "/from", "/to");
      throw new Error("halfway");
    })).toThrow("halfway");
    expect(store.state.list("team_write_scopes")).toEqual([]);
    expect(store.state.map("team_relocated_roots")).toEqual({});
    store.close();
  });

  it("serves a cached read only while nothing wrote state here or on another connection (review C1)", () => {
    const store = open();
    const other = new Store(homes[0]!);
    let reads = 0;
    const read = () => store.state.cached("team_rosters", () => { reads++; return store.state.map("team_rosters"); });
    expect(read()).toEqual({});
    expect(read()).toEqual({});
    expect(reads).toBe(1);
    other.durably(() => other.state.put("team_rosters", "k", 1));
    expect(read()).toEqual({ k: 1 });
    store.durably(() => store.state.put("team_rosters", "k", 2));
    expect(read()).toEqual({ k: 2 });
    // A rolled-back write leaves no cached trace of what it wrote.
    expect(() => store.durably(() => { store.state.put("team_rosters", "k", 3); read(); throw new Error("no"); })).toThrow("no");
    expect(read()).toEqual({ k: 2 });
    expect(reads).toBe(5); // the read inside the durable body bypasses the cache
    other.close();
    store.close();
  });
});
