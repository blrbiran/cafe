import { afterEach, describe, expect, it } from "vitest";
import type { ThreadEnvelope } from "@cafe/protocol";
import { tempDir } from "./helpers.ts";
import { eventsSince, openStore, originsOf } from "./harness/store.ts";

/**
 * Round 86 (#319 Phase 2): origin positions `(origin_host, origin_seq)` — the emitting Host numbers
 * its own events per Thread. Protocol 5 (#319 v16) ships the log by rowid, but the pair is still
 * stored and carried with each log entry, and the tombstone snapshot and the rebuild floor read it
 * (§3.5). The tests pin two properties:
 *   1. one origin's positions are dense and never repeat, under repeated appends and replays;
 *   2. a relayed event keeps the sender's position — it is not renumbered locally.
 * (The per-(Thread, origin) pull cursor they once also pinned went with the pull path, §6.)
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

describe("origin positions", () => {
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
    const positions = eventsSince(store, "t1", "h1", 0, 100)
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
    for (const env of eventsSince(sender, "t1", "h1", 0, 100)) receiver.appendEvent(receiverFile, env);

    // The receiver's local seq is its own; the origin pair is the sender's.
    expect(eventsSince(receiver, "t1", "h1", 0, 100).map((e) => e.eventId)).toEqual(["o1-created", "e1"]);
    expect(receiver.originSeqIn("t1", "e1")).toBe(2);
    // And the receiver did not invent a second origin for the same rows.
    expect(originsOf(receiver, "t1")).toEqual([{ originHost: "h1", maxSeq: 2 }]);
  });

  it("numbers positions per Thread, not globally", () => {
    // A position is per (Thread, origin): the first event of every Thread one Host writes sits at
    // position 1. A global unique index on (origin_host, origin_seq) rejects the second Thread —
    // which is exactly the bug this test was written for.
    const store = scratch();
    cleanups.push(() => store.close());
    store.appendEvent(store.threadFile("t1", 1), created("t1", "o1"));
    store.appendEvent(store.threadFile("t2", 2), created("t2", "o2"));
    expect(originsOf(store, "t1")).toEqual([{ originHost: "h1", maxSeq: 1 }]);
    expect(originsOf(store, "t2")).toEqual([{ originHost: "h1", maxSeq: 1 }]);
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
    expect(originsOf(store, "t1")).toEqual([{ originHost: "h1", maxSeq: 2 }, { originHost: "h2", maxSeq: 1 }]);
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
    expect(originsOf(store, "t1")).toEqual([{ originHost: "h1", maxSeq: 2 }, { originHost: "h2", maxSeq: 1 }]);
    expect(eventsSince(store, "t1", "h2", 0, 10).map((e) => e.eventId)).toEqual(["delivered-1"]);
  });

  it("falls back to the emitting Host when a legacy row has no eventHostId", () => {
    const store = scratch();
    cleanups.push(() => store.close());
    const file = store.threadFile("t1", 1_700_000_000_000);
    // Plaintext networks never set eventHostId; `host` is the emitting Host's name.
    store.appendEvent(file, { ...created(), eventHostId: undefined });
    expect(originsOf(store, "t1")).toEqual([{ originHost: "h1", maxSeq: 1 }]);
  });
});
