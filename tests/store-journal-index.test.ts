import { appendFileSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ThreadEnvelope } from "@cafe/protocol";
import { Store } from "../packages/daemon/src/store.ts";

const at = 1_735_689_600_000;
const threadId = "t1";

function envelope(eventId: string, event: Record<string, unknown>, orderId = "o1"): ThreadEnvelope {
  return { eventId, host: "h1", at: at + Number(eventId.replace(/\D/g, "") || 0), threadId, orderId, event } as unknown as ThreadEnvelope;
}

const created = (orderId = "o1"): ThreadEnvelope =>
  envelope(`created-${orderId}`, { type: "order.created", order: { orderId, threadId, from: { id: "cli:1", address: "cli@h1", host: "h1" }, body: "x" } }, orderId);

const assigned = (assignmentId: string, bodyHash = "0".repeat(64), orderId = "o1"): ThreadEnvelope =>
  envelope(`assigned-${assignmentId}-${bodyHash.slice(0, 4)}`, {
    type: "order.assigned",
    assignment: { assignmentId, targetAgentId: "agent-1", targetHostId: "h1", bodyHash },
  }, orderId);

const replied = (text: string, orderId = "o1"): ThreadEnvelope =>
  envelope(`reply-${text}`, { type: "order.replied", agentId: "agent-1", text, final: false }, orderId);

const replaced = (previousOrderId: string, orderId: string, assignmentId: string): ThreadEnvelope =>
  envelope(`replaced-${orderId}`, {
    type: "order.replaced",
    previousOrderId,
    order: { orderId, threadId, from: { id: "cli:1", address: "cli@h1", host: "h1" }, body: "y" },
    decision: { kind: "unicast", targets: [] },
    assignments: [{ assignmentId, targetAgentId: "agent-2", targetHostId: "h1", bodyHash: "1".repeat(64) }],
  }, orderId);

const jsonl = (events: ThreadEnvelope[]): string => events.map((env) => JSON.stringify(env)).join("\n") + "\n";

