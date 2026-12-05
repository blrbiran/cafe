import { get, ServerResponse, type IncomingMessage } from "node:http";
import type { ThreadEnvelope } from "@cafe/protocol";
import { expect, it, vi } from "vitest";
import { startDaemon, waitFor } from "./helpers.ts";

it("legacy UI notification writer queues more frames after a real slow socket signals backpressure", async () => {
  const d = await startDaemon("sse-slow-baseline", { mode: "root", bind: "127.0.0.1", config: { discovery: false } });
  const route = "/api/events?baseline=paused";
  let request: ReturnType<typeof get> | undefined;
  let response: IncomingMessage | undefined;
  let writes = 0;
  let refused = 0;
  let peakQueued = 0;
  let highWaterMark = 0;
  const write = ServerResponse.prototype.write;
  const spy = vi.spyOn(ServerResponse.prototype, "write").mockImplementation(function (this: ServerResponse, ...args: Parameters<ServerResponse["write"]>) {
    const ready = write.apply(this, args);
    if (this.req.url === route && typeof args[0] === "string" && args[0].startsWith("id: fixture-")) {
      writes++;
      if (!ready) refused++;
      peakQueued = Math.max(peakQueued, this.writableLength);
      highWaterMark = this.writableHighWaterMark;
    }
    return ready;
  });
  try {
    const attached = new Promise<void>((resolve, reject) => {
      request = get(`http://${d.addr}${route}`, { signal: AbortSignal.timeout(8000), agent: false }, (res) => {
        response = res;
        if (res.statusCode !== 200) return reject(new Error(`SSE HTTP ${res.statusCode}`));
        let prefix = "";
        const connected = (chunk: Buffer) => {
          prefix += chunk.toString();
          if (!prefix.includes(": connected\n\n")) return;
          res.pause();
          res.off("data", connected);
          resolve();
        };
        res.on("error", reject);
        res.on("data", connected);
      });
      request.on("error", reject);
    });
    await attached;
    expect(d.daemon.streamCounts.sse).toBe(1);
    const text = "x".repeat(64 * 1024);
    const frameCount = 96;
    for (let i = 0; i < frameCount; i++) {
      const env: ThreadEnvelope = {
        eventId: `fixture-${i}`, host: "sse-slow-baseline", at: i, threadId: "thread", orderId: "order",
        event: { type: "order.reported", agentId: "reporter", text },
      };
      d.daemon.emit("thread", env, undefined);
    }
    expect(writes).toBe(frameCount);
    expect(refused).toBeGreaterThan(1);
    expect(highWaterMark).toBeGreaterThan(0);
    expect(peakQueued).toBeGreaterThan(2 * highWaterMark);
    const healthy = await fetch(`http://${d.addr}/api/health`, { signal: AbortSignal.timeout(8000) });
    expect(healthy.ok).toBe(true);
  } finally {
    spy.mockRestore();
    response?.destroy();
    request?.destroy();
    try { await waitFor(() => d.daemon.streamCounts.sse === 0); }
    finally { await d.stop(); }
  }
}, 20_000);
