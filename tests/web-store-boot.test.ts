import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentRecord, DaemonRecord, ThreadEnvelope, ThreadMeta } from "@cafe/protocol";
import type { SnapshotView } from "@cafe/protocol/views";
import { PROTOCOL_VERSION } from "@cafe/protocol/version";
import { envelope as baseEnvelope, heartbeat } from "./fixtures/envelopes.ts";

/**
 * #319 track 2.5 (web half): a healthy start fetches the snapshot once, a WebSocket that never
 * opens still bootstraps over HTTP, and a reconnect whose cursor fell out of the ring marks the
 * Live gap instead of silently keeping it. Mock fetch + mock WebSocket, same pattern as
 * web-store-paging.test.ts.
 */
const meta = (id: string, createdAt: number): ThreadMeta =>
  ({ threadId: id, createdAt, lastActivityAt: createdAt, status: "done", channel: "default", orderId: `o-${id}`, turns: 1, replies: [], declines: [], targets: [], summary: id } as unknown as ThreadMeta);

const snapshot = (threads: ThreadMeta[]) => ({
  host: "h", isRoot: true, rootOnline: true, router: "rules", registryVersion: 1,
  agents: [], daemons: [], threads, features: ["channels"],
});

const envelope = (eventId: string, at: number) => baseEnvelope(heartbeat(), { eventId, orderId: "o-t1", host: "h", at });

class FakeSocket {
  static instances: FakeSocket[] = [];
  static autoOpen = true;
  listeners = new Map<string, Array<(e?: unknown) => void>>();
  sent: string[] = [];
  constructor() {
    FakeSocket.instances.push(this);
    if (FakeSocket.autoOpen) queueMicrotask(() => this.emit("open"));
  }
  addEventListener(type: string, fn: (e?: unknown) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  send(data: string): void {
    this.sent.push(data);
    const frame = JSON.parse(data) as { id: number; method: string };
    if (frame.method === "initialize") {
      queueMicrotask(() => this.emit("message", { data: JSON.stringify({ id: frame.id, result: { protocolVersion: PROTOCOL_VERSION } }) }));
    }
  }
  close(): void { this.emit("close"); }
  emit(type: string, e?: unknown): void {
    for (const fn of this.listeners.get(type) ?? []) fn(e);
  }
  notify(method: string, params: unknown): void {
    this.emit("message", { data: JSON.stringify({ method, params }) });
  }
}

interface FetchPlan {
  history?: (after: string) => { events: ThreadEnvelope[]; gap: boolean } | Promise<{ events: ThreadEnvelope[]; gap: boolean }>;
  detail?: () => unknown | Promise<unknown>;
  gateSnapshot?: Promise<void>;
  snapshot?: () => Partial<SnapshotView>;
  older?: ThreadMeta[];
}

function mockWorld(plan: FetchPlan = {}) {
  const calls: string[] = [];
  vi.stubGlobal("WebSocket", FakeSocket);
  vi.stubGlobal("location", { protocol: "http:", host: "127.0.0.1:1", href: "http://127.0.0.1:1/", hash: "" });
  vi.stubGlobal("fetch", vi.fn(async (path: string) => {
    const p = String(path);
    calls.push(p);
    let body: unknown = [];
    if (p.startsWith("/api/snapshot")) {
      await plan.gateSnapshot;
      body = { ...snapshot([meta("t1", 1000)]), ...plan.snapshot?.() };
    } else if (p.startsWith("/api/events/history")) {
      const after = decodeURIComponent(p.split("after=")[1] ?? "");
      body = plan.history ? await plan.history(after) : { events: [], gap: false };
    } else if (p.startsWith("/api/threads/t1")) body = await plan.detail?.();
    else if (p.startsWith("/api/threads?")) body = plan.older ?? [];
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  }));
  return calls;
}

const settle = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetModules();
  FakeSocket.instances = [];
  FakeSocket.autoOpen = true;
});

