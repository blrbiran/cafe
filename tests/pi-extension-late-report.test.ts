import { describe, expect, it, vi } from "vitest";
import { untilClosed, waitFor } from "./helpers.ts";
import { asCustom, assistant, fakePi, orders, usePiExtensionFixture } from "./harness/pi-extension.ts";

let dir: string;
const { setup, run, runTurn } = usePiExtensionFixture((cwd) => { dir = cwd; });

describe("a result that arrives after the Order closed (#304)", () => {
  async function answered(pi: ReturnType<typeof fakePi>, c: Awaited<ReturnType<typeof setup>>["c"], n = 1) {
    const res = await c.ask({ body: `job ${n}`, to: "widgets@root" });
    await waitFor(() => orders(pi).length === n);
    const closed = untilClosed(c, res.threadId, res.orderId);
    await runTurn(pi, "the task runs in the background; no result yet");
    await closed;
    return res;
  }
  const start = async (pi: ReturnType<typeof fakePi>, extra: Record<string, unknown> = {}) =>
    (await pi.fire("before_agent_start", { type: "before_agent_start", prompt: "", systemPromptOptions: { sections: {} }, ...extra }, dir)) as { message?: any } | undefined;
  const background = { messageType: "custom", message: { role: "custom", customType: "background-task", content: "done" } };

  it("cafe_reply({ finalResult, reportThreadId, reportOrderId }) with no active Order reports the late result", async () => {
    const { root, pi, c } = await setup();
    const res = await answered(pi, c);
    const out = await pi.tools.get("cafe_reply").execute("l1", { finalResult: true, reportThreadId: res.threadId, reportOrderId: res.orderId, text: "LONG-DONE" });
    expect(String(out.content[0].text)).toMatch(/Report added/);
    expect(root.daemon.thread(res.threadId)!.meta.finalReport).toMatchObject({ orderId: res.orderId, text: "LONG-DONE" });
  });

  it("reports two earlier results in reverse order while another Order is active", async () => {
    const { root, pi, c } = await setup();
    const a = await answered(pi, c);
    const b = await answered(pi, c, 2);
    const next = await c.ask({ body: "job C", to: "widgets@root" });
    await waitFor(() => orders(pi).length === 3);
    await pi.fire("agent_start", { type: "agent_start" }, dir);
    await pi.fire("message_end", { type: "message_end", message: asCustom(orders(pi).at(-1)!) }, dir);
    const report = (source: typeof a, text: string) => pi.tools.get("cafe_reply").execute("late-result", {
      finalResult: true, reportThreadId: source.threadId, reportOrderId: source.orderId, text,
    });
    for (const ids of [{ reportThreadId: "", reportOrderId: "" }, { reportOrderId: "" }, { reportThreadId: "" }]) {
      await expect(pi.tools.get("cafe_reply").execute("empty-selector", { ...ids, text: "not an interim" }))
        .rejects.toThrow(/both original identifiers/);
    }
    await report(b, "RESULT-B");
    await report(a, "RESULT-A");
    await report(a, "RESULT-A");
    await pi.fire("message_end", { type: "message_end", message: assistant("RESULT-C") }, dir);
    await pi.fire("agent_settled", { type: "agent_settled", aborted: false }, dir);
    await untilClosed(c, next.threadId, next.orderId);
    for (const [source, text] of [[a, "RESULT-A"], [b, "RESULT-B"]] as const) {
      const reports = root.daemon.thread(source.threadId)!.events.filter((e) => e.event.type === "order.reported");
      expect(reports).toEqual([expect.objectContaining({ orderId: source.orderId, event: expect.objectContaining({ text }) })]);
    }
    const cEvents = root.daemon.thread(next.threadId)!.events;
    expect(cEvents.filter((e) => e.event.type === "order.reported")).toEqual([]);
    expect(cEvents.filter((e) => e.event.type === "order.replied").map((e) => e.event)).toEqual([
      expect.objectContaining({ final: true, text: "RESULT-C" }),
    ]);
  });

  it("the same call is still refused for a cancelled Order (v4-29)", async () => {
    const { pi, c } = await setup();
    const b = await c.ask({ body: "long task", to: "widgets@root" });
    await waitFor(() => orders(pi).length === 1);
    await pi.fire("agent_start", { type: "agent_start" }, dir);
    await pi.fire("message_end", { type: "message_end", message: asCustom(orders(pi)[0]!) }, dir);
    await c.cancel(b.threadId);
    await waitFor(() => pi.notices.some((n) => n.includes("was cancelled")));
    await expect(pi.tools.get("cafe_reply").execute("l2", { finalResult: true, reportThreadId: b.threadId, reportOrderId: b.orderId, text: "x" }))
      .rejects.toThrow(/cancelled/);
  });

  it("tells a run woken by something else which Order it last finished, once, without waking anything", async () => {
    const { pi, c } = await setup();
    const res = await answered(pi, c);
    // cafe's own wakes carry their own instructions and do not use up the note.
    expect((await start(pi, { messageType: "custom", message: { role: "custom", customType: "cafe-reply" } }))?.message).toBeUndefined();
    const sent = pi.sent.length;
    const note = (await start(pi, background))?.message;
    expect(note).toMatchObject({ customType: "cafe-late-result", display: true });
    expect(String(note.content)).toContain(`cafe_reply({ reportThreadId: "${res.threadId}", reportOrderId: "${res.orderId}", text })`);
    expect(pi.sent).toHaveLength(sent);
    expect((await start(pi, background))?.message).toBeUndefined();
  });

  it("says nothing to a person's own prompt in a TUI, after 6 hours, or while a newer Order is active", async () => {
    const { pi, c } = await setup();
    await answered(pi, c);
    pi.setMode("tui");
    expect((await start(pi, { messageType: "user", prompt: "hello" }))?.message).toBeUndefined();
    pi.setMode("rpc");
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 6 * 60 * 60_000 + 1000);
    try {
      expect((await start(pi, background))?.message).toBeUndefined();
    } finally {
      clock.mockRestore();
    }
    await c.ask({ body: "next", to: "widgets@root" });
    await waitFor(() => orders(pi).length === 2);
    expect((await start(pi, { messageType: "custom", message: asCustom(orders(pi)[1]!) }))?.message).toBeUndefined();
    expect((await start(pi, background))?.message).toBeUndefined();
  });

  it("points only at the most recent Order: a newer one that did not finish drops the older note", async () => {
    const { pi, c } = await setup();
    await answered(pi, c);
    const next = await c.ask({ body: "next", to: "widgets@root" });
    await waitFor(() => orders(pi).length === 2);
    const closed = untilClosed(c, next.threadId, next.orderId);
    await run(pi, [asCustom(orders(pi)[1]!)]);
    await closed;
    expect((await start(pi, background))?.message).toBeUndefined();
  });

  it("adds the note to omp's first model context when a background wake skips before_agent_start", async () => {
    process.env.CAFE_HOST_AGENT = "omp";
    const { pi, c } = await setup();
    const res = await c.ask({ body: "job", to: "widgets@root" });
    await waitFor(() => orders(pi).length === 1);
    const closed = untilClosed(c, res.threadId, res.orderId);
    await runTurn(pi, "no result yet");
    await closed;
    await pi.fire("agent_start", { type: "agent_start" }, dir);
    const messages = [background.message];
    const context = { type: "context", messages };
    const result = await pi.fire("context", context, dir) as { messages: typeof messages } | undefined;
    expect(result?.messages.at(-1)?.content).toContain(res.orderId);
    expect(await pi.fire("context", context, dir)).toBeUndefined();
  });

  it("an explicit cafe_reply({ finalResult }) finishes the Order for the note too", async () => {
    const { pi, c } = await setup();
    const res = await c.ask({ body: "job", to: "widgets@root" });
    await waitFor(() => orders(pi).length === 1);
    await pi.fire("agent_start", { type: "agent_start" }, dir);
    await pi.fire("message_end", { type: "message_end", message: asCustom(orders(pi)[0]!) }, dir);
    await pi.tools.get("cafe_reply").execute("l3", { finalResult: true, text: "started it" });
    await pi.fire("agent_settled", { type: "agent_settled", aborted: false }, dir);
    expect(String((await start(pi, background))?.message?.content)).toContain(res.orderId);
  });
});
