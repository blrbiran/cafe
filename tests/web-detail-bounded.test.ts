import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ThreadEnvelope, ThreadMeta } from "@cafe/protocol";
import { envelope as baseEnvelope, heartbeat } from "./fixtures/envelopes.ts";

/**
 * #319 v18 §3.B.4: the Conversation's event buffer is bounded. A long conversation used to accumulate
 * every event and rebuild a `Set` of ids on each live batch (O(history) work per event); past the cap
 * the *tail* is dropped and the reader is told.
 */
const meta = (id: string, createdAt: number): ThreadMeta =>
  ({ threadId: id, orderId: `o-${id}`, createdAt, lastActivityAt: createdAt, status: "done", channel: "default", turns: 1, replies: [], declines: [], targets: [], summary: id } as unknown as ThreadMeta);

const snapshot = (threads: ThreadMeta[]) => ({
  host: "h", isRoot: true, rootOnline: true, router: "rules", registryVersion: 1,
  agents: [], daemons: [], threads,
});

class FakeSocket {
  static instances: FakeSocket[] = [];
  listeners = new Map<string, Array<(e?: unknown) => void>>();
  sent: string[] = [];
  constructor() {
    FakeSocket.instances.push(this);
    queueMicrotask(() => this.emit("open"));
  }
  addEventListener(type: string, fn: (e?: unknown) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }
  emit(type: string, e?: unknown): void {
    for (const fn of this.listeners.get(type) ?? []) fn(e);
  }
  send(data: string): void {
    this.sent.push(data);
    const frame = JSON.parse(data) as { id: number; method: string };
    if (frame.method === "initialize") {
      queueMicrotask(() => this.emit("message", { data: JSON.stringify({ id: frame.id, result: { protocolVersion: 6 } }) }));
    }
  }
  close(): void {}
}

const at = 1_700_000_000_000;
const threadEvent = (i: number) => baseEnvelope({ type: "order.replied", agentId: "a", text: `Update ${i}`, final: false }, { eventId: `e${i}`, orderId: "o-t1", host: "h", at: at + i, threadId: "t1" });
const detailPage = (threadId: string, events: ThreadEnvelope[] = [], hasMore = false) =>
  Response.json({ meta: meta(threadId, 1000), events, hasMore });

function mockWorld(readDetail: (url: URL) => Response | Promise<Response> = (url) => detailPage(url.pathname.split("/").at(-1)!)) {
  vi.stubGlobal("location", { protocol: "http:", host: "127.0.0.1:1", href: "http://127.0.0.1:1/", hash: "" });
  vi.stubGlobal("WebSocket", FakeSocket);
  const fetch = vi.fn(async (path: string) => {
    const url = new URL(path, "http://127.0.0.1:1");
    if (url.pathname === "/api/snapshot") return Response.json(snapshot([meta("t1", 1000)]));
    if (url.pathname.startsWith("/api/threads/")) return readDetail(url);
    return Response.json([]);
  });
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

async function deliver(...events: ThreadEnvelope[]): Promise<void> {
  const sock = FakeSocket.instances[0]!;
  for (const env of events) sock.emit("message", { data: JSON.stringify({ method: "thread/event", params: { env } }) });
  await vi.advanceTimersByTimeAsync(0);
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetModules();
  FakeSocket.instances = [];
});