describe("Hub status (#384)", () => {
  const offlineHub: DaemonRecord = { host: "hub", aliases: [], legacyAliases: [], url: "ws://hub:4777", isRoot: true, online: false, lastSeenAt: 1000 };

  it("refreshes local-only status after reconnect, even without a Hub record", async () => {
    let rootExpected = false;
    mockWorld({ snapshot: () => ({ isRoot: false, rootOnline: false, rootExpected }) });
    const store = await import("../packages/web/src/store.ts");
    store.start();
    await settle();
    expect(store.getState().rootExpected).toBe(false);

    FakeSocket.instances[0]!.close();
    rootExpected = true;
    await vi.advanceTimersByTimeAsync(500);
    expect(store.getState()).toMatchObject({ connected: true, isRoot: false, rootOnline: false, rootExpected: true });
  });

  it("uses positive Hub evidence from legacy snapshots, not the absence of it", async () => {
    let daemons: DaemonRecord[] = [];
    mockWorld({ snapshot: () => ({ isRoot: false, rootOnline: false, daemons }) });
    const store = await import("../packages/web/src/store.ts");
    store.start();
    await settle();
    expect(store.getState().rootExpected).toBeUndefined();

    daemons = [offlineHub];
    FakeSocket.instances[0]!.close();
    await vi.advanceTimersByTimeAsync(500);
    expect(store.getState().rootExpected).toBe(true);
  });

  it("shows a newly configured Hub and tracks connection and loss without a browser reconnect", async () => {
    mockWorld({ snapshot: () => ({ isRoot: false, rootOnline: false, rootExpected: false }) });
    const store = await import("../packages/web/src/store.ts");
    store.start();
    await settle();
    const sock = FakeSocket.instances[0]!;

    sock.notify("root/expected", {});
    expect(store.getState()).toMatchObject({ isRoot: false, rootOnline: false, rootExpected: true });
    sock.notify("daemons/changed", [{ ...offlineHub, online: true }]);
    expect(store.getState()).toMatchObject({ rootOnline: true, rootExpected: true });
    sock.notify("daemons/changed", [offlineHub]);
    expect(store.getState()).toMatchObject({ rootOnline: false, rootExpected: true });
  });

  it("does not let an in-flight snapshot overwrite a newer Hub event", async () => {
    let release!: () => void;
    const gateSnapshot = new Promise<void>((r) => (release = r));
    mockWorld({ gateSnapshot, snapshot: () => ({ isRoot: false, rootOnline: false, rootExpected: false }) });
    const store = await import("../packages/web/src/store.ts");
    store.start();
    await settle();
    FakeSocket.instances[0]!.notify("root/expected", {});
    release();
    await settle();
    expect(store.getState()).toMatchObject({ loaded: true, rootOnline: false, rootExpected: true });
  });
});

