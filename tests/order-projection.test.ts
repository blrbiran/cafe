import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ThreadEnvelope } from "@cafe/protocol";
import { Store } from "../packages/daemon/src/store.ts";

/**
 * Round 83 S3: the derived order-facts projection.
 *
 * Every assertion here is about *equivalence*: whatever the projection says must equal what the
 * journal says. The projection is written after a successful append, in the same synchronous call,
 * and is dropped whenever its signature no longer describes the file.
 */

const at = 1_735_689_600_000;
const threadId = "t1";
const host = "h1";
const from = { id: "cli:owner", address: "cli@h1", host };

let seq = 0;
function env(orderId: string, event: Record<string, unknown>, when = at + ++seq, extra: Partial<ThreadEnvelope> = {}): ThreadEnvelope {
  return { eventId: `${String(event.type)}-${orderId}-${seq}`, threadId, orderId, host, at: when, event, ...extra } as unknown as ThreadEnvelope;
}
const order = (orderId: string) => ({ orderId, threadId, kind: "order", from, body: `b-${orderId}`, createdAt: at, turn: 1, chain: [], depth: 0, history: [] });
const created = (orderId: string) => env(orderId, { type: "order.created", order: order(orderId) });
const replaced = (previousOrderId: string, orderId: string) =>
  env(orderId, { type: "order.replaced", previousOrderId, order: order(orderId), decision: { targets: [], mode: "unicast", reason: "explicit", router: "explicit", candidates: [] }, assignments: [] });
const delivered = (orderId: string, agentId = "worker", extra: Record<string, unknown> = {}) =>
  env(orderId, { type: "order.delivered", agentId, assignmentId: `a-${orderId}`, ...extra });
const replied = (orderId: string, text: string, final = true, when?: number) =>
  env(orderId, { type: "order.replied", agentId: "worker", text, final }, when);
const reported = (orderId: string, text: string) => env(orderId, { type: "order.reported", agentId: "worker", text });
const closed = (orderId: string, status = "done") => env(orderId, { type: "order.closed", status });

const jsonl = (events: ThreadEnvelope[]): string => events.map((e) => JSON.stringify(e)).join("\n") + "\n";

