import { afterEach, describe, expect, it } from "vitest";
import type { ThreadEnvelope } from "@cafe/protocol";
import { Replication, type PageFetcher } from "../packages/daemon/src/replication.ts";
import { tempDir } from "./helpers.ts";
import { openStore } from "./harness/store.ts";

/**
 * #319: a pull that is behind one origin by more than a page (500 events) must page forward.
 *
 * `pullThread` reads the per-origin start position once; each later page must start after the last
 * position the previous page consumed, or it asks for the same page again until the peer says done
 * (which it never does while the gap exceeds a page).
 *
 * Two real Stores and the real `Replication`; the fetcher answers exactly as the daemon's
 * `thread/events-since` handler does (`eventsSince` with `limit + 1` to compute `done`).
 */
const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

const created = (): ThreadEnvelope => ({
  eventId: "o1-created", threadId: "t1", orderId: "o1", host: "h1", eventHostId: "h1", at: 1,
  event: {
    type: "order.created",
    order: {
      orderId: "o1", threadId: "t1", kind: "order",
      from: { id: "cli:1", address: "cli@h1", host: "h1" },
      body: "q", createdAt: 1, chain: [], depth: 0, history: [], turn: 1,
    },
  },
});
const replied = (i: number): ThreadEnvelope => ({
  eventId: `e${i}`, threadId: "t1", orderId: "o1", host: "h1", eventHostId: "h1", at: i + 1,
  event: { type: "order.replied", agentId: "a", text: `answer ${i}`, final: false },
});

describe("replication paging (#319)", () => {
  it("pulls a gap of more than one page from one origin in a bounded number of requests", async () => {
    const sender = openStore(tempDir(cleanups, "cafe-sender-"));
    const receiver = openStore(tempDir(cleanups, "cafe-receiver-"));
    cleanups.push(() => sender.close(), () => receiver.close());

    const TOTAL = 1200;
    const senderFile = sender.threadFile("t1", 1_700_000_000_000);
    sender.transaction(() => {
      sender.appendEvent(senderFile, created());
      for (let i = 1; i < TOTAL; i++) sender.appendEvent(senderFile, replied(i));
    });
    expect(sender.replication.originsOf("t1")).toEqual([{ originHost: "h1", maxSeq: TOTAL }]);

    // The receiver holds only the first event: it is behind origin h1 by TOTAL - 1 > PAGE.
    const receiverFile = receiver.threadFile("t1", 1_700_000_000_000);
    receiver.appendEvent(receiverFile, sender.replication.eventsSince("t1", "h1", 0, 1)[0]!);

    const requests: number[] = [];
    const fetch: PageFetcher = async ({ threadId, originHost, seq, limit }) => {
      requests.push(seq);
      // Fail the test instead of hanging if the cursor never moves.
      if (requests.length > 20) throw new Error(`pull did not converge; request seqs: ${requests.slice(0, 6).join(",")}...`);
      const page = Math.min(Replication.PAGE, Math.max(1, limit));
      const events = sender.replication.eventsSince(threadId, originHost, seq, page + 1);
      return { events: events.slice(0, page), done: events.length <= page, origins: sender.replication.originsOf(threadId) };
    };
    const logs: string[] = [];
    const replication = new Replication({
      store: receiver,
      fetch,
      apply: (env) => { receiver.appendEvent(receiverFile, env); return { kind: "stored" }; },
      log: (m) => logs.push(m),
    });

    const result = await replication.pullThreads([{ threadId: "t1", origins: sender.replication.originsOf("t1") }], fetch);

    expect(logs).toEqual([]);
    expect(result.confirmed).toEqual(["t1"]);
    // 1199 missing positions at 500 per page: three pages, each starting where the last ended.
    expect(requests).toEqual([1, 501, 1001]);
    const ids = receiver.replication.eventsSince("t1", "h1", 0, TOTAL + 10).map((e) => e.eventId);
    expect(ids).toHaveLength(TOTAL);
    expect(new Set(ids).size).toBe(TOTAL);
    expect(receiver.replication.reachedOf("t1")).toEqual([{ originHost: "h1", seq: TOTAL }]);
  });
});
