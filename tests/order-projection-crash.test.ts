import { mkdtempSync, renameSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ThreadEnvelope } from "@cafe/protocol";
import { Store } from "../packages/daemon/src/store.ts";

/**
 * Round 83 S3/S4: the projection must fail closed.
 *
 * Every case here makes the projection wrong or stale and asserts that a reader still gets the
 * journal's answer — never a stale one, never "no such fact" when the journal has it.
 */

const at = 1_735_689_600_000;
const threadId = "t1";
const host = "h1";
const from = { id: "cli:owner", address: "cli@h1", host };
let seq = 0;
function env(orderId: string, event: Record<string, unknown>, when = at + ++seq): ThreadEnvelope {
  return { eventId: `${String(event.type)}-${orderId}-${seq}`, threadId, orderId, host, at: when, event } as unknown as ThreadEnvelope;
}
const order = (orderId: string) => ({ orderId, threadId, kind: "order", from, body: `b-${orderId}`, createdAt: at, turn: 1, chain: [], depth: 0, history: [] });
const created = (orderId: string) => env(orderId, { type: "order.created", order: order(orderId) });
const replied = (orderId: string, text: string, final = true, when?: number) =>
  env(orderId, { type: "order.replied", agentId: "worker", text, final }, when);
const closed = (orderId: string) => env(orderId, { type: "order.closed", status: "done" });
const jsonl = (events: ThreadEnvelope[]): string => events.map((e) => JSON.stringify(e)).join("\n") + "\n";

describe("order-facts projection fail-closed", () => {
  const dirs: string[] = [];
  const make = () => {
    const dir = mkdtempSync(join(tmpdir(), "cafe-proj-crash-"));
    dirs.push(dir);
    return { store: new Store(join(dir, "store"), { journalIndex: false }), file: join(dir, `${threadId}.jsonl`), dir };
  };
  afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });

  it("is stale when the journal grows behind the Store's back", () => {
    const { store, file } = make();
    try {
      store.appendEvent(file, created("o1"));
      expect(store.debugThreadJournal(threadId)!.stale).toBe(false);
      // A second writer, or a crash before the fold: append without going through appendEvent.
      writeFileSync(file, jsonl([created("o1"), closed("o1")]));
      expect(store.debugThreadJournal(threadId)!.stale).toBe(true);
      // Reading through the scan implementation still sees the close.
      const facts = store.orderFacts.close(file, "o1");
      expect(facts?.event).toMatchObject({ status: "done" });
    } finally { store.close(); }
  });

  it("is stale when the file is replaced in place at the same size", () => {
    const { store, file, dir } = make();
    try {
      store.appendEvent(file, created("o1"));
      const replacement = join(dir, "replacement.jsonl");
      // Same byte length, different inode and content.
      writeFileSync(replacement, jsonl([created("o2")]));
      expect(store.debugThreadJournal(threadId)!.stale).toBe(false);
      renameSync(replacement, file);
      expect(store.debugThreadJournal(threadId)!.stale).toBe(true);
    } finally { store.close(); }
  });

  it("is stale when the file is truncated and rewritten to the same size", () => {
    const { store, file } = make();
    try {
      store.appendEvent(file, created("o1"));
      const original = jsonl([created("o1")]);
      truncateSync(file, 0);
      writeFileSync(file, original);
      expect(store.debugThreadJournal(threadId)!.stale).toBe(true);
    } finally { store.close(); }
  });

  it("survives a fold that throws: the append still succeeds and the rows are dropped", () => {
    const { store, file } = make();
    try {
      // Force the fold to fail by removing the projection table underneath it.
      store.appendEvent(file, created("o1"));
      store.debugDropProjectionTablesForTest();
      // The append must still succeed (the journal is the authority).
      expect(() => store.appendEvent(file, replied("o1", "answer"))).not.toThrow();
      // And the stale projection must not answer for this thread.
      expect(store.debugThreadJournal(threadId)).toBeUndefined();
      store.debugRestoreProjectionTablesForTest();
      store.rebuildOrderProjection(file, threadId);
      expect(store.debugOrderFacts("o1")).toMatchObject({ orderId: "o1" });
    } finally { store.close(); }
  });

  it("proves absence only when the projection covers every byte", () => {
    const { store, file } = make();
    try {
      const assign = (assignmentId: string, bodyHash: string) => env("o1", {
        type: "order.assigned", assignment: { assignmentId, targetAgentId: "worker", targetHostId: host, bodyHash },
      });
      // A file the Store never wrote: the projection cannot prove an assignment is absent.
      writeFileSync(file, jsonl([created("o1"), assign("legacy", "0".repeat(64))]));
      expect(store.threadJournalRow(threadId)).toBeUndefined();
      expect(() => store.appendEvent(file, assign("legacy", "f".repeat(64)))).toThrow(/assignment ID conflict/);

      // A file this Store created from byte zero is complete, so absence is evidence.
      const { store: fresh, file: freshFile } = make();
      try {
        fresh.appendEvent(freshFile, created("o1"));
        expect(fresh.threadJournalRow(threadId)!.complete).toBe(true);
        expect(() => fresh.appendEvent(freshFile, assign("new", "0".repeat(64)))).not.toThrow();
      } finally { fresh.close(); }
    } finally { store.close(); }
  });

  it("rebuild after a missing file removes rows instead of resurrecting them", () => {
    const { store, file } = make();
    try {
      store.appendEvent(file, created("o1"));
      rmSync(file, { force: true });
      store.rebuildOrderProjection(file, threadId);
      expect(store.debugOrderFacts("o1")).toBeUndefined();
      expect(store.debugThreadJournal(threadId)).toBeUndefined();
    } finally { store.close(); }
  });
});