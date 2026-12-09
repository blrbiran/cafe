import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import type { ThreadEnvelope } from "@cafe/protocol";
import type { JournalRow, Store } from "../packages/daemon/src/store.ts";
import { tempDir } from "./helpers.ts";
import { openStore } from "./harness/store.ts";

/**
 * #319 v16 §3.2, stage 1: the commit hook sees exactly the rows its transaction committed (N3) —
 * nothing a savepoint rolled back, nothing of a ROLLBACK or a failed COMMIT — and a hook that throws
 * costs only the cache, never the data or the next commit's journal (N28, journal and cache part).
 */
const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

const created = (threadId: string): ThreadEnvelope => ({
  eventId: `${threadId}-created`, threadId, orderId: `${threadId}-o`, host: "h1", at: 1,
  event: { type: "order.created", order: { orderId: `${threadId}-o`, threadId, kind: "order", from: { id: "cli:1", address: "cli@h1", host: "h1" }, body: "q", createdAt: 1, chain: [], depth: 0, history: [], turn: 1 } },
} as unknown as ThreadEnvelope);

function hooked(): { store: Store; commits: Array<Array<{ threadId: string; originSeq: number | null }>> } {
  const home = tempDir(cleanups, "cafe-journal-");
  const store = openStore(home);
  cleanups.push(() => store.close());
  const commits: Array<Array<{ threadId: string; originSeq: number | null }>> = [];
  store.onCommitted = (rows: readonly JournalRow[]) => commits.push(rows.map((r) => ({ threadId: r.threadId, originSeq: r.originSeq })));
  return { store, commits };
}

