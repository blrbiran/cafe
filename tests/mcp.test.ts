import { spawn } from "node:child_process";
import { once } from "node:events";
import { PassThrough } from "node:stream";
import { createInterface } from "node:readline";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_THREAD_PAGE } from "@cafe/protocol";
import { runCafe } from "./cli-runner.ts";
import { keepAlive } from "@cafe/protocol/client";
import { randomUUID } from "node:crypto";
import { runMcp } from "../packages/cli/src/mcp.ts";
import { barista, customer, identity, startDaemon, untilClosed, waitFor, useCleanup } from "./helpers.ts";

const CAFE = join(dirname(fileURLToPath(import.meta.url)), "..", "packages", "cli", "bin", "cafe.js");

const cleanup = useCleanup();

/** An MCP client over in-memory streams talking to runMcp. */
function mcpClient(base: string, maxWaitS?: number, operatorKey?: string) {
  const input = new PassThrough();
  const output = new PassThrough();
  const done = runMcp({ base, token: "t0k", version: "test", input, output, maxWaitS, operatorKey });
  cleanup.push(async () => {
    input.end();
    await done;
  });
  const pending = new Map<number, (m: any) => void>();
  createInterface({ input: output }).on("line", (l) => {
    const m = JSON.parse(l);
    pending.get(m.id)?.(m);
  });
  let id = 0;
  const request = (method: string, params?: unknown) =>
    new Promise<any>((resolve) => {
      const i = ++id;
      pending.set(i, resolve);
      input.write(`${JSON.stringify({ jsonrpc: "2.0", id: i, method, params })}\n`);
    });
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = await request("tools/call", { name, arguments: args });
    return { text: r.result.content[0].text as string, isError: !!r.result.isError };
  };
  return { request, call, notify: (method: string) => input.write(`${JSON.stringify({ jsonrpc: "2.0", method })}\n`) };
}

async function network() {
  const root = await startDaemon("root", { mode: "root" });
  cleanup.push(root.stop);
  const echo = await barista(root.addr, identity("echo", { description: "echoes questions" }));
  cleanup.push(() => echo.client.close());
  const slow = await barista(root.addr, identity("slow", { description: "takes its time" }), async (h) => {
    await h.ack();
    const stop = keepAlive(h, 50);
    await new Promise((r) => setTimeout(r, 1200));
    stop();
    await h.reply(`slow answer to ${h.order.body}`);
  });
  cleanup.push(() => slow.client.close());
  return { root, base: `http://${root.addr}` };
}

