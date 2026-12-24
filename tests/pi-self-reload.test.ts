import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import cafe from "@cafe/pi-extension";
import { PROTOCOL_VERSION } from "@cafe/protocol";
import { CafeClient, keepAlive } from "@cafe/protocol/client";
import { fakePi, orders } from "./harness/pi-extension.ts";
import { freePort } from "./harness/ports.ts";
import { barista, customer, identity, startDaemon, tempDir, useCleanup, waitFor } from "./helpers.ts";

const cleanup = useCleanup();
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); delete process.env.CAFE_RELOADS; });

async function newerDaemon(port = 0, protocolVersion = PROTOCOL_VERSION + 1) {
  const hellos: any[] = [];
  const http = createServer((_req, res) => res.end("{}"));
  const server = new WebSocketServer({ server: http });
  await new Promise<void>((r) => http.listen(port, "127.0.0.1", r));
  server.on("connection", (ws) => ws.on("message", (data) => {
    hellos.push(JSON.parse(String(data)).params);
    ws.send(JSON.stringify({ id: JSON.parse(String(data)).id, error: { code: "protocol_mismatch", message: "restart this session to load it", issues: { protocolVersion } } }));
  }));
  const stop = () => new Promise<void>((r) => { for (const ws of server.clients) ws.terminate(); http.closeAllConnections(); http.close(() => r()); });
  cleanup.push(stop);
  return { stop, addr: `127.0.0.1:${(http.address() as { port: number }).port}`, hellos };
}

