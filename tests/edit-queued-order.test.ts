import { describe, expect, it } from "vitest";
import { isQueued, type Order, type ThreadEnvelope } from "@cafe/protocol";
import type { OrderHandle } from "@cafe/protocol/client";
import { FAST, barista, customer, identity, startDaemon, useCleanup, waitFor } from "./helpers.ts";

/**
 * Round 193 (#552): editing a request that waits in its member's queue. The new text stands in the
 * place of the old one: for the agent, in the title, and with the files that came with it.
 */
const cleanup = useCleanup();
const OWNER = "a".repeat(64);

async function setup(config = {}) {
  const d = await startDaemon("pc1", { config, timing: { ...FAST, unicastDeadlineMs: 60_000, deadlineIdleMs: 60_000 } });
  cleanup.push(d.stop);
  const got: OrderHandle[] = [];
  const b = await barista(d.addr, identity("dev"), async (h) => { got.push(h); await h.ack(); await new Promise(() => {}); });
  cleanup.push(() => b.client.close());
  const c = await customer(d.addr);
  cleanup.push(() => c.close());
  const post = async (body: Record<string, unknown>, owner = OWNER) => {
    const res = await fetch(`http://${d.addr}/api/orders`, { method: "POST", headers: { "x-cafe-order-owner": owner }, body: JSON.stringify(body) });
    return { status: res.status, ...(await res.json()) as { orderId: string; threadId: string; error?: string } };
  };
  const upload = async (name: string, text: string) => {
    const res = await fetch(`http://${d.addr}/api/artifacts?name=${name}&mime=text/plain`, { method: "POST", body: text });
    return ((await res.json()) as { attachment: { id: string; name: string } }).attachment;
  };
  const meta = (threadId: string) => d.daemon.thread(threadId)!.meta;
  const viewer = async (threadId: string, owner = OWNER) =>
    ((await (await fetch(`http://${d.addr}/api/threads/${threadId}`, { headers: { "x-cafe-order-owner": owner } })).json()) as { viewer?: { replace?: boolean } }).viewer;
  /** Ask, and let the member put it off. */
  const queued = async (body: Record<string, unknown>) => {
    const n = got.length;
    const asked = await post({ to: "dev", ...body });
    await waitFor(() => got.length === n + 1);
    await waitFor(() => meta(asked.threadId).status === "working");
    await got[n]!.hold("behind the parser");
    await waitFor(() => isQueued(meta(asked.threadId)));
    return asked;
  };
  const next = async (n: number): Promise<Order> => { await waitFor(() => got.length === n); return got[n - 1]!.order; };
  return { d, c, got, post, upload, meta, viewer, queued, next };
}

const texts = (o: Order) => o.history.map((h) => h.text);