describe("cafe mcp", () => {
  it("handshakes, lists tools, and the customer is named after the MCP client", async () => {
    const { base, root } = await network();
    const m = mcpClient(base);
    const init = await m.request("initialize", { protocolVersion: "2025-06-18", clientInfo: { name: "claude-code", version: "2" }, capabilities: {} });
    expect(init.result).toMatchObject({ protocolVersion: "2025-06-18", serverInfo: { name: "cafe" }, capabilities: { tools: {} } });
    m.notify("notifications/initialized");
    const tools = await m.request("tools/list");
    expect(tools.result.tools.map((t: { name: string }) => t.name)).toEqual(["cafe_agents", "cafe_ask", "cafe_wait", "cafe_cancel"]);
    const operator = mcpClient(base, undefined, readFileSync(join(root.home, "operator.key"), "utf8"));
    await operator.request("initialize", { protocolVersion: "2025-06-18", clientInfo: { name: "operator" }, capabilities: {} });
    expect((await operator.request("tools/list")).result.tools.map((t: { name: string }) => t.name)).toContain("cafe_reply");
    expect((await m.request("ping")).result).toEqual({});
    expect((await m.request("nope/nope")).error.code).toBe(-32601);

    const agents = await m.call("cafe_agents");
    expect(agents.text).toContain("echo#1@root (idle): echoes questions");

    const ask = await m.call("cafe_ask", { question: "ping", to: "echo" });
    expect(ask.isError).toBe(false);
    expect(ask.text).toContain("status: done");
    expect(ask.text).toContain("## echo#1@root\necho says: ping");
    expect(ask.text).toContain("claimed relay (unverified): claude-code@root");
    const threadId = /threadId: (\S+)/.exec(ask.text)![1]!;
    expect(root.daemon.thread(threadId)?.meta.from.address).toBe("claude-code@root");

    const follow = await m.call("cafe_ask", { question: "again", threadId });
    expect(follow.text).toContain("echo says: again");
  });

  it("preserves standalone MCP collect intent", async () => {
    const { base, root } = await network();
    const m = mcpClient(base);
    for (const collect of [undefined, "any", "all"] as const) {
      const ask = await m.call("cafe_ask", { question: "collect test", to: "echo", ...(collect === undefined ? {} : { collect }) });
      expect(ask.isError).toBe(false);
      const threadId = /threadId: (\S+)/.exec(ask.text)![1]!;
      const orderId = /orderId: (\S+)/.exec(ask.text)![1]!;
      const file = root.daemon.thread(threadId)!.meta.file;
      const created = root.daemon.store.readOrderEvents(file, orderId).find(({ event }) => event.type === "order.created")?.event;
      if (created?.type !== "order.created") throw new Error("missing Order creation");
      expect(Object.hasOwn(created.order, "collect")).toBe(collect !== undefined);
      expect(created.order.collect).toBe(collect);
    }
  });

  it("does not let an HTTP MCP client claim Barista parent-link authority", async () => {
    const { base } = await network();
    const m = mcpClient(base);
    await m.request("initialize", { protocolVersion: "2025-06-18", clientInfo: { name: "claude-code", version: "2" }, capabilities: {} });
    const parent = await m.call("cafe_ask", { question: "parent work", to: "echo" });
    expect(parent.isError).toBe(false);
    const threadId = /threadId: (\S+)/.exec(parent.text)![1]!;
    const orderId = /orderId: (\S+)/.exec(parent.text)![1]!;

    const attacker = mcpClient(base);
    await attacker.request("initialize", { protocolVersion: "2025-06-18", clientInfo: { name: "second-mcp-caller" }, capabilities: {} });
    const forged = await attacker.call("cafe_ask", { question: "unverified linked child", to: "echo", parent_order_id: orderId, parent_thread_id: threadId });
    expect(forged.isError).toBe(true);
    expect(forged.text).toContain("not_owner");
    expect(forged.text).toContain("agent-origin parent");
    expect(forged.text).toContain("registered Barista runtime");
    expect(forged.text).not.toContain("open the conversation on its original Host with the client that asked the question");
    const forgedEscalation = await attacker.call("cafe_ask", { question: "unverified escalation", to: "echo", parent_order_id: orderId, parent_thread_id: threadId, escalate: true });
    expect(forgedEscalation.isError).toBe(true);
    expect(forgedEscalation.text).toContain("not_a_target");
    expect(forgedEscalation.text).toContain("registered Barista that received the parent Order");
  });

  it("guides an MCP follow-up that inherits linked parent authority requirements", async () => {
    const { base, root } = await network();
    let childThreadId: string | undefined;
    const lead = await barista(root.addr, identity("lead"), async (h) => {
      const child = await lead.client.ask({ body: "check the parser", to: "echo", parentThreadId: h.order.threadId, parentOrderId: h.order.orderId });
      childThreadId = child.threadId;
      await h.reply("assigned");
    });
    cleanup.push(() => lead.client.close());
    const owner = await customer(root.addr);
    cleanup.push(() => owner.close());
    const parent = await owner.ask({ body: "review the release", to: "lead" });
    await untilClosed(owner, parent.threadId, parent.orderId);
    await waitFor(() => !!childThreadId);

    const result = await mcpClient(base).call("cafe_ask", { question: "continue child work", threadId: childThreadId! });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("not_owner");
    expect(result.text).toContain("human-origin parent");
    expect(result.text).toContain("verified original owner client");
  });

  it("returns an exact cafe_wait call when the answer is slow", async () => {
    const { base, root } = await network();
    const m = mcpClient(base);
    await m.request("initialize", { protocolVersion: "2025-06-18", clientInfo: { name: "codex", version: "1" }, capabilities: {} });
    const ask = await m.call("cafe_ask", { question: "think", to: "slow", wait_seconds: 0.2 });
    expect(ask.text).toContain("status: received");
    const threadId = /^threadId: (\S+)$/m.exec(ask.text)![1]!;
    const orderId = /^orderId: (\S+)$/m.exec(ask.text)![1]!;
    expect(ask.text).toContain(`cafe_wait with threadId "${threadId}" and orderId "${orderId}"`);
    expect(ask.text).toContain("cafe_cancel with the same IDs");
    const wait = await m.call("cafe_wait", { threadId, orderId });
    expect(wait.text).toContain("status: done");
    expect(wait.text).toContain("slow answer to think");
    const wrong = await m.call("cafe_wait", { threadId, orderId: threadId });
    expect(wrong.isError).toBe(true);
    expect(wrong.text).toContain("order_not_in_thread");
    expect(wrong.text).toContain(orderId);

    const next = mcpClient(base);
    await next.request("initialize", { clientInfo: { name: "another-client" } });
    const followUp = await next.call("cafe_ask", { question: "next turn", threadId, to: "echo" });
    expect(followUp.text).toContain("claimed relay (unverified): another-client@root");
    const latest = root.daemon.thread(threadId)!.meta;
    for (let i = 0; i < 205; i++) {
      root.daemon.store.appendEvent(latest.file, {
        eventId: randomUUID(), threadId, orderId: latest.orderId, host: "root", at: Date.now(),
        event: { type: "order.replied", agentId: "fixture", text: "newer turn history", final: false },
      });
    }
    expect(root.daemon.thread(threadId)!.events.some((event) => event.orderId === orderId)).toBe(false);
    const original = await m.call("cafe_wait", { threadId, orderId });
    expect(original.text).toContain("slow answer to think");
    expect(original.text).toContain("claimed relay (unverified): codex@root");
    expect(original.text).not.toContain("another-client@root");
  });

  it("reports a page-external collect-all answer while the other recipient is still working", async () => {
    const root = await startDaemon("open-wait", { mode: "root" });
    cleanup.push(root.stop);
    let finishSlow!: () => void;
    const held = new Promise<void>((resolve) => { finishSlow = resolve; });
    const slow = await barista(root.addr, identity("held"), async (h) => {
      await h.ack();
      const stop = keepAlive(h, 50);
      try { await held; await h.reply("late conclusion"); } finally { stop(); }
    });
    const fast = await barista(root.addr, identity("fast"), async (h) => { await h.ack(); await h.reply("early conclusion ☕"); });
    cleanup.push(() => { finishSlow(); slow.client.close(); fast.client.close(); });
    const c = await customer(root.addr);
    cleanup.push(() => c.close());
    const { threadId, orderId } = await c.ask({ body: "two answers", collect: "all", broadcast: true });
    const file = root.daemon.thread(threadId)!.meta.file;
    await waitFor(() => root.daemon.store.readOrderEvents(file, orderId).some((env) => env.event.type === "order.replied" && env.event.final));
    for (let i = 0; i <= DEFAULT_THREAD_PAGE; i++) root.daemon.store.appendEvent(file, {
      eventId: randomUUID(), threadId, orderId, host: "open-wait", at: Date.now(),
      event: { type: "order.replied", agentId: slow.rec.agentId, text: "working on it", final: false },
    });
    expect(root.daemon.thread(threadId)!.events.some(({ event }) => event.type === "order.replied" && event.final)).toBe(false);
    expect(root.daemon.closingEvent(threadId, orderId)).toBeUndefined();
    const wait = await mcpClient(`http://${root.addr}`).call("cafe_wait", { threadId, orderId, wait_seconds: 0.35 });
    expect(wait.isError).toBe(false);
    expect(wait.text.match(/early conclusion ☕/g)).toHaveLength(1);
    expect(wait.text).toContain("An answer arrived; this Order is still open.");
    expect(wait.text).not.toContain("Not answered yet");
    expect(root.daemon.closingEvent(threadId, orderId)).toBeUndefined();

    const cli = spawn(process.execPath, [CAFE, "wait", threadId, "--order", orderId], {
      env: { ...process.env, CAFE_DAEMON: root.addr, CAFE_HOME: root.home, CAFE_TOKEN: "t0k" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const exited = once(cli, "exit");
    cleanup.push(async () => { if (cli.exitCode === null && cli.signalCode === null) cli.kill("SIGTERM"); await exited; });
    let out = "";
    cli.stdout.setEncoding("utf8").on("data", (text) => { out += text; });
    await waitFor(() => out.includes("early conclusion ☕") || cli.exitCode !== null, 5_000);
    expect(out).toContain("early conclusion ☕");
    expect(root.daemon.closingEvent(threadId, orderId)).toBeUndefined();
    finishSlow();
    expect(await exited).toEqual([0, null]);
    expect(out.match(/early conclusion ☕/g)).toHaveLength(1);
    expect(out).toContain("late conclusion");
  });

  it("reads failures from the selected Order after two failed turns (#347)", async () => {
    const { base, root } = await network();
    const moduleFailure = "model_error (module load failure); the raw error is in the runtime log";
    const laterFailure = "model_error (network failure reaching the provider)";
    const worker = await barista(root.addr, identity("worker"), async (h) => {
      await h.ack();
      await h.decline(h.order.turn === 1 ? moduleFailure : laterFailure, {
        unavailable: true, ...(h.order.turn === 2 ? { started: true } : {}),
      });
    });
    cleanup.push(() => worker.client.close());
    const m = mcpClient(base);
    const first = await m.call("cafe_ask", { question: "first turn", to: "worker" });
    expect(first.isError).toBe(true);
    const threadId = /^threadId: (\S+)$/m.exec(first.text)![1]!;
    const orderId = /^orderId: (\S+)$/m.exec(first.text)![1]!;
    const file = root.daemon.thread(threadId)!.meta.file;
    const decline = root.daemon.store.readOrderEvents(file, orderId).find(({ event }) => event.type === "order.declined")!;
    const { originHost: _host, originSeq: _seq, ...original } = decline;
    const repeatedId = randomUUID();
    root.daemon.store.appendEvent(file, { ...original, eventId: repeatedId });
    const occurrences = (text: string) => text.split(moduleFailure).length - 1;
    expect.soft(occurrences(first.text)).toBe(1);
    // The bounded stream stops at the close and has only the first of these same-text events.
    const recent = await m.call("cafe_wait", { threadId, orderId });
    expect.soft(occurrences(recent.text)).toBe(2);

    const second = await m.call("cafe_ask", { question: "second turn", threadId, to: "worker" });
    expect(second.isError).toBe(true);
    const secondId = /^orderId: (\S+)$/m.exec(second.text)![1]!;
    root.daemon.store.group(() => {
      for (let i = 0; i < DEFAULT_THREAD_PAGE; i++) {
        root.daemon.store.appendEvent(file, {
          eventId: randomUUID(), threadId, orderId: secondId, host: "root", at: Date.now(),
          event: { type: "order.replied", agentId: worker.rec.agentId, text: "later turn history", final: false },
        });
      }
    });
    const page = root.daemon.thread(threadId)!.events;
    expect(page).toHaveLength(DEFAULT_THREAD_PAGE);
    expect(page.every(({ orderId, event }) => orderId === secondId && event.type === "order.replied")).toBe(true);

    const read = vi.spyOn(root.daemon.store, "readOrderEvents");
    const old = await m.call("cafe_wait", { threadId, orderId });
    expect(old.isError).toBe(true);
    expect.soft(occurrences(old.text)).toBe(2);
    expect(old.text).not.toContain(laterFailure);
    expect(old.text).not.toMatch(/not started|it had started/);
    expect(read).toHaveBeenCalledExactlyOnceWith(file, orderId);
    read.mockRestore();

    const latest = await m.call("cafe_wait", { threadId, orderId: secondId });
    expect(latest.isError).toBe(true);
    expect(latest.text).toContain(`${laterFailure} (it had started before it stopped: review the thread before sending it again)`);
    expect(latest.text).not.toContain(moduleFailure);

    const opts = { home: root.home, addr: root.addr };
    const [plain, json, waited, waitedJson] = await Promise.all([
      runCafe(["thread", threadId, "--order", orderId], opts),
      runCafe(["--json", "thread", threadId, "--order", orderId], opts),
      runCafe(["wait", threadId, "--order", orderId], opts),
      runCafe(["--json", "wait", threadId, "--order", orderId], opts),
    ]);
    expect(waited.status, waited.stderr).toBe(1);
    expect.soft(occurrences(waited.stdout)).toBe(2);
    expect(waited.stdout).not.toContain(laterFailure);
    expect(waitedJson.status, waitedJson.stderr).toBe(1);
    expect.soft(JSON.parse(waitedJson.stdout).failures).toEqual(JSON.parse(json.stdout).failures);
    expect(plain.status, plain.stderr).toBe(0);
    expect.soft(occurrences(plain.stdout)).toBe(2);
    expect(plain.stdout).not.toContain(laterFailure);
    expect(plain.stdout).not.toMatch(/not started|it had started/);
    expect(json.status, json.stderr).toBe(0);
    const result = JSON.parse(json.stdout);
    expect(result).toMatchObject({ threadId, orderId, order: { body: "first turn" }, replies: [], reports: [] });
    expect.soft(result.failures).toEqual([decline.eventId, repeatedId].map((eventId) => ({
      type: "order.declined", agentId: worker.rec.agentId, reason: moduleFailure, unavailable: true, at: decline.at, eventId,
    })));
  });

  it("shows an existing result report when waiting on a closed Order", async () => {
    const { base, root } = await network();
    const lead = await barista(root.addr, identity("lead"), (h) => h.reply("Assigned"));
    cleanup.push(() => lead.client.close());
    const order = await root.daemon.createOrder({ kind: "order", body: "Review the release", to: "lead" });
    await waitFor(() => root.daemon.thread(order.threadId)?.meta.status === "done");
    await lead.client.report({ threadId: order.threadId, orderId: order.orderId, text: "All checks passed" });

    const result = await mcpClient(base).call("cafe_wait", { threadId: order.threadId, orderId: order.orderId });
    expect(result.isError).toBe(false);
    expect(result.text).toContain("## lead#1@root (result report)\nAll checks passed");
  });

  it("reports declines and unknown agents as tool errors, and caps wait_seconds", async () => {
    const { base, root } = await network();
    const m = mcpClient(base, 1);
    await m.request("initialize", { clientInfo: { name: "x" } });
    const none = await m.call("cafe_ask", { question: "hello", to: "nobody-here" });
    expect(none.isError).toBe(true);
    // An immediate routing failure is reported as one, not as a thread that later failed.
    expect(none.text).toMatch(/Not delivered.*unknown_team/);
    const missing = await m.call("cafe_ask", {});
    expect(missing).toEqual({ text: "question is required", isError: true });
    // #265: a target that does not answer until released. Only the 1 s cap can return the call
    // (50 s would outlast the test), so the cap is shown by cause, not by a wall-clock bound.
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const held = await barista(root.addr, identity("held"), async (h) => {
      await h.ack();
      const stop = keepAlive(h, 50);
      await gate;
      stop();
    });
    cleanup.push(() => { release(); held.client.close(); });
    const capped = await m.call("cafe_ask", { question: "think", to: "held", wait_seconds: 50 });
    expect(capped.text).toContain("status: received");
    const threadId = /threadId: (\S+)/.exec(capped.text)![1]!;
    expect((await m.call("cafe_cancel", { threadId })).text).toBe(`cancelled ${threadId}`);
  });

  it("`cafe mcp` speaks MCP on stdio; `cafe mcp install --dry-run` prints the registration commands", async () => {
    const { root } = await network();
    const child = spawn(process.execPath, [CAFE, "mcp"], { env: { ...process.env, CAFE_HOME: root.home, CAFE_DAEMON: root.addr, CAFE_TOKEN: "t0k" }, stdio: ["pipe", "pipe", "inherit"] });
    cleanup.push(() => void child.kill());
    const lines = createInterface({ input: child.stdout! });
    const next = () => new Promise<any>((r) => lines.once("line", (l) => r(JSON.parse(l))));
    child.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { clientInfo: { name: "t" } } })}\n`);
    expect((await next()).result.serverInfo.name).toBe("cafe");
    child.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "cafe_ask", arguments: { question: "hi", to: "echo" } } })}\n`);
    expect((await next()).result.content[0].text).toContain("echo says: hi");

    const install = spawn(process.execPath, [CAFE, "--json", "mcp", "install", "--dry-run"], { stdio: ["ignore", "pipe", "inherit"] });
    let out = "";
    install.stdout!.on("data", (d) => (out += d));
    await new Promise((r) => install.on("close", r));
    const res = JSON.parse(out);
    expect(res.map((r: { client: string }) => r.client)).toEqual(["claude", "codex"]);
    expect(res[0].command).toMatch(/^claude mcp add --scope user cafe -- \S+ \S+cafe\.js mcp$/);
    expect(res[1].command).toMatch(/^codex mcp add cafe -- /);
  });
});
