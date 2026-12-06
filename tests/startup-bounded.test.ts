import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ThreadEnvelope, ThreadMeta } from "@cafe/protocol";
import { Store } from "../packages/daemon/src/store.ts";

// Round 84 T3 (S6): startup must not rescan history. A thread whose events were all non-searchable
// (heartbeat/ack-only) used to be re-selected forever because the old query also asked whether any
// search_indexed row existed. Pin that a finished thread drops out of the work list, and that a
// sqlite thread's order reads scale with the order, not the thread.

const at = 1_735_689_600_000;
const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

function home(authority: "jsonl" | "sqlite" = "jsonl") {
  const dir = mkdtempSync(join(tmpdir(), "cafe-startup-"));
  const store = new Store(join(dir, "home"), { authority });
  cleanups.push(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  return store;
}

const env = (threadId: string, i: number, event: Record<string, unknown>, orderId = "o1"): ThreadEnvelope =>
  ({ eventId: `${threadId}-${i}`, host: "h1", at: at + i, threadId, orderId, event } as unknown as ThreadEnvelope);

function seedThread(store: Store, threadId: string, replies: number, heartbeats: number) {
  const file = store.threadFile(threadId, at);
  store.appendEvent(file, env(threadId, 0, { type: "order.created", order: { orderId: "o1", threadId, from: { id: "cli:1", address: "cli@h1", host: "h1" }, body: "q", kind: "order", turn: 1, createdAt: at } }));
  for (let i = 0; i < replies; i++) store.appendEvent(file, env(threadId, 1 + i, { type: "order.replied", agentId: "a", text: `answer ${i}`, final: false }));
  for (let i = 0; i < heartbeats; i++) store.appendEvent(file, env(threadId, 1 + replies + i, { type: "order.heartbeat", agentId: "a", assignmentId: "as1" }));
  const meta: ThreadMeta = { threadId, orderId: "o1", kind: "order", from: { id: "cli:1", address: "cli@h1", host: "h1" }, targets: ["a"], status: "done", summary: threadId, summaryTurn: 1, createdAt: at, file, turns: 1, replies: [], declines: [] };
  store.putThread(meta);
  return file;
}

describe("bounded startup (Round 84 T3)", () => {
  it("drops a finished thread from the search work list even with no searchable rows", () => {
    const store = home();
    seedThread(store, "heartbeat-only", 0, 5);
    expect(store.threadsNeedingIndex(10).map((m) => m.threadId)).toContain("heartbeat-only");
    store.markSearchBackfilled("heartbeat-only");
    expect(store.threadsNeedingIndex(10).map((m) => m.threadId)).not.toContain("heartbeat-only");
  });

  it("does not re-select a fully backfilled home", () => {
    const store = home();
    for (const id of ["a", "b", "c"]) {
      seedThread(store, id, 2, 0);
      store.markSearchBackfilled(id);
    }
    expect(store.threadsNeedingIndex(10)).toEqual([]);
  });

  it("reads only the open order's events from a long sqlite thread", () => {
    const store = home("sqlite");
    const file = seedThread(store, "long", 400, 0);
    // A later turn: a new Order follows many replies on the same thread.
    store.appendEvent(file, env("long", 1000, { type: "order.created", order: { orderId: "o2", threadId: "long", from: { id: "cli:1", address: "cli@h1", host: "h1" }, body: "q2", kind: "order", turn: 2, createdAt: at } }, "o2"));
    store.appendEvent(file, env("long", 1001, { type: "order.assigned", assignment: { assignmentId: "as2", targetAgentId: "a", targetHostId: "h1", bodyHash: "0".repeat(64) } }, "o2"));
    // The open Order o2 has 2 events; reading it must not depend on the 400 earlier replies.
    const open = store.readOrderEvents(file, "o2");
    expect(open.length).toBeLessThan(10);
    expect(open.every((e) => e.orderId === "o2" || (e.event.type === "order.replaced" && e.event.previousOrderId === "o2"))).toBe(true);
  });
});