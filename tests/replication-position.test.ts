import { afterEach, describe, expect, it } from "vitest";
import type { ThreadEnvelope } from "@cafe/protocol";
import { tempDir } from "./helpers.ts";
import { openStore } from "./harness/store.ts";

/**
 * Round 86 (#319 Phase 2): replication position.
 *
 * A Host's events used to be ordered only by wall clock and by local append order, so a peer
 * catching up after a disconnect had to guess a time window and then scan the result for ids it
 * already had. `(origin_host, origin_seq)` replaces both: the emitting Host numbers its own events,
 * a receiver keeps one cursor per (Thread, origin), and catch-up is exactly "rows past my cursor".
 *
 * The tests below pin the three properties the deletion of `flushBackfill` depends on:
 *   1. one origin's positions are dense and never repeat, under repeated appends and replays;
 *   2. a relayed event keeps the sender's position — it is not renumbered locally;
 *   3. a cursor never moves backwards, and pulling past it returns each event exactly once.
 */
const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

function scratch() {
  const home = tempDir(cleanups, "cafe-origin-");
  return openStore(home);
}

const created = (threadId = "t1", orderId = "o1", host = "h1"): ThreadEnvelope => ({
  eventId: `${orderId}-created`, threadId, orderId, host, eventHostId: host, at: 1,
  event: {
    type: "order.created",
    order: {
      orderId, threadId, kind: "order",
      from: { id: "cli:1", address: "cli@h1", host },
      body: "q", createdAt: 1, chain: [], depth: 0, history: [], turn: 1,
    },
  },
});
// A fresh envelope each time: `appendEvent` stamps the assigned position onto the object it is
// given (so the fan-out publishes it), and reusing one object would carry the old pair forward.
const replied = (i: number, threadId = "t1", orderId = "o1", host = "h1"): ThreadEnvelope => ({
  eventId: `e${i}`, threadId, orderId, host, eventHostId: host, at: i + 1,
  event: { type: "order.replied", agentId: "a", text: `answer ${i}`, final: false },
});

