import * as fs from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { appendFileSync, chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ThreadEnvelope } from "@cafe/protocol";
import { Store } from "../packages/daemon/src/store.ts";
import { tempDir, useCleanup } from "./helpers.ts";
import { openStore } from "./harness/store.ts";

/**
 * Round 95 (#319 v11 §3): SQLite is the only authority and the JSONL files are a one-way, asynchronous
 * mirror. These are the mirror's gates: no synchronous file I/O on the append path, every committed
 * row reaches its file exactly once and in seq order (also after a crash with the cursor behind and
 * a torn tail), a failed write heals, deletion and recreation under one Thread id, and the one-time
 * import of a home written by an older version.
 */
const cleanup = useCleanup();
afterEach(() => vi.restoreAllMocks());

const at = 1_735_689_600_000;
const from = { id: "cli:1", address: "cli@h1", host: "h1" };
const created = (threadId = "t1", orderId = `${threadId}-o`): ThreadEnvelope => ({
  eventId: `${orderId}-created`, threadId, orderId, host: "h1", at,
  event: { type: "order.created", order: { orderId, threadId, kind: "order", from, body: "q", createdAt: at, turn: 1, chain: [], depth: 0, history: [] } },
} as ThreadEnvelope);
const replied = (i: number, threadId = "t1", orderId = `${threadId}-o`): ThreadEnvelope => ({
  eventId: `${orderId}-r${i}`, threadId, orderId, host: "h1", at: at + i,
  event: { type: "order.replied", agentId: "a", text: `answer ${i}`, final: false },
} as ThreadEnvelope);
const meta = (threadId: string, file: string) => ({ threadId, orderId: `${threadId}-o`, file, status: "done", channel: "default", createdAt: at, lastActivityAt: at, from, replies: [], declines: [], turns: 1, kind: "order", targets: [], summary: "q", summaryTurn: 1 }) as never;

const ids = (file: string) => readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => (JSON.parse(l) as ThreadEnvelope).eventId);
const open = (home = tempDir(cleanup, "cafe-mirror-")) => {
  const store = openStore(home);
  cleanup.push(() => store.close());
  return { store, home };
};
/** A crash: the connection goes away with no close(), no drain, no cursor write. */
const crash = (store: Store) => {
  store.mirror.stop();
  (store as unknown as { db: DatabaseSync }).db.close();
  (store as unknown as { closed: boolean }).closed = true;
};

