import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ThreadEnvelope, ThreadMeta } from "@cafe/protocol";
import { Store } from "../packages/daemon/src/store.ts";

const dirs: string[] = [];
function temp(): string {
  const d = mkdtempSync(join(tmpdir(), "cafe-store-"));
  dirs.push(d);
  return d;
}
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const env = (i: number): ThreadEnvelope => ({ eventId: `E${i}`, threadId: "T", orderId: "O", host: "h", at: i, event: { type: "order.heartbeat", agentId: "A" } });

describe("Store", () => {
  it("keeps the next event readable after a partially written line", () => {
    const store = new Store(temp());
    const file = store.threadFile("T", 0);
    writeFileSync(file, `${JSON.stringify(env(1))}\n{"eventId":"partial`);
    store.appendEvent(file, env(2));
    expect(store.readEvents(file).map((e) => e.eventId)).toEqual(["E1", "E2"]);
    expect(store.readEventsTail(file, 1).map((e) => e.eventId)).toEqual(["E2"]);
  });
  it("reads only the tail of a long event file", () => {
    const home = temp();
    const store = new Store(home);
    const file = join(home, "sessions", "tail.jsonl");
    const lines = Array.from({ length: 500 }, (_, i) => JSON.stringify(env(i))).join("\n") + "\n";
    writeFileSync(file, lines);
    const tail = store.readEventsTail(file, 12);
    expect(tail).toHaveLength(12);
    expect(tail.at(0)?.eventId).toBe("E488");
    expect(tail.at(-1)?.eventId).toBe("E499");
  });

  it("pages backwards from the end, before an event id, across read chunks", () => {
    const home = temp();
    const store = new Store(home);
    const file = join(home, "sessions", "page.jsonl");
    // Pad each line so the file spans several 64 KiB read chunks.
    const big = (i: number) => JSON.stringify({ ...env(i), event: { type: "order.heartbeat", agentId: "A", note: "x".repeat(1000) } });
    writeFileSync(file, Array.from({ length: 500 }, (_, i) => big(i)).join("\n") + "\n");

    const newest = store.readEventsPage(file, 3);
    expect(newest.events.map((e) => e.eventId)).toEqual(["E497", "E498", "E499"]);
    expect(newest.hasMore).toBe(true);

    const older = store.readEventsPage(file, 3, "E497");
    expect(older.events.map((e) => e.eventId)).toEqual(["E494", "E495", "E496"]);
    expect(older.hasMore).toBe(true);

    const nearStart = store.readEventsPage(file, 5, "E3");
    expect(nearStart.events.map((e) => e.eventId)).toEqual(["E0", "E1", "E2"]);
    expect(nearStart.hasMore).toBe(false);

    const unknown = store.readEventsPage(file, 5, "nope");
    expect(unknown.events).toEqual([]);
    expect(unknown.hasMore).toBe(false);
  });

  // #31: recovery and backfill read only the part of a Thread they need, from the end.
  it("reads one Order's events from the end, stopping at its order.created", () => {
    const home = temp();
    const store = new Store(home);
    const file = join(home, "sessions", "order.jsonl");
    const ev = (i: number, orderId: string, type = "order.heartbeat") =>
      JSON.stringify({ eventId: `E${i}`, threadId: "T", orderId, host: "h", at: i, event: type === "order.created" ? { type, order: { orderId } } : { type, agentId: "A", note: "x".repeat(1000) } });
    const lines = [ev(0, "O1", "order.created"), ...Array.from({ length: 300 }, (_, i) => ev(i + 1, "O1")), ev(301, "O2", "order.created"), ev(302, "O1"), ev(303, "O2")];
    writeFileSync(file, lines.join("\n") + "\n");
    expect(store.readOrderEvents(file, "O2").map((e) => e.eventId)).toEqual(["E301", "E303"]);
    expect(store.readOrderEvents(file, "O1")).toHaveLength(302);
    expect(store.readOrderEvents(file, "nope")).toEqual([]);
  });

  it("reads the events at or after a time, from the end, across read chunks", () => {
    const home = temp();
    const store = new Store(home);
    const file = join(home, "sessions", "since.jsonl");
    const big = (i: number) => JSON.stringify({ ...env(i), event: { type: "order.heartbeat", agentId: "A", note: "x".repeat(1000) } });
    writeFileSync(file, Array.from({ length: 500 }, (_, i) => big(i)).join("\n") + "\n");
    expect(store.readEventsSince(file, 497).map((e) => e.eventId)).toEqual(["E497", "E498", "E499"]);
    expect(store.readEventsSince(file, 0)).toHaveLength(500);
    expect(store.readEventsSince(file, 1000)).toEqual([]);
  });

  it("finds the newest matching event from the end", () => {
    const home = temp();
    const store = new Store(home);
    const file = join(home, "sessions", "last.jsonl");
    writeFileSync(file, Array.from({ length: 50 }, (_, i) => JSON.stringify(env(i))).join("\n") + "\n");
    expect(store.findLastEvent(file, (e) => e.at % 7 === 0)?.eventId).toBe("E49");
    expect(store.findLastEvent(file, (e) => e.at < 3)?.eventId).toBe("E2");
    expect(store.findLastEvent(file, () => false)).toBeUndefined();
  });

  // #90: a 64 KiB read boundary can split a multi-byte character; every phase must decode intact.
  // One line larger than the block spans the boundary; the trailing line's length shifts the split
  // position, so a few fixed phases cover what the old 64 × 900-line matrix did — and unlike that
  // matrix, `readOrderEvents` gets its `order.created` and returns a non-empty exact view.
  it("keeps CJK and emoji text intact whatever byte the read boundary falls on", () => {
    const home = temp();
    const store = new Store(home);
    const order = { orderId: "O", threadId: "T", kind: "order" as const, from: { id: "c", address: "c@h", host: "h" }, body: "utf8", chain: [], depth: 0, createdAt: 0, turn: 1, history: [] };
    const huge = `第几轮：根因在字节切分🙂。`.repeat(12_000); // well over one 64 KiB block
    const reply = (i: number, text: string) =>
      JSON.stringify({ eventId: `E${i}`, threadId: "T", orderId: "O", host: "h", at: i + 1, event: { type: "order.replied", agentId: "A", text, final: false } });
    for (let phase = 0; phase < 6; phase++) {
      const file = join(home, "sessions", `utf8-${phase}.jsonl`);
      const lines = [
        JSON.stringify({ eventId: "E0", threadId: "T", orderId: "O", host: "h", at: 0, event: { type: "order.created", order } }),
        reply(1, huge),
        reply(2, `第2轮🙂`),
        reply(3, "x".repeat(phase)),
      ];
      writeFileSync(file, lines.join("\n") + "\n");
      const expected = new Map([["E1", huge], ["E2", "第2轮🙂"], ["E3", "x".repeat(phase)]]);
      const check = (envs: ThreadEnvelope[]) => {
        for (const e of envs) {
          if (e.event.type !== "order.replied") continue;
          expect({ id: e.eventId, text: e.event.text }).toEqual({ id: e.eventId, text: expected.get(e.eventId) });
        }
      };
      check(store.readEventsSince(file, 0));
      const page = store.readEventsPage(file, 4).events;
      expect(page.map((e) => e.eventId)).toEqual(["E0", "E1", "E2", "E3"]);
      check(page);
      const exact = store.readOrderEvents(file, "O");
      expect(exact.map((e) => e.eventId)).toEqual(["E0", "E1", "E2", "E3"]);
      check(exact);
      const hit = store.findLastEvent(file, (e) => e.eventId === "E2");
      expect(hit?.event.type === "order.replied" && hit.event.text).toBe("第2轮🙂");
    }
  });

  it("pages open Threads in stable creation-time and id order", () => {
    const store = new Store(temp());
    const meta = (threadId: string, createdAt: number): ThreadMeta => ({
      threadId,
      orderId: `O-${threadId}`,
      kind: "order",
      from: { id: "customer", address: "customer@h", host: "h" },
      targets: [],
      status: "working",
      summary: threadId,
      summaryTurn: 1,
      createdAt,
      file: `/nonexistent/${threadId}.jsonl`,
      turns: 1,
      replies: [],
      declines: [],
    });
    for (const item of [meta("b", 10), meta("a", 10), meta("d", 20), meta("c", 20)]) store.putThread(item);

    const first = store.openThreadsPage(2);
    const second = store.openThreadsPage(2, { createdAt: first[1]!.createdAt, threadId: first[1]!.threadId });
    const end = store.openThreadsPage(2, { createdAt: second[1]!.createdAt, threadId: second[1]!.threadId });

    expect(first.map((item) => item.threadId)).toEqual(["a", "b"]);
    expect(second.map((item) => item.threadId)).toEqual(["c", "d"]);
    expect(end).toEqual([]);
  });

  it("pages terminal Threads in stable creation-time and id order", () => {
    const store = new Store(temp());
    const meta = (threadId: string, createdAt: number, status: ThreadMeta["status"]): ThreadMeta => ({
      threadId, orderId: `O-${threadId}`, kind: "order",
      from: { id: "customer", address: "customer@h", host: "h" },
      targets: [], status, summary: threadId, summaryTurn: 1, createdAt,
      file: `/nonexistent/${threadId}.jsonl`, turns: 1, replies: [], declines: [],
    });
    const alreadyBackfilled = { ...meta("e", 30, "done"), finalReplyAt: 5 };
    for (const item of [meta("b", 10, "done"), meta("a", 10, "failed"), meta("d", 20, "cancelled"), meta("c", 20, "working"), alreadyBackfilled]) store.putThread(item);
    const page = (store as unknown as { terminalThreadsPage?: (limit: number, after?: { createdAt: number; threadId: string }) => ThreadMeta[] }).terminalThreadsPage?.bind(store);

    const first = page?.(2);
    expect(first?.map((item) => item.threadId)).toEqual(["a", "b"]);
    const second = first && page?.(2, { createdAt: first[1]!.createdAt, threadId: first[1]!.threadId });
    expect(second?.map((item) => item.threadId)).toEqual(["d"]);
    expect(second && page?.(2, { createdAt: second[0]!.createdAt, threadId: second[0]!.threadId })).toEqual([]);
  });

  it("queries child Threads for one exact parent Order", () => {
    const store = new Store(temp());
    const child = (threadId: string, parentOrderId: string, createdAt: number): ThreadMeta => ({
      threadId,
      orderId: `O-${threadId}`,
      kind: "order",
      parentThreadId: "parent",
      parentOrderId,
      from: { id: "agent", address: "agent@h", host: "h" },
      targets: [],
      status: "done",
      summary: threadId,
      summaryTurn: 1,
      createdAt,
      file: `/nonexistent/${threadId}.jsonl`,
      turns: 1,
      replies: [],
      declines: [],
    });
    for (const meta of [child("old-turn", "old-order", 1), child("current-a", "current-order", 2), child("current-b", "current-order", 3)]) store.putThread(meta);

    expect(store.listThreadsByParentOrder("parent", "current-order").map((meta) => meta.threadId)).toEqual(["current-b", "current-a"]);
  });

  it("returns only unfinished threads for recovery", () => {
    const store = new Store(temp());
    const meta = (id: string, status: ThreadMeta["status"]): ThreadMeta => ({
      threadId: id,
      orderId: `O-${id}`,
      kind: "order",
      from: { id: "c", address: "c@h", host: "h" },
      targets: [],
      status,
      summary: id,
      summaryTurn: 1,
      createdAt: 1,
      file: `/nonexistent/${id}.jsonl`,
      turns: 1,
      replies: [],
      declines: [],
    });
    store.putThread(meta("open", "working"));
    store.putThread(meta("routing", "routing"));
    store.putThread(meta("done", "done"));
    store.putThread(meta("failed", "failed"));
    expect(store.openThreads().map((m) => m.threadId).sort()).toEqual(["open", "routing"]);
  });
});

