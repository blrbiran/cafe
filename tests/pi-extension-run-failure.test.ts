import { DIALOG_LIMIT_COMMAND, Methods } from "@cafe/protocol";
import { CafeClient } from "@cafe/protocol/client";
import { Peer, RpcError } from "@cafe/protocol/peer";
import { describe, expect, it, vi } from "vitest";
import { untilClosed, waitFor } from "./helpers.ts";
import { asCustom, assistant, orders, usePiExtensionFixture } from "./harness/pi-extension.ts";

// #347: a run that ends with `stopReason: "error"` used to be recorded as "no answer produced",
// the same as a normal run that wrote nothing. The runtime's own failure evidence never left the
// worker log, and an interim answer could be promoted to final silently.
let dir: string;
const { setup } = usePiExtensionFixture((cwd) => { dir = cwd; });

type Host = "pi" | "omp";
const errorAssistant = (errorMessage?: string) => ({
  role: "assistant", content: [] as unknown[], stopReason: "error",
  ...(errorMessage === undefined ? {} : { errorMessage }),
});

async function endRun(pi: Awaited<ReturnType<typeof setup>>["pi"], host: Host, messages: unknown[], aborted = false): Promise<void> {
  await pi.fire("agent_start", { type: "agent_start" }, dir);
  for (const message of messages) await pi.fire("message_end", { type: "message_end", message }, dir);
  await pi.fire("agent_end", { type: "agent_end", messages }, dir);
  // oh-my-pi has no agent_settled: agent_end ends the run.
  if (host === "pi") await pi.fire("agent_settled", { type: "agent_settled", aborted }, dir);
}

