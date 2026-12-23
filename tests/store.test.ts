import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ThreadEnvelope, ThreadMeta } from "@cafe/protocol";
import { created, envelope, heartbeat, order, replied, threadMeta } from "./fixtures/envelopes.ts";
import { appendEvents, openStore } from "./harness/store.ts";

const dirs: string[] = [];
function temp(): string {
  const d = mkdtempSync(join(tmpdir(), "cafe-store-"));
  dirs.push(d);
  return d;
}
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const env = (i: number, threadId = "T"): ThreadEnvelope => envelope(heartbeat("A"), { eventId: `E${i}`, threadId, orderId: "O", host: "h", at: i });
/** A Thread meta keyed by its id, with a per-Thread order id and journal path. */
const metaFor = (threadId: string, over: Partial<ThreadMeta> = {}): ThreadMeta => threadMeta({
  threadId, orderId: `O-${threadId}`, from: { id: "customer", address: "customer@h", host: "h" }, summary: threadId, createdAt: 1, file: `/nonexistent/${threadId}.jsonl`, ...over,
});

describe("Store", () => {
  it("reads only the tail of a long event file", () => {
    const home = temp();
    const store = openStore(home);
    const file = join(home, "sessions", "tail.jsonl");
    appendEvents(store, file, Array.from({ length: 500 }, (_, i) => env(i, "tail")));
    const tail = store.readEventsTail(file, 12);
    expect(tail).toHaveLength(12);
    expect(tail.at(0)?.eventId).toBe("E488");
    expect(tail.at(-1)?.eventId).toBe("E499");
  });

  it("pages backwards from the end, before an event id", () => {
    const home = temp();
    const store = openStore(home);
    const file = join(home, "sessions", "page.jsonl");
    const big = (i: number) => ({ ...env(i, "page"), event: { type: "order.heartbeat", agentId: "A", note: "x".repeat(1000) } }) as ThreadEnvelope;
    appendEvents(store, file, Array.from({ length: 500 }, (_, i) => big(i)));

    const newest = store.readEventsPage(file, 3);
    expect(newest.events.map((e) => e.eventId)).toEqual(["E497", "E498", "E499"]);
    expect(newest.hasMore).toBe(true);

    const older = store.readEventsPage(file, 3, "E497");
    expect(older.events.map((e) => e.eventId)).toEqual(["E494", "E495", "E496"]);
    expect(older.hasMore).toBe(true);

    const nearStart = store.readEventsPage(file, 5, "E3");
    expect(nearStart.events.map((e) => e.eventId)).toEqual(["E0", "E1", "E2"]);
    expect(nearStart.hasMore).toBe(false);

    const unknown = store.readEventsPage(file, 5, "nope");
    expect(unknown.events).toEqual([]);
    expect(unknown.hasMore).toBe(false);
  });

  // #31: recovery and backfill read only the part of a Thread they need, from the end.
  it("reads one Order's events from the end, stopping at its order.created", () => {
    const home = temp();
    const store = openStore(home);
    const file = join(home, "sessions", "order.jsonl");
    const ev = (i: number, orderId: string, type = "order.heartbeat") =>
      ({ eventId: `E${i}`, threadId: "order", orderId, host: "h", at: i, event: type === "order.created" ? { type, order: { orderId } } : { type, agentId: "A", note: "x".repeat(1000) } }) as unknown as ThreadEnvelope;
    const lines = [ev(0, "O1", "order.created"), ...Array.from({ length: 300 }, (_, i) => ev(i + 1, "O1")), ev(301, "O2", "order.created"), ev(302, "O1"), ev(303, "O2")];
    appendEvents(store, file, lines);
    expect(store.readOrderEvents(file, "O2").map((e) => e.eventId)).toEqual(["E301", "E303"]);
    expect(store.readOrderEvents(file, "O1")).toHaveLength(302);
    expect(store.readOrderEvents(file, "nope")).toEqual([]);
  });

  it("reads the events at or after a time, from the end", () => {
    const home = temp();
    const store = openStore(home);
    const file = join(home, "sessions", "since.jsonl");
    const big = (i: number) => ({ ...env(i, "since"), event: { type: "order.heartbeat", agentId: "A", note: "x".repeat(1000) } }) as ThreadEnvelope;
    appendEvents(store, file, Array.from({ length: 500 }, (_, i) => big(i)));
    expect(store.readEventsSince(file, 497).map((e) => e.eventId)).toEqual(["E497", "E498", "E499"]);
    expect(store.readEventsSince(file, 0)).toHaveLength(500);
    expect(store.readEventsSince(file, 1000)).toEqual([]);
  });

  it("finds the newest matching event from the end", () => {
    const home = temp();
    const store = openStore(home);
    const file = join(home, "sessions", "last.jsonl");
    appendEvents(store, file, Array.from({ length: 50 }, (_, i) => env(i, "last")));
    expect(store.readMatchingEvents(file, 1, (e) => e.at % 7 === 0)[0]?.eventId).toBe("E49");
    expect(store.readMatchingEvents(file, 1, (e) => e.at < 3)[0]?.eventId).toBe("E2");
    expect(store.readMatchingEvents(file, 1, () => false)).toEqual([]);
  });

  it("pages open Threads in stable creation-time and id order", () => {
    const store = openStore(temp());
    const meta = (threadId: string, createdAt: number) => metaFor(threadId, { status: "working", createdAt });
    for (const item of [meta("b", 10), meta("a", 10), meta("d", 20), meta("c", 20)]) store.putThread(item);

    const first = store.threads.openPage(2);
    const second = store.threads.openPage(2, { createdAt: first[1]!.createdAt, threadId: first[1]!.threadId });
    const end = store.threads.openPage(2, { createdAt: second[1]!.createdAt, threadId: second[1]!.threadId });

    expect(first.map((item) => item.threadId)).toEqual(["a", "b"]);
    expect(second.map((item) => item.threadId)).toEqual(["c", "d"]);
    expect(end).toEqual([]);
  });

  it("queries child Threads for one exact parent Order", () => {
    const store = openStore(temp());
    const child = (threadId: string, parentOrderId: string, createdAt: number) =>
      metaFor(threadId, { parentThreadId: "parent", parentOrderId, from: { id: "agent", address: "agent@h", host: "h" }, createdAt });
    for (const meta of [child("old-turn", "old-order", 1), child("current-a", "current-order", 2), child("current-b", "current-order", 3)]) store.putThread(meta);

    expect(store.threads.listByParentOrder("parent", "current-order").map((meta) => meta.threadId)).toEqual(["current-b", "current-a"]);
  });

  it("returns only unfinished threads for recovery", () => {
    const store = openStore(temp());
    const meta = (id: string, status: ThreadMeta["status"]) => metaFor(id, { from: { id: "c", address: "c@h", host: "h" }, status });
    store.putThread(meta("open", "working"));
    store.putThread(meta("routing", "routing"));
    store.putThread(meta("done", "done"));
    store.putThread(meta("failed", "failed"));
    expect(store.threads.openPage(100).map((m) => m.threadId).sort()).toEqual(["open", "routing"]);
  });
});

