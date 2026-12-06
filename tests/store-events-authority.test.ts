import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ThreadEnvelope } from "@cafe/protocol";
import { Store } from "../packages/daemon/src/store.ts";

// Round 84 T1: SQLite takes over reading behind a per-thread `authority` switch while JSONL stays
// synchronously double-written. These tests pin the commit path: idempotence, conflict, the crash
// window between the file write and the SQL transaction, seq monotonicity, and thread deletion.

const at = 1_735_689_600_000;
const threadId = "t-sqlite";

const make = (eventId: string, event: Record<string, unknown>, orderId = "o1"): ThreadEnvelope =>
  ({ eventId, host: "h1", at: at + Number(eventId.replace(/\D/g, "") || 0), threadId, orderId, event } as unknown as ThreadEnvelope);

const created = (orderId = "o1"): ThreadEnvelope =>
  make(`created-${orderId}`, { type: "order.created", order: { orderId, threadId, from: { id: "cli:1", address: "cli@h1", host: "h1" }, body: "x", kind: "order", turn: 1, createdAt: at } }, orderId);

const replied = (text: string, orderId = "o1"): ThreadEnvelope =>
  make(`reply-${text}`, { type: "order.replied", agentId: "agent-1", text, final: false }, orderId);

const assigned = (assignmentId: string, orderId = "o1"): ThreadEnvelope =>
  make(`assigned-${assignmentId}`, { type: "order.assigned", assignment: { assignmentId, targetAgentId: "agent-1", targetHostId: "h1", bodyHash: "0".repeat(64) } }, orderId);

describe("Store events authority (Round 84 T1)", () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    while (cleanups.length) cleanups.pop()!();
  });

  function home(name: string): { dir: string; store: Store; file: string } {
    const dir = mkdtempSync(join(tmpdir(), `cafe-events-${name}-`));
    const store = new Store(join(dir, "home"), { authority: "sqlite" });
    cleanups.push(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
    return { dir, store, file: store.threadFile(threadId, at) };
  }

  it("keeps JSONL synchronously double-written on every append", () => {
    const { store, file } = home("double");
    store.appendEvent(file, created());
    store.appendEvent(file, replied("one"));
    const lines = readFileSync(file, "utf8").trim().split("\n");
    expect(lines).toHaveLength(2);
    expect(store.readEvents(file).map((e) => e.eventId)).toEqual(["created-o1", "reply-one"]);
  });

  it("assigns a monotonic per-thread seq and round-trips it", () => {
    const { store, file } = home("seq");
    store.appendEvent(file, created());
    store.appendEvent(file, replied("one"));
    store.appendEvent(file, replied("two"));
    expect(store.lastSeq(threadId)).toBe(3);
    expect(store.readEventsFromSeq(threadId, 1).map((e) => e.eventId)).toEqual(["reply-one", "reply-two"]);
  });

  it("treats the same event id with the same json as a no-op (idempotent replay)", () => {
    const { store, file } = home("idem");
    const env = created();
    store.appendEvent(file, env);
    const before = readFileSync(file, "utf8");
    store.appendEvent(file, env);
    expect(readFileSync(file, "utf8")).toBe(before);
    expect(store.readEvents(file)).toHaveLength(1);
    expect(store.lastSeq(threadId)).toBe(1);
  });

  it("rejects the same event id carrying different json", () => {
    const { store, file } = home("conflict");
    store.appendEvent(file, created());
    expect(() => store.appendEvent(file, { ...created(), host: "h2" })).toThrow(/event ID conflict/i);
  });

  it("keeps the journal as authority when the SQL commit fails", () => {
    const { store, file } = home("demote");
    store.appendEvent(file, created());
    // Force the next SQL commit to fail, as a full disk or a corrupt DB would.
    store.debugDropEventsTableForTest();
    const env = replied("survives");
    expect(() => store.appendEvent(file, env)).not.toThrow();
    expect(readFileSync(file, "utf8")).toContain("reply-survives");
    expect(store.authorityOf(threadId)).toBe("jsonl");
    // The read path still answers via the file after the demotion.
    expect(store.readEvents(file).map((e) => e.eventId)).toContain("reply-survives");
  });

  it("reconciles a file line that the SQLite transaction never saw (crash window)", () => {
    const { store, file } = home("reconcile");
    store.appendEvent(file, created());
    // A crash between the file append and the SQL commit: a line lands in the file, never in `events`.
    const orphan = replied("orphan");
    writeFileSync(file, readFileSync(file, "utf8") + JSON.stringify(orphan) + "\n");
    expect(store.readEventsFromSeq(threadId, 0).map((e) => e.eventId)).not.toContain("reply-orphan");
    expect(store.reconcileEventsTail(threadId)).toBe(1);
    expect(store.readEventsFromSeq(threadId, 0).map((e) => e.eventId)).toContain("reply-orphan");
    expect(store.reconcileEventsTail(threadId)).toBe(0);
  });

  it("drops events when a thread is deleted", () => {
    const { store, file } = home("delete");
    store.appendEvent(file, created());
    store.appendEvent(file, assigned("a1"));
    const meta = { threadId, orderId: "o1", kind: "order", from: { id: "cli:1", address: "cli@h1", host: "h1" }, targets: [], status: "done", summary: "s", createdAt: at, file, turns: 1, replies: [], declines: [] } as never;
    store.deleteThreads([meta]);
    expect(store.readEvents(file)).toEqual([]);
    expect(store.lastSeq(threadId)).toBe(0);
  });

  it("defaults to the jsonl authority, leaving the current path untouched", () => {
    const dir = mkdtempSync(join(tmpdir(), "cafe-events-default-"));
    const store = new Store(join(dir, "home"));
    cleanups.push(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
    const file = store.threadFile(threadId, at);
    store.appendEvent(file, created());
    expect(store.authorityOf(threadId)).toBe("jsonl");
    expect(store.readEvents(file)).toHaveLength(1);
  });
});