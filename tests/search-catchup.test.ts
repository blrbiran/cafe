import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { DatabaseSync } from "node:sqlite";
import type { ThreadEnvelope } from "@cafe/protocol";
import { Store } from "../packages/daemon/src/store.ts";
import { openStore } from "./harness/store.ts";

/**
 * Round 93 (docs/superpowers/specs/2026-12-08-write-amplification-design.md): the search index is a
 * catch-up projection of `events` by rowid, written in batches off the event path.
 */
const at = 1_735_689_600_000;
const from = { id: "cli:1", address: "cli@h1", host: "h1" };
const dirs: string[] = [];
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });
const home = () => { const d = mkdtempSync(join(tmpdir(), "cafe-search-")); dirs.push(d); return d; };
const daemonStore = (dir: string) => { const s = openStore(dir); s.searchAddressOf = (id) => `${id}@h1`; return s; };

const created = (t: string, body: string): ThreadEnvelope => ({
  eventId: `${t}-created`, threadId: t, orderId: `${t}-o`, host: "h1", at,
  event: { type: "order.created", order: { orderId: `${t}-o`, threadId: t, kind: "order", from, body, createdAt: at, turn: 1, chain: [], depth: 0, history: [] } },
} as ThreadEnvelope);
const replied = (t: string, i: number, text: string): ThreadEnvelope => ({
  eventId: `${t}-r${i}`, threadId: t, orderId: `${t}-o`, host: "h1", at: at + i,
  event: { type: "order.replied", agentId: "worker", text, final: false },
} as ThreadEnvelope);
const meta = (store: Store, t: string) => ({ threadId: t, orderId: `${t}-o`, file: store.threadFile(t, at), status: "working", channel: "default", createdAt: at, lastActivityAt: at, from, replies: [], declines: [], turns: 1, kind: "order", targets: [], summary: "q", summaryTurn: 1 }) as never;
const hits = (store: Store, q: string) => store.search.searchIndex(q, 10).hits.map((h) => h.eventId).sort();
const indexedRows = (store: Store) => ((store as unknown as { db: DatabaseSync }).db.prepare("SELECT COUNT(*) AS n FROM search_indexed").get() as { n: number }).n;

describe("search index catch-up (Round 93)", () => {
  it("writes no index row on the append and finds the event on the next search", () => {
    const store = daemonStore(home());
    store.appendEvent(store.threadFile("t1", at), created("t1", "parser question"));
    expect(indexedRows(store)).toBe(0);
    expect(hits(store, "parser")).toEqual(["t1-created"]);
    store.appendEvent(store.threadFile("t1", at), replied("t1", 1, "the parser answer"));
    expect(hits(store, "parser")).toEqual(["t1-created", "t1-r1"]);
    expect(store.search.searchIndex("answer", 10).hits[0]?.who).toBe("worker@h1");
    store.close();
  });

  it("indexes after a crash exactly the events committed but not yet indexed", () => {
    const dir = home();
    const store = daemonStore(dir);
    const file = store.threadFile("t1", at);
    store.appendEvent(file, created("t1", "alpha question"));
    expect(hits(store, "alpha")).toEqual(["t1-created"]);
    store.appendEvent(file, replied("t1", 1, "alpha reply"));
    // Crash before the timer: no close(), no catch-up.
    store.mirror.stop();
    (store as unknown as { db: DatabaseSync }).db.close();
    const reopened = daemonStore(dir);
    expect(hits(reopened, "alpha")).toEqual(["t1-created", "t1-r1"]);
    expect(indexedRows(reopened)).toBe(2);
    reopened.close();
  });

  it("indexes an event that reuses the rowid of a deleted newest row", () => {
    const store = daemonStore(home());
    store.putThread(meta(store, "t1"));
    store.putThread(meta(store, "t2"));
    store.appendEvent(store.threadFile("t1", at), created("t1", "first topic"));
    store.appendEvent(store.threadFile("t2", at), created("t2", "second topic"));
    expect(hits(store, "topic")).toHaveLength(2);
    store.deleteThreads([store.threads.get("t2")!]);
    store.putThread(meta(store, "t3"));
    store.appendEvent(store.threadFile("t3", at), created("t3", "third topic"));
    expect(hits(store, "topic")).toEqual(["t1-created", "t3-created"]);
    store.close();
  });

  it("does not re-index an existing home on first open, and a Store without an address resolver never indexes", () => {
    const dir = home();
    const cli = openStore(dir); // e.g. the Connector CLI: no resolver
    cli.appendEvent(cli.threadFile("t1", at), created("t1", "legacy question"));
    expect(hits(cli, "legacy")).toEqual([]);
    expect(indexedRows(cli)).toBe(0);
    (cli as unknown as { db: DatabaseSync }).db.prepare("DELETE FROM kv WHERE key = 'searchRowid'").run();
    cli.close();
    // A home first opened by this version: history up to now is someone else's (inline or backfill).
    const daemon = daemonStore(dir);
    expect(hits(daemon, "legacy")).toEqual([]);
    daemon.appendEvent(daemon.threadFile("t1", at), replied("t1", 1, "legacy answer"));
    expect(hits(daemon, "legacy")).toEqual(["t1-r1"]);
    daemon.close();
  });
});