/** A pi session whose daemon speaks a newer protocol (or `addr`'s, for now). */
async function refused(agent: "pi" | "omp", idle: boolean, addr?: string, more = "") {
  const dir = tempDir(cleanup);
  writeFileSync(join(dir, ".cafe"), `name: widgets\n${more}`);
  vi.stubEnv("CAFE_DAEMON", addr ?? (await newerDaemon()).addr);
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

it("a daemon restart does not deliver an answer the session already has again", async () => {
  const port = await freePort();
  const home = tempDir(cleanup);
  const daemon = async () => { const d = await startDaemon("root", { home, mode: "root", config: { port } }); cleanup.push(d.stop); return d; };
  const root = await daemon();
  const quick = await barista(root.addr, identity("quick"), async (h) => { await h.ack(); await h.reply("quick answer", true); });
  cleanup.push(() => quick.client.close());
  vi.stubEnv("CAFE_TOKEN", "t0k");
  const { pi } = await refused("pi", true, root.addr);
  await waitFor(() => root.daemon.registry.all().some((r) => r.name === "widgets"));
  await pi.tools.get("cafe_ask").execute("t1", { body: "now?", to: "quick" });
  const replies = () => pi.sent.filter((m) => m.message.customType === "cafe-reply");
  await waitFor(() => replies().length === 1);
  await root.stop();
  const back = await daemon();
  await waitFor(() => back.daemon.registry.all().some((r) => r.name === "widgets" && r.status !== "offline"), 20_000);
  await new Promise((r) => setTimeout(r, 1_000));
  expect(replies()).toHaveLength(1);
}, 40_000);

it("nor one that a wait at its limit already showed", async () => {
  const port = await freePort();
  const home = tempDir(cleanup);
  const daemon = async () => { const d = await startDaemon("root", { home, mode: "root", config: { port } }); cleanup.push(d.stop); return d; };
  const root = await daemon();
  let answer!: () => void;
  const go = new Promise<void>((r) => { answer = r; });
  const quick = await barista(root.addr, identity("aa"), async (h) => { await h.ack(); await h.reply("ANSWER-A", true); });
  cleanup.push(() => quick.client.close());
  const slow = await barista(root.addr, identity("bb"), async (h) => { await h.ack(); await go; await h.reply("ANSWER-B", true); });
  cleanup.push(() => slow.client.close());
  vi.stubEnv("CAFE_TOKEN", "t0k");
  vi.stubEnv("CAFE_ASK_WAIT_MS", "1000");
  const { pi } = await refused("pi", true, root.addr);
  const shown = await pi.tools.get("cafe_ask").execute("t1", { body: "q", broadcast: true, collect: "all", wait: true });
  expect(JSON.stringify(shown)).toContain("ANSWER-A");
  answer();
  const replies = () => pi.sent.filter((m) => m.message.customType === "cafe-reply");
  await waitFor(() => replies().length === 1);
  await root.stop();
  const back = await daemon();
  await waitFor(() => back.daemon.registry.all().some((r) => r.name === "widgets" && r.status !== "offline"), 20_000);
  await new Promise((r) => setTimeout(r, 1_000));
  expect(replies()).toHaveLength(1);
}, 40_000);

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

  it("is the same Agent afterwards: what it still waits for arrives, once", async () => {
    const port = await freePort();
    const home = tempDir(cleanup);
    const daemon = async () => { const d = await startDaemon("root", { home, mode: "root", config: { port } }); cleanup.push(d.stop); return d; };
    const root = await daemon();
    let answer!: () => void;
    const go = new Promise<void>((r) => { answer = r; });
    const slow = new CafeClient({ daemon: root.addr, token: "t0k", reconnect: true });
    cleanup.push(() => slow.close());
    slow.onOrder((h) => { void h.ack(); const beat = keepAlive(h, 100); void go.then(() => h.reply(`answer to ${h.order.body}`, true)).finally(beat); });
    await slow.connect(identity("slow"));
    const quick = await barista(root.addr, identity("quick"), async (h) => { await h.ack(); await h.reply("quick answer", true); });
    cleanup.push(() => quick.client.close());
    vi.stubEnv("CAFE_TOKEN", "t0k");
    const { pi, dir, dispatched } = await refused("pi", true, root.addr);
    const me = () => root.daemon.registry.all().filter((r) => r.name === "widgets");
    await waitFor(() => me().length === 1);
    const { agentId } = me()[0]!;
    const threadOf = (asked: unknown) => JSON.stringify(asked).match(/threadId (\w+)/)![1]!;
    const one = threadOf(await pi.tools.get("cafe_ask").execute("t1", { body: "how long?", to: "slow" }));
    // This answer arrives while the model works: its wake is still waiting when the daemon goes.
    pi.setIdle(false);
    const two = threadOf(await pi.tools.get("cafe_ask").execute("t2", { body: "now?", to: "quick" }));
    await waitFor(() => root.daemon.thread(two)?.meta.status === "done");
    await new Promise((r) => setTimeout(r, 400));
    await root.stop();
    const newer = await newerDaemon(port);
    await waitFor(() => !!pi.statuses.at(-1)?.includes("newer version"), 20_000);
    pi.setIdle(true);
    await waitFor(() => dispatched.length === 1, 5_000);

    // What pi's reload does: the old extension shuts down, the new one starts in the same process.
    const next = fakePi();
    await pi.commands.get("cafe-reload").handler("", { reload: async () => {
      await pi.fire("session_shutdown", { type: "session_shutdown", reason: "reload" }, dir);
      await newer.stop();
      cafe(next.api as any);
      await next.fire("session_start", { type: "session_start", reason: "reload" }, dir);
    } });
    cleanup.push(() => next.fire("session_shutdown", { type: "session_shutdown", reason: "quit" }, dir));
    const back = await daemon();
    await waitFor(() => back.daemon.registry.all().some((r) => r.name === "widgets" && r.agentId === agentId && r.status !== "offline"), 20_000);
    const replies = (threadId: string) => next.sent.filter((m) => m.message.customType === "cafe-reply" && m.message.details.threadId === threadId);
    await waitFor(() => replies(two).length === 1, 10_000);
    expect(replies(two)[0]).toMatchObject({ message: { content: expect.stringContaining("quick answer") }, options: { triggerTurn: true } });
    await waitFor(() => back.daemon.registry.all().some((r) => r.name === "slow" && r.status !== "offline"), 10_000);
    answer();
    await waitFor(() => replies(one).length > 0, 15_000);
    await new Promise((r) => setTimeout(r, 500));
    expect(replies(one).filter((m) => m.options.triggerTurn)).toHaveLength(1);
    expect(replies(one)[0]!.message.content).toContain("answer to how long?");
    expect(replies(two)).toHaveLength(1);
    expect(process.env.CAFE_RELOADS).toBeUndefined();
  }, 60_000);

  it.each(["reload", "new"])("an Order it had not started runs after the reload, but not in another conversation (%s)", async (reason) => {
    const port = await freePort();
    const home = tempDir(cleanup);
    const daemon = async () => { const d = await startDaemon("root", { home, mode: "root", config: { port } }); cleanup.push(d.stop); return d; };
    const root = await daemon();
    vi.stubEnv("CAFE_TOKEN", "t0k");
    const { pi, dir, dispatched } = await refused("pi", false, root.addr, "role: barista\ndescription: w\n");
    await waitFor(() => root.daemon.registry.all().some((r) => r.name === "widgets"));
    const { agentId } = root.daemon.registry.all().find((r) => r.name === "widgets")!;
    const c = await customer(root.addr);
    const o = await c.ask({ body: "queued question", to: "widgets" });
    await waitFor(() => root.daemon.thread(o.threadId)?.meta.status === "working" || !!pi.statuses.at(-1)?.includes("waiting"));
    c.close();
    await root.stop();
    const newer = await newerDaemon(port);
    await waitFor(() => !!pi.statuses.at(-1)?.includes("newer version"), 20_000);
    pi.setIdle(true);
    await waitFor(() => dispatched.length === 1, 5_000);
    expect(orders(pi)).toHaveLength(0);
    const next = fakePi();
    const start = async () => {
      await pi.fire("session_shutdown", { type: "session_shutdown", reason }, dir);
      await newer.stop();
      cafe(next.api as any);
      await next.fire("session_start", { type: "session_start", reason }, dir);
    };
    // "new": pi refuses to reload, and the person starts another conversation before the next attempt.
    const reload = reason === "reload" ? start : async () => { throw new Error("Wait for compaction to finish before reloading."); };
    await pi.commands.get("cafe-reload").handler("", { reload }).catch(() => {});
    if (reason === "new") await start();
    cleanup.push(() => next.fire("session_shutdown", { type: "session_shutdown", reason: "quit" }, dir));
    const back = await daemon();
    const online = () => back.daemon.registry.all().find((r) => r.name === "widgets" && r.status !== "offline");
    await waitFor(() => !!online(), 20_000);
    if (reason === "new") {
      expect(online()!.agentId).not.toBe(agentId);
      expect(orders(next)).toHaveLength(0);
      return;
    }
    expect(online()!.agentId).toBe(agentId);
    await waitFor(() => orders(next).length === 1, 5_000);
    expect(orders(next)[0]!.message.content).toContain("queued question");
    expect(back.daemon.thread(o.threadId)?.meta.status).not.toBe("failed");
  }, 60_000);

  it("can still report a delegated child that finished before the reload", async () => {
    const root = await startDaemon("root", { mode: "root" });
    cleanup.push(root.stop);
    vi.stubEnv("CAFE_TOKEN", "t0k");
    const { pi, dir } = await refused("pi", true, root.addr);
    await pi.fire("session_shutdown", { type: "session_shutdown", reason: "reload" }, dir);
    (globalThis as any)[Symbol.for("cafe.pi-reload")] = {
      v: 1, asked: [], reports: [], lastAsked: [], wakes: [], queue: [], observed: { failed: [], waiting: [], seenOrders: [], seenWaits: [] },
      delegations: [{ parentThreadId: "PARENT", parentOrderId: "PO", childThreadId: "CHILD", wokeAt: Date.now(), closed: true }], lastDelegationWake: "CHILD",
    };
    const next = fakePi();
    cafe(next.api as any);
    await next.fire("session_start", { type: "session_start", reason: "reload" }, dir);
    cleanup.push(() => next.fire("session_shutdown", { type: "session_shutdown", reason: "quit" }, dir));
    // The daemon does not know this made-up parent: the point is that the report is addressed to it.
    await expect(next.tools.get("cafe_reply").execute("x", { finalResult: true, text: "done" })).rejects.not.toThrow("no delegated task to report");
  }, 20_000);

  it.each([
    ["the old daemon is back after a reload", "1", PROTOCOL_VERSION - 1],
    ["pi never reloads", "3", PROTOCOL_VERSION + 1],
  ])("keeps dialling when %s", async (_title, attempts, protocolVersion) => {
    process.env.CAFE_RELOADS = attempts;
    const d = await newerDaemon(0, protocolVersion);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true, advanceTimeDelta: 20 });
    const { pi, dispatched } = await refused("pi", true, d.addr);
    if (attempts === "3") {
      await vi.advanceTimersByTimeAsync(5 * 60_000 + 100);
      expect(dispatched).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(11_000);
    }
    const seen = d.hellos.length;
    for (let i = 0; i < 100 && d.hellos.length < seen + 2; i++) await vi.advanceTimersByTimeAsync(500);
    expect(d.hellos.length).toBeGreaterThanOrEqual(seen + 2);
    // Out of attempts, it is an old session a person must restart: the daemon lists it.
    if (attempts === "3") expect(d.hellos.at(-1).replacesItself).toBeUndefined();
    expect(pi.statuses.at(-1)).toContain("restart this session");
  }, 40_000);

  it("oh-my-pi cannot reload an extension: it asks the person", async () => {
    const { pi, dispatched } = await refused("omp", true);
    await waitFor(() => !!pi.statuses.at(-1)?.includes("restart this session"));
    expect(pi.commands.has("cafe-reload")).toBe(false);
    expect(dispatched).toEqual([]);
  });
});