describe("editing a queued request (#552)", () => {
  it("gives the agent only the new text, however often it changed, and keeps the conversation before it", async () => {
    const { got, post, queued, next, meta } = await setup();
    const first = await post({ to: "dev", body: "how big is the parser?" });
    await waitFor(() => got.length === 1);
    await got[0]!.reply("900 lines");
    await waitFor(() => meta(first.threadId).status === "done");

    let last = await queued({ to: undefined, threadId: first.threadId, body: "theme 0" });
    for (let i = 1; i <= 13; i++) {
      last = await post({ threadId: first.threadId, replaceOrderId: last.orderId, body: `theme ${i}` });
      const order = await next(2 + i);
      expect(order.body).toBe(`theme ${i}`);
      expect(texts(order)).toEqual(["how big is the parser?", "900 lines"]);
    }
    expect(meta(first.threadId).summary).toBe("how big is the parser?");
  }, 40_000);

  it("moves the title when the first question itself was edited", async () => {
    const { got, post, queued, next, meta } = await setup();
    const asked = await queued({ body: "dark theme" });
    const second = await post({ threadId: asked.threadId, replaceOrderId: asked.orderId, body: "blue theme" });
    expect(texts(await next(2))).toEqual([]);
    expect(meta(asked.threadId).summary).toBe("blue theme");
    await post({ threadId: asked.threadId, replaceOrderId: second.orderId, body: "green theme" });
    await next(3);
    expect(meta(asked.threadId).summary).toBe("green theme");
    await got[2]!.reply("done");
    await waitFor(() => meta(asked.threadId).status === "done");
    await post({ threadId: asked.threadId, body: "and a red one" });
    expect(texts(await next(4))).toEqual(["green theme", "done"]);
    expect(meta(asked.threadId).summary).toBe("green theme");
  }, 20_000);

  it("keeps the files and the deadline unless the edit names its own", async () => {
    // One copy fits the conversation's limit and two do not.
    const { post, upload, queued, next } = await setup({ attachments: { maxMb: 1, threadMaxMb: 1 } });
    const a = await upload("a.txt", "a".repeat(700_000));
    const asked = await queued({ body: "see the file", attachments: [a], deadlineMs: 600_000 });
    const kept = await post({ threadId: asked.threadId, replaceOrderId: asked.orderId, body: "see the file please" });
    expect(await next(2)).toMatchObject({ attachments: [{ id: a.id, name: "a.txt" }], deadlineMs: 600_000 });
    const b = await upload("b.txt", "bbbb");
    const other = await post({ threadId: asked.threadId, replaceOrderId: kept.orderId, body: "see this one", attachments: [b] });
    expect((await next(3)).attachments).toMatchObject([{ id: b.id }]);
    await post({ threadId: asked.threadId, replaceOrderId: other.orderId, body: "no file", attachments: [] });
    expect((await next(4)).attachments ?? []).toEqual([]);
  }, 20_000);

  it("says that a cancelled question was cancelled, and why another one failed", async () => {
    const { got, c, d, post, next, meta } = await setup();
    const asked = await post({ to: "dev", body: "delete the logs" });
    await waitFor(() => got.length === 1);
    await fetch(`http://${d.addr}/api/threads/${asked.threadId}/orders/${asked.orderId}/cancel`, { method: "POST", headers: { "x-cafe-order-owner": OWNER } });
    await waitFor(() => meta(asked.threadId).status === "cancelled");
    await post({ threadId: asked.threadId, body: "which logs are there?" });
    const [text] = texts(await next(2));
    expect(text).toMatch(/cancelled before it was answered.*\ndelete the logs$/is);
    await got[1]!.decline("crashed", { unavailable: true });
    await waitFor(() => meta(asked.threadId).status === "failed");
    await post({ threadId: asked.threadId, body: "go on" });
    expect(texts(await next(3))).toEqual([text, expect.stringMatching(/^\[Ended without an answer\. dev\S*: crashed\]\nwhich logs are there\?$/)]);
    void c;
  }, 20_000);

  it("accepts it only while the request waits, and offers it only to the person who asked", async () => {
    const { d, got, post, queued, meta, viewer } = await setup();
    const asked = await queued({ body: "dark theme" });
    expect((await viewer(asked.threadId))?.replace).toBe(true);
    expect((await viewer(asked.threadId, "b".repeat(64)))?.replace).toBe(false);
    await got[0]!.begin();
    await waitFor(() => !isQueued(meta(asked.threadId)));
    const events = () => d.daemon.thread(asked.threadId)!.events.map((e: ThreadEnvelope) => e.eventId);
    const before = events();
    const late = await post({ threadId: asked.threadId, replaceOrderId: asked.orderId, replaceQueuedOnly: true, body: "blue theme" });
    expect(late).toMatchObject({ status: 400, error: "order_started" });
    expect(events()).toEqual(before);
    expect(meta(asked.threadId)).toMatchObject({ orderId: asked.orderId, status: "working" });
    expect(await post({ to: "dev", replaceQueuedOnly: true, body: "x" })).toMatchObject({ status: 400 });
  }, 20_000);

  it("refuses when the request starts while the edit is being routed", async () => {
    const { d, got, post, queued, meta } = await setup();
    const asked = await queued({ body: "dark theme" });
    const daemon = d.daemon as any;
    const route = daemon.route.bind(daemon);
    daemon.route = async (...args: unknown[]) => { const r = await route(...args); await got[0]!.begin(); return r; };
    const late = await post({ threadId: asked.threadId, replaceOrderId: asked.orderId, replaceQueuedOnly: true, body: "blue theme" });
    expect(late).toMatchObject({ error: "order_started" });
    expect(meta(asked.threadId)).toMatchObject({ orderId: asked.orderId, status: "working" });
  }, 20_000);
});
