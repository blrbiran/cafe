import { PassThrough } from "node:stream";
import { createInterface } from "node:readline";
import { describe, expect, it } from "vitest";
import { keepAlive } from "@cafe/protocol/client";
import { runMcp } from "../packages/cli/src/mcp.ts";
import { barista, identity, startDaemon, untilClosed, useCleanup } from "./helpers.ts";

// #120 (round 60): cafe_ask returned "Ask a follow-up" the moment the front door closed its Order
// after delegating; the result report that followed never reached the caller. It now waits for the
// report within the same wait budget, and says the work is still running when the budget ends.
const cleanup = useCleanup();

function mcpClient(base: string, maxWaitS: number) {
  const input = new PassThrough();
  const output = new PassThrough();
  const done = runMcp({ base, token: "t0k", version: "test", input, output, maxWaitS });
  cleanup.push(async () => { input.end(); await done; });
  const pending = new Map<number, (m: any) => void>();
  createInterface({ input: output }).on("line", (l) => { const m = JSON.parse(l); pending.get(m.id)?.(m); });
  let id = 0;
  return async (name: string, args: Record<string, unknown>) => {
    const i = ++id;
    const r = await new Promise<any>((resolve) => {
      pending.set(i, resolve);
      input.write(`${JSON.stringify({ jsonrpc: "2.0", id: i, method: "tools/call", params: { name, arguments: args } })}\n`);
    });
    return { text: r.result.content[0].text as string, isError: !!r.result.isError };
  };
}

describe("cafe_ask waits for a delegated task's report (#120)", () => {
  // An MCP caller is agent-origin, so by the round-37 projection its task is "done" once the linked
  // work closes (only a person's task enters awaiting_report). The wait therefore covers the linked
  // work itself: cafe_ask does not return "ask a follow-up" while the delegated task still runs.
  it("keeps waiting while the delegated work runs, then returns", async () => {
    process.env.CAFE_TEST_REPORT_POLL_MS = "50";
    cleanup.push(() => { delete process.env.CAFE_TEST_REPORT_POLL_MS; });
    const d = await startDaemon("mcp120", { mode: "root" });
    cleanup.push(d.stop);
    const dev = await barista(d.addr, identity("dev"), async (h) => {
      await h.ack();
      const stop = keepAlive(h, 100);
      await new Promise((r) => setTimeout(r, 600));
      stop();
      await h.reply("implemented it");
    });
    cleanup.push(() => dev.client.close());
    let lead!: Awaited<ReturnType<typeof barista>>;
    lead = await barista(d.addr, identity("lead"), async (h) => {
      await h.ack();
      await lead.client.ask({ body: "implement it", to: "dev", parentThreadId: h.order.threadId, parentOrderId: h.order.orderId });
      await h.reply("delegated to dev", true);
    });
    cleanup.push(() => lead.client.close());

    const call = mcpClient(`http://${d.addr}`, 3);
    const started = Date.now();
    const r = await call("cafe_ask", { question: "build the feature", to: "lead", wait_seconds: 3 });
    expect(Date.now() - started).toBeGreaterThanOrEqual(550);
    expect(r.text).toMatch(/delegated to dev/);
    // v4-22 rev.3: the child finished, the front door never reported — an MCP asker waits for the
    // report like a person does, and is told only the report is missing (not "still running").
    expect(r.text).not.toMatch(/still running/);
    expect(r.text).toMatch(/delegated work finished, but its result report is not in yet/);
    expect(r.isError).toBe(false);
  });

  it("names a failed child by both IDs in a closed parent result", async () => {
    const d = await startDaemon("mcp-linked-failure", { mode: "root" });
    cleanup.push(d.stop);
    const dev = await barista(d.addr, identity("dev"), async (h) => { await h.ack(); await h.decline("review blocked"); });
    cleanup.push(() => dev.client.close());
    let child: { threadId: string; orderId: string } | undefined;
    const lead = await barista(d.addr, identity("lead"), async (h) => {
      await h.ack();
      child = await lead.client.ask({ body: "review", to: "dev", parentThreadId: h.order.threadId, parentOrderId: h.order.orderId });
      await untilClosed(lead.client, child.threadId, child.orderId);
      await h.reply("delegated to dev");
    });
    cleanup.push(() => lead.client.close());
    const r = await mcpClient(`http://${d.addr}`, 1)("cafe_ask", { question: "request review", to: "lead", wait_seconds: 1 });
    expect(child).toBeDefined();
    expect(r.text).toContain(`Linked task ${child!.threadId} / Order ${child!.orderId} did not answer (failed).`);
  });

  // v4-22 rev.3: after the work finished, an MCP asker waits for the report only up to the grace.
  it("stops waiting for a missing report at the grace, not at the end of wait_seconds", async () => {
    process.env.CAFE_TEST_REPORT_POLL_MS = "50";
    process.env.CAFE_TEST_REPORT_GRACE_MS = "300";
    cleanup.push(() => { delete process.env.CAFE_TEST_REPORT_POLL_MS; delete process.env.CAFE_TEST_REPORT_GRACE_MS; });
    const d = await startDaemon("mcp120g", { mode: "root" });
    cleanup.push(d.stop);
    const dev = await barista(d.addr, identity("dev"), async (h) => { await h.ack(); await h.reply("implemented it"); });
    cleanup.push(() => dev.client.close());
    let lead!: Awaited<ReturnType<typeof barista>>;
    lead = await barista(d.addr, identity("lead"), async (h) => {
      await h.ack();
      await lead.client.ask({ body: "implement it", to: "dev", parentThreadId: h.order.threadId, parentOrderId: h.order.orderId });
      await h.reply("delegated to dev", true);
    });
    cleanup.push(() => lead.client.close());
    const call = mcpClient(`http://${d.addr}`, 20);
    const started = Date.now();
    const r = await call("cafe_ask", { question: "build the feature", to: "lead", wait_seconds: 20 });
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(r.text).toMatch(/delegated work finished, but its result report is not in yet/);
  });

  it("says the delegated work is still running when the wait budget ends", async () => {
    process.env.CAFE_TEST_REPORT_POLL_MS = "50";
    cleanup.push(() => { delete process.env.CAFE_TEST_REPORT_POLL_MS; });
    const d = await startDaemon("mcp120b", { mode: "root" });
    cleanup.push(d.stop);
    // Still working: it heartbeats and never answers inside the 2 s budget.
    const dev = await barista(d.addr, identity("dev"), async (h) => { await h.ack(); keepAlive(h, 100); });
    cleanup.push(() => dev.client.close());
    let lead!: Awaited<ReturnType<typeof barista>>;
    lead = await barista(d.addr, identity("lead"), async (h) => {
      await h.ack();
      await lead.client.ask({ body: "slow work", to: "dev", parentThreadId: h.order.threadId, parentOrderId: h.order.orderId, deadlineMs: 60_000 });
      await h.reply("delegated to dev", true);
    });
    cleanup.push(() => lead.client.close());
    const call = mcpClient(`http://${d.addr}`, 2);
    const r = await call("cafe_ask", { question: "build the feature", to: "lead", wait_seconds: 2 });
    expect(r.text, r.text).toMatch(/delegated and is still running/);
    const threadId = /^threadId: (\S+)$/m.exec(r.text)?.[1];
    const orderId = /^orderId: (\S+)$/m.exec(r.text)?.[1];
    expect(threadId).toBeTruthy();
    expect(orderId).toBeTruthy();
    expect(r.text).toContain(`cafe_wait with threadId "${threadId}" and orderId "${orderId}"`);
    expect(r.text).not.toMatch(/Ask a follow-up/);
  });
});