describe("JSONL one-way mirror (Round 95)", () => {
  it("does no synchronous file I/O on the append path and reaches the file after a drain", async () => {
    const { store } = open();
    const file = store.threadFile("t1", at);
    // Builtin named imports follow the CommonJS object after `syncBuiltinESMExports`.
    const fs = createRequire(import.meta.url)("node:fs") as Record<string, (...args: unknown[]) => unknown>;
    const sync = ["openSync", "writeSync", "fstatSync", "statSync", "appendFileSync", "closeSync", "mkdirSync", "existsSync"];
    const spies = sync.map((name) => vi.spyOn(fs, name));
    syncBuiltinESMExports();
    try {
      store.appendEvent(file, created());
      for (let i = 1; i <= 20; i++) store.appendEvent(file, replied(i));
    } finally {
      vi.restoreAllMocks();
      syncBuiltinESMExports();
    }
    const calls = spies.flatMap((s) => s.mock.calls);
    expect(calls.filter((args) => String(args[0]).includes("sessions"))).toEqual([]);
    expect(existsSync(file)).toBe(false); // nothing is written synchronously
    await store.drainJournal();
    expect(ids(file)).toEqual(["t1-o-created", ...Array.from({ length: 20 }, (_, i) => `t1-o-r${i + 1}`)]);
    expect(store.eventsMetrics().exportLagSeq).toBe(0);
  });

  it("writes interleaved Threads each in seq order, one file per Thread", async () => {
    const { store } = open();
    const files = ["a", "b", "c"].map((t) => store.threadFile(t, at));
    ["a", "b", "c"].forEach((t, k) => store.appendEvent(files[k]!, created(t)));
    for (let i = 1; i <= 30; i++) for (const [k, t] of ["a", "b", "c"].entries()) store.appendEvent(files[k]!, replied(i, t));
    await store.drainJournal();
    for (const [k, t] of ["a", "b", "c"].entries()) {
      expect(ids(files[k]!)).toEqual(store.readEvents(files[k]!).map((e) => e.eventId));
      expect(ids(files[k]!)).toHaveLength(31);
      expect(ids(files[k]!)[0]).toBe(`${t}-o-created`);
    }
  });

  it("never writes a rolled-back event", async () => {
    const { store } = open();
    const file = store.threadFile("t1", at);
    store.appendEvent(file, created());
    expect(() => store.transaction(() => {
      store.appendEvent(file, replied(1));
      throw new Error("later step failed");
    })).toThrow("later step failed");
    store.appendEvent(file, replied(2));
    await store.drainJournal();
    expect(ids(file)).toEqual(["t1-o-created", "t1-o-r2"]);
  });

  it("resumes after a crash with the cursor behind, without a duplicate line", async () => {
    const { store, home } = open();
    const file = store.threadFile("t1", at);
    store.appendEvent(file, created());
    store.appendEvent(file, replied(1));
    await store.drainJournal();
    // The cursor was never persisted (no later transaction, no close): the next open rescans.
    store.appendEvent(file, replied(2));
    crash(store);
    const reopened = openStore(home);
    cleanup.push(() => reopened.close());
    reopened.appendEvent(file, replied(3));
    await reopened.drainJournal();
    expect(ids(file)).toEqual(["t1-o-created", "t1-o-r1", "t1-o-r2", "t1-o-r3"]);
  });

  it("finds the file of events committed before their Thread row after a crash (review I6)", async () => {
    const { store, home } = open();
    store.startJournal();
    const file = store.threadFile("t1", at);
    // No putThread and no file write yet: only the events are durable when the process dies.
    store.appendEvent(file, created());
    store.appendEvent(file, replied(1));
    crash(store);
    expect(existsSync(file)).toBe(false);
    const reopened = openStore(home);
    cleanup.push(() => reopened.close());
    reopened.startJournal();
    await reopened.drainJournal();
    expect(ids(file)).toEqual(["t1-o-created", "t1-o-r1"]);
  });

  it("truncates a torn last line and continues after the last complete one", async () => {
    const { store, home } = open();
    const file = store.threadFile("t1", at);
    store.appendEvent(file, created());
    store.appendEvent(file, replied(1));
    await store.drainJournal();
    store.close();
    appendFileSync(file, '{"eventId":"half'); // a write cut by a power loss
    const reopened = openStore(home);
    cleanup.push(() => reopened.close());
    reopened.appendEvent(file, replied(2));
    await reopened.drainJournal();
    expect(ids(file)).toEqual(["t1-o-created", "t1-o-r1", "t1-o-r2"]);
  });

  it("heals a Thread whose write failed once the file is writable again", async () => {
    const { store } = open();
    const file = store.threadFile("t1", at);
    store.appendEvent(file, created());
    await store.drainJournal();
    const dir = join(file, "..");
    chmodSync(file, 0o444);
    chmodSync(dir, 0o555);
    // The open handle survives a chmod; a fresh one does not. Drop it by reopening the Store.
    store.close();
    const again = openStore(join(dir, "..", ".."));
    cleanup.push(() => again.close());
    again.appendEvent(file, replied(1));
    await again.drainJournal();
    expect(again.eventsMetrics().exportFailures).toBeGreaterThan(0);
    expect(again.eventsMetrics().mirrorRetrying).toBe(1);
    chmodSync(dir, 0o755);
    chmodSync(file, 0o644);
    again.appendEvent(file, replied(2));
    await again.drainJournal();
    expect(ids(file)).toEqual(["t1-o-created", "t1-o-r1", "t1-o-r2"]);
    expect(again.eventsMetrics().mirrorRetrying).toBe(0);
  });

  it("removes a deleted Thread's file and rewrites a Thread recreated under the same id", async () => {
    const { store } = open();
    const file = store.threadFile("t1", at);
    store.putThread(meta("t1", file));
    store.appendEvent(file, created());
    store.appendEvent(file, replied(1));
    await store.drainJournal();
    store.deleteThreads([meta("t1", file)]);
    // Recreated before the removal ran: the new Thread's rows must survive the old file's removal.
    store.appendEvent(file, created());
    await store.drainJournal();
    expect(ids(file)).toEqual(["t1-o-created"]);
    store.deleteThreads([meta("t1", file)]);
    await store.drainJournal();
    expect(existsSync(file)).toBe(false);
  });

  it("never reads the file back: an edit does not change the authority", async () => {
    const { store } = open();
    const file = store.threadFile("t1", at);
    store.appendEvent(file, created());
    await store.drainJournal();
    appendFileSync(file, `${JSON.stringify(replied(9))}\n`);
    expect(store.readEvents(file).map((e) => e.eventId)).toEqual(["t1-o-created"]);
  });
});

