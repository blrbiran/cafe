import { afterEach, describe, expect, it } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { batchedFrames } from "../packages/daemon/src/net/batched-socket.ts";

/**
 * #319 v10 A3: frames sent to one socket in one synchronous run reach the stream as one batched
 * write (one `writev`), in order and byte-identical; frames of a later tick are a new batch.
 */
const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });

async function pair(): Promise<{ server: WebSocket; client: WebSocket }> {
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  cleanup.push(() => new Promise<void>((r) => wss.close(() => r())));
  await new Promise<void>((r) => wss.once("listening", () => r()));
  const port = (wss.address() as { port: number }).port;
  const accepted = new Promise<WebSocket>((r) => wss.once("connection", (ws) => r(ws)));
  const client = new WebSocket(`ws://127.0.0.1:${port}`);
  cleanup.push(() => client.close());
  await new Promise<void>((r) => client.once("open", () => r()));
  return { server: await accepted, client };
}

/** Counts the stream-level writes the underlying socket performs. */
function countWrites(ws: WebSocket): { writes: () => number } {
  const raw = (ws as unknown as { _socket: { _write: (...a: unknown[]) => unknown; _writev: (...a: unknown[]) => unknown } })._socket;
  let n = 0;
  const write = raw._write.bind(raw);
  const writev = raw._writev.bind(raw);
  raw._write = (...a: unknown[]) => { n++; return write(...a); };
  raw._writev = (...a: unknown[]) => { n++; return writev(...a); };
  return { writes: () => n };
}

describe("batched daemon frames (#319 v10 A3)", () => {
  it("sends the frames of one synchronous run as one write, in order", async () => {
    const { server, client } = await pair();
    const received: string[] = [];
    client.on("message", (d) => received.push(d.toString()));
    const counter = countWrites(server);
    const socket = batchedFrames(server);
    const frames = Array.from({ length: 20 }, (_, i) => JSON.stringify({ method: "x", params: { i } }));
    for (const f of frames) socket.send(f);
    await new Promise((r) => setTimeout(r, 50));
    expect(received).toEqual(frames);
    expect(counter.writes()).toBe(1);
    // A later tick starts a new batch.
    socket.send("late");
    await new Promise((r) => setTimeout(r, 50));
    expect(received.at(-1)).toBe("late");
    expect(counter.writes()).toBe(2);
  });
});