describe("replication position", () => {
  it("numbers one origin's events densely, and a replay does not consume a new position", () => {
    const store = scratch();
    cleanups.push(() => store.close());
    const file = store.threadFile("t1", 1_700_000_000_000);
    store.appendEvent(file, created());
    const last = replied(5);
    for (let i = 1; i <= 5; i++) store.appendEvent(file, i === 5 ? last : replied(i));
    // A replay of the same event (same payload, including the pair it was stamped with) is the
    // retry path, not a new event. A replay with a different pair is a different event identity
    // and is refused — one event cannot hold two positions.
    expect(() => store.appendEvent(file, { ...last })).not.toThrow();
    expect(() => store.appendEvent(file, { ...replied(5), originHost: "h1", originSeq: 99 })).toThrow(/conflict/);
    const positions = store.replication.eventsSince("t1", "h1", 0, 100)
      .map((env) => store.originSeqIn("t1", env.eventId));
    expect(positions).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it("keeps the sender's position when another Host imports the Thread", () => {
    const sender = scratch();
    const receiver = scratch();
    cleanups.push(() => sender.close(), () => receiver.close());
    const senderFile = sender.threadFile("t1", 1_700_000_000_000);
    sender.appendEvent(senderFile, created());
    sender.appendEvent(senderFile, replied(1));

    const receiverFile = receiver.threadFile("t1", 1_700_000_000_000);
    for (const env of sender.replication.eventsSince("t1", "h1", 0, 100)) receiver.appendEvent(receiverFile, env);

    // The receiver's local seq is its own; the origin pair is the sender's.
    expect(receiver.replication.eventsSince("t1", "h1", 0, 100).map((e) => e.eventId)).toEqual(["o1-created", "e1"]);
    expect(receiver.originSeqIn("t1", "e1")).toBe(2);
    // And the receiver did not invent a second origin for the same rows.
    expect(receiver.replication.originsOf("t1")).toEqual([{ originHost: "h1", maxSeq: 2 }]);
  });

  it("pulls each event exactly once and never rewinds a cursor", () => {
    const store = scratch();
    cleanups.push(() => store.close());
    const file = store.threadFile("t1", 1_700_000_000_000);
    store.appendEvent(file, created());
    for (let i = 1; i <= 8; i++) store.appendEvent(file, replied(i));

    const first = store.replication.eventsSince("t1", "h1", 0, 3);
    expect(first.map((e) => e.eventId)).toEqual(["o1-created", "e1", "e2"]);
    store.replication.advance("t1", "h1", 3);
    const second = store.replication.eventsSince("t1", "h1", 3, 3);
    expect(second.map((e) => e.eventId)).toEqual(["e3", "e4", "e5"]);
    store.replication.advance("t1", "h1", 6);

    // A stale advance (an older page applied late) must not move the cursor back.
    store.replication.advance("t1", "h1", 2);
    // Round 98 (v14 §3.C′): the position is `applied`, which the nine held rows (creation + 8 replies) already moved to 9.
    expect(store.replication.position("t1", "h1")).toBe(9);
    expect(store.replication.eventsSince("t1", "h1", 6, 10).map((e) => e.eventId)).toEqual(["e6", "e7", "e8"]);
    // Round 97 (v13 D1): every row is held without a gap (written here), so nothing lags; the
    // cursor alone used to make this Host "3 behind" its own rows.
    expect(store.replication.lag()).toEqual([]);
  });

  it("remembers a computed run's end, and still extends it when the next row arrives (v16 step 1 shim)", () => {
    const store = scratch();
    cleanups.push(() => store.close());
    const file = store.threadFile("t1", 1_700_000_000_000);
    store.appendEvent(file, created());
    for (let i = 1; i <= 3; i++) store.appendEvent(file, replied(i));
    expect(store.replication.position("t1", "h1")).toBe(4);
    expect(store.replication.reachedOf("t1")).toEqual([{ originHost: "h1", seq: 4 }]);
    store.appendEvent(file, replied(4));
    expect(store.replication.position("t1", "h1")).toBe(5);
  });

  it("chases the gap-free position over rows already held when a gap fills (Round 97)", () => {
    // A target Host gets a relayed creation and assignment before the routing push: positions 1, 3,
    // then 2. A +1-only rule stopped at 2 and cost one pull per cross-Host Order.
    const store = scratch();
    cleanups.push(() => store.close());
    const file = store.threadFile("t1", 1_700_000_000_000);
    const at = (eventId: string, originSeq: number) => store.appendEvent(file, { ...replied(originSeq), eventId, originHost: "h1", originSeq });
    at("p1", 1);
    at("p3", 3);
    at("p5", 5);
    expect(store.replication.appliedOf("t1").get("h1")).toBe(1);
    at("p2", 2);
    expect(store.replication.appliedOf("t1").get("h1")).toBe(3);
    // v16 step 1 shim, removed in step 5: `lag()` is empty since schema v6 (no `origin_seq_max`).
    at("p4", 4);
    expect(store.replication.appliedOf("t1").get("h1")).toBe(5);
    expect(store.replication.lag()).toEqual([]);
  });

  it("numbers positions per Thread, not globally", () => {
    // A position is per (Thread, origin): the first event of every Thread one Host writes sits at
    // position 1. A global unique index on (origin_host, origin_seq) rejects the second Thread —
    // which is exactly the bug this test was written for.
    const store = scratch();
    cleanups.push(() => store.close());
    store.appendEvent(store.threadFile("t1", 1), created("t1", "o1"));
    store.appendEvent(store.threadFile("t2", 2), created("t2", "o2"));
    expect(store.replication.originsOf("t1")).toEqual([{ originHost: "h1", maxSeq: 1 }]);
    expect(store.replication.originsOf("t2")).toEqual([{ originHost: "h1", maxSeq: 1 }]);
  });

  it("does not relabel a relayed event as the receiver's own", () => {
    // Two Hosts write to one Thread. Each numbers its own events from 1 under its own origin;
    // neither may claim the other's rows, and the two counters are independent.
    const store = scratch();
    cleanups.push(() => store.close());
    const file = store.threadFile("t1", 1_700_000_000_000);
    store.appendEvent(file, created("t1", "o1", "h1"));
    store.appendEvent(file, replied(1, "t1", "o1", "h1"));
    store.appendEvent(file, { ...replied(9, "t1", "o1", "h2"), eventId: "h2-first", eventHostId: "h2" });
    expect(store.replication.originsOf("t1")).toEqual([{ originHost: "h1", maxSeq: 2 }, { originHost: "h2", maxSeq: 1 }]);
  });

  it("keeps a relayed event's pair instead of renumbering it locally", () => {
    // The failure this guards: a receiver re-derives the pair from its own counter, so the same
    // logical event sits at a different position on every Host. A replica must apply the sender's
    // position, or two Hosts disagree about order and one of them collides on the unique index.
    const store = scratch();
    cleanups.push(() => store.close());
    const file = store.threadFile("t1", 1_700_000_000_000);
    store.appendEvent(file, created());
    // Arrives already stamped by the sender at h1 position 7 (say, after a gap the sender filled).
    const relayed: ThreadEnvelope = { ...replied(1), originHost: "h1", originSeq: 7 };
    store.appendEvent(file, relayed);
    expect(store.originSeqIn("t1", "e1")).toBe(7);
    // And the next locally-originated event continues from the sender's high-water mark, not 2.
    store.appendEvent(file, replied(2));
    expect(store.originSeqIn("t1", "e2")).toBe(8);
  });

  it("tracks two origins independently in one Thread", () => {
    const store = scratch();
    cleanups.push(() => store.close());
    const file = store.threadFile("t1", 1_700_000_000_000);
    store.appendEvent(file, created());
    store.appendEvent(file, replied(1));
    // The recipient Host's own observation of the same Thread is a different origin.
    store.appendEvent(file, {
      eventId: "delivered-1", threadId: "t1", orderId: "o1", host: "h2", eventHostId: "h2", at: 3,
      event: { type: "order.delivered", agentId: "a", assignmentId: "a1" },
    } as ThreadEnvelope);
    expect(store.replication.originsOf("t1")).toEqual([{ originHost: "h1", maxSeq: 2 }, { originHost: "h2", maxSeq: 1 }]);
    expect(store.replication.eventsSince("t1", "h2", 0, 10).map((e) => e.eventId)).toEqual(["delivered-1"]);
  });

  it("falls back to the emitting Host when a legacy row has no eventHostId", () => {
    const store = scratch();
    cleanups.push(() => store.close());
    const file = store.threadFile("t1", 1_700_000_000_000);
    // Plaintext networks never set eventHostId; `host` is the emitting Host's name.
    store.appendEvent(file, { ...created(), eventHostId: undefined });
    expect(store.replication.originsOf("t1")).toEqual([{ originHost: "h1", maxSeq: 1 }]);
  });
});
describe("batch origin lookup (#319 v8 A5)", () => {
  it("answers many Threads in one call, identical to the per-Thread form", () => {
    const store = scratch();
    cleanups.push(() => store.close());
    const file1 = store.threadFile("t1", 1_700_000_000_000);
    const file2 = store.threadFile("t2", 1_700_000_000_000);
    store.appendEvent(file1, created("t1", "o1", "h1"));
    store.appendEvent(file2, created("t2", "o2", "h2"));
    store.appendEvent(file2, replied(9, "t2", "o2", "h2"));
    const ids = ["t1", "t2", "missing"];
    const batch = store.replication.originsOfMany(ids);
    for (const id of ids) {
      const single = id === "missing" ? [] : store.replication.originsOf(id);
      expect(batch.get(id) ?? []).toEqual(single);
    }
    // An empty input issues no statement and returns an empty map, not a malformed query.
    expect(store.replication.originsOfMany([]).size).toBe(0);
  });
});
