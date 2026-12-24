import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ThreadEnvelope } from "@cafe/protocol";
import { expect, it } from "vitest";
import { openStore } from "./harness/store.ts";

const replacement: ThreadEnvelope = {
  eventId: "replacement", threadId: "thread", orderId: "next", host: "owner", eventHostId: "owner-id", at: 10,
  actor: { kind: "human", principalId: "caller" },
  event: {
    type: "order.replaced", previousOrderId: "old", assignments: [],
    order: {
      threadId: "thread", orderId: "next", kind: "order", body: "new turn", turn: 2, createdAt: 10,
      from: { id: "cli:caller", host: "owner", address: "cli@owner" }, chain: [], depth: 0, history: [],
    },
    decision: { targets: [], mode: "unicast", reason: "no target", router: "rules", candidates: [] },
  },
};

function close(orderId: string, at: number): ThreadEnvelope {
  return {
    eventId: `${orderId}-close`, threadId: "thread", orderId, host: "owner", at,
    event: { type: "order.closed", status: "done" },
  };
}

/**
 * Round 86: `appendEvent` stamps the replication position onto the envelope it stores, so a strict
 * deep-equality against a fixture that has none would now fail on transport metadata alone. Strip
 * it for the comparison — the reads are unaffected by it.
 */
const withoutPosition = ({ originHost: _h, originSeq: _s, ...env }: ThreadEnvelope): ThreadEnvelope => env;

it.each([false, true])("picks the last appended exact close (genuine close last: %s)", (genuineLast) => {
  const home = mkdtempSync(join(tmpdir(), "cafe-store-order-close-"));
  try {
    const store = openStore(home);
    try {
      const file = store.threadFile("thread", 1);
      const old = close("old", 50);
      const next = close("next", 30);
      const events = genuineLast ? [replacement, old] : [old, replacement];
      for (const env of events) store.appendEvent(file, env);

      expect(store.readOrderClose(file, "next")).toBeUndefined();
      store.appendEvent(file, next);

      const read = store.readOrderClose(file, "old");
      expect(read && withoutPosition(read)).toEqual(withoutPosition(genuineLast ? old : {
        eventId: "replacement:previous", threadId: "thread", orderId: "old", host: "owner", eventHostId: "owner-id", at: 10,
        actor: { kind: "human", principalId: "caller" },
        event: { type: "order.closed", status: "cancelled", replacedBy: replacement.orderId },
      }));
      const nextClose = store.readOrderClose(file, "next");
      expect(nextClose && withoutPosition(nextClose)).toEqual(withoutPosition(next));
      expect(store.readOrderClose(file, "unrelated")).toBeUndefined();
      expect(store.readOrderClose(join(home, "missing.jsonl"), "old")).toBeUndefined();
      expect(store.readEvents(file).map(withoutPosition)).toEqual([...events, next].map(withoutPosition));
    } finally {
      store.close();
    }
  } finally {
    rmSync(home, { recursive: true });
  }
});
