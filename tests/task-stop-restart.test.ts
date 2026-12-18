import { expect, it } from "vitest";
import { ORDER_START_FEATURE, type AgentRecord, type ThreadEnvelope, type ThreadMeta } from "@cafe/protocol";
import type { Peer } from "@cafe/protocol/peer";
import { TaskStopControl } from "../packages/daemon/src/task-stop.ts";
import type { TaskStopRecord } from "../packages/daemon/src/store.ts";

/**
 * #422: after a daemon restart, a managed member of a stopped task that has not re-announced its
 * grants may still be running. That stays "not reconnected" for as long as it is true — no timer.
 */
const HOST = "h1";
const record: TaskStopRecord = { threadId: "T", orderId: "O", requestedAt: 1_000, requestedBy: "x", operationId: "op" };
const dev: AgentRecord = {
  agentId: "A1", address: "dev#1@h1", host: HOST, name: "dev", role: "barista", status: "offline", registeredAt: 0, lastSeenAt: 0,
  aliases: [], legacyAliases: [], toolFeatures: [ORDER_START_FEATURE],
} as unknown as AgentRecord;
const delivered = { orderId: "O", event: { type: "order.delivered", agentId: "A1" } } as unknown as ThreadEnvelope;

function control() {
  return new TaskStopControl({
    host: () => HOST,
    stops: new Map([["T\u0000O", record]]),
    order: () => undefined,
    openOrders: () => [],
    openThreads: () => [],
    listByParent: () => [],
    thread: (id) => (id === "T" ? ({ threadId: "T", file: "T.jsonl", status: "done" } as unknown as ThreadMeta) : undefined),
    readEvents: () => [delivered],
    agent: (id) => (id === "A1" ? dev : undefined),
  });
}

it("keeps a managed member that has not re-announced as not reconnected, however long it takes", () => {
  const c = control();
  for (const now of [record.requestedAt + 1_000, record.requestedAt + 10 * 60_000 + 1, record.requestedAt + 7 * 24 * 3_600_000]) {
    const view = c.view(record, now);
    expect(view.state).not.toBe("stopped");
    expect(view.reasons).toContainEqual({ code: "not_reconnected", who: "dev#1@h1" });
  }
});

it("stops once the member re-announces without grants of the task", () => {
  const c = control();
  // A restart gives the session a new Agent ID; it is the same member by address.
  expect(c.announce("A2", "dev#1@h1", {} as Peer, [])).toEqual([]);
  const view = c.view(record, record.requestedAt + 1_000);
  expect(view).toMatchObject({ state: "stopped", reasons: [] });
});
