import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import type { Daemon } from "../packages/daemon/src/daemon.ts";
import type { ThreadEnvelope } from "@cafe/protocol";
import { eventStream, stream } from "../packages/daemon/src/server.ts";
import { envelope as baseEnvelope, replied } from "./fixtures/envelopes.ts";

class FakeResponse extends EventEmitter {
  chunks: string[] = [];
  accept = true;
  /** Return false once, then emit drain asynchronously (a brief, healthy backpressure). */
  pauseOnce = false;
  ended = false;
  writableEnded = false;
  destroyed = false;
  setHeader(): this { return this; }
  writeHead(): this { return this; }
  write(chunk: string): boolean {
    this.chunks.push(chunk);
    if (this.pauseOnce) {
      this.pauseOnce = false;
      this.accept = false;
      setTimeout(() => { this.accept = true; this.emit("drain"); }, 0);
      return false;
    }
    return this.accept;
  }
  end(): void { this.ended = true; this.writableEnded = true; }
}

class FakeRequest extends EventEmitter {
  readonly url: string;
  headers: Record<string, string | undefined> = {};
  constructor(url: string) { super(); this.url = url; }
}

class FakeDaemon extends EventEmitter {
  streamCounts = { sse: 0 };
  replay: ThreadEnvelope[] = [];
  store = {
    readEventsAfter: () => ({ found: false, events: [] as ThreadEnvelope[] }),
    readEventsPage: () => ({ events: this.replay, hasMore: false, hiddenHeartbeats: 0 }),
  };
  metaOf(): { orderId: string; file: string } { return { orderId: "o1", file: "/nonexistent" }; }
  thread(): { meta: { orderId: string; file: string }; events: ThreadEnvelope[] } {
    return { meta: { orderId: "o1", file: "/nonexistent" }, events: this.replay };
  }
  hasOrder(): boolean { return true; }
  closingEvent(): undefined { return undefined; }
}

const envelope = (i: number, text = "x".repeat(200)) => baseEnvelope(replied(text, { final: false }), { eventId: `e${i}`, host: "h", at: i });

const cleanupEnv = () => {
  delete process.env.CAFE_SSE_MAX_QUEUE_BYTES;
  delete process.env.CAFE_SSE_MAX_QUEUE_FRAMES;
};

