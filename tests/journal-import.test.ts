import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ThreadEnvelope } from "@cafe/protocol";
import { Store } from "../packages/daemon/src/store.ts";

/**
 * Round 85: importing is the only way a file becomes readable, so its edges are the edges of the
 * authority. These cover what the old scan tolerated, what it did not, and what the reviewer's
 * findings turned up: a creation that cannot be read, a bounded page, a rewrite that keeps its size,
 * and a prune followed by a recreate under the same Thread id.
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
    const store = new Store(dir);
    return { store, dir, file: store.threadFile("t-import", at) };
  };

  it("reads a clean file with and without a trailing newline identically", () => {
    const { store, file } = open();
    const text = [created(), replied()].join("\n");
    writeFileSync(file, `${text}\n`);
    expect(store.readEvents(file)).toHaveLength(2);
    writeFileSync(file, text);
    expect(store.readEvents(file)).toHaveLength(2);
  });

  it("skips an unreadable middle line and keeps reading after it", () => {
    const { store, file } = open();
    writeFileSync(file, [created(), "{ not json", "42", replied()].join("\n") + "\n");
    const ids = store.readEvents(file).map((e) => e.eventId);
    expect(ids).toEqual(["created-o1", "reply-o1-r"]);
    expect(store.eventsMetrics().importSkipped).toBeGreaterThanOrEqual(2);
  });

  it("reports a Thread whose creation line is unreadable as quarantined", () => {
    const { store, file } = open();
    // The creation is the line that makes every window read meaningful; without it the replies are
    // visible but the Order can never be recovered or closed. A count on /api/health is not enough.
    writeFileSync(file, ["{ not json", replied()].join("\n") + "\n");
    expect(store.readEvents(file).length).toBeGreaterThan(0);
    expect(store.threadHealth("t-import")).toMatchObject({ quarantined: true });
    expect(store.eventsMetrics().quarantined).toBe(1);
  });

  it("does not quarantine a Thread that has no file at all", () => {
    const { store, file } = open();
    store.appendEvent(file, JSON.parse(created()) as ThreadEnvelope);
    expect(store.threadHealth("t-import")).toEqual({ quarantined: false });
  });

  it("is idempotent across reopens and never duplicates a row", () => {
    const { store, file, dir } = open();
    writeFileSync(file, [created(), replied()].join("\n") + "\n");
    expect(store.readEvents(file)).toHaveLength(2);
    store.close();
    const again = new Store(dir);
    try {
      expect(again.readEvents(file)).toHaveLength(2);
      expect(again.eventsMetrics().events).toBe(2);
    } finally { again.close(); }
  });

  it("resumes a long file page by page instead of parsing it all at once", () => {
    const { store, file } = open();
    // ~3 MiB of records: more than one bounded page, so the first read cannot see the tail.
    const big = "x".repeat(64 * 1024);
    const rows = [created()];
    for (let i = 0; i < 48; i++) rows.push(line("o1", `big-${i}`, { type: "order.reported", agentId: "a", text: `${i}-${big}` }));
    writeFileSync(file, rows.join("\n") + "\n");
    store.readEvents(file);
    // Reading again catches up; the Thread is complete without any single unbounded parse.
    const all = store.readEvents(file);
    expect(all.length).toBe(rows.length);
  });

  it("re-imports a rewrite that keeps the file's size", () => {
    const { store, file } = open();
    const a = JSON.stringify({ ...JSON.parse(created()) }) as string;
    const b = a.replace('"body":"q"', '"body":"p"');
    expect(b.length).toBe(a.length);
    writeFileSync(file, `${a}\n`);
    store.readEvents(file);
    writeFileSync(file, `${b}\n`);
    const reopening = store.readEvents(file)[0]!.event as { order: { body: string } };
    expect(reopening.order.body).toBe("p");
  });

  it("a pruned Thread that is recreated exports again", () => {
    const { store, file } = open();
    store.appendEvent(file, JSON.parse(created()) as ThreadEnvelope);
    const meta = { threadId: "t-import", orderId: "o1", kind: "order", from, targets: [], status: "done", summary: "s", createdAt: at, file, turns: 1, replies: [], declines: [] } as never;
    store.deleteThreads([meta]);
    rmSync(file, { force: true });
    store.appendEvent(file, JSON.parse(created()) as ThreadEnvelope);
    expect(store.lastSeq("t-import")).toBe(1);
    expect(store.eventsMetrics().exportLagSeq).toBe(0);
  });
});