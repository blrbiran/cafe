import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ThreadEnvelope } from "@cafe/protocol";
import { Store } from "../packages/daemon/src/store.ts";
import { openStore } from "./harness/store.ts";

/**
 * Round 91 (#319 v8 A6, review): the reader's "latest final answer" is the later-timed one.
 *
 * A delayed backfill (or a recovery replay) can append an event whose `at` is older than a final
 * already in the journal. The journal's own question ("what was appended last") is answered by
 * `finalReply`, but every reader — a digest's last-reply line, a `full=1` channel page, a child
 * close's summary — means the later-timed answer. The two facts are therefore separate queries;
 * collapsing them into `ORDER BY seq DESC` silently changed what a person sees, and no test caught
 * it before this one.
 */

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

const at = 1_700_000_000_000;

function fresh(): Store {
  const home = mkdtempSync(join(tmpdir(), "cafe-finaltime-"));
  const store = openStore(home);
  cleanups.push(() => { store.close(); rmSync(home, { recursive: true, force: true }); });
  return store;
}

const created: ThreadEnvelope = {
  eventId: "e0", threadId: "t", orderId: "o1", host: "root", at,
  event: { type: "order.created", order: { orderId: "o1", threadId: "t", from: { id: "cli:1", address: "cli@root", host: "root" }, body: "q", kind: "order", turn: 1, createdAt: at, chain: [], depth: 0, history: [] } },
};

function final(eventId: string, text: string, time: number): ThreadEnvelope {
  return { eventId, threadId: "t", orderId: "o1", host: "root", at: time, event: { type: "order.replied", agentId: "a", text, final: true } };
}

describe("the latest final answer is by event time, not append order (#319 v8 A6)", () => {
  it("keeps the later-timed answer when a backfill appends an older one afterwards", () => {
    const store = fresh();
    const file = store.threadFile("t", at);
    store.appendEvent(file, created);
    store.appendEvent(file, final("e1", "the real answer", at + 100));
    // A delayed backfill replays an older final answer after it.
    store.appendEvent(file, final("e2", "a stale draft", at + 50));

    // The journal's question: what was appended last.
    expect(store.orderFacts.finalReply(file, "o1")?.eventId).toBe("e2");
    // The reader's question: which answer is the latest by time.
    expect(store.orderFacts.latestFinalReplyByTime(file, "o1")?.eventId).toBe("e1");
    // ...and the indexed plan still answers it in one seek.
    const db = (store as unknown as { db: { prepare(sql: string): { all(...a: unknown[]): Array<{ detail: string }> } } }).db;
    const plan = db.prepare(
      "EXPLAIN QUERY PLAN SELECT json FROM events WHERE thread_id = ? AND order_id = ? AND final_answer = 1 ORDER BY at DESC, seq DESC LIMIT 1",
    ).all("t", "o1").map((row) => row.detail).join(" | ");
    expect(plan).toContain("events_final_answer");
  });

  it("breaks a timestamp tie by append order", () => {
    const store = fresh();
    const file = store.threadFile("t", at);
    store.appendEvent(file, created);
    store.appendEvent(file, final("e1", "first", at + 100));
    store.appendEvent(file, final("e2", "second, same instant", at + 100));
    expect(store.orderFacts.latestFinalReplyByTime(file, "o1")?.eventId).toBe("e2");
  });
});
