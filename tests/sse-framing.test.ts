import { createServer } from "node:http";
import { expect, it, vi } from "vitest";
import { CafeHttpClient } from "../packages/connector/src/client.ts";

it("preserves frames across every two-chunk byte split", async () => {
  const { CafeSseDecoder } = await import("../packages/protocol/src/sse.ts");
  const bytes = new TextEncoder().encode(": ping\n\nevent: gap\nid: c1\ndata: {\"text\":\"中文🙂\"}\n\nid: \nid: ignored\ndata:no-space\ndata: \ndata: ignored\n\ndata: incomplete\n");
  for (let i = 0; i <= bytes.length; i++) {
    const decoder = new CafeSseDecoder();
    expect([...decoder.push(bytes.subarray(0, i)), ...decoder.push(bytes.subarray(i))], `byte cut ${i}`).toEqual([
      {}, { event: "gap", id: "c1", data: '{"text":"中文🙂"}' }, { id: "", data: "" },
    ]);
  }
  expect([...new CafeSseDecoder().push(new TextEncoder().encode("data: CRLF\r\n\r\n"))]).toEqual([]);
});

it("Connector defers malformed JSON until iteration reaches it in the same body chunk", async () => {
  const event = { eventId: "good", orderId: "o", threadId: "t", host: "fixture", at: 1, event: { type: "order.closed", status: "done" } };
  const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\ndata: {malformed\n\n`));
      controller.close();
    },
  })));
  const stream = new CafeHttpClient({ daemon: "127.0.0.1:1", token: "fixture" }).streamThread("t", { orderId: "o" });
  try {
    await expect(stream.next()).resolves.toEqual({ done: false, value: event });
    await expect(stream.next()).rejects.toBeInstanceOf(SyntaxError);
  } finally {
    await stream.return(undefined);
    fetch.mockRestore();
  }
});

it("Connector skips a named frame and rejects the following malformed frame", async () => {
  const env = {
    eventId: "e-1", threadId: "t-1", orderId: "o-1", host: "fixture", at: 1,
    event: { type: "order.reported", agentId: "a-1", text: "中文🙂" },
  };
  const server = createServer((req, res) => {
    if (req.url !== "/api/threads/t-1/stream?orderId=o-1") {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(`: ping\n\nevent: notice\ndata: ${JSON.stringify(env)}\n\ndata: {malformed\n\n`);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  try {
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("expected a loopback TCP address");
    const client = new CafeHttpClient({ daemon: `127.0.0.1:${addr.port}`, token: "fixture", connectorKey: "fixture" });
    const stream = client.streamThread("t-1", { orderId: "o-1", signal: AbortSignal.timeout(5_000) });
    // The named frame is a control notice, not an envelope; iteration reaches the malformed frame.
    await expect(stream.next()).rejects.toBeInstanceOf(SyntaxError);
  } finally {
    const closed = new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    server.closeAllConnections();
    await closed;
  }
}, 12_000);
