import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ThreadEnvelope } from "@cafe/protocol";
import { expect, it } from "vitest";
import { Store } from "../packages/daemon/src/store.ts";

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

it.each([false, true])("picks the last appended exact close (genuine close last: %s)", (genuineLast) => {
  const home = mkdtempSync(join(tmpdir(), "cafe-store-order-close-"));
  try {
    const store = new Store(home);
    try {
      const file = store.threadFile("thread", 1);
      const old = close("old", 50);
      const next = close("next", 30);
      const events = genuineLast ? [replacement, old] : [old, replacement];
      for (const env of events) store.appendEvent(file, env);

      expect(store.readOrderClose(file, "next")).toBeUndefined();
      store.appendEvent(file, next);

      expect(store.readOrderClose(file, "old")).toEqual(genuineLast ? old : {
        eventId: "replacement:previous", threadId: "thread", orderId: "old", host: "owner", eventHostId: "owner-id", at: 10,
        actor: { kind: "human", principalId: "caller" },
        event: { type: "order.closed", status: "cancelled" },
      });
      expect(store.readOrderClose(file, "next")).toEqual(next);
      expect(store.readOrderClose(file, "unrelated")).toBeUndefined();
      expect(store.readOrderClose(join(home, "missing.jsonl"), "old")).toBeUndefined();
      expect(store.readEvents(file)).toEqual([...events, next]);
    } finally {
      store.close();
    }
  } finally {
    rmSync(home, { recursive: true });
  }
});