describe("web boot and reconnect gap (#319)", () => {
  it("retains agent presence changes newer than the in-flight snapshot", async () => {
    let release!: () => void;
    const gateSnapshot = new Promise<void>((r) => { release = r; });
    const agent = (id: string) => ({ agentId: id, address: `${id}#1@h`, host: "h", name: id, status: "idle", role: "barista" }) as AgentRecord;
    mockWorld({ gateSnapshot, snapshot: () => ({ registryVersion: 1, agents: [agent("gone"), agent("kept")] }) });
    const store = await import("../packages/web/src/store.ts");
    store.start();
    await settle();
    FakeSocket.instances[0]!.notify("registry/delta", { version: 2, upsert: [agent("came")], remove: ["gone"] });
    release();
    await settle();
    expect(Object.keys(store.getState().agents).sort()).toEqual(["came", "kept"]);
    expect(store.getState().registryVersion).toBe(2);
  });

  it("fetches the snapshot exactly once on a healthy start", async () => {
    const calls = mockWorld();
    const store = await import("../packages/web/src/store.ts");
    store.start();
    await settle();
    expect(store.getState().loaded).toBe(true);
    expect(store.getState().connected).toBe(true);
    expect(calls.filter((p) => p.startsWith("/api/snapshot")).length).toBe(1);
    expect(calls.filter((p) => p.startsWith("/api/channels")).length).toBe(1);
    expect(calls.filter((p) => p.startsWith("/api/teams")).length).toBe(1);
  });

  it("opens but never answers initialize: one HTTP bootstrap after the boot timer", async () => {
    const calls = mockWorld();
    class SilentSocket extends FakeSocket {
      override send(data: string): void {
        // Never answer initialize, never close.
        this.sent.push(data);
      }
    }
    vi.stubGlobal("WebSocket", SilentSocket);
    const store = await import("../packages/web/src/store.ts");
    store.start();
    await settle();
    expect(store.getState().loaded).toBe(false);
    await vi.advanceTimersByTimeAsync(1500);
    expect(store.getState().loaded).toBe(true);
    expect(calls.filter((p) => p.startsWith("/api/snapshot")).length).toBe(1);
  });

  it("fires only one HTTP bootstrap when close and the boot timer both trigger it", async () => {
    const calls = mockWorld();
    class ClosySocket extends FakeSocket {
      override send(data: string): void {
        this.sent.push(data);
        // Refuse by closing immediately, leaving the 1.5 s timer to fire later too.
        queueMicrotask(() => this.close());
      }
    }
    vi.stubGlobal("WebSocket", ClosySocket);
    const store = await import("../packages/web/src/store.ts");
    store.start();
    await vi.advanceTimersByTimeAsync(1500);
    expect(calls.filter((p) => p.startsWith("/api/snapshot")).length).toBe(1);
    expect(store.getState().loaded).toBe(true);
  });

  it("still bootstraps over HTTP when the WebSocket never opens", async () => {
    FakeSocket.autoOpen = false;
    const calls = mockWorld();
    const store = await import("../packages/web/src/store.ts");
    store.start();
    // The socket exists but never opens nor closes yet: the bounded HTTP fallback must not wait for it.
    await vi.advanceTimersByTimeAsync(1500);
    expect(store.getState().loaded).toBe(true);
    expect(calls.filter((p) => p.startsWith("/api/snapshot")).length).toBe(1);
  });

  it("marks the Live gap on a ring miss and keeps the notice across snapshots", async () => {
    let miss = false;
    const calls = mockWorld({ history: () => (miss ? { events: [], gap: true } : { events: [], gap: false }) });
    const store = await import("../packages/web/src/store.ts");
    store.start();
    await settle();
    const sock = FakeSocket.instances[0]!;
    sock.notify("thread/event", { env: envelope("e1", 2000) });
    await settle();
    expect(store.getState().lastEventId).toBe("e1");
    expect(store.getState().eventsGap).toBeFalsy();
    // Reconnect: the old socket closes, a new one initializes, and the ring no longer has e1.
    miss = true;
    sock.close();
    await vi.advanceTimersByTimeAsync(500);
    expect(FakeSocket.instances).toHaveLength(2);
    await settle();
    expect(store.getState().eventsGap).toBe(true);
    // A snapshot refresh does not rebuild Live: the notice must survive it.
    await store.refreshStore();
    expect(store.getState().eventsGap).toBe(true);
    // Later live events still arrive while the notice stands.
    FakeSocket.instances[1]!.notify("thread/event", { env: envelope("e9", 9000) });
    await settle();
    expect(store.getState().events.map((e) => e.eventId)).toContain("e9");
    expect(calls.some((p) => p.startsWith("/api/events/history"))).toBe(true);
  });

  it("bootstraps over HTTP when initialize is refused and the socket stays open", async () => {
    const calls = mockWorld();
    // A daemon answering protocol_mismatch keeps the socket open: no close event ever fires.
    const store = await import("../packages/web/src/store.ts");
    const RealSocket = FakeSocket;
    class RefusingSocket extends RealSocket {
      override send(data: string): void {
        const frame = JSON.parse(data) as { id: number; method: string };
        if (frame.method === "initialize") {
          queueMicrotask(() => this.emit("message", { data: JSON.stringify({ id: frame.id, error: { code: "protocol_mismatch", message: "upgrade cafe" } }) }));
          return;
        }
        super.send(data);
      }
    }
    vi.stubGlobal("WebSocket", RefusingSocket);
    store.start();
    await settle();
    expect(store.getState().loaded).toBe(true);
    // The actionable mismatch message survives the HTTP snapshot and is kept apart from the
    // transient error slot (#319 review).
    expect(store.getState().initializeError).toContain("upgrade");
    expect(calls.filter((p) => p.startsWith("/api/snapshot")).length).toBe(1);
  });

  it("replays from the previous connection's cursor on reconnect, not on manual refresh", async () => {
    const seen: string[] = [];
    mockWorld({ history: (after) => { seen.push(after); return { events: [envelope("e2", 2000)], gap: false }; } });
    const store = await import("../packages/web/src/store.ts");
    store.start();
    await settle();
    const sock = FakeSocket.instances[0]!;
    sock.notify("thread/event", { env: envelope("e1", 1000) });
    await settle();
    // A manual refresh must NOT replay history.
    await store.refreshStore();
    expect(seen).toEqual([]);
    // Reconnect replays exactly once, from the cursor the old connection last applied.
    sock.close();
    await vi.advanceTimersByTimeAsync(500);
    await settle();
    expect(seen).toEqual(["e1"]);
    expect(store.getState().events.map((e) => e.eventId)).toEqual(["e2", "e1"]);
    expect(store.getState().lastEventId).toBe("e2");
  });

  it("ignores a dead connection's late history response; the successor resumes the same cursor", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const seen: string[] = [];
    // A realistic ring: history returns everything after the requested cursor, in append order.
    const ring = [envelope("e1", 1000), envelope("e2", 2000), envelope("e3", 3000)];
    mockWorld({ history: async (after) => {
      seen.push(after);
      if (seen.length === 1) await gate;
      const at = ring.findIndex((e) => e.eventId === after);
      return { events: at >= 0 ? ring.slice(at + 1) : [], gap: at < 0 };
    } });
    const store = await import("../packages/web/src/store.ts");
    store.start();
    await settle();
    const sock = FakeSocket.instances[0]!;
    sock.notify("thread/event", { env: envelope("e1", 1000) });
    await settle();
    // Reconnect #1 starts a held history request from e1.
    sock.close();
    await vi.advanceTimersByTimeAsync(500);
    await settle();
    expect(seen).toEqual(["e1"]);
    const second = FakeSocket.instances[1]!;
    // That connection dies too while its replay is still held. Its successor takes over the
    // unconfirmed predecessor cursor (e1), even though lastEventId moved to e3 in the meantime.
    second.notify("thread/event", { env: envelope("e3", 500) });
    await settle();
    expect(store.getState().lastEventId).toBe("e3");
    // Keep the Live presentation ordered while the socket's cursor follows transport order.
    expect(store.getState().events.map((e) => e.eventId)).toEqual(["e1", "e3"]);
    // A response after close still belongs to the dead socket, even before its successor exists.
    second.close();
    release();
    await settle();
    expect(store.getState().lastEventId).toBe("e3");
    await vi.advanceTimersByTimeAsync(500);
    const third = FakeSocket.instances[2]!;
    expect(third).toBeDefined();
    await settle();
    // Both replays asked from e1. The dead connection's response is dropped; the live one
    // applies e2 (deduped e3). The cursor stays on the transport-newest live frame.
    expect(seen).toEqual(["e1", "e1"]);
    expect(store.getState().lastEventId).toBe("e3");
    expect(store.getState().events.map((e) => e.eventId)).toEqual(["e2", "e1", "e3"]);
  });

  it("keeps a live frame that arrived during the replay and does not let an older tail regress it", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const seen: string[] = [];
    mockWorld({ history: async (after) => {
      seen.push(after);
      await gate;
      return { events: [envelope("e2", 2000)], gap: false };
    } });
    const store = await import("../packages/web/src/store.ts");
    store.start();
    await settle();
    const sock = FakeSocket.instances[0]!;
    sock.notify("thread/event", { env: envelope("e1", 1000) });
    await settle();
    sock.close();
    await vi.advanceTimersByTimeAsync(500);
    await settle();
    expect(seen).toEqual(["e1"]);
    // The current socket's replay is held; a live envelope arrives with a transport-newer id but
    // an OLDER wall-clock (cross-host clocks). It is outside the replayed batch and must win.
    FakeSocket.instances[1]!.notify("thread/event", { env: envelope("e9", 0) });
    await settle();
    expect(store.getState().lastEventId).toBe("e9");
    release();
    await settle();
    expect(seen).toEqual(["e1"]);
    expect(store.getState().lastEventId).toBe("e9");
    expect(store.getState().events.map((e) => e.eventId)).toEqual(["e2", "e1", "e9"]);
  });
});

