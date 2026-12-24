import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import cafe from "@cafe/pi-extension";
import { PROTOCOL_VERSION } from "@cafe/protocol";
import { fakePi } from "./harness/pi-extension.ts";
import { freePort } from "./harness/ports.ts";
import { barista, identity, startDaemon, tempDir, useCleanup, waitFor } from "./helpers.ts";

const cleanup = useCleanup();
afterEach(() => { vi.unstubAllEnvs(); delete process.env.CAFE_RELOADS; });

async function newerDaemon(port = 0) {
  const http = createServer((_req, res) => res.end("{}"));
  const server = new WebSocketServer({ server: http });
  await new Promise<void>((r) => http.listen(port, "127.0.0.1", r));
  server.on("connection", (ws) => ws.on("message", (data) => {
    ws.send(JSON.stringify({ id: JSON.parse(String(data)).id, error: { code: "protocol_mismatch", message: "restart this session to load it", issues: { protocolVersion: PROTOCOL_VERSION + 1 } } }));
  }));
  cleanup.push(() => { for (const ws of server.clients) ws.terminate(); http.closeAllConnections(); http.close(); });
  return `127.0.0.1:${(http.address() as { port: number }).port}`;
}

/** A pi session whose daemon speaks a newer protocol (or `addr`'s, for now). */
async function refused(agent: "pi" | "omp", idle: boolean, addr?: string) {
  const dir = tempDir(cleanup);
  writeFileSync(join(dir, ".cafe"), "name: widgets\n");
  vi.stubEnv("CAFE_DAEMON", addr ?? await newerDaemon());
  vi.stubEnv("CAFE_HOST_AGENT", agent);
  const pi = fakePi();
  const dispatched: Array<[string, unknown]> = [];
  (pi.api as any).sendUserMessage = (text: string, options: unknown) => dispatched.push([text, options]);
  pi.setIdle(idle);
  cafe(pi.api as any);
  await pi.fire("session_start", { type: "session_start", reason: "startup" }, dir);
  cleanup.push(() => pi.fire("session_shutdown", { type: "session_shutdown", reason: "quit" }, dir));
  return { pi, dir, dispatched };
}

describe("a pi session whose machine runs a newer cafe", () => {
  it("dispatches its reload once it is idle, and never as text for the model", async () => {
    const { pi, dir, dispatched } = await refused("pi", false);
    await waitFor(() => !!pi.statuses.at(-1)?.includes("newer version"));
    await new Promise((r) => setTimeout(r, 300));
    expect(dispatched).toEqual([]);
    pi.setIdle(true);
    await waitFor(() => dispatched.length === 1);
    expect(dispatched[0]).toEqual(["/cafe-reload", { expandPromptTemplates: true }]);
    expect(await pi.fire("input", { type: "input", text: "/cafe-reload" }, dir)).toEqual({ action: "handled" });
    expect(await pi.fire("input", { type: "input", text: "hello" }, dir)).toBeUndefined();
    const reload = vi.fn(async () => {});
    await pi.commands.get("cafe-reload").handler("", { reload });
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("leaves a note about the answers it still waits for", async () => {
    const port = await freePort();
    const root = await startDaemon("root", { mode: "root", config: { port } });
    cleanup.push(root.stop);
    const other = await barista(root.addr, identity("slow"), async (h) => { await h.ack(); });
    cleanup.push(() => other.client.close());
    vi.stubEnv("CAFE_TOKEN", "t0k");
    const { pi, dispatched } = await refused("pi", true, root.addr);
    await waitFor(() => root.daemon.registry.all().some((r) => r.name === "widgets"));
    const asked = await pi.tools.get("cafe_ask").execute("t1", { body: "how long?", to: "slow" });
    const threadId = JSON.stringify(asked).match(/threadId (\w+)/)?.[1];
    expect(threadId, JSON.stringify(asked)).toBeTruthy();
    await root.stop();
    await newerDaemon(port);
    await waitFor(() => dispatched.length === 1, 20_000);
    await pi.commands.get("cafe-reload").handler("", { reload: async () => {} });
    const note = pi.sent.find((m) => m.message.customType === "cafe-note");
    expect(note?.message.content).toContain(threadId);
    expect(note?.options).toEqual({ triggerTurn: false });
  }, 40_000);

  it("oh-my-pi cannot reload an extension: it asks the person", async () => {
    const { pi, dispatched } = await refused("omp", true);
    await waitFor(() => !!pi.statuses.at(-1)?.includes("restart this session"));
    expect(pi.commands.has("cafe-reload")).toBe(false);
    expect(dispatched).toEqual([]);
  });
});
