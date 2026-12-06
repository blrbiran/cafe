import { EventEmitter } from "node:events";
import type { ServerResponse } from "node:http";
import { describe, expect, it } from "vitest";
import type { ThreadEnvelope } from "@cafe/protocol";
import { createSseWriter } from "../packages/daemon/src/sse-writer.ts";

class FakeResponse extends EventEmitter {
  chunks: string[] = [];
  accept = true;
  throwOnWrite = false;
  ended = false;
  writableEnded = false;
  destroyed = false;
  write(chunk: string): boolean {
    if (this.throwOnWrite) throw new Error("socket gone");
    this.chunks.push(chunk);
    return this.accept;
  }
  end(): void {
    this.ended = true;
    this.writableEnded = true;
  }
}

const asResponse = (fake: FakeResponse): ServerResponse => fake as unknown as ServerResponse;
const env = { eventId: "e1", host: "h", at: 1, threadId: "t", orderId: "o", event: { type: "order.replied", agentId: "a", text: "x", final: false } } as unknown as ThreadEnvelope;

describe("createSseWriter", () => {
  it("writes directly while the response accepts data", () => {
    const fake = new FakeResponse();
    const writer = createSseWriter(asResponse(fake));
    expect(writer.writeFrame("data: one\n\n")).toBe(true);
    expect(writer.writeEvent(env)).toBe(true);
    expect(fake.chunks).toEqual(["data: one\n\n", 'data: {"eventId":"e1","host":"h","at":1,"threadId":"t","orderId":"o","event":{"type":"order.replied","agentId":"a","text":"x","final":false}}\n\n']);
    expect(writer.queuedFrames()).toBe(0);
  });

  it("stops at the first false and flushes in order on drain", () => {
    const fake = new FakeResponse();
    fake.accept = false;
    const writer = createSseWriter(asResponse(fake));
    writer.writeFrame("data: a\n\n");
    writer.writeFrame("data: b\n\n");
    writer.writeFrame("data: c\n\n");
    expect(fake.chunks).toEqual(["data: a\n\n"]);
    expect(writer.queuedFrames()).toBe(2);
    fake.accept = true;
    fake.emit("drain");
    expect(fake.chunks).toEqual(["data: a\n\n", "data: b\n\n", "data: c\n\n"]);
    expect(writer.queuedFrames()).toBe(0);
  });

  it("overflows by bytes with an explicit slow-consumer gap", () => {
    const fake = new FakeResponse();
    fake.accept = false;
    const writer = createSseWriter(asResponse(fake), { maxQueuedBytes: 10, maxQueuedFrames: 100 });
    writer.writeFrame("data: 1\n\n");
    writer.writeFrame("data: 1234567890\n\n");
    expect(writer.overflowed()).toBe(true);
    expect(fake.ended).toBe(true);
    expect(fake.chunks.at(-1)).toContain('"reason":"slow_consumer"');
    expect(writer.queuedBytes()).toBe(0);
  });

  it("overflows by frame count", () => {
    const fake = new FakeResponse();
    fake.accept = false;
    const writer = createSseWriter(asResponse(fake), { maxQueuedBytes: 10_000, maxQueuedFrames: 1 });
    writer.writeFrame("data: 1\n\n");
    writer.writeFrame("data: 2\n\n");
    writer.writeFrame("data: 3\n\n");
    expect(writer.overflowed()).toBe(true);
    expect(fake.ended).toBe(true);
  });

  it("ends after the queued final frame is drained", () => {
    const fake = new FakeResponse();
    fake.accept = false;
    const writer = createSseWriter(asResponse(fake));
    writer.writeFrame("data: a\n\n");
    writer.writeFrame("data: close\n\n");
    writer.endAfterDrain();
    expect(fake.ended).toBe(false);
    fake.accept = true;
    fake.emit("drain");
    expect(fake.chunks).toContain("data: close\n\n");
    expect(fake.ended).toBe(true);
  });

  it("ends a blocked response after the end timeout instead of hanging forever", async () => {
    const fake = new FakeResponse();
    fake.accept = false;
    const writer = createSseWriter(asResponse(fake), { endTimeoutMs: 10 });
    writer.writeFrame("data: close\n\n");
    writer.endAfterDrain();
    expect(fake.ended).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(fake.ended).toBe(true);
  });

  it("formats id, named and data-only frames", () => {
    const fake = new FakeResponse();
    const writer = createSseWriter(asResponse(fake));
    writer.writeEvent(env, { id: true });
    writer.writeEvent(env, { event: "gap" });
    expect(fake.chunks[0]).toMatch(/^id: e1\ndata: /);
    expect(fake.chunks[1]).toMatch(/^event: gap\ndata: /);
  });

  it("closes instead of throwing when write throws", () => {
    const fake = new FakeResponse();
    fake.throwOnWrite = true;
    const writer = createSseWriter(asResponse(fake));
    expect(writer.writeFrame("data: x\n\n")).toBe(false);
    expect(writer.writeFrame("data: y\n\n")).toBe(false);
  });

  it("bounds a multi-frame queue by bytes", () => {
    const fake = new FakeResponse();
    fake.accept = false;
    const writer = createSseWriter(asResponse(fake), { maxQueuedBytes: 300, maxQueuedFrames: 100 });
    const frame = `data: ${"x".repeat(90)}\n\n`;
    for (let i = 0; i < 6; i++) writer.writeFrame(frame);
    expect(writer.overflowed()).toBe(true);
    expect(writer.queuedBytes()).toBe(0);
    expect(fake.chunks.at(-1)).toContain("slow_consumer");
  });

  it("stops writing after close", () => {
    const fake = new FakeResponse();
    const writer = createSseWriter(asResponse(fake));
    writer.writeFrame("data: one\n\n");
    writer.close();
    expect(writer.writeFrame("data: two\n\n")).toBe(false);
    expect(fake.chunks).toEqual(["data: one\n\n"]);
  });
});
