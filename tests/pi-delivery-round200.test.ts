import { expect, it } from "vitest";
import { classifyModelFailure, modelFailureReason } from "@cafe/pi-extension";
import type { OrderHandle } from "@cafe/protocol/client";
import { barista, identity, untilClosed, waitFor } from "./helpers.ts";
import { asCustom, orders, usePiExtensionFixture } from "./harness/pi-extension.ts";

let dir: string;
const { cleanup, setup, runTurn } = usePiExtensionFixture((cwd) => { dir = cwd; });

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

it("identifies a confirmed output budget failure without publishing provider details", () => {
  const errorMessage = "Provider: an empty reply — cut at its length, the whole output spent on reasoning (limit: 16384 tokens; raise max_tokens) private-word";
  expect(classifyModelFailure(errorMessage)).toBe("output_limit");
  expect(modelFailureReason({ errorMessage })).toContain("lower the reasoning budget");
  expect(modelFailureReason({ errorMessage })).not.toMatch(/private-word|16384/);
  expect(classifyModelFailure("empty reply under a max_tokens setting of 16384")).toBe("unknown");
});
