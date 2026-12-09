import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import type { ThreadEnvelope } from "@cafe/protocol";
import { publishedJson } from "../packages/daemon/src/wire.ts";
import { tempDir } from "./helpers.ts";
import { openStore } from "./harness/store.ts";

/**
 * #319 v16 §3.4 (rev.2 I5, rev.3 I4, rev.4 M3), N29: a Host that lost a WAL tail may hand out an
 * origin position again. The receiver keeps the new event without a position — column, stored JSON,
 * envelope and cached encoding alike — and counts it; another Host's event that came without a
 * position is never numbered here.
 */
const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

const reply = (eventId: string, host: string, originSeq?: number): ThreadEnvelope => ({
  eventId, threadId: "t", orderId: "o", host, at: 1, originHost: originSeq === undefined ? undefined : host,
  ...(originSeq === undefined ? {} : { originSeq }),
  event: { type: "order.replied", agentId: "w", text: eventId, final: false },
} as unknown as ThreadEnvelope);

const row = (home: string, eventId: string) => {
  const db = new DatabaseSync(join(home, "cafe.db"));
  try {
    return db.prepare("SELECT origin_host AS originHost, origin_seq AS originSeq, json FROM events WHERE event_id = ?").get(eventId) as { originHost: string; originSeq: number | null; json: string };
  } finally {
    db.close();
  }
};

describe("a reused origin position (#319 v16 §3.4)", () => {
  it("N29: stores the second event with no position in the column, the JSON, the envelope and its encoding", () => {
    const home = tempDir(cleanups, "cafe-seq-reuse-");
    const store = openStore(home, { host: "me" });
    cleanups.push(() => store.close());
    const file = store.threadFile("t", 1);
    store.appendEvent(file, reply("first", "p", 3));
    const second = reply("second", "p", 3);
    store.appendEvent(file, second);
    expect(row(home, "first").originSeq).toBe(3);
    const stored = row(home, "second");
    expect(stored).toMatchObject({ originHost: "p", originSeq: null });
    expect(JSON.parse(stored.json)).not.toHaveProperty("originSeq");
    expect(second).not.toHaveProperty("originSeq");
    // What a protocol-4 fan-out sends is the cached encoding: it carries no position either.
    expect(JSON.parse(publishedJson(second))).not.toHaveProperty("originSeq");
    expect(store.originSeqReused).toBe(1);
    // The NULL row takes no part in positions.
    expect(store.replication.originsOf("t")).toEqual([{ originHost: "p", maxSeq: 3 }]);
  });

  it("N29: another Host's event without a position is stored without one; this Host's own get the next", () => {
    const home = tempDir(cleanups, "cafe-seq-foreign-");
    const store = openStore(home, { host: "me" });
    cleanups.push(() => store.close());
    const file = store.threadFile("t", 1);
    store.appendEvent(file, reply("theirs", "q"));
    store.appendEvent(file, reply("mine", "me"));
    expect(row(home, "theirs")).toMatchObject({ originHost: "q", originSeq: null });
    expect(JSON.parse(row(home, "theirs").json)).not.toHaveProperty("originSeq");
    expect(row(home, "mine")).toMatchObject({ originHost: "me", originSeq: 1 });
    expect(store.originSeqReused).toBe(0);
  });
});