describe("deleteThreads cascades derived rows (#166)", () => {
  it("removes the search index and session mapping with the Thread", () => {
    const store = openStore(temp());
    store.putThread(metaFor("T"));
    store.search.indexEvent(envelope(replied("hello world"), { eventId: "E1", threadId: "T", orderId: "O-T", host: "h", at: 1 }), () => "a@h");
    store.agents.setSession("codex", "/w", "T", "sess-1");
    expect(store.search.countIndexed()).toBe(1);
    expect(store.agents.getSession("codex", "/w", "T")).toBe("sess-1");
    store.deleteThreads([metaFor("T")]);
    expect(store.search.countIndexed()).toBe(0);
    expect(store.agents.getSession("codex", "/w", "T")).toBeUndefined();
    expect(store.threads.get("T")).toBeUndefined();
  });
});

describe("readEventsPage heartbeat filter (#153)", () => {
  it("hides persisted heartbeats by default and returns them on request", () => {
    const store = openStore(temp());
    const file = store.threadFile("HT", 0);
    const question = { type: "order.created", order: { orderId: "O", threadId: "HT", from: { id: "c", address: "c@h", host: "h" }, to: "", body: "q", turn: 1, origin: "human" } };
    const ev = (i: number, type: "question" | "hb") =>
      envelope(type === "hb" ? heartbeat("A") : question, { eventId: `E${i}`, threadId: "HT", orderId: "O", host: "h", at: i });
    // The real question, then many heartbeats crowding it out.
    store.appendEvent(file, ev(1, "question"));
    for (let i = 2; i < 60; i++) store.appendEvent(file, ev(i, "hb"));
    const page = store.readEventsPage(file, 5, undefined, { heartbeats: false });
    expect(page.events.map((e) => e.eventId)).toEqual(["E1"]);
    expect(page.hasMore).toBe(false);
    const withHb = store.readEventsPage(file, 5);
    expect(withHb.events.length).toBe(5);
    expect(withHb.hasMore).toBe(true);
  });
});

// Round 90 (#319 v7 B4): a failed COMMIT must not have already deleted the Thread's file.
// The old implementation called rmSync inside the transaction; a rollback then left the row alive
// but its JSONL gone, and the next read treated the Thread as "imported but empty".
describe("deleteThreads removes files only after the commit (#319 v7 B4)", () => {
  it("keeps the file when the delete transaction rolls back", async () => {
    const home = temp();
    const store = openStore(home);
    const file = store.threadFile("T4", 1_700_000_000_000);
    const from = { id: "cli:1", address: "cli@h", host: "h" };
    store.appendEvent(file, envelope(created(order({ orderId: "O4", threadId: "T4", from, body: "q", createdAt: 1 })), { eventId: "T4-created", threadId: "T4", orderId: "O4", host: "h", at: 1 }));
    await store.drainJournal();
    store.putThread(threadMeta({ threadId: "T4", orderId: "O4", from, createdAt: 1, file }));
    const db = (store as unknown as { db: { exec: (sql: string) => void } }).db;
    // Force the loop to fail part-way, after some DELETEs but before COMMIT.
    const realRun = (store as unknown as { db: { prepare: (sql: string) => { run: (...a: unknown[]) => unknown } } }).db;
    let calls = 0;
    const failing = { exec: (sql: string) => { if (sql === "COMMIT") throw new Error("forced commit failure"); db.exec(sql); } };
    (store as unknown as { db: unknown }).db = new Proxy(realRun as object, {
      get(target, prop) {
        if (prop === "exec") return failing.exec;
        // Round 93: transaction control goes through the statement cache.
        if (prop === "prepare") return (sql: string) => sql === "COMMIT" ? { run: () => { throw new Error("forced commit failure"); } } : realRun.prepare(sql);
        const value = (target as Record<string, unknown>)[prop as string];
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    expect(() => { calls++; store.deleteThreads([store.threads.get("T4")!]); }).toThrow(/forced commit failure/);
    (store as unknown as { db: unknown }).db = realRun;
    // Rolled back: the Thread row and its file both still exist.
    expect(store.threads.get("T4")).toBeDefined();
    expect(existsSync(file)).toBe(true);
    expect(calls).toBe(1);
  });
});
