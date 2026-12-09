import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import type { ThreadEnvelope } from "@cafe/protocol";
import { tempDir } from "./helpers.ts";
import { openStore } from "./harness/store.ts";

/**
 * #319 v16 §3.4 (rev.3 I6, rev.4 I-A, rev.5 M-4), N31: a staged event expires by the time this Host
 * staged it, after `min(7 d, retention)` — never by its origin time — and a refresh keeps the time.
 */
const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });
const DAY = 24 * 3600_000;

const staged = (eventId: string, at: number): ThreadEnvelope => ({
  eventId, threadId: "t", orderId: "o", host: "c", eventHostId: "hid-c", at,
  event: { type: "order.replied", agentId: "w", assignmentId: "as", text: "late", final: false },
} as unknown as ThreadEnvelope);

const stagedAt = (home: string, eventId: string) => {
  const db = new DatabaseSync(join(home, "cafe.db"));
  try {
    return (db.prepare("SELECT staged_at AS t FROM pending_events WHERE event_id = ?").get(eventId) as { t: number } | undefined)?.t;
  } finally {
    db.close();
  }
};

describe("staged events expire by their staging time (#319 v16 §3.4)", () => {
  it("N31: an event far older than the horizon, staged just now, survives the sweep; it goes after 7 days", () => {
    const home = tempDir(cleanups, "cafe-pending-exp-");
    const store = openStore(home);
    cleanups.push(() => store.close());
    const now = Date.now();
    store.stagePendingEvent(staged("old", now - 400 * DAY), { kind: "assignment", id: "as" });
    expect(store.transaction(() => store.pending.expire(now, 30))).toBe(0);
    expect(store.pending.list().map((e) => e.eventId)).toEqual(["old"]);
    // A refresh (the same event staged again) changes what it waits for, not when it was staged.
    const first = stagedAt(home, "old")!;
    store.stagePendingEvent(staged("old", now - 400 * DAY), { kind: "delivery", id: "as" });
    expect(stagedAt(home, "old")).toBe(first);
    expect(store.transaction(() => store.pending.expire(first + 7 * DAY - 1))).toBe(0);
    expect(store.transaction(() => store.pending.expire(first + 7 * DAY + 1))).toBe(1);
    expect(store.pending.list()).toEqual([]);
  });

  it("N31: the bound is min(7 d, retention): 90 days still means 7, 3 days means 3", () => {
    const home = tempDir(cleanups, "cafe-pending-bound-");
    const store = openStore(home);
    cleanups.push(() => store.close());
    const now = Date.now();
    store.stagePendingEvent(staged("a", now), { kind: "assignment", id: "as" });
    const t = stagedAt(home, "a")!;
    expect(store.transaction(() => store.pending.expire(t + 3 * DAY + 1, 90))).toBe(0);
    expect(store.transaction(() => store.pending.expire(t + 7 * DAY + 1, 90))).toBe(1);
    store.stagePendingEvent(staged("b", now), { kind: "assignment", id: "as" });
    const u = stagedAt(home, "b")!;
    expect(store.transaction(() => store.pending.expire(u + 3 * DAY - 1, 3))).toBe(0);
    expect(store.transaction(() => store.pending.expire(u + 3 * DAY + 1, 3))).toBe(1);
  });

  it("N31: once expiry empties the table, the next list answers from the cache after one check", () => {
    const home = tempDir(cleanups, "cafe-pending-empty-");
    const store = openStore(home);
    cleanups.push(() => store.close());
    store.stagePendingEvent(staged("a", Date.now()), { kind: "assignment", id: "as" });
    expect(store.pending.list()).toHaveLength(1);
    store.transaction(() => store.pending.expire(Date.now() + 8 * DAY));
    const db = (store as unknown as { db: { prepare: (sql: string) => unknown } }).db;
    const asked: string[] = [];
    const prepare = db.prepare.bind(db);
    db.prepare = (sql: string) => { asked.push(sql); return prepare(sql); };
    expect(store.pending.list()).toEqual([]);
    expect(store.pending.list()).toEqual([]);
    expect(asked.filter((sql) => sql.includes("pending_events"))).toHaveLength(1);
    db.prepare = prepare;
  });
});
