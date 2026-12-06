import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import type { Daemon } from "../packages/daemon/src/daemon.ts";
import type { ThreadEnvelope } from "@cafe/protocol";
import { eventStream, stream } from "../packages/daemon/src/server.ts";

class FakeResponse extends EventEmitter {
  chunks: string[] = [];
  accept = true;
  /** Return false once, then emit drain asynchronously (a brief, healthy backpressure). */
  pauseOnce = false;
  ended = false;
  writableEnded = false;
  destroyed = false;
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
  store = { readEventsAfter: () => ({ found: false, events: [] as ThreadEnvelope[] }) };
  thread(): { meta: { orderId: string; file: string }; events: ThreadEnvelope[] } {
    return { meta: { orderId: "o1", file: "/nonexistent" }, events: this.replay };
  }
  hasOrder(): boolean { return true; }
  closingEvent(): undefined { return undefined; }
}

const envelope = (i: number, text = "x".repeat(200)): ThreadEnvelope => ({
  eventId: `e${i}`, host: "h", at: i, threadId: "t1", orderId: "o1",
  event: { type: "order.replied", agentId: "a", text, final: false },
}) as unknown as ThreadEnvelope;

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
    expect(res.chunks.filter((chunk) => chunk.startsWith("data: "))).toHaveLength(200);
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