describe("one-time import of a home written before the mirror (Round 95 §3.3)", () => {
  /** A home as the previous version left it: a Thread row, its file, no mirror marker yet. */
  const legacyHome = (lines: ThreadEnvelope[]) => {
    const home = tempDir(cleanup, "cafe-mirror-legacy-");
    const store = openStore(home);
    const file = store.threadFile("t1", at);
    store.putThread(meta("t1", file));
    store.close();
    writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    return { home, file };
  };

  it("imports a changed legacy file once at daemon start and then never reads files again", async () => {
    const { home, file } = legacyHome([created(), replied(1)]);
    const { store } = open(home);
    expect(store.readEvents(file)).toEqual([]); // opening a Store (a CLI) never imports
    store.startJournal();
    expect(store.readEvents(file).map((e) => e.eventId)).toEqual(["t1-o-created", "t1-o-r1"]);
    expect(store.eventsMetrics().imported).toBe(1);
    appendFileSync(file, `${JSON.stringify(replied(2))}\n`);
    store.close();
    const again = openStore(home);
    cleanup.push(() => again.close());
    again.startJournal();
    expect(again.readEvents(file)).toHaveLength(2);
    expect(again.eventsMetrics().imported).toBe(0);
  });

  it("continues a legacy file after its last line without duplicates", async () => {
    const { home, file } = legacyHome([created(), replied(1)]);
    const { store } = open(home);
    store.startJournal();
    store.appendEvent(file, replied(2));
    await store.drainJournal();
    expect(ids(file)).toEqual(["t1-o-created", "t1-o-r1", "t1-o-r2"]);
  });

  it("keeps the stored event when an imported line disagrees with it", () => {
    const { store } = open();
    const file = store.threadFile("t1", at);
    store.appendEvent(file, created());
    writeFileSync(file, `${JSON.stringify({ ...created(), host: "h9" })}\n`);
    expect(store.importJournal(file)).toMatchObject({ imported: 0, conflicts: 1 });
    expect(store.readEvents(file)[0]!.host).toBe("h1");
  });

  it("keeps a file naming events the authority does not hold aside instead of appending after it", async () => {
    const { store } = open();
    const file = store.threadFile("t1", at);
    writeFileSync(file, `${JSON.stringify(created("t1", "stranger"))}\n`);
    store.appendEvent(file, created());
    await store.drainJournal();
    expect(ids(file)).toEqual(["t1-o-created"]);
    const aside = fs.readdirSync(join(file, "..")).filter((n) => n.includes(".orphaned-"));
    expect(aside).toHaveLength(1);
  });
});