describe("the open Conversation across a reconnect (#582)", () => {
  const message = (n: number) => baseEnvelope({ type: "order.replied", agentId: "dev", text: `answer ${n}`, final: false }, {
    eventId: `m${n}`, threadId: "t1", orderId: "o-t1", at: 1_000 + n,
  });
  const page = (...events: ThreadEnvelope[]) => ({ meta: meta("t1", 1000), events, hasMore: true });

  it("does not join a gapped HTTP page on a socket event that arrived after the disconnect", async () => {
    let read = async () => page(message(1));
    let finish!: (result: ReturnType<typeof page>) => void;
    mockWorld({ detail: () => read(), history: () => ({ events: [], gap: true }) });
    const store = await import("../packages/web/src/store.ts");
    store.start();
    await settle();
    await store.openThread("t1");
    const first = FakeSocket.instances[0]!;
    first.notify("thread/event", { env: message(1) });
    await settle();
    first.close();
    read = () => new Promise((resolve) => { finish = resolve; });
    await vi.advanceTimersByTimeAsync(500);
    FakeSocket.instances[1]!.notify("thread/event", { env: message(102) });
    await settle();
    finish(page(message(101), message(102)));
    await settle();

    expect(store.getState().detail?.truncated).toBe(true);
    expect(store.getState().detail?.events.map((event) => event.eventId)).toEqual(["m1"]);
    read = async () => page(message(101), message(102));
    expect(await store.jumpToLatest()).toBe(true);
    expect(store.getState().detail?.events.map((event) => event.eventId)).toEqual(["m101", "m102"]);
  });

  it("uses a replay from the known pre-disconnect cursor to bridge to the newest page", async () => {
    let read = async () => page(message(1));
    mockWorld({ detail: () => read(), history: (after) => ({
      events: after === "m1" ? [message(2), message(101)] : [], gap: after !== "m1",
    }) });
    const store = await import("../packages/web/src/store.ts");
    store.start();
    await settle();
    await store.openThread("t1");
    const first = FakeSocket.instances[0]!;
    first.notify("thread/event", { env: message(1) });
    await settle();
    first.close();
    read = async () => page(message(101), message(102));
    await vi.advanceTimersByTimeAsync(500);
    expect(store.getState().detail?.events.map((event) => event.eventId)).toEqual(["m1", "m2", "m101", "m102"]);
    expect(store.getState().detail?.truncated).toBe(false);
  });

  it.each(["entering", "jumping"])("keeps replay prefixes out of the newest HTTP page while %s", async (mode) => {
    let read = async () => page(message(1));
    let finishRead!: (result: ReturnType<typeof page>) => void;
    let finishReplay!: () => void;
    const replay = new Promise<void>((resolve) => { finishReplay = resolve; });
    mockWorld({ detail: () => read(), history: async () => {
      await replay;
      return { events: [message(2), message(3), message(101)], gap: false };
    } });
    const store = await import("../packages/web/src/store.ts");
    store.start();
    await settle();
    const first = FakeSocket.instances[0]!;
    first.notify("thread/event", { env: message(1) });
    await settle();
    if (mode === "jumping") {
      await store.openThread("t1");
      read = async () => page(message(101));
      await store.refreshStore();
      expect(store.getState().detail?.truncated).toBe(true);
    }
    first.close();
    await vi.advanceTimersByTimeAsync(500);
    read = () => new Promise((resolve) => { finishRead = resolve; });
    const newest = mode === "entering" ? store.openThread("t1") : store.jumpToLatest();
    finishReplay();
    await settle();
    FakeSocket.instances[1]!.notify("thread/event", { env: message(103) });
    await settle();
    finishRead(page(message(101), message(102)));
    await newest;

    expect(store.getState().detail?.events.map((event) => event.eventId)).toEqual(["m101", "m102", "m103"]);
    expect(store.getState().events.map((event) => event.eventId)).toContain("m3");
  });
});

