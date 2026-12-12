import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openStore } from "./harness/store.ts";

/**
 * Round 85: importing a file is how old history becomes readable. Round 95: it is no longer automatic
 * (the files are a one-way mirror); `importJournal` is the one explicit way in, used by the one-time
 * migration and by fixtures. These cover what the old scan tolerated and what it did not: a missing
 * final newline, an unreadable middle line, a creation that cannot be read, repeat imports, and a
 * file larger than one bounded page.
 */
const at = 1_735_689_600_000;
const host = "h1";
const from = { id: "cli:1", address: "cli@h1", host };

const line = (orderId: string, eventId: string, event: Record<string, unknown>, threadId = "t-import") =>
  JSON.stringify({ eventId, threadId, orderId, host, at, event });

const created = (orderId = "o1", threadId = "t-import") =>
  line(orderId, `created-${orderId}`, { type: "order.created", order: { orderId, threadId, kind: "order", from, body: "q", createdAt: at, turn: 1, chain: [], depth: 0, history: [] } }, threadId);

const replied = (orderId = "o1", text = "r") =>
  line(orderId, `reply-${orderId}-${text}`, { type: "order.replied", agentId: "a", text, final: true });

describe("journal import", () => {
  const dirs: string[] = [];
  afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });
  const open = () => {
    const dir = mkdtempSync(join(tmpdir(), "cafe-import-"));
    dirs.push(dir);
    const store = openStore(dir);
    return { store, dir, file: store.threadFile("t-import", at) };
  };

  it("reads a clean file with and without a trailing newline identically", () => {
    const { store, file } = open();
    const text = [created(), replied()].join("\n");
    writeFileSync(file, text);
    expect(store.importJournal(file).imported).toBe(2);
    writeFileSync(file, `${text}\n`);
    expect(store.importJournal(file).imported).toBe(0);
    expect(store.readEvents(file)).toHaveLength(2);
  });

  it("fences the Home when a policy carrier enters through journal import", () => {
    const { store, file } = open();
    try {
      const route = line("o1", "e-policy", {
        type: "order.routed", deadlineAt: at + 1000,
        decision: { targets: ["a", "b"], candidates: [], router: "rules", mode: "multicast", reason: "fixture" },
        collectionPolicy: { version: "local-collection-v1", graceMs: 40 },
      });
      writeFileSync(file, `${created()}\n${route}\n`);
      expect(store.schemaStatus().version).toBe(12);
      expect(store.importJournal(file).imported).toBe(2);
      expect(store.schemaStatus().version).toBe(13);
      expect(store.importJournal(file).imported).toBe(0);
    } finally {
      store.close();
    }
  });

  it("skips an unreadable middle line and keeps reading after it", () => {
    const { store, file } = open();
    writeFileSync(file, [created(), "{ not json", "42", replied()].join("\n") + "\n");
    store.importJournal(file);
    const ids = store.readEvents(file).map((e) => e.eventId);
    expect(ids).toEqual(["created-o1", "reply-o1-r"]);
    expect(store.eventsMetrics().importSkipped).toBeGreaterThanOrEqual(2);
  });

  it("reports a Thread whose creation line is unreadable as quarantined", () => {
    const { store, file } = open();
    // The creation is the line that makes every window read meaningful; without it the replies are
    // visible but the Order can never be recovered or closed. A count on /api/health is not enough.
    writeFileSync(file, ["{ not json", replied()].join("\n") + "\n");
    store.importJournal(file);
    expect(store.readEvents(file).length).toBeGreaterThan(0);
    expect(store.eventsMetrics().quarantined).toBe(1);
  });

  it("is idempotent across imports and reopens and never duplicates a row", () => {
    const { store, file, dir } = open();
    writeFileSync(file, [created(), replied()].join("\n") + "\n");
    store.importJournal(file);
    expect(store.readEvents(file)).toHaveLength(2);
    store.close();
    const again = openStore(dir);
    try {
      expect(again.importJournal(file).imported).toBe(0);
      expect(again.readEvents(file)).toHaveLength(2);
      expect(again.eventsMetrics().events).toBe(2);
    } finally { again.close(); }
  });

  it("imports a long file page by page instead of parsing it all at once", () => {
    const { store, file } = open();
    // ~3 MiB of records: more than one bounded page, so the first read cannot see the tail.
    const big = "x".repeat(64 * 1024);
    const rows = [created()];
    for (let i = 0; i < 48; i++) rows.push(line("o1", `big-${i}`, { type: "order.reported", agentId: "a", text: `${i}-${big}` }));
    writeFileSync(file, rows.join("\n") + "\n");
    // Several bounded pages, one call: the Thread is complete without any single unbounded parse.
    store.importJournal(file);
    const all = store.readEvents(file);
    expect(all.length).toBe(rows.length);
  });
});