describe("order-facts projection", () => {
  const dirs: string[] = [];
  const make = () => {
    const dir = mkdtempSync(join(tmpdir(), "cafe-proj-"));
    dirs.push(dir);
    const store = new Store(join(dir, "store"), { journalIndex: false });
    const file = join(dir, `${threadId}.jsonl`);
    return { store, file };
  };
  afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });

  it("folds a created / delivered / replied / reported / closed turn", () => {
    const { store, file } = make();
    try {
      for (const e of [created("o1"), delivered("o1"), replied("o1", "answer", true, at + 40), reported("o1", "done"), closed("o1")]) {
        store.appendEvent(file, e);
      }
      const rows = store.debugOrderFacts("o1")!;
      expect(rows).toMatchObject({
        orderId: "o1", threadId, creationEventId: expect.stringContaining("order.created"),
        hasReport: true, closeStatus: "done", finalReplyAt: at + 40,
      });
      expect(store.debugOrderDelivery("o1", "worker", host)).toMatchObject({ deliveredAt: expect.any(Number) });
    } finally { store.close(); }
  });

  it("records a replacement on the earlier Order and creates the later one", () => {
    const { store, file } = make();
    try {
      store.appendEvent(file, created("o1"));
      store.appendEvent(file, replaced("o1", "o2"));
      expect(store.debugOrderFacts("o1")).toMatchObject({ replacedByOrderId: "o2" });
      expect(store.debugOrderFacts("o2")).toMatchObject({ creationEventId: expect.stringContaining("order.replaced") });
    } finally { store.close(); }
  });

  it("keeps the last final reply in append order, including timestamp zero", () => {
    const { store, file } = make();
    try {
      store.appendEvent(file, created("o1"));
      store.appendEvent(file, replied("o1", "zero", true, 0));
      store.appendEvent(file, replied("o1", "later", true, at + 9));
      expect(store.debugOrderFacts("o1")).toMatchObject({ finalReplyAt: at + 9 });
    } finally { store.close(); }
  });

  it("tracks the exact byte cursor of the journal it folded", () => {
    const { store, file } = make();
    try {
      store.appendEvent(file, created("o1"));
      store.appendEvent(file, closed("o1"));
      const marker = store.debugThreadJournal(threadId)!;
      expect(marker.file).toBe(file);
      expect(marker.appendedBytes).toBe(store.journalSize(file));
      expect(marker.signature).toMatch(/^\d+:\d+:\d+:/);
    } finally { store.close(); }
  });

  it("rebuilds the same rows from journal bytes alone", () => {
    const { store, file } = make();
    try {
      const events = [created("o1"), delivered("o1"), replied("o1", "answer", true, at + 40), reported("o1", "done"), closed("o1")];
      for (const e of events) store.appendEvent(file, e);
      const before = store.debugOrderFacts("o1");
      store.debugClearProjection(threadId);
      expect(store.debugOrderFacts("o1")).toBeUndefined();
      store.rebuildOrderProjection(file, threadId);
      expect(store.debugOrderFacts("o1")).toEqual(before);
      // Rebuilding twice is idempotent.
      store.rebuildOrderProjection(file, threadId);
      expect(store.debugOrderFacts("o1")).toEqual(before);
    } finally { store.close(); }
  });

  it("marks the thread stale when the file changes underneath the projection", () => {
    const { store, file } = make();
    try {
      store.appendEvent(file, created("o1"));
      expect(store.debugThreadJournal(threadId)!.stale).toBe(false);
      // External writer appends behind the Store's back.
      writeFileSync(file, jsonl([created("o1"), replied("o1", "outside")]), { flag: "w" });
      expect(store.debugThreadJournal(threadId)!.stale).toBe(true);
    } finally { store.close(); }
  });

  it("indexes assignments so a same-ID conflict is caught from the key", () => {
    const { store, file } = make();
    try {
      const assign = (assignmentId: string, bodyHash: string) => env("o1", {
        type: "order.assigned",
        assignment: { assignmentId, targetAgentId: "worker", targetHostId: host, bodyHash },
      });
      store.appendEvent(file, created("o1"));
      store.appendEvent(file, assign("a1", "0".repeat(64)));
      // Same id, same body: allowed (idempotent replay).
      expect(() => store.appendEvent(file, assign("a1", "0".repeat(64)))).not.toThrow();
      // Same id, different body: conflict, as before.
      expect(() => store.appendEvent(file, assign("a1", "f".repeat(64)))).toThrow(/assignment ID conflict/);
    } finally { store.close(); }
  });

  it("keeps conflict detection for an index built by a rebuild", () => {
    const { store, file } = make();
    try {
      store.appendEvent(file, created("o1"));
      store.appendEvent(file, env("o1", { type: "order.assigned", assignment: { assignmentId: "a1", targetAgentId: "worker", targetHostId: host, bodyHash: "0".repeat(64) } }));
      store.debugClearProjection(threadId);
      store.rebuildOrderProjection(file, threadId);
      expect(() => store.appendEvent(file, env("o1", { type: "order.assigned", assignment: { assignmentId: "a1", targetAgentId: "worker", targetHostId: host, bodyHash: "f".repeat(64) } })))
        .toThrow(/assignment ID conflict/);
    } finally { store.close(); }
  });

  it("survives a process restart without rebuilding", () => {
    const { store, file } = make();
    try {
      store.appendEvent(file, created("o1"));
      store.appendEvent(file, replied("o1", "answer", true, at + 50));
      store.appendEvent(file, closed("o1"));
    } finally { store.close(); }

    // Reopen the same home: the projection must still answer, and still be complete.
    const reopened = new Store(join(file, "..", "store"), { journalIndex: false });
    try {
      expect(reopened.threadJournalRow(threadId)).toMatchObject({ complete: true });
      expect(reopened.debugThreadJournal(threadId)!.stale).toBe(false);
      expect(reopened.orderFacts.finalReply(file, "o1")?.event).toMatchObject({ text: "answer" });
      expect(reopened.orderFacts.close(file, "o1")?.event).toMatchObject({ status: "done" });
    } finally { reopened.close(); }
  });

  it("deletes projection rows with the Thread and does not rebuild them for a missing file", () => {
    const { store, file } = make();
    try {
      store.appendEvent(file, created("o1"));
      store.debugDeleteProjectionRows(threadId);
      expect(store.debugOrderFacts("o1")).toBeUndefined();
      expect(store.debugThreadJournal(threadId)).toBeUndefined();
      rmSync(file, { force: true });
      store.rebuildOrderProjection(file, threadId);
      expect(store.debugOrderFacts("o1")).toBeUndefined();
    } finally { store.close(); }
  });
});