describe("an Agent's list, live (#569)", () => {
  it("shows the newest copy of an older conversation, once, and keeps what only the projection knew", async () => {
    const by = (id: string, at: number, over = {}) => ({ ...meta(id, at), from: { id: "cli:1", address: "cli@h", host: "h" }, replies: [{ agentId: "a", address: "dev#1@h", text: "ok", at }], ...over }) as ThreadMeta;
    mockWorld({ snapshot: () => ({ threads: Array.from({ length: 200 }, (_, i) => meta(`n${i}`, 9000 - i)) }), older: [by("old", 10, { delegatedChildren: 2 }), by("older", 5)] });
    const store = await import("../packages/web/src/store.ts");
    store.syncList("default", "dev@h");
    store.start();
    await settle();
    const list = () => store.agentThreads("dev@h", store.getState().threads, store.getState().agentList);
    expect(list().map((t) => t.threadId)).toEqual(["old", "older"]);
    // The Agent's last turn goes on: the event carries the conversation without its derived counts.
    FakeSocket.instances[0]!.notify("thread/event", { env: envelope("e1", 10_000), meta: by("old", 10, { status: "working" }) });
    expect(list().map((t) => [t.threadId, t.status])).toEqual([["old", "working"], ["older", "done"]]);
    expect(list()[0]!.delegatedChildren).toBe(2);
  });
});
