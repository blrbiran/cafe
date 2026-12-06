import { appendFileSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ThreadEnvelope } from "@cafe/protocol";
import { JournalIndex } from "../packages/daemon/src/journal-index.ts";

const at = 1_735_689_600_000;
const threadId = "t1";

function envelope(eventId: string, event: Record<string, unknown>, orderId = "o1"): ThreadEnvelope {
  return { eventId, host: "h1", at: at + Number(eventId.replace(/\D/g, "") || 0), threadId, orderId, event } as unknown as ThreadEnvelope;
}

function created(orderId = "o1"): ThreadEnvelope {
  return envelope(`created-${orderId}`, { type: "order.created", order: { orderId, threadId, from: { id: "cli:1", address: "cli@h1", host: "h1" }, body: "x" } }, orderId);
}

function assigned(assignmentId: string, orderId = "o1"): ThreadEnvelope {
  return envelope(`assigned-${assignmentId}`, {
    type: "order.assigned",
    assignment: { assignmentId, targetAgentId: "agent-1", targetHostId: "h1", bodyHash: "0".repeat(64) },
  }, orderId);
}

function replied(text: string, orderId = "o1"): ThreadEnvelope {
  return envelope(`reply-${text}`, { type: "order.replied", agentId: "agent-1", text, final: false }, orderId);
}

function replaced(previousOrderId: string, orderId: string, assignmentId: string): ThreadEnvelope {
  return envelope(`replaced-${orderId}`, {
    type: "order.replaced",
    previousOrderId,
    order: { orderId, threadId, from: { id: "cli:1", address: "cli@h1", host: "h1" }, body: "y" },
    decision: { kind: "unicast", targets: [] },
    assignments: [{ assignmentId, targetAgentId: "agent-2", targetHostId: "h1", bodyHash: "1".repeat(64) }],
  }, orderId);
}

const line = (env: ThreadEnvelope): string => `${JSON.stringify(env)}\n`;

function writeJournal(file: string, events: ThreadEnvelope[]): number[] {
  const offsets: number[] = [];
  let text = "";
  for (const env of events) {
    offsets.push(Buffer.byteLength(text));
    text += line(env);
  }
  writeFileSync(file, text);
  return offsets;
}

describe("JournalIndex", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "cafe-journal-index-")); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it("indexes order, assignment and replacement offsets", () => {
    const file = join(dir, "t1.jsonl");
    const events = [created(), assigned("a1"), replied("one"), replaced("o1", "o2", "a2")];
    const offsets = writeJournal(file, events);
    const index = new JournalIndex();
    const entry = index.get(file)!;
    expect(entry).toBeDefined();
    expect(entry.byOrder.get("o1")).toEqual([offsets[0], offsets[1], offsets[2]]);
    expect(entry.byOrder.get("o2")).toEqual([offsets[3]]);
    expect(entry.byAssignment.get("a1")).toEqual([offsets[1]]);
    expect(entry.byAssignment.get("a2")).toEqual([offsets[3]]);
    expect(entry.replacementOf.get("o1")).toEqual([offsets[3]]);
  });

  it("rebuilds when the stat signature changes after an external append", () => {
    const file = join(dir, "t1.jsonl");
    writeJournal(file, [created(), assigned("a1")]);
    const index = new JournalIndex();
    expect(index.get(file)!.byOrder.get("o1")).toHaveLength(2);
    appendFileSync(file, line(replied("two")));
    expect(index.get(file)!.byOrder.get("o1")).toHaveLength(3);
    expect(index.stats().rebuilds).toBe(2);
  });

  it("rebuilds when the inode changes", () => {
    const file = join(dir, "t1.jsonl");
    writeJournal(file, [created()]);
    const index = new JournalIndex();
    index.get(file);
    const replacement = join(dir, "replacement.jsonl");
    writeJournal(replacement, [created("o9")]);
    renameSync(replacement, file);
    expect(index.get(file)!.byOrder.get("o1")).toBeUndefined();
    expect(index.get(file)!.byOrder.get("o9")).toBeDefined();
  });

  it("keeps a valid final line without a trailing LF", () => {
    const file = join(dir, "t1.jsonl");
    writeFileSync(file, JSON.stringify(created()));
    const entry = new JournalIndex().get(file)!;
    expect(entry.offsets).toEqual([0]);
    expect(entry.byOrder.get("o1")).toEqual([0]);
  });

  it("skips malformed lines but keeps following lines", () => {
    const file = join(dir, "t1.jsonl");
    writeFileSync(file, "{not json}\n" + line(created()));
    const entry = new JournalIndex().get(file)!;
    expect(entry.offsets).toHaveLength(2);
    expect(entry.byOrder.get("o1")).toEqual([11]);
  });

  it("evicts beyond the entry and byte budgets", () => {
    const a = join(dir, "a.jsonl");
    const b = join(dir, "b.jsonl");
    writeJournal(a, [created()]);
    writeJournal(b, [created("o2")]);
    const index = new JournalIndex({ maxEntries: 1, maxTotalBytes: 1_000_000 });
    index.get(a);
    index.get(b);
    expect(index.stats().files).toBe(1);
    expect(index.stats().evictions).toBeGreaterThanOrEqual(1);
  });

  it("skips a syntactically valid scalar line without throwing", () => {
    const file = join(dir, "t1.jsonl");
    writeFileSync(file, "123\nnull\n[]\n" + line(created()));
    const entry = new JournalIndex().get(file)!;
    expect(entry.byOrder.get("o1")).toEqual([Buffer.byteLength("123\nnull\n[]\n")]);
  });

  it("evicts when the total byte budget cannot hold the file", () => {
    const file = join(dir, "t1.jsonl");
    writeJournal(file, [created()]);
    const index = new JournalIndex({ maxTotalBytes: 1, maxEntries: 100 });
    index.get(file);
    expect(index.stats().files).toBe(0);
    expect(index.stats().evictions).toBeGreaterThanOrEqual(1);
  });

  it("drops an append extension when the pre-append facts do not match", () => {
    const file = join(dir, "t1.jsonl");
    writeJournal(file, [created()]);
    const index = new JournalIndex();
    const entry = index.get(file)!;
    const preSignature = entry.signature;
    const preSize = entry.bytes;
    const next = assigned("a1");
    appendFileSync(file, line(next));
    const expectedSize = preSize + Buffer.byteLength(line(next));
    index.noteAppend(file, preSize, next, preSignature, preSize + 1, expectedSize);
    expect(index.get(file)!.byAssignment.get("a1")).toEqual([preSize]);
    expect(index.stats().rebuilds).toBe(2);
  });

  it("extends after an append only when the pre-append facts match", () => {
    const file = join(dir, "t1.jsonl");
    writeJournal(file, [created()]);
    const index = new JournalIndex();
    const entry = index.get(file)!;
    const preSignature = entry.signature;
    const preSize = entry.bytes;
    const next = assigned("a1");
    appendFileSync(file, line(next));
    const expectedSize = preSize + Buffer.byteLength(line(next));
    index.noteAppend(file, preSize, next, preSignature, preSize, expectedSize);
    expect(index.get(file)!.byAssignment.get("a1")).toEqual([preSize]);

    // A concurrent writer would make the observed size differ from the expected one.
    const stale = entry.signature;
    appendFileSync(file, line(replied("three")));
    index.noteAppend(file, expectedSize, replied("three"), stale, expectedSize, expectedSize + 1);
    expect(index.get(file)!.signature).not.toBe(stale);
  });
});