describe("commit journal (#319 v16 §3.2)", () => {
  it("N3: a savepoint that rolls back leaves none of its rows in the commit's journal", () => {
    const { store, commits } = hooked();
    store.transaction(() => {
      store.appendEvent(store.threadFile("a", 1), created("a"));
      try {
        store.transaction(() => {
          store.appendEvent(store.threadFile("b", 1), created("b"));
          throw new Error("nested write fails");
        });
      } catch { /* the outer unit goes on */ }
      store.appendEvent(store.threadFile("c", 1), created("c"));
    });
    expect(commits).toEqual([[{ threadId: "a", originSeq: 1 }, { threadId: "c", originSeq: 1 }]]);
  });

  it("N3: a ROLLBACK drops its rows; the next commit's journal has only its own", () => {
    const { store, commits } = hooked();
    expect(() => store.transaction(() => {
      store.appendEvent(store.threadFile("a", 1), created("a"));
      throw new Error("whole unit fails");
    })).toThrow("whole unit fails");
    expect(commits).toEqual([]);
    store.appendEvent(store.threadFile("b", 1), created("b"));
    expect(commits).toEqual([[{ threadId: "b", originSeq: 1 }]]);
  });

  it("N3: a group's rows reach the hook once, at the group's COMMIT, with each row's rowid", async () => {
    const { store } = hooked();
    const seen: JournalRow[][] = [];
    store.onCommitted = (rows) => seen.push([...rows]);
    store.group(() => store.appendEvent(store.threadFile("a", 1), created("a")));
    store.group(() => store.appendEvent(store.threadFile("b", 1), created("b")));
    expect(seen).toEqual([]);
    await Promise.resolve();
    expect(seen).toHaveLength(1);
    expect(seen[0]!.map((r) => r.threadId)).toEqual(["a", "b"]);
    expect(seen[0]![1]!.rowid).toBe(seen[0]![0]!.rowid + 1);
    expect(seen[0]![0]!.originHost).toBe("h1");
  });

  it("N3: a COMMIT that fails (outermost or a group's) drops the journal", async () => {
    const home = tempDir(cleanups, "cafe-journal-fail-");
    openStore(home).close();
    // A deferred foreign key, checked only at COMMIT, armed by writing a kv key.
    const raw = new DatabaseSync(join(home, "cafe.db"));
    raw.exec(`CREATE TABLE fk_parent(id TEXT PRIMARY KEY);
      CREATE TABLE fk_child(p TEXT REFERENCES fk_parent(id) DEFERRABLE INITIALLY DEFERRED);
      CREATE TRIGGER fk_arm AFTER INSERT ON kv WHEN new.key = 'boom' BEGIN INSERT INTO fk_child(p) VALUES ('missing'); END;`);
    raw.close();
    const store = openStore(home);
    cleanups.push(() => store.close());
    store.debugPragma("foreign_keys = ON");
    const seen: string[][] = [];
    store.onCommitted = (rows) => seen.push(rows.map((r) => r.threadId));
    expect(() => store.transaction(() => {
      store.appendEvent(store.threadFile("lost", 1), created("lost"));
      store.setKv("boom", 1);
    })).toThrow(/FOREIGN KEY/);
    const failed: Error[] = [];
    store.onGroupFailed = (e) => failed.push(e);
    store.group(() => {
      store.appendEvent(store.threadFile("lost2", 1), created("lost2"));
      store.setKv("boom", 1);
    });
    await Promise.resolve();
    expect(failed).toHaveLength(1);
    store.appendEvent(store.threadFile("kept", 1), created("kept"));
    expect(seen).toEqual([["kept"]]);
  });

  it("N28: a hook that throws loses no data and leaves nothing for the next commit's journal", () => {
    const { store } = hooked();
    store.onCommitted = () => { throw new Error("hook bug"); };
    store.appendEvent(store.threadFile("a", 1), created("a"));
    expect(store.commitHookFailed).toBe(1);
    expect(store.hasEvents("a")).toBe(true);
    const seen: string[][] = [];
    store.onCommitted = (rows) => seen.push(rows.map((r) => r.threadId));
    store.appendEvent(store.threadFile("b", 1), created("b"));
    expect(seen).toEqual([["b"]]);
  });

  it("N25: a relevance read inside a transaction caches nothing a rollback takes back; a group sees its own rows before COMMIT", async () => {
    const { store } = hooked();
    store.threadHosts.enabled = true;
    store.threadHosts.setSelf("h-self");
    const at = (host: string, threadId: string, i = 0): ThreadEnvelope => ({ ...created(threadId), eventId: `${threadId}-${host}-${i}`, host, eventHostId: host } as ThreadEnvelope);
    store.appendEvent(store.threadFile("A", 1), at("c1", "A"));
    expect([...store.threadHosts.cached("A") ?? []]).toEqual(["c1"]);
    // Read inside the transaction (a miss sees the uncommitted row), then the whole unit rolls back.
    expect(() => store.transaction(() => {
      store.appendEvent(store.threadFile("B", 1), at("c2", "B"));
      expect([...store.threadHosts.hostsOf("B")]).toEqual(["c2"]);
      throw new Error("rolled back");
    })).toThrow("rolled back");
    expect(store.threadHosts.cached("B")).toBeUndefined();
    expect([...store.threadHosts.hostsOf("B")]).toEqual([]);
    // In one group: the fan-out runs after the unit, before the COMMIT, and sees the new row.
    store.group(() => store.appendEvent(store.threadFile("C", 1), at("c3", "C")));
    expect(store.inGroup).toBe(true);
    expect([...store.threadHosts.hostsOf("C")]).toEqual(["c3"]);
    await Promise.resolve();
    expect([...store.threadHosts.cached("C") ?? []]).toEqual(["c3"]);
    // This Host is never a row.
    store.appendEvent(store.threadFile("D", 1), at("h-self", "D"));
    expect([...store.threadHosts.hostsOf("D")]).toEqual([]);
  });

  it("N28: a hook that throws empties the relevance cache; the next read goes to the table", () => {
    const { store } = hooked();
    store.threadHosts.enabled = true;
    store.appendEvent(store.threadFile("A", 1), { ...created("A"), host: "c1" } as ThreadEnvelope);
    expect(store.threadHosts.cached("A")).toBeDefined();
    store.onCommitted = () => { throw new Error("hook bug"); };
    store.appendEvent(store.threadFile("B", 1), { ...created("B"), host: "c2" } as ThreadEnvelope);
    expect(store.threadHosts.cached("A")).toBeUndefined();
    expect(store.threadHosts.cached("B")).toBeUndefined();
    expect([...store.threadHosts.hostsOf("B")]).toEqual(["c2"]);
  });
});