describe("deleteThreads cascades derived rows (#166)", () => {
  const meta = (id: string): ThreadMeta => ({
    threadId: id, orderId: `O-${id}`, kind: "order",
    from: { id: "customer", address: "customer@h", host: "h" },
    targets: [], status: "done", summary: id, summaryTurn: 1, createdAt: 1,
    file: `/nonexistent/${id}.jsonl`, turns: 1, replies: [], declines: [],
  });
  it("removes the search index and session mapping with the Thread", () => {
    const store = new Store(temp());
    store.putThread(meta("T"));
    store.indexEvent({ eventId: "E1", threadId: "T", orderId: "O-T", host: "h", at: 1, event: { type: "order.replied", agentId: "a", text: "hello world", final: true } }, () => "a@h");
    store.setAgentSession("codex", "/w", "T", "sess-1");
    expect(store.countIndexed()).toBe(1);
    expect(store.getAgentSession("codex", "/w", "T")).toBe("sess-1");
    store.deleteThreads([meta("T")]);
    expect(store.countIndexed()).toBe(0);
    expect(store.getAgentSession("codex", "/w", "T")).toBeUndefined();
    expect(store.getThread("T")).toBeUndefined();
  });
});

describe("readEventsPage heartbeat filter (#153)", () => {
  it("hides persisted heartbeats by default and returns them on request", () => {
    const store = new Store(temp());
    const file = store.threadFile("HT", 0);
    const ev = (i: number, type: "question" | "hb"): ThreadEnvelope => ({
      eventId: `E${i}`, threadId: "HT", orderId: "O", host: "h", at: i,
      event: type === "hb" ? { type: "order.heartbeat", agentId: "A" } : { type: "order.created", order: { orderId: "O", threadId: "HT", from: { id: "c", address: "c@h", host: "h" }, to: "", body: "q", turn: 1, origin: "human" } as never } as never,
    });
    // The real question, then many heartbeats crowding it out.
    store.appendEvent(file, ev(1, "question"));
    for (let i = 2; i < 60; i++) store.appendEvent(file, ev(i, "hb"));
    const page = store.readEventsPage(file, 5, undefined, { heartbeats: false });
    expect(page.events.map((e) => e.eventId)).toEqual(["E1"]);
    expect(page.hasMore).toBe(false);
    const withHb = store.readEventsPage(file, 5);
    expect(withHb.events.length).toBe(5);
    expect(withHb.hasMore).toBe(true);
  });
});