describe("pi extension run failure evidence (#347, #484, #494)", () => {
  it.each(["pi", "omp"] as const)("declines a headless abort without claiming dialog trouble or prior work (%s)", async (host) => {
    process.env.CAFE_HOST_AGENT = host;
    const { pi, c } = await setup();
    const order = await c.ask({ body: "check the tests", to: "widgets@root" });
    await waitFor(() => orders(pi).length === 1);
    const closed = untilClosed(c, order.threadId, order.orderId);
    await endRun(pi, host, [asCustom(orders(pi)[0]!), { role: "assistant", content: [], stopReason: "aborted" }], true);
    const events = await closed;
    const decline = events.find(({ event }) => event.type === "order.declined")?.event;
    expect(decline).toMatchObject({ unavailable: true, reason: expect.stringMatching(/interrupted/i) });
    expect(decline).not.toHaveProperty("started");
    expect(decline).not.toMatchObject({ reason: expect.stringMatching(/dialog/i) });
  });

  it.each(["pi", "omp"] as const)("records the dialog limit on the Order it stopped, not on the next one (%s, #495)", async (host) => {
    process.env.CAFE_HOST_AGENT = host;
    process.env.CAFE_HEADLESS = "1";
    try {
      const { pi, c } = await setup();
      const reasonOf = async (n: number, limit?: "before the run" | "during the run") => {
        const order = await c.ask({ body: "check the tests", to: "widgets@root" });
        await waitFor(() => orders(pi).length === n);
        const closed = untilClosed(c, order.threadId, order.orderId);
        // An Order that is only injected is not the one that opened the dialogs.
        if (limit === "during the run") await pi.fire("message_end", { type: "message_end", message: asCustom(orders(pi)[n - 1]!) }, dir);
        if (limit) await pi.runCommand(DIALOG_LIMIT_COMMAND, "10", dir);
        await endRun(pi, host, [asCustom(orders(pi)[n - 1]!), { role: "assistant", content: [], stopReason: "aborted" }], true);
        const decline = (await closed).find(({ event }) => event.type === "order.declined")?.event;
        return decline?.type === "order.declined" ? decline.reason : undefined;
      };
      expect(await reasonOf(1, "during the run")).toMatch(/^dialog_limit \(.*10 dialogs/);
      expect(await reasonOf(2)).toMatch(/interrupted/);
      expect(await reasonOf(3, "before the run")).toMatch(/interrupted/);
    } finally {
      delete process.env.CAFE_HEADLESS;
    }
  });

  it.each(["pi", "omp"] as const)("keeps real progress on an aborted run as interim only (%s)", async (host) => {
    process.env.CAFE_HOST_AGENT = host;
    const { pi, c } = await setup();
    const order = await c.ask({ body: "check the tests", to: "widgets@root" });
    await waitFor(() => orders(pi).length === 1);
    const closed = untilClosed(c, order.threadId, order.orderId);
    const partial = "The parser tests passed. The integration suite is still running.";
    await endRun(pi, host, [asCustom(orders(pi)[0]!), { ...assistant(partial), stopReason: "aborted" }], true);
    const events = await closed;
    expect(events.filter(({ event }) => event.type === "order.replied").map(({ event }) => event)).toMatchObject([
      { final: false, text: partial },
    ]);
    expect(events.find(({ event }) => event.type === "order.declined")?.event).toMatchObject({ unavailable: true, started: true });
  });

  it.each(["pi", "omp"] as const)("does not finalize a tool lead-in at a terminal event (%s)", async (host) => {
    process.env.CAFE_HOST_AGENT = host;
    const { pi, c } = await setup();
    const order = await c.ask({ body: "check the tests", to: "widgets@root" });
    await waitFor(() => orders(pi).length === 1);
    const closed = untilClosed(c, order.threadId, order.orderId);
    await endRun(pi, host, [
      asCustom(orders(pi)[0]!),
      { role: "assistant", stopReason: "toolUse", content: [{ type: "text", text: "I'll run the tests." }, { type: "toolCall", id: "t1", name: "bash", arguments: {} }] },
    ]);
    const events = await closed;
    expect(events.some(({ event }) => event.type === "order.replied")).toBe(false);
    const decline = events.find(({ event }) => event.type === "order.declined")?.event;
    expect(decline).toMatchObject({ unavailable: true });
    expect(decline).not.toHaveProperty("started");
  });

  it.each(["pi", "omp"] as const)("requires an explicit normal stop reason to deliver final text (%s)", async (host) => {
    process.env.CAFE_HOST_AGENT = host;
    const { pi, c } = await setup();
    const order = await c.ask({ body: "check the tests", to: "widgets@root" });
    await waitFor(() => orders(pi).length === 1);
    const closed = untilClosed(c, order.threadId, order.orderId);
    const partial = { role: "assistant", content: [{ type: "text", text: "The parser tests passed." }] };
    await endRun(pi, host, [asCustom(orders(pi)[0]!), partial]);
    const events = await closed;
    expect(events.filter(({ event }) => event.type === "order.replied").map(({ event }) => event)).toMatchObject([
      { final: false, text: "The parser tests passed." },
    ]);
    expect(events.find(({ event }) => event.type === "order.declined")?.event).toMatchObject({ unavailable: true });
  });

  it("saves progress after a short disconnection before the first write", async () => {
    process.env.CAFE_HOST_AGENT = "pi";
    const { pi, c } = await setup();
    const order = await c.ask({ body: "check the tests", to: "widgets@root" });
    await waitFor(() => orders(pi).length === 1);
    const request = Peer.prototype.request;
    const connected = Object.getOwnPropertyDescriptor(CafeClient.prototype, "connected")!.get!;
    let unavailable = true;
    const gap = vi.spyOn(CafeClient.prototype, "connected", "get").mockImplementation(function (this: CafeClient) {
      if (this.record?.name === "widgets" && unavailable) {
        unavailable = false;
        return false;
      }
      return connected.call(this) as boolean;
    });
    const failedWrite = vi.spyOn(Peer.prototype, "request").mockImplementation(async function (this: Peer, method, params, timeoutMs) {
      if (method === Methods.orderReply && unavailable) {
        unavailable = false;
        throw new RpcError("closed", "transport unavailable before send");
      }
      return request.call(this, method, params, timeoutMs);
    });
    try {
      const closed = untilClosed(c, order.threadId, order.orderId);
      await endRun(pi, "pi", [asCustom(orders(pi)[0]!), assistant("The parser passed."), errorAssistant()]);
      expect((await closed).map(({ event }) => event).filter(({ type }) => type === "order.replied")).toMatchObject([{ final: false, text: "The parser passed." }]);
    } finally {
      failedWrite.mockRestore();
      gap.mockRestore();
    }
  });

  it("retries an implicit final that the daemon rejected before it was registered", async () => {
    process.env.CAFE_HOST_AGENT = "pi";
    const { pi, c, root } = await setup();
    const order = await c.ask({ body: "check the tests", to: "widgets@root" });
    await waitFor(() => orders(pi).length === 1);
    const request = Peer.prototype.request;
    let rejected = false;
    const rejectBeforeDispatch = vi.spyOn(Peer.prototype, "request").mockImplementation(async function (this: Peer, method, params, timeoutMs) {
      if (method === Methods.orderReply && !rejected) {
        rejected = true;
        throw new RpcError("not_registered", "registration is still completing");
      }
      return request.call(this, method, params, timeoutMs);
    });
    try {
      await endRun(pi, "pi", [asCustom(orders(pi)[0]!), assistant("All tests passed.")]);
      expect(root.daemon.thread(order.threadId)?.events.filter(({ event }) => event.type === "order.replied").map(({ event }) => event)).toMatchObject([
        { final: true, text: "All tests passed." },
      ]);
    } finally {
      rejectBeforeDispatch.mockRestore();
    }
  });

  it("preserves an implicit final that committed before its response was lost", async () => {
    process.env.CAFE_HOST_AGENT = "pi";
    const { pi, c, root } = await setup();
    const order = await c.ask({ body: "check the tests", to: "widgets@root" });
    await waitFor(() => orders(pi).length === 1);
    const request = Peer.prototype.request;
    let dropped = false;
    const dropReceipt = vi.spyOn(Peer.prototype, "request").mockImplementation(async function (this: Peer, method, params, timeoutMs) {
      const response = await request.call(this, method, params, timeoutMs);
      if (method === Methods.orderReply && !dropped) {
        dropped = true;
        throw new RpcError("closed", "connection closed after commit");
      }
      return response;
    });
    try {
      const closed = untilClosed(c, order.threadId, order.orderId);
      await endRun(pi, "pi", [asCustom(orders(pi)[0]!), assistant("All tests passed.")]);
      await closed;
      const events = root.daemon.thread(order.threadId)?.events.map(({ event }) => event);
      expect(events?.filter(({ type }) => type === "order.replied")).toMatchObject([{ final: true, text: "All tests passed." }]);
      expect(events?.some(({ type }) => type === "order.declined")).toBe(false);
    } finally {
      dropReceipt.mockRestore();
    }
  });

  it.each([true, false])("does not finalize an OMP loop that announced a continuation (next start: %s)", async (nextStart) => {
    process.env.CAFE_HOST_AGENT = "omp";
    const { pi, c } = await setup();
    const order = await c.ask({ body: "check the tests", to: "widgets@root" });
    await waitFor(() => orders(pi).length === 1);
    const closed = untilClosed(c, order.threadId, order.orderId);
    const messages = [asCustom(orders(pi)[0]!), { ...assistant("The first suite passed."), timestamp: Date.now() }];
    await pi.fire("agent_start", { type: "agent_start" }, dir);
    for (const message of messages) await pi.fire("message_end", { type: "message_end", message }, dir);
    await pi.fire("agent_end", { type: "agent_end", willContinue: true, messages }, dir);
    if (nextStart) await pi.fire("agent_start", { type: "agent_start" }, dir);
    await pi.fire("agent_end", { type: "agent_end", messages: structuredClone(messages) }, dir);
    const events = await closed;
    expect(events.filter(({ event }) => event.type === "order.replied").map(({ event }) => event)).toMatchObject([
      { final: false, text: "The first suite passed." },
    ]);
    expect(events.find(({ event }) => event.type === "order.declined")?.event).toMatchObject({ unavailable: true });
  });

  it.each(["pi", "omp"] as const)("does not infer started from synthetic tool events (%s)", async (host) => {
    process.env.CAFE_HOST_AGENT = host;
    const { pi, c } = await setup();
    const order = await c.ask({ body: "check the tests", to: "widgets@root" });
    await waitFor(() => orders(pi).length === 1);
    const closed = untilClosed(c, order.threadId, order.orderId);
    const prompt = asCustom(orders(pi)[0]!);
    const error = errorAssistant();
    await pi.fire("agent_start", { type: "agent_start" }, dir);
    await pi.fire("message_end", { type: "message_end", message: prompt }, dir);
    const tool = { toolCallId: "t1", toolName: "bash" };
    await pi.fire("tool_execution_start", { type: "tool_execution_start", ...tool }, dir);
    await pi.fire("tool_execution_end", { type: "tool_execution_end", ...tool, result: { content: [{ type: "text", text: "Tool call did not run" }] }, isError: true }, dir);
    await pi.fire("message_end", { type: "message_end", message: error }, dir);
    await pi.fire("agent_end", { type: "agent_end", messages: [prompt, error] }, dir);
    if (host === "pi") await pi.fire("agent_settled", { type: "agent_settled", aborted: false }, dir);
    const decline = (await closed).find(({ event }) => event.type === "order.declined")?.event;
    expect(decline).toMatchObject({ unavailable: true, reason: expect.stringMatching(/^model_error/) });
    expect(decline).not.toHaveProperty("started");
  });
  it.each(["pi", "omp"] as const)("declines a crashed run with a fixed model_error category and no raw text (%s)", async (host) => {
    process.env.CAFE_HOST_AGENT = host;
    const { pi, c } = await setup();
    const res = await c.ask({ body: "do the thing", to: "widgets@root" });
    await waitFor(() => orders(pi).length === 1);
    const closed = untilClosed(c, res.threadId, res.orderId);
    await endRun(pi, host, [
      asCustom(orders(pi)[0]!),
      errorAssistant("Cannot find module '/Users/private/repo/openai-completions-OLD.js' (api_key=sk-live-supersecret-12345) imported from chunk.js"),
    ]);
    const events = await closed;
    const declined = events.find((e) => e.event.type === "order.declined")?.event as { reason: string; unavailable?: boolean; started?: boolean } | undefined;
    expect(declined).toMatchObject({ unavailable: true });
    expect(declined).not.toHaveProperty("started");
    expect(declined?.reason).toBe("model_error (module load failure); the raw error is in the runtime log");
    expect(declined?.reason).not.toContain("Cannot find module");
    expect(declined?.reason).not.toContain("/Users/private");
    expect(declined?.reason).not.toContain("supersecret");
    expect(events.some((e) => e.event.type === "order.replied")).toBe(false);
  });

  it("does not claim a raw error was logged when the runtime supplied none", async () => {
    process.env.CAFE_HOST_AGENT = "pi";
    const { pi, c } = await setup();
    const order = await c.ask({ body: "do the thing", to: "widgets@root" });
    await waitFor(() => orders(pi).length === 1);
    const closed = untilClosed(c, order.threadId, order.orderId);
    await endRun(pi, "pi", [asCustom(orders(pi)[0]!), errorAssistant()]);
    expect((await closed).find((e) => e.event.type === "order.declined")?.event).toMatchObject({ reason: "model_error (the model call failed)" });
  });

  it.each(["pi", "omp"] as const)("reports a started run when a tool ran before the error (%s)", async (host) => {
    process.env.CAFE_HOST_AGENT = host;
    const { pi, c } = await setup();
    const res = await c.ask({ body: "do the thing", to: "widgets@root" });
    await waitFor(() => orders(pi).length === 1);
    const closed = untilClosed(c, res.threadId, res.orderId);
    await pi.fire("agent_start", { type: "agent_start" }, dir);
    await pi.fire("message_end", { type: "message_end", message: asCustom(orders(pi)[0]!) }, dir);
    await pi.fire("tool_execution_start", { type: "tool_execution_start", toolCallId: "t1", toolName: "bash" }, dir);
    await pi.fire("tool_execution_end", { type: "tool_execution_end", toolCallId: "t1", toolName: "bash", result: { content: [{ type: "text", text: "OK" }] }, isError: false }, dir);
    const messages = [asCustom(orders(pi)[0]!), errorAssistant("Cannot find module '/opt/pi/chunk.js'")];
    for (const message of messages) await pi.fire("message_end", { type: "message_end", message }, dir);
    await pi.fire("agent_end", { type: "agent_end", messages }, dir);
    if (host === "pi") await pi.fire("agent_settled", { type: "agent_settled", aborted: false }, dir);
    const declined = (await closed).find((e) => e.event.type === "order.declined")?.event as { started?: boolean } | undefined;
    expect(declined).toMatchObject({ started: true });
  });

  it.each(["pi", "omp"] as const)("keeps a partial answer as an interim reply and marks the run incomplete (%s)", async (host) => {
    process.env.CAFE_HOST_AGENT = host;
    const { pi, c } = await setup();
    const res = await c.ask({ body: "do the thing", to: "widgets@root" });
    await waitFor(() => orders(pi).length === 1);
    const closed = untilClosed(c, res.threadId, res.orderId);
    await endRun(pi, host, [
      asCustom(orders(pi)[0]!),
      assistant("partial evidence: tests still running"),
      errorAssistant("Connection reset by peer"),
    ]);
    const events = await closed;
    const replies = events.filter((e) => e.event.type === "order.replied").map((e) => e.event);
    // The text is not silently sent as the final answer; it stays readable as an interim reply.
    expect(replies).toHaveLength(1);
    expect(replies[0]).toMatchObject({ text: "partial evidence: tests still running", final: false });
    const declined = events.find((e) => e.event.type === "order.declined")?.event as { reason: string; unavailable?: boolean; started?: boolean } | undefined;
    expect(declined).toMatchObject({ unavailable: true, started: true });
    expect(declined?.reason).toBe("model_error (network failure reaching the provider) after a partial answer (37 characters, posted as an interim reply); the raw error is in the runtime log");
    expect(declined?.reason).not.toContain("Connection reset");
  });

  it.each(["pi", "omp"] as const)("does not attribute an unrelated wake's failure or text to the active Order (%s)", async (host) => {
    process.env.CAFE_HOST_AGENT = host;
    const { pi, c } = await setup();
    const res = await c.ask({ body: "do the thing", to: "widgets@root" });
    await waitFor(() => orders(pi).length === 1);
    const closed = untilClosed(c, res.threadId, res.orderId);
    await endRun(pi, host, [
      asCustom(orders(pi)[0]!),
      { role: "custom", customType: "cafe-reply", details: { threadId: "other-thread", wake: true } },
      assistant("only for another Order"),
      errorAssistant("provider timeout"),
    ]);
    const events = await closed;
    expect(events.some((e) => e.event.type === "order.replied")).toBe(false);
    expect(events.find((e) => e.event.type === "order.declined")?.event).toMatchObject({ reason: "no answer produced" });
  });

  it.each(["pi", "omp"] as const)("a later successful message clears an earlier error (retry) (%s)", async (host) => {
    process.env.CAFE_HOST_AGENT = host;
    const { pi, c } = await setup();
    const res = await c.ask({ body: "do the thing", to: "widgets@root" });
    await waitFor(() => orders(pi).length === 1);
    const closed = untilClosed(c, res.threadId, res.orderId);
    await endRun(pi, host, [
      asCustom(orders(pi)[0]!),
      errorAssistant("temporary provider failure"),
      assistant("42 widgets"),
    ]);
    const events = await closed;
    expect(events.find((e) => e.event.type === "order.replied")?.event).toMatchObject({ text: "42 widgets", final: true });
    expect(events.some((e) => e.event.type === "order.declined")).toBe(false);
  });

  it.each(["pi", "omp"] as const)("keeps a long receipt whole in the journal, opening characters included (%s)", async (host) => {
    // #342: the run's earlier text plus the final answer was over the old 3 600-char bound, so the
    // receipt's opening was replaced by a marker. Within the journal bound it must be stored whole.
    process.env.CAFE_HOST_AGENT = host;
    const { pi, c } = await setup();
    const res = await c.ask({ body: "do the thing", to: "widgets@root" });
    await waitFor(() => orders(pi).length === 1);
    const closed = untilClosed(c, res.threadId, res.orderId);
    const receipt = `RECEIPT-OPENING: r91 dev slice: chunkBySize is implemented, tested, READ\n${"r".repeat(3_000)}`;
    const final = `FINAL-ANSWER ${"f".repeat(900)}`;
    await endRun(pi, host, [
      asCustom(orders(pi)[0]!),
      { role: "assistant", content: [{ type: "text", text: receipt }, { type: "toolCall", name: "bash" }] },
      assistant(final),
    ]);
    const events = await closed;
    const replied = events.find((e) => e.event.type === "order.replied")?.event as { text: string } | undefined;
    expect(replied?.text).toBe(`${receipt}\n\n${final}`);
    expect(replied?.text.startsWith("RECEIPT-OPENING:")).toBe(true);
    expect(replied?.text).not.toContain("written earlier in this run");
    expect(replied?.text.endsWith(final)).toBe(true);
  });

  it.each(["pi", "omp"] as const)("keeps 'no answer produced' for a normal run that wrote nothing (%s)", async (host) => {
    process.env.CAFE_HOST_AGENT = host;
    const { pi, c } = await setup();
    const res = await c.ask({ body: "do the thing", to: "widgets@root" });
    await waitFor(() => orders(pi).length === 1);
    const closed = untilClosed(c, res.threadId, res.orderId);
    await endRun(pi, host, [
      asCustom(orders(pi)[0]!),
      { role: "assistant", content: [{ type: "toolCall", name: "test" }] },
    ]);
    const events = await closed;
    const decline = events.find((e) => e.event.type === "order.declined")?.event;
    expect(decline).toMatchObject({ reason: "no answer produced", unavailable: true });
    expect(decline).not.toHaveProperty("started");
  });

  it.each(["pi", "omp"] as const)("keeps the aborted wording, not model_error, when the run was stopped (%s)", async (host) => {
    process.env.CAFE_HOST_AGENT = host;
    const { pi, c } = await setup();
    pi.setMode("tui");
    const res = await c.ask({ body: "do the thing", to: "widgets@root" });
    await waitFor(() => orders(pi).length === 1);
    const closed = untilClosed(c, res.threadId, res.orderId);
    await endRun(pi, host, [
      asCustom(orders(pi)[0]!),
      { role: "assistant", content: [], stopReason: "aborted" },
    ], true);
    const events = await closed;
    const declined = events.find((e) => e.event.type === "order.declined")?.event as { reason: string } | undefined;
    expect(declined?.reason).toBe("stopped at the terminal before an answer was produced");
    expect(declined?.reason).not.toContain("model_error");
  });
});