describe("web Conversation buffer is bounded (#319 v18 §3.B.4)", () => {
  it("keeps the buffer at the cap, drops the tail, and flags truncation", async () => {
    mockWorld();
    const store = await import("../packages/web/src/store.ts");
    store.start();
    await vi.advanceTimersByTimeAsync(0);
    await store.openThread("t1");
    expect(store.getState().detail?.events).toEqual([]);

    const sock = FakeSocket.instances[0]!;
    for (let i = 0; i < store.DETAIL_EVENT_MAX + 5; i++) {
      sock.emit("message", { data: JSON.stringify({ method: "thread/event", params: { env: threadEvent(i) as unknown as ThreadEnvelope } }) });
    }
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(0);

    const detail = store.getState().detail!;
    expect(detail.events).toHaveLength(store.DETAIL_EVENT_MAX);
    expect(detail.truncated).toBe(true);
    // The oldest events survive: `loadOlderEvents` walks back from the front.
    expect(detail.events[0]?.eventId).toBe("e0");
    expect(detail.events.at(-1)?.eventId).toBe(`e${store.DETAIL_EVENT_MAX - 1}`);
  });

  it("stays untruncated and unbounded-free while under the cap", async () => {
    mockWorld();
    const store = await import("../packages/web/src/store.ts");
    store.start();
    await vi.advanceTimersByTimeAsync(0);
    await store.openThread("t1");
    const sock = FakeSocket.instances[0]!;
    for (let i = 0; i < 50; i++) {
      sock.emit("message", { data: JSON.stringify({ method: "thread/event", params: { env: threadEvent(i) as unknown as ThreadEnvelope } }) });
    }
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(0);
    const detail = store.getState().detail!;
    expect(detail.events).toHaveLength(50);
    expect(detail.truncated).toBeUndefined();
  });

  it("uses the same heartbeat-free event window as the detail HTTP page", async () => {
    let resolvePage!: (page: Response) => void;
    mockWorld(() => new Promise((resolve) => { resolvePage = resolve; }));
    const store = await import("../packages/web/src/store.ts");
    store.start();
    await vi.advanceTimersByTimeAsync(0);
    const opening = store.openThread("t1");
    const beat = baseEnvelope(heartbeat(), { eventId: "beat1", threadId: "t1" });
    await deliver(beat, threadEvent(1));
    resolvePage(detailPage("t1"));
    await opening;
    const nextBeat = baseEnvelope(heartbeat(), { eventId: "beat2", threadId: "t1" });
    await deliver(nextBeat, threadEvent(2));
    expect(store.getState().detail?.events.map((e) => e.eventId)).toEqual(["e1", "e2"]);
    expect(store.getState().events.some((e) => e.eventId === "beat2")).toBe(true);
  });

  it("recovers the newest page after prepending past the cap, including live arrivals during recovery", async () => {
    let completeLatest!: (page: Response) => void;
    let latestRead: Response | Promise<Response> = detailPage("t1", [threadEvent(2)], true);
    const fetch = mockWorld((url) => url.searchParams.has("before") ? detailPage("t1", [threadEvent(1)], true) : latestRead);
    const store = await import("../packages/web/src/store.ts");
    store.start();
    await vi.advanceTimersByTimeAsync(0);
    await store.openThread("t1");
    await deliver(...Array.from({ length: store.DETAIL_EVENT_MAX - 1 }, (_, i) => threadEvent(i + 3)));
    await store.loadOlderEvents();
    expect(store.getState().detail?.truncated).toBe(true);
    expect(store.getState().detail?.events.at(-1)?.eventId).toBe("e2000");

    latestRead = new Promise((resolve) => { completeLatest = resolve; });
    const jump = store.jumpToLatest();
    await deliver(threadEvent(2002));
    completeLatest(detailPage("t1", [threadEvent(2000), threadEvent(2001)], true));
    await jump;
    const detail = store.getState().detail!;
    expect(detail.events.map(({ eventId }) => eventId)).toEqual(["e2000", "e2001", "e2002"]);
    expect(detail.truncated).toBeFalsy();
    expect(detail.hasMore).toBe(true);
    const calls = fetch.mock.calls.length;
    await store.jumpToLatest();
    expect(fetch).toHaveBeenCalledTimes(calls);
  });

  it.each(["older success", "older failure", "initial success", "initial failure"])("ignores stale %s after opening another thread", async (race) => {
    let finish!: (page: Response) => void;
    const delayed = new Promise<Response>((resolve) => { finish = resolve; });
    mockWorld((url) => url.pathname.endsWith("/t2") ? detailPage("t2")
      : url.searchParams.has("before") || race.startsWith("initial") ? delayed : detailPage("t1", [threadEvent(2)], true));
    const store = await import("../packages/web/src/store.ts");
    let old = store.openThread("t1");
    if (race.startsWith("older")) {
      await old;
      old = store.loadOlderEvents();
    }
    await store.openThread("t2");
    finish(race.endsWith("failure") ? new Response(null, { status: 503 }) : detailPage("t1", [threadEvent(1)]));
    await old;
    expect(store.getState().detail?.meta.threadId).toBe("t2");
    expect(store.getState().detail?.events).toEqual([]);
    expect(store.getState().error).toBeUndefined();
  });

  it.each([false, true])("an older response cannot undo a return to latest (failure=%s)", async (failure) => {
    let finish!: (page: Response) => void;
    let reads = 0;
    mockWorld((url) => url.searchParams.has("before") ? new Promise((resolve) => { finish = resolve; })
      : detailPage("t1", [threadEvent(reads++ ? 3000 : 2)], true));
    const store = await import("../packages/web/src/store.ts");
    store.start();
    await vi.advanceTimersByTimeAsync(0);
    await store.openThread("t1");
    const loading = store.loadOlderEvents();
    await deliver(...Array.from({ length: store.DETAIL_EVENT_MAX }, (_, i) => threadEvent(i + 3)));
    expect(store.getState().detail?.truncated).toBe(true);
    await store.jumpToLatest();
    finish(failure ? new Response(null, { status: 503 }) : detailPage("t1", [threadEvent(1)]));
    await loading;
    expect(store.getState().detail?.events.map(({ eventId }) => eventId)).toEqual(["e3000"]);
    expect(store.getState().detail?.loadingOlder).toBeFalsy();
    expect(store.getState().error).toBeUndefined();
  });
});
