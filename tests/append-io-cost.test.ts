import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ThreadEnvelope } from "@cafe/protocol";
import { Store } from "../packages/daemon/src/store.ts";
import { journalIoStats } from "../packages/daemon/src/journal-import.ts";

/**
 * Round 86 (#319 Phase 2, P2.0): a steady-state append must not read the Thread's history.
 *
 * Round 85 made the SQLite transaction the commit point and the JSONL line an export. The export
 * also kept a prefix hash for the *import* path, and computed it over the whole file on every
 * append. Measured on one Thread: 0.54 ms at 1k events, 3.72 ms at 9k — a linear slope that
 * contradicts the plan's own "commit latency must not grow with history" gate.
 *
 * The gate here is deterministic (bytes read and hash calls), not a timing assertion: a wall-clock
 * ratio on a shared machine is noise, an IO count is the actual claim.
 */
const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

function scratch() {
  const home = mkdtempSync(join(tmpdir(), "cafe-append-io-"));
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  return new Store(home);
}

const created: ThreadEnvelope = {
  eventId: "e0", threadId: "t1", orderId: "o1", host: "h", at: 0,
  event: {
    type: "order.created",
    order: {
      orderId: "o1", threadId: "t1", kind: "order",
      from: { id: "cli:1", address: "cli@h", host: "h" },
      body: "q", createdAt: 1, chain: [], depth: 0, history: [], turn: 1,
    },
  },
};
const reply = (i: number): ThreadEnvelope => ({
  eventId: `e${i}`, threadId: "t1", orderId: "o1", host: "h", at: i,
  event: { type: "order.replied", agentId: "a", text: "x".repeat(500), final: false },
});

describe("append cost does not grow with a Thread's history", () => {
  it("reads no journal bytes once a Thread is under this Store's control", () => {
    const store = scratch();
    cleanups.push(() => store.close());
    const file = store.threadFile("t1", 1_700_000_000_000);
    store.appendEvent(file, created);
    for (let i = 1; i <= 300; i++) store.appendEvent(file, reply(i));

    // Steady state: every row is ours, nothing changed underneath us. The export appends one line
    // and records that fact; it must not re-read the file to prove what it just wrote.
    const before = { ...journalIoStats };
    for (let i = 301; i <= 400; i++) store.appendEvent(file, reply(i));
    expect(journalIoStats.prefixHashCalls - before.prefixHashCalls).toBe(0);
    expect(journalIoStats.bytesRead - before.bytesRead).toBe(0);
  });

  it("bounds one parse page but still reads a large Thread to completion", () => {
    // Round 86: the page budget used to charge only whole lines, so a single call read the entire
    // file — the "2 MiB page" was never a bound. With it fixed, an import must still answer for the
    // whole file (peak memory is bounded, the answer is not truncated).
    const store = scratch();
    cleanups.push(() => store.close());
    const file = store.threadFile("t1", 1_700_000_000_000);
    store.appendEvent(file, created);
    for (let i = 1; i <= 12_000; i++) store.appendExternalLine(file, reply(i)); // ~6 MiB, 3 pages
    const events = store.readEvents(file);
    expect(events).toHaveLength(12_001);
    expect(events.at(-1)?.eventId).toBe("e12000");
  });

  it("resumes a multi-page import instead of re-reading from byte 0 every access", () => {
    const store = scratch();
    cleanups.push(() => store.close());
    const file = store.threadFile("t1", 1_700_000_000_000);
    store.appendEvent(file, created);
    for (let i = 1; i <= 12_000; i++) store.appendExternalLine(file, reply(i));
    store.readEvents(file);
    // A second read of an unchanged file must not re-read it at all.
    const before = { ...journalIoStats };
    expect(store.readEvents(file)).toHaveLength(12_001);
    expect(journalIoStats.bytesRead - before.bytesRead).toBe(0);
  });

  it("still re-imports when an outside writer appends", () => {
    const store = scratch();
    cleanups.push(() => store.close());
    const file = store.threadFile("t1", 1_700_000_000_000);
    store.appendEvent(file, created);
    // Someone else (an older release, a restore) put a line in the file.
    store.appendExternalLine(file, { ...reply(900), eventId: "external-1" });
    const before = { ...journalIoStats };
    const events = store.readEvents(file);
    expect(events.map((e) => e.eventId)).toContain("external-1");
    expect(journalIoStats.bytesRead - before.bytesRead).toBeGreaterThan(0);
  });

  it("still detects an in-place rewrite of the same length", () => {
    const store = scratch();
    cleanups.push(() => store.close());
    const file = store.threadFile("t1", 1_700_000_000_000);
    store.appendEvent(file, created);
    store.appendEvent(file, reply(1));
    // A same-size rewrite changes the signature; the cursor is advanced by the export, so the
    // import must trust the file again rather than the watermark.
    const original = reply(1);
    const rewritten: ThreadEnvelope = { ...original, event: { type: "order.replied", agentId: "a", text: "y".repeat(500), final: false } };
    store.rewriteSameLength(file, created, original, rewritten);
    const events = store.readEvents(file);
    const row = events.find((e) => e.eventId === "e1");
    expect((row?.event as { text: string }).text.startsWith("y")).toBe(true);
  });
});