describe("bounded SSE handlers", () => {
  afterEach(cleanupEnv);

  it("streams normally when the response accepts data", async () => {
    const res = new FakeResponse();
    const daemon = new FakeDaemon();
    await stream(daemon as unknown as Daemon, "t1", undefined, new FakeRequest("/api/threads/t1/stream") as unknown as IncomingMessage, res as unknown as ServerResponse);
    daemon.emit("thread", envelope(1, "hello"));
    expect(res.chunks.join("")).toContain("hello");
    expect(res.ended).toBe(false);
  });

  it("delivers a full replay to a client that applies brief backpressure", async () => {
    const res = new FakeResponse();
    res.pauseOnce = true;
    const daemon = new FakeDaemon();
    daemon.replay = Array.from({ length: 200 }, (_, i) => envelope(i, "x".repeat(1000)));
    await stream(daemon as unknown as Daemon, "t1", undefined, new FakeRequest("/api/threads/t1/stream") as unknown as IncomingMessage, res as unknown as ServerResponse);
    // Round 97: journaled events carry their `id:` (the resume cursor) before `data:`.
    expect(res.chunks.filter((chunk) => /^(id: [^\n]*\n)?data: /.test(chunk))).toHaveLength(200);
    expect(res.chunks.join("")).not.toContain("slow_consumer");
  });

  it("ends a per-thread stream with a slow-consumer gap instead of growing the queue", async () => {
    process.env.CAFE_SSE_MAX_QUEUE_BYTES = "100";
    const res = new FakeResponse();
    res.accept = false;
    const daemon = new FakeDaemon();
    await stream(daemon as unknown as Daemon, "t1", undefined, new FakeRequest("/api/threads/t1/stream") as unknown as IncomingMessage, res as unknown as ServerResponse);
    daemon.emit("thread", envelope(1));
    daemon.emit("thread", envelope(2));
    expect(res.ended).toBe(true);
    expect(res.chunks.join("")).toContain('"reason":"slow_consumer"');
  });

  it.each(["thread", "global"])("cleans up %s SSE when the reader leaves during replay", async (kind) => {
    const daemon = new FakeDaemon();
    const res = new FakeResponse();
    const req = new FakeRequest("/api/threads/t1/stream");
    const httpReq = req as unknown as IncomingMessage;
    const httpRes = res as unknown as ServerResponse;
    const replay = [envelope(0), envelope(1), envelope(2)];
    daemon.replay = replay;
    res.accept = false;
    req.headers["last-event-id"] = "e0";
    const sending = kind === "thread"
      ? stream(daemon as unknown as Daemon, "t1", undefined, httpReq, httpRes)
      : eventStream(daemon as unknown as Daemon, new URL("http://x/api/events"), httpReq, httpRes, replay);
    await Promise.resolve();
    expect(res.chunks).toHaveLength(1);
    expect(daemon.streamCounts.sse).toBe(1);
    req.emit("close");
    await sending;
    res.emit("close");
    expect(daemon.streamCounts.sse).toBe(0);
    expect(daemon.listenerCount("thread")).toBe(0);
    expect(res.listenerCount("drain")).toBe(0);
  });

  it("flushes a queued close before ending the Thread SSE", async () => {
    const daemon = new FakeDaemon();
    const req = new FakeRequest("/api/threads/t1/stream");
    const res = new FakeResponse();
    res.accept = false;
    await stream(daemon as unknown as Daemon, "t1", undefined, req as unknown as IncomingMessage, res as unknown as ServerResponse);
    daemon.emit("thread", envelope(1));
    daemon.emit("thread", { ...envelope(2), event: { type: "order.closed", status: "done" } });
    expect(daemon.streamCounts.sse).toBe(0);
    expect(res.ended).toBe(false);
    res.accept = true;
    res.emit("drain");
    expect(res.chunks.at(-1)).toContain('"type":"order.closed"');
    expect(res.ended).toBe(true);
  });

  it("drains the opted-in replay before a queued live close", async () => {
    const daemon = new FakeDaemon();
    daemon.replay = [envelope(1), envelope(2)];
    const res = new FakeResponse();
    res.accept = false;
    const req = new FakeRequest("/api/threads/t1/stream?waitEvidence=1");
    const sending = stream(daemon as unknown as Daemon, "t1", undefined, req as unknown as IncomingMessage, res as unknown as ServerResponse);
    await Promise.resolve();
    daemon.emit("thread", { ...envelope(3), event: { type: "order.closed", status: "done" } });
    expect(res.chunks.map((chunk) => chunk.split("\n")[0])).toEqual(["id: e1"]);
    res.accept = true;
    res.emit("drain");
    await sending;
    expect(res.chunks.map((chunk) => chunk.split("\n")[0])).toEqual(["id: e1", "id: e2", "id: e3"]);
    expect(res.ended).toBe(true);
  });

  it("ends an opted-in replay on live buffer overflow without emitting a later cursor", async () => {
    const daemon = new FakeDaemon();
    daemon.replay = [envelope(1), envelope(2)];
    const res = new FakeResponse();
    res.accept = false;
    const req = new FakeRequest("/api/threads/t1/stream?waitEvidence=1");
    const sending = stream(daemon as unknown as Daemon, "t1", undefined, req as unknown as IncomingMessage, res as unknown as ServerResponse);
    await Promise.resolve();
    daemon.emit("thread", envelope(3, "x".repeat(256 * 1024)));
    res.accept = true;
    res.emit("drain");
    await sending;
    expect(res.ended).toBe(true);
    expect(res.chunks.map((chunk) => chunk.split("\n")[0])).toEqual(["id: e1", "event: gap"]);
  });

  it("bounds the global event stream too", async () => {
    process.env.CAFE_SSE_MAX_QUEUE_BYTES = "100";
    const res = new FakeResponse();
    res.accept = false;
    const daemon = new FakeDaemon();
    await eventStream(daemon as unknown as Daemon, new URL("http://x/api/events"), new FakeRequest("/api/events") as unknown as IncomingMessage, res as unknown as ServerResponse, []);
    daemon.emit("thread", envelope(1));
    daemon.emit("thread", envelope(2));
    expect(res.ended).toBe(true);
    expect(res.chunks.join("")).toContain('"reason":"slow_consumer"');
  });
});
