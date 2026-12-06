import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ThreadEnvelope, ThreadMeta } from "@cafe/protocol";
import { Store } from "../packages/daemon/src/store.ts";
import { migrateAllThreads, migrateThread, parseJournalStrict } from "../packages/daemon/src/events-migration.ts";

// Round 84 T5: a strict, resumable import. The point of strictness: once a thread is on the sqlite
// authority its "no such event" is authoritative, so a hole in the journal must keep it on jsonl,
// not silently truncate it.

const at = 1_735_689_600_000;
const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

const env = (id: string, event: Record<string, unknown>, threadId = "t1", orderId = "o1"): ThreadEnvelope =>
  ({ eventId: id, host: "h1", at, threadId, orderId, event } as unknown as ThreadEnvelope);
const created = (orderId = "o1"): ThreadEnvelope =>
  env(`created-${orderId}`, { type: "order.created", order: { orderId, threadId: "t1", from: { id: "cli:1", address: "cli@h1", host: "h1" }, body: "q", kind: "order", turn: 1, createdAt: at } }, "t1", orderId);
const replied = (n: number): ThreadEnvelope => env(`reply-${n}`, { type: "order.replied", agentId: "a", text: `t${n}`, final: false });
const jsonl = (events: ThreadEnvelope[]): string => events.map((e) => JSON.stringify(e)).join("\n") + "\n";
const meta = (threadId: string, file: string, orderId = "o1"): ThreadMeta =>
  ({ threadId, orderId, kind: "order", from: { id: "cli:1", address: "cli@h1", host: "h1" }, targets: [], status: "done", summary: "s", summaryTurn: 1, createdAt: at, file, turns: 1, replies: [], declines: [] });

const setup = () => {
  const dir = mkdtempSync(join(tmpdir(), "cafe-migrate-"));
  const store = new Store(join(dir, "home"), { authority: "sqlite" });
  cleanups.push(() => { try { store.close(); } catch { /* already closed by the test */ } rmSync(dir, { recursive: true, force: true }); });
  const file = store.threadFile("t1", at);
  return { dir, store, file };
};

describe("events migration (Round 84 T5)", () => {
  it("parses a clean journal strictly", () => {
    const r = parseJournalStrict(join(mkdtempSync(join(tmpdir(), "cafe-migrate-parse-")), "missing.jsonl"));
    expect("failure" in r && r.failure.reason).toBe("no-file");
  });

  it("migrates a clean thread and switches its reads to sqlite", () => {
    const { store, file } = setup();
    writeFileSync(file, jsonl([created(), replied(1), replied(2)]));
    expect(store.authorityOf("t1")).toBe("jsonl");
    expect(migrateThread(store, meta("t1", file))).toBeUndefined();
    expect(store.authorityOf("t1")).toBe("sqlite");
    expect(store.readEvents(file).map((e) => e.eventId)).toEqual(["created-o1", "reply-1", "reply-2"]);
  });

  it("keeps a thread with a malformed middle line on jsonl and reports the byte", () => {
    const { store, file } = setup();
    const body = [JSON.stringify(created()), "{ not json", JSON.stringify(replied(1))].join("\n") + "\n";
    writeFileSync(file, body);
    const failure = migrateThread(store, meta("t1", file));
    expect(failure?.reason).toBe("malformed");
    expect(failure?.line).toBe(2);
    expect(store.authorityOf("t1")).toBe("jsonl");
  });

  it("distinguishes a torn tail from a malformed middle line", () => {
    const { store, file } = setup();
    writeFileSync(file, JSON.stringify(created()) + "\n" + "{\"eventId\":\"half");
    const failure = migrateThread(store, meta("t1", file));
    expect(failure?.reason).toBe("torn-tail");
    expect(store.authorityOf("t1")).toBe("jsonl");
  });

  it("blocks a duplicate event id that carries different json", () => {
    const { store, file } = setup();
    const a = created();
    const b = { ...replied(1), eventId: "created-o1" };
    writeFileSync(file, jsonl([a, b]));
    const failure = migrateThread(store, meta("t1", file));
    expect(failure?.reason).toBe("duplicate-id");
    expect(store.authorityOf("t1")).toBe("jsonl");
  });

  it("is a no-op on a second run (already sqlite)", () => {
    const { store, file } = setup();
    writeFileSync(file, jsonl([created()]));
    store.putThread(meta("t1", file));
    migrateThread(store, meta("t1", file));
    expect(migrateAllThreads(store)).toMatchObject({ migrated: 0, skipped: 1 });
  });

  it("migrates what it can and reports what it cannot, in one pass", () => {
    const { store, file } = setup();
    writeFileSync(file, jsonl([created()]));
    const badFile = store.threadFile("t2", at);
    writeFileSync(badFile, "{ broken\n");
    store.putThread(meta("t1", file));
    store.putThread(meta("t2", badFile));
    const result = migrateAllThreads(store);
    expect(result.migrated).toBe(1);
    expect(result.failed.map((f) => f.threadId)).toEqual(["t2"]);
    expect(store.authorityOf("t1")).toBe("sqlite");
    expect(store.authorityOf("t2")).toBe("jsonl");
  });

  it("resumes idempotently after a restart", () => {
    const { store, file, dir } = setup();
    writeFileSync(file, jsonl([created(), replied(1)]));
    store.putThread(meta("t1", file));
    migrateAllThreads(store);
    store.close();
    const reopened = new Store(join(dir, "home"), { authority: "sqlite" });
    cleanups.push(() => reopened.close());
    const again = migrateAllThreads(reopened);
    expect(again.migrated).toBe(0);
    expect(reopened.readEvents(file).map((e) => e.eventId)).toEqual(["created-o1", "reply-1"]);
  });
});

