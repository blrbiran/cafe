import { afterEach, describe, expect, it } from "vitest";
import { keepAlive, type OrderHandle } from "@cafe/protocol/client";
import { FAST, barista, customer, identity, startDaemon, untilClosed, waitFor } from "./helpers.ts";

// #209: a member holding two Orders could only reach the one its extension considered "current";
// progress on the other had to go through bash. An authenticated agent may now reply to any Order
// it was delivered, identified by (threadId, orderId).
const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

describe("an agent can reply to another Order it holds (#209)", () => {
  it("writes an interim reply to the non-current Order", async () => {
    const d = await startDaemon("reply-other", { mode: "root", timing: { ...FAST, graceMs: 60 } });
    cleanup.push(d.stop);
    const handles: OrderHandle[] = [];
    let release!: () => void;
    const ready = new Promise<void>((resolve) => { release = resolve; });
    const dev = await barista(d.addr, identity("dev"), async (h) => {
      const stop = keepAlive(h, FAST.heartbeatIntervalMs);
      await h.ack();
      handles.push(h);
      await ready;
      stop();
    });
    cleanup.push(() => dev.client.close());
    const c = await customer(d.addr);
    cleanup.push(() => c.close());

    const pending = Promise.all([c.ask({ body: "first", to: "dev" }), c.ask({ body: "second", to: "dev" })]);
    await waitFor(() => handles.length === 2, 6000);
    const [first] = handles;
    // Reply to the Order the extension is NOT currently working on.
    const other = handles.find((h) => h.order.orderId !== first!.order.orderId)!;
    await dev.client.replyToOrder(other.order.threadId, other.order.orderId, "progress on the other one", { final: false });
    // Interim replies stay in the event stream, not the meta reply list.
    await waitFor(() => d.daemon.thread(other.order.threadId)!.events.some((e) => e.event.type === "order.replied" && e.event.text.includes("progress on the other one")), 5000);

    // Finish both so cleanup is deterministic.
    release();
    await Promise.all(handles.map((h) => h.reply("done")));
    await pending;
  });
});