describe("Store journal index integration", () => {
  let dir: string;
  let file: string;
  let indexed: Store;
  let scanned: Store;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "cafe-store-index-"));
    file = join(dir, "t1.jsonl");
    indexed = new Store(join(dir, "indexed"));
    scanned = new Store(join(dir, "scanned"), { journalIndex: false });
  });
  afterEach(() => {
    indexed.close();
    scanned.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("getOrderAssignment matches the scan fallback for hits and misses", () => {
    writeFileSync(file, jsonl([created(), assigned("a1"), replied("one"), replied("two")]));
    expect(indexed.getOrderAssignment(file, "o1", "a1")).toEqual(scanned.getOrderAssignment(file, "o1", "a1"));
    expect(indexed.getOrderAssignment(file, "o1", "missing")).toBeUndefined();
    expect(scanned.getOrderAssignment(file, "o1", "missing")).toBeUndefined();
  });

  it("readOrderEvents matches the scan fallback across follow-ups and replacements", () => {
    writeFileSync(file, jsonl([
      created("o1"), assigned("a1"), replied("one"),
      created("o2"), resolved("o2", "answer"),
      replaced("o2", "o3", "a3"), replied("three", "o3"),
    ]));
    for (const orderId of ["o1", "o2", "o3", "missing"]) {
      expect(indexed.readOrderEvents(file, orderId).map((e) => e.eventId))
        .toEqual(scanned.readOrderEvents(file, orderId).map((e) => e.eventId));
    }
  });

  it("keeps assignment conflict detection when the index is warm", () => {
    indexed.appendEvent(file, created());
    indexed.appendEvent(file, assigned("a1"));
    expect(() => indexed.appendEvent(file, assigned("a1", "f".repeat(64)))).toThrow(/assignment ID conflict/);
  });

  it("sees an external append through signature invalidation", () => {
    indexed.appendEvent(file, created());
    expect(indexed.readOrderEvents(file, "o1").map((e) => e.eventId)).toEqual(["created-o1"]);
    appendFileSync(file, JSON.stringify(replied("late")) + "\n");
    expect(indexed.readOrderEvents(file, "o1").map((e) => e.eventId)).toEqual(["created-o1", "reply-late"]);
  });

  it("reuses the index across lookups", () => {
    indexed.appendEvent(file, created());
    indexed.appendEvent(file, assigned("a1"));
    indexed.getOrderAssignment(file, "o1", "a1");
    indexed.getOrderAssignment(file, "o1", "a1");
    const stats = indexed.journalIndexStats()!;
    expect(stats.hits).toBeGreaterThanOrEqual(1);
    expect(stats.rebuilds).toBe(1);
  });

  it("matches the scan on a 200-event Thread with an assignment near the start", () => {
    const events = [created(), assigned("a1")];
    for (let i = 0; i < 198; i++) events.push(replied(`answer-${i}`));
    writeFileSync(file, jsonl(events));
    expect(indexed.getOrderAssignment(file, "o1", "a1")).toEqual(scanned.getOrderAssignment(file, "o1", "a1"));
    expect(indexed.getOrderAssignment(file, "o1", "missing")).toBeUndefined();
    expect(indexed.readOrderEvents(file, "o1").map((e) => e.eventId))
      .toEqual(scanned.readOrderEvents(file, "o1").map((e) => e.eventId));
  });

  it("throws on an ambiguous assignment through the index", () => {
    writeFileSync(file, jsonl([created(), assigned("a1", "0".repeat(64)), assigned("a1", "f".repeat(64))]));
    expect(() => indexed.getOrderAssignment(file, "o1", "a1")).toThrow(/ambiguous/);
    expect(() => scanned.getOrderAssignment(file, "o1", "a1")).toThrow(/ambiguous/);
  });

  it("appends to a valid no-LF tail without duplicating or dropping the prior line", () => {
    writeFileSync(file, JSON.stringify(created()));
    indexed.appendEvent(file, assigned("a1"));
    expect(indexed.readEvents(file).map((e) => e.eventId)).toEqual(["created-o1", "assigned-a1-0000"]);
    expect(indexed.readOrderEvents(file, "o1").map((e) => e.eventId))
      .toEqual(scanned.readOrderEvents(file, "o1").map((e) => e.eventId));
  });

  it("returns events from the newest creation when the journal has a duplicate", () => {
    const second = envelope("created-o1-second", { type: "order.created", order: { orderId: "o1", threadId, from: { id: "cli:1", address: "cli@h1", host: "h1" }, body: "z" } });
    writeFileSync(file, jsonl([created(), replied("one"), second, replied("two")]));
    expect(indexed.readOrderEvents(file, "o1").map((e) => e.eventId)).toEqual(["created-o1-second", "reply-two"]);
    expect(scanned.readOrderEvents(file, "o1").map((e) => e.eventId)).toEqual(["created-o1-second", "reply-two"]);
  });

  it("proves warm lookups read only the indexed lines", () => {
    const events = [created(), assigned("a1")];
    for (let i = 0; i < 500; i++) events.push(replied(`answer-${i}`));
    writeFileSync(file, jsonl(events));
    indexed.getOrderAssignment(file, "o1", "a1");
    indexed.getOrderAssignment(file, "o1", "a1");
    const stats = indexed.journalIndexStats()!;
    expect(stats.readLines).toBeLessThanOrEqual(2);
    expect(stats.readBytes).toBeLessThan(Buffer.byteLength(jsonl(events)));
  });

  it("reads one original line for a warm event-ID hit and no lines for a miss", () => {
    const first = { ...replied("答案 🧪"), eventId: "first" };
    writeFileSync(file, jsonl([first, ...Array.from({ length: 10_000 }, (_, i) => replied(`later-${i}`))]));
    expect(indexed.findEventById(file, first.eventId)).toEqual(first);
    const before = indexed.journalIndexStats()!;
    expect(indexed.findEventById(file, first.eventId)).toEqual(scanned.findLastEvent(file, (e) => e.eventId === first.eventId));
    expect(indexed.findEventById(file, "absent")).toBeUndefined();
    const after = indexed.journalIndexStats()!;
    expect(after.readLines - before.readLines).toBe(1);
    expect(after.readIoBytes - before.readIoBytes).toBeLessThanOrEqual(64 * 1024);
    expect(after.rebuilds).toBe(before.rebuilds);
  });

  it("does not treat a stale index miss as proof after an external append", () => {
    const first = replied("first");
    const next = replied("next");
    writeFileSync(file, jsonl([first]));
    expect(indexed.findEventById(file, first.eventId)).toEqual(first);
    const cache = indexed["journalIndex"]!;
    const get = cache.get.bind(cache);
    const probe = vi.spyOn(cache, "get").mockImplementationOnce((path) => {
      const cached = get(path);
      appendFileSync(file, jsonl([next]));
      return cached;
    });
    try {
      expect(indexed.findEventById(file, next.eventId)).toEqual(next);
    } finally { probe.mockRestore(); }
  });

  it("preserves newest duplicate, malformed-scalar fallback and no-LF tail behavior", () => {
    const first = { ...replied("first"), eventId: "same", at: at + 10 };
    const last = { ...replied("latest"), eventId: "same", at };
    writeFileSync(file, jsonl([first]) + "{torn\n" + JSON.stringify(last));
    expect(indexed.findEventById(file, "same")).toEqual(last);
    expect(indexed.journalIndexStats()!.readLines).toBe(0);
    appendFileSync(file, "\nnull\n");
    expect(() => indexed.findEventById(file, "same")).toThrow(TypeError);
  });

  it("sees an event appended to the cached file and rejects stale offsets on replace and truncate", () => {
    const first = replied("first");
    writeFileSync(file, JSON.stringify(first));
    expect(indexed.findEventById(file, first.eventId)).toEqual(first);
    const next = replied("next");
    indexed.appendEvent(file, next);
    expect(indexed.findEventById(file, next.eventId)).toEqual(next);
    expect(indexed.journalIndexStats()!.rebuilds).toBe(1);
    const last = replied("last");
    appendFileSync(file, jsonl([last]));
    expect(indexed.findEventById(file, last.eventId)).toEqual(last);
    const replacement = `${file}.new`;
    writeFileSync(replacement, jsonl([last]));
    renameSync(replacement, file);
    expect(indexed.findEventById(file, first.eventId)).toBeUndefined();
    expect(indexed.findEventById(file, last.eventId)).toEqual(last);
    writeFileSync(file, "");
    expect(indexed.findEventById(file, last.eventId)).toBeUndefined();
  });

  it("drops a warm index when append crosses its byte or line cap", () => {
    const first = replied("first");
    for (const journalIndex of [{ maxFileBytes: Buffer.byteLength(jsonl([first])) }, { maxLinesPerFile: 1 }]) {
      writeFileSync(file, jsonl([first]));
      const capped = new Store(join(dir, "capped"), { journalIndex });
      try {
        expect(capped.findEventById(file, first.eventId)).toEqual(first);
        const next = replied("next");
        capped.appendEvent(file, next);
        expect(capped.journalIndexStats()!.files).toBe(0);
        expect(capped.findEventById(file, next.eventId)).toEqual(next);
        expect(capped.journalIndexStats()!.files).toBe(0);
      } finally { capped.close(); }
    }
  });

  it("tolerates a malformed line and a valid final line without LF", () => {
    writeFileSync(file, "{not json}\n" + JSON.stringify(created()));
    expect(indexed.readOrderEvents(file, "o1").map((e) => e.eventId)).toEqual(["created-o1"]);
  });
});

function resolved(orderId: string, text: string): ThreadEnvelope {
  return envelope(`resolved-${orderId}`, { type: "order.closed", status: "done", finalReply: text }, orderId);
}
