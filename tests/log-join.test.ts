import { afterEach, describe, expect, it } from "vitest";
import type { ThreadEnvelope } from "@cafe/protocol";
import { LogReceiver } from "../packages/daemon/src/links/receiver.ts";
import { PRIOR_HOOK_BUDGET, decodePriorCursor } from "../packages/daemon/src/links/sender.ts";
import type { Store } from "../packages/daemon/src/store.ts";
import { tempDir, waitFor } from "./helpers.ts";
import { openStore } from "./harness/store.ts";
import { commit, created, logApply, memoryLink, page, replied, sender, threadMeta, wire } from "./harness/log.ts";

/**
 * #319 v16 §4.5 (N11, N33, N26's join part): a Thread that becomes relevant to a Host inside a range
 * brings its history before the join (`prior`, with the join's time) — in the frame of the commit that
 * made it relevant, or in the page that scans the join. The receiver applies it before the entries,
 * and its position never passes the join before the history is applied. A large history is cut into
 * pieces with a durable cursor; a commit's history over 64 KiB sends the peer to paging instead.
 */
const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

function open(host: string, root = false): Store {
  const s = openStore(tempDir(cleanups, `cafe-log-join-${host}-`), { host });
  if (root) s.prepareThreadHosts(true);
  cleanups.push(() => s.close());
  return s;
}

const texts = (s: Store, threadId: string) => s.readEvents(s.threadFile(threadId, 1)).map((e) => (e.event as { text?: string; type: string }).text ?? e.event.type);

/** A Root Thread with history, then `c1` joins by writing in it (its row is the join, `since`). */
function history(root: Store, threadId: string, n: number, text = (i: number) => `h${i}`): void {
  commit(root, created(threadId, "root"));
  for (let i = 1; i <= n; i++) commit(root, replied(threadId, "root", text(i)));
}

function connect(root: Store, child: Store, opts: { retryMs?: number } = {}) {
  const l = memoryLink();
  const s = sender(root, ["root", "root"]);
  root.onCommitted = (journal, relevance) => s.onCommitted(journal, relevance);
  const pages: any[] = [];
  l.a.handleSync("log/page", (params, _peer, reply) => {
    pages.push(params);
    s.handlePage(l.a, params, reply);
  });
  const r = new LogReceiver({ store: child, apply: logApply(child), classify: () => ({ kind: "retry", reason: "x", poison: false }), retryMs: opts.retryMs ?? 50 });
  child.onBegin = r.beginHook;
  l.b.on("log/append", (frame) => r.handleAppend(l.b, frame));
  s.attach(l.a, "fromRoot", ["c1", "c1"]);
  const recv = r.attach(l.b, "root", "fromRoot");
  cleanups.push(() => { r.stop(); l.a.closed(); l.b.closed(); });
  return { s, r, recv, l, pages };
}

