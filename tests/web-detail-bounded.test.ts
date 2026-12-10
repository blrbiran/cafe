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
  agents: [], daemons: [], threads, features: [],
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

function mockWorld(): void {
  vi.stubGlobal("location", { protocol: "http:", host: "127.0.0.1:1", href: "http://127.0.0.1:1/", hash: "" });
  vi.stubGlobal("WebSocket", FakeSocket);
  vi.stubGlobal("fetch", vi.fn(async (path: string) => {
    const p = String(path);
    if (p.startsWith("/api/snapshot")) return new Response(JSON.stringify(snapshot([meta("t1", 1000)])), { status: 200 });
    if (p.startsWith("/api/threads/t1")) {
      return new Response(JSON.stringify({ meta: meta("t1", 1000), events: [], hasMore: false }), { status: 200 });
    }
    if (p.startsWith("/api/channels")) return new Response(JSON.stringify([]), { status: 200 });
    if (p.startsWith("/api/teams")) return new Response(JSON.stringify([]), { status: 200 });
    return new Response("[]", { status: 200 });
  }));
}

const at = 1_700_000_000_000;
const threadEvent = (i: number) => baseEnvelope(heartbeat(), { eventId: `e${i}`, orderId: "o-t1", host: "h", at: at + i, threadId: "t1" });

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
});
