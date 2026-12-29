import { expect, it } from "vitest";
import { classifyModelFailure, modelFailureReason } from "@cafe/pi-extension";
import type { OrderHandle } from "@cafe/protocol/client";
import { barista, identity, untilClosed, waitFor } from "./helpers.ts";
import { asCustom, assistant, orders, usePiExtensionFixture } from "./harness/pi-extension.ts";

let dir: string;
const { cleanup, setup, run, runTurn } = usePiExtensionFixture((cwd) => { dir = cwd; });

it("reports to the parent of the injected wake, not the last child that happened to close", async () => {
  const { root, pi, c } = await setup();
  const handles: OrderHandle[] = [];
  const worker = await barista(root.addr, identity("worker", { concurrency: 2 }), async (h) => { await h.ack(); handles.push(h); });
  cleanup.push(() => worker.client.close());
  const ask = async (i: number) => {
    const parent = await c.ask({ body: `Parent ${i}`, to: "widgets" });
    await waitFor(() => orders(pi).length === i);
    await pi.tools.get("cafe_ask").execute(`d${i}`, { body: `Piece ${i}`, to: "worker", delegate: true });
    await waitFor(() => handles.length === i);
    await runTurn(pi, "delegated");
    await untilClosed(c, parent.threadId, parent.orderId);
    return parent;
  };
  const first = await ask(1);
  const second = await ask(2);
  await handles[0]!.reply("first piece finished");
  await waitFor(() => pi.sent.some((s) => s.options.triggerTurn && String(s.message.content).includes(`parent Order ${first.orderId}`)));
  const wake = pi.sent.find((s) => s.options.triggerTurn && String(s.message.content).includes(`parent Order ${first.orderId}`));
  expect(wake).toBeDefined();
  pi.setIdle(false);
  await pi.fire("agent_start", { type: "agent_start" }, dir);
  await pi.fire("message_end", { type: "message_end", message: asCustom(wake!) }, dir);
  await handles[1]!.reply("second piece finished");
  await untilClosed(c, handles[1]!.order.threadId, handles[1]!.order.orderId);
  // Read the extension's delegation through the real normal protocol; allow its durable close to arrive.
  await new Promise((resolve) => setTimeout(resolve, 60));
  await expect(pi.tools.get("cafe_reply").execute("mismatch", { finalResult: true, threadId: second.threadId, orderId: second.orderId, text: "not for first" })).rejects.toThrow(/reportThreadId/);
  await pi.tools.get("cafe_reply").execute("report", { finalResult: true, text: "first delivery" });
  expect((await root.daemon.orderResult(first.threadId, first.orderId))?.reports).toMatchObject([{ text: "first delivery" }]);
  expect((await root.daemon.orderResult(second.threadId, second.orderId))?.reports).toEqual([]);
});

it.each(["automatic", "explicit", "new work", "ordinary ask", "aborted", "retry", "later parent"])("settles an exact delegated wake without falsely delivering progress (%s)", async (mode) => {
  const { root, pi, c } = await setup();
  const handles: OrderHandle[] = [];
  const worker = await barista(root.addr, identity("worker", { concurrency: 3 }), async (h) => { await h.ack(); handles.push(h); });
  cleanup.push(() => worker.client.close());
  const parent = await c.ask({ body: "Assemble both pieces", to: "widgets" });
  await waitFor(() => orders(pi).length === 1);
  for (const body of ["first piece", "second piece"]) {
    await pi.tools.get("cafe_ask").execute(body, { body, to: "worker", delegate: true });
  }
  await waitFor(() => handles.length === 2);
  await runTurn(pi, "I handed out two pieces");
  await untilClosed(c, parent.threadId, parent.orderId);
  const wake = (child: OrderHandle) => pi.sent.find((s) => s.options.triggerTurn && s.message.details?.orderId === child.order.orderId && s.message.details?.parent?.orderId === parent.orderId);
  const result = () => root.daemon.orderResult(parent.threadId, parent.orderId);
  await handles[0]!.reply("first result");
  await waitFor(() => !!wake(handles[0]!));
  if (mode === "retry") {
    await pi.fire("agent_start", { type: "agent_start" }, dir);
    await pi.fire("message_end", { type: "message_end", message: asCustom(wake(handles[0]!)!) }, dir);
    await pi.tools.get("cafe_ask").execute("retry", { body: "retry first piece", to: "worker", delegate: true, threadId: handles[0]!.order.threadId });
    await pi.fire("agent_settled", { type: "agent_settled", aborted: false }, dir);
    await waitFor(() => handles.length === 3);
    await handles[2]!.reply("first result after retry");
    await waitFor(() => !!wake(handles[2]!));
  }
  await run(pi, [asCustom(wake(handles[mode === "retry" ? 2 : 0]!)!), assistant("one piece still pending")]);
  expect((await result())?.reports).toEqual([]);
  if (mode === "later parent") {
    const next = await c.ask({ threadId: parent.threadId, body: "A new turn with its own task" });
    await waitFor(() => orders(pi).length === 2);
    await runTurn(pi, "an answer for the new Order only");
    await untilClosed(c, next.threadId, next.orderId);
  }
  await handles[1]!.decline("second piece unavailable", { unavailable: true });
  await waitFor(() => !!wake(handles[1]!));
  const message = wake(handles[1]!)!;
  if (mode !== "later parent") expect(message.message.content).toContain("first result");
  expect(message.message.content).toContain("second piece unavailable");
  await pi.fire("agent_start", { type: "agent_start" }, dir);
  await pi.fire("message_end", { type: "message_end", message: asCustom(message) }, dir);
  if (mode === "explicit") await pi.tools.get("cafe_reply").execute("final", { finalResult: true, text: "explicit delivery" });
  if (mode === "new work" || mode === "ordinary ask") await pi.tools.get("cafe_ask").execute("more", {
    body: "a third piece", to: "worker", ...(mode === "new work" ? { delegate: true, parentThreadId: parent.threadId, parentOrderId: parent.orderId } : {}),
  });
  await pi.fire("message_end", { type: "message_end", message: assistant("the synthesized answer") }, dir);
  await pi.fire("agent_settled", { type: "agent_settled", aborted: mode === "aborted" }, dir);
  const delivered = await result();
  if (mode === "new work") expect(delivered).toMatchObject({ taskStatus: "working", reports: [] });
  else if (mode === "aborted" || mode === "ordinary ask" || mode === "later parent") expect(delivered).toMatchObject({ taskStatus: "awaiting_report", reports: [] });
  else expect(delivered).toMatchObject({ taskStatus: "done", reports: [{ text: mode === "explicit" ? "explicit delivery" : "the synthesized answer" }] });
});

it("identifies a confirmed output budget failure without publishing provider details", () => {
  const errorMessage = "Provider: an empty reply — cut at its length, the whole output spent on reasoning (limit: 16384 tokens; raise max_tokens) private-word";
  expect(classifyModelFailure(errorMessage)).toBe("output_limit");
  expect(modelFailureReason({ errorMessage })).toContain("lower the reasoning budget");
  expect(modelFailureReason({ errorMessage })).not.toMatch(/private-word|16384/);
  expect(classifyModelFailure("empty reply under a max_tokens setting of 16384")).toBe("unknown");
});