describe("history before a join (#319 v16 §4.5, N11)", () => {
  it("a page that scans a join carries the Thread's history before it, with the join's time, not the joiner's own rows", () => {
    const root = open("root", true);
    history(root, "T", 2);
    const join = replied("T", "c1", "join", 1234);
    commit(root, join, replied("T", "root", "after"));
    const s = sender(root, ["root", "root"]);
    const { peer } = wire();
    s.attach(peer, "fromRoot", ["c1", "c1"]);
    const p = page(s, peer, { mode: "fromRoot", after: 0 });
    expect(p.done).toBe(true);
    expect(p.prior).toHaveLength(1);
    expect(p.prior[0].threadId).toBe("T");
    expect(p.prior[0].joinAt).toBe(1234);
    expect(p.prior[0].entries.map((e: { env: { event: { text?: string; type: string } } }) => e.env.event.text ?? e.env.event.type)).toEqual(["order.created", "h1", "h2"]);
    // The entries are the rows from the join on, never c1's own.
    expect(p.entries.map((e: { env: { event: { text: string } } }) => e.env.event.text)).toEqual(["after"]);
    // A page that starts after the join carries no history.
    expect(page(s, peer, { mode: "fromRoot", after: p.prior[0].entries.at(-1).pos + 1 }).prior).toBeUndefined();
  });

  it("an existing Thread newly assigned to a live child arrives whole: history then entries, in one frame", async () => {
    const root = open("root", true);
    const child = open("c1");
    history(root, "T", 3);
    const { recv } = connect(root, child);
    await waitFor(() => recv.state === "live");
    expect(texts(child, "T")).toEqual([]);
    commit(root, replied("T", "c1", "join"), replied("T", "root", "after"));
    await waitFor(() => texts(child, "T").length === 5);
    expect(texts(child, "T")).toEqual(["order.created", "h1", "h2", "h3", "after"]);
  });

  it("a commit whose history is over 64 KiB sends the peer a catchup frame; the page brings the history", async () => {
    const root = open("root", true);
    const child = open("c1");
    const big = "x".repeat(20 * 1024);
    history(root, "T", 5, () => big);
    const { recv, s, l } = connect(root, child);
    await waitFor(() => recv.state === "live");
    commit(root, replied("T", "c1", "join"));
    expect(l.toB().filter((f) => f.method === "log/append").map((f) => f.params.catchup)).toEqual([true]);
    expect(s.link(l.a)!.state).toBe("catchup");
    await waitFor(() => texts(child, "T").length === 6 && recv.state === "live");
    expect(PRIOR_HOOK_BUDGET).toBe(64 * 1024);
  });

  it("a 3 MiB history is paged in pieces with a cursor; the position stays before the join until it is all applied", async () => {
    const root = open("root", true);
    const child = open("c1");
    const big = "y".repeat(200 * 1024);
    history(root, "T", 15, (i) => `${i}:${big}`);
    commit(root, created("U", "root"));
    commit(root, replied("T", "c1", "join"), replied("U", "c1", "joins U"));
    const s = sender(root, ["root", "root"]);
    const { peer } = wire();
    s.attach(peer, "fromRoot", ["c1", "c1"]);
    const first = page(s, peer, { mode: "fromRoot", after: 0 });
    expect(first.done).toBe(false);
    expect(first.prior[0].entries.length).toBeGreaterThan(0);
    expect(first.prior[0].entries.length).toBeLessThan(16);
    // Cut before the join: no entries, the position the last real rowid scanned before it (U's creation).
    expect(first.entries).toEqual([]);
    const second = page(s, peer, { mode: "fromRoot", after: first.upTo, id: first.id, epoch: first.epoch, priorCursor: first.priorCursor } as never);
    expect(second.prior[0].entries[0].pos).toBeGreaterThan(first.prior[0].entries.at(-1).pos);
    expect(decodePriorCursor(first.priorCursor)!.threadId).toBe("T");
    const { recv } = connect(root, child);
    await waitFor(() => recv.state === "live", 10_000);
    // A first round from 0 asks for c1's own rows too: its join row comes with the 16.
    expect(texts(child, "T")).toHaveLength(17);
    expect(texts(child, "U")).toEqual(["order.created", "joins U"]);
    expect(recv.record.priorCursor).toBeNull();
  });

  it("two joins sent whole, then an entry that does not fit: the page ends before the first join, one cursor, no history sent twice (step-3 review L1)", () => {
    const root = open("root", true);
    const big = (n: number) => "z".repeat(n * 1024);
    // Z: c1's Thread, a large Root row the page sends first.
    commit(root, created("Z", "c1"));
    commit(root, replied("Z", "root", `z:${big(900)}`));
    history(root, "A", 1);
    history(root, "B", 1);
    commit(root, replied("A", "c1", "joins A"));
    commit(root, replied("B", "c1", "joins B"));
    commit(root, replied("A", "root", `a:${big(200)}`));
    const s = sender(root, ["root", "root"]);
    const { peer } = wire();
    s.attach(peer, "fromRoot", ["c1", "c1"]);
    const first = page(s, peer, { mode: "fromRoot", after: 0 });
    expect(first.done).toBe(false);
    expect(first.prior.map((b: { threadId: string }) => b.threadId)).toEqual(["A"]);
    expect(decodePriorCursor(first.priorCursor)!.threadId).toBe("A");
    expect(first.entries.map((e: { env: { threadId: string } }) => e.env.threadId)).toEqual(["Z"]);
    const second = page(s, peer, { mode: "fromRoot", after: first.upTo, id: first.id, epoch: first.epoch, priorCursor: first.priorCursor } as never);
    // A's history is not sent again; B's comes now.
    expect((second.prior ?? []).map((b: { threadId: string }) => b.threadId)).toEqual(["B"]);
  });

  it("N33: disconnecting after every piece, the cursor carries on from the last piece and the history completes", async () => {
    const root = open("root", true);
    const child = open("c1");
    const big = "z".repeat(300 * 1024);
    history(root, "T", 12, (i) => `${i}:${big}`);
    commit(root, replied("T", "c1", "join"));
    const sent: number[] = [];
    let link = connect(root, child);
    for (let round = 0; round < 20 && link.recv.state !== "live"; round++) {
      // Wait for one piece, then drop the connection.
      const before = texts(child, "T").length;
      await waitFor(() => texts(child, "T").length > before || link.recv.state === "live", 5000);
      sent.push(texts(child, "T").length);
      if ((link.recv.state as string) === "live") break;
      link.r.stop();
      link.l.a.closed();
      link.l.b.closed();
      // Only what was written survives: a fresh receiver reads the record from disk.
      link = connect(root, child);
      expect(link.recv.record.priorCursor).not.toBeNull();
    }
    await waitFor(() => link.recv.state === "live", 5000);
    // 13 rows and c1's own join (a first round from 0 asks for own rows too).
    expect(texts(child, "T")).toHaveLength(14);
    // Progress was monotonic: each connection added at least one row.
    for (let i = 1; i < sent.length; i++) expect(sent[i]!).toBeGreaterThan(sent[i - 1]!);
  });
});

describe("a join's history and the receiver's tombstone (#319 v16 §3.5 rev.7 I3, N26)", () => {
  /** A child that held T and deleted it at `deletedAt`. */
  function deleted(child: Store, at: number): number {
    child.putThread(threadMeta(child, "T", "root"));
    child.appendEvent(child.threadFile("T", 1), { ...created("T", "root"), at: 1 } as ThreadEnvelope);
    child.deleteThreads([child.threads.get("T")!]);
    return child.tombstoneAt("T")! + at;
  }

  it("a bootstrap whose join predates the deletion does not bring the Thread back", async () => {
    const root = open("root", true);
    const child = open("c1");
    commit(root, { ...created("T", "root"), at: 1 } as ThreadEnvelope, replied("T", "root", "old", 2));
    commit(root, replied("T", "c1", "join", 3));
    deleted(child, 0);
    const { recv } = connect(root, child);
    await waitFor(() => recv.state === "live");
    expect(child.threads.exists("T")).toBe(false);
  });

  it("a join after the deletion brings the history again", async () => {
    const root = open("root", true);
    const child = open("c1");
    commit(root, { ...created("T", "root"), at: 1 } as ThreadEnvelope, replied("T", "root", "old", 2));
    const later = deleted(child, 60_000);
    commit(root, replied("T", "c1", "re-join", later));
    const { recv } = connect(root, child);
    await waitFor(() => recv.state === "live");
    // The first round from 0 also brings c1's own re-join row back.
    expect(texts(child, "T")).toEqual(["order.created", "old", "re-join"]);
  });
});
