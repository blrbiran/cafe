import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { openStore } from "./harness/store.ts";

/** #397: `cafe inbox` selects by the owner credential's digest, through a small partial index. */
const homes: string[] = [];
afterEach(() => { for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true }); });

function seed(home: string) {
  const store = openStore(home);
  const put = (id: string, createdAt: number, fromId: string, owner?: string, kind: "human-owner" | "cancel-owner" = "human-owner") => {
    store.putThread({
      threadId: id, orderId: `${id}-o`, kind: "order", from: { id: fromId, address: "cli@h", host: "h" }, targets: [], status: "done",
      summary: id, createdAt, file: `/sessions/${id}.jsonl`, turns: 1, replies: [], declines: [],
    } as never);
    if (owner) store.setKv(`${kind}:${id}-o`, owner);
  };
  return { store, put };
}
const ids = (rows: { threadId: string }[]) => rows.map((r) => r.threadId);

it("pages the caller's own Threads newest first, skipping agent-started and other owners' rows", () => {
  const home = mkdtempSync(join(tmpdir(), "cafe-inbox-store-"));
  homes.push(home);
  const { store, put } = seed(home);
  for (let i = 0; i < 30; i++) put(`agent-${i}`, 1000 + i, "A1");
  put("mine-a", 1010, "cli:1", "me");
  put("mine-b", 1020, "cli:2", "me");
  put("mine-c", 1020, "cli:3", "me"); // same millisecond as mine-b
  put("theirs", 1025, "cli:4", "someone-else");
  put("legacy", 1026, "cli:5"); // no owner record: not provably anyone's
  put("notice", 1028, "cli:7", "me", "cancel-owner"); // a Notice turn: only the cancel key is written
  put("mine-d", 1030, "cli:6", "me");
  expect(ids(store.threads.ownedBy(["me"], 10).threads)).toEqual(["mine-d", "notice", "mine-c", "mine-b", "mine-a"]);
  expect(store.orderOwnerDigest("notice-o")).toBe("me");
  expect(store.orderOwnerDigest("mine-a-o")).toBe("me");
  expect(store.orderOwnerDigest("legacy-o")).toBeUndefined();
  // Keyset pages: no gap and no repeat at an equal created_at.
  const first = store.threads.ownedBy(["me"], 3);
  expect(ids(first.threads)).toEqual(["mine-d", "notice", "mine-c"]);
  expect(first.partial).toBeUndefined();
  const second = store.threads.ownedBy(["me"], 3, first.next);
  expect(ids(second.threads)).toEqual(["mine-b", "mine-a"]);
  expect(second.next).toBeUndefined();
  expect(store.threads.ownedBy(["nobody"]).threads).toEqual([]);
  // The plan walks the human-only index and reads kv by key.
  const plan = (store as unknown as { db: { prepare(sql: string): { all(...a: unknown[]): Array<{ detail: string }> } } }).db
    .prepare("EXPLAIN QUERY PLAN SELECT meta FROM threads INDEXED BY threads_human_created WHERE human = 1 ORDER BY created_at DESC, thread_id DESC LIMIT 5")
    .all().map((r) => r.detail).join(" | ");
  expect(plan).toMatch(/USING INDEX threads_human_created/);
  expect(plan).not.toMatch(/TEMP B-TREE/);
  store.close();
});

it("stops a sparse walk at its bound and says where to continue", () => {
  const home = mkdtempSync(join(tmpdir(), "cafe-inbox-bound-"));
  homes.push(home);
  const { store, put } = seed(home);
  put("mine-old", 900, "cli:old", "me");
  for (let i = 0; i < 12; i++) put(`web-${i}`, 1000 + i, `cli:w${i}`, "browser");
  put("mine-new", 2000, "cli:new", "me");
  const first = store.threads.ownedBy(["me"], 5, undefined, 8);
  expect(ids(first.threads)).toEqual(["mine-new"]);
  expect(first.partial).toBe(true);
  const rest = store.threads.ownedBy(["me"], 5, first.next, 8);
  expect(ids(rest.threads)).toEqual(["mine-old"]);
  expect(rest.partial).toBeUndefined();
  store.close();
});

it("adds the index to an existing home on first use, and a damaged row neither breaks it nor later writes", () => {
  const home = mkdtempSync(join(tmpdir(), "cafe-inbox-old-"));
  homes.push(home);
  const { store, put } = seed(home);
  put("mine", 1000, "cli:1", "me");
  const db = (store as unknown as { db: { prepare(sql: string): { all(): Array<{ name: string }>; run(...a: unknown[]): void } } }).db;
  // A row whose metadata is not JSON (damage the index must tolerate).
  db.prepare("INSERT INTO threads(thread_id, created_at, status, meta) VALUES (?, ?, ?, ?)").run("broken", 1001, "done", "{not json");
  expect(db.prepare("PRAGMA table_xinfo(threads)").all().some((c) => c.name === "human")).toBe(false);
  expect(ids(store.threads.ownedBy(["me"]).threads)).toEqual(["mine"]);
  expect(db.prepare("PRAGMA table_xinfo(threads)").all().some((c) => c.name === "human")).toBe(true);
  db.prepare("INSERT INTO threads(thread_id, created_at, status, meta) VALUES (?, ?, ?, ?)").run("broken-2", 1002, "done", "{still not json");
  put("mine-2", 1003, "cli:2", "me");
  store.close();
  // Reopened (a new Store, as after a restart): the column and index are already there.
  const again = openStore(home);
  expect(ids(again.threads.ownedBy(["me"]).threads)).toEqual(["mine-2", "mine"]);
  again.close();
});
