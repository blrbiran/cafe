import { expect, it } from "vitest";
import type { ThreadMeta } from "@cafe/protocol";
import type { OrderHandle } from "@cafe/protocol/client";
import { barista, identity, startDaemon, useCleanup, waitFor } from "./helpers.ts";

/**
 * Round 197 (Q177): one child Thread is one piece of work of its parent Thread. A retry, a fix or a
 * hand-over is the next round in it, also when a later Order of the parent Thread asks for it.
 */
const cleanup = useCleanup();
const OWNER = "a".repeat(64);

async function setup(name: string) {
  const d = await startDaemon(name, { mode: "root" });
  cleanup.push(d.stop);
  const asked: OrderHandle[] = [];
  const work: OrderHandle[] = [];
  const hold = (into: OrderHandle[]) => async (h: OrderHandle) => { await h.ack(); await h.begin(); into.push(h); await new Promise(() => {}); };
  const front = await barista(d.addr, identity("front"), hold(asked));
  const dev = await barista(d.addr, identity("dev"), hold(work));
  const other = await barista(d.addr, identity("other"), hold(work));
  cleanup.push(() => front.client.close(), () => dev.client.close(), () => other.client.close());
  const post = async (path: string, body: unknown) => {
    const res = await fetch(`http://${d.addr}${path}`, { method: "POST", headers: { "content-type": "application/json", "x-cafe-order-owner": OWNER }, body: JSON.stringify(body) });
    const json = await res.json() as { threadId: string; orderId: string };
    expect(res.status, JSON.stringify(json)).toBe(200);
    return { threadId: json.threadId, orderId: json.orderId };
  };
  const meta = async (threadId: string) => (await (await fetch(`http://${d.addr}/api/threads/${threadId}`)).json() as { meta: ThreadMeta }).meta;
  const children = async (threadId: string) => await (await fetch(`http://${d.addr}/api/threads?parent=${threadId}`)).json() as ThreadMeta[];
  const nth = async (list: OrderHandle[], n: number) => { await waitFor(() => list.length >= n); return list[n - 1]!; };
  const closesOf = (threadId: string) => d.daemon.thread(threadId)!.events.flatMap((e) => e.event.type === "subthread.closed" ? [[e.orderId, e.event.childOrderId]] : []);
  const first = await post("/api/orders", { body: "build the parser", to: "front" });
  const parent = { parentThreadId: first.threadId, parentOrderId: first.orderId };
  await nth(asked, 1);
  const child = await front.client.ask({ body: "write it", to: "dev", ...parent });
  expect(child).toMatchObject(parent);
  return { d, front, dev, asked, work, post, meta, children, nth, closesOf, first, parent, child };
}

it("retries a failed piece in the same child, and asks for a second report", async () => {
  const { front, asked, work, meta, children, nth, closesOf, first, parent, child } = await setup("rounds-retry");
  await asked[0]!.reply("handed to dev");
  await (await nth(work, 1)).decline("crashed", { unavailable: true, started: true });
  await waitFor(async () => (await meta(first.threadId)).taskStatus === "awaiting_report");
  const report = { threadId: first.threadId, orderId: first.orderId, text: "The parser is not finished." };
  const before = await front.client.report(report);
  expect(await front.client.report(report)).toEqual({ ...before, reported: false });
  expect((await meta(first.threadId)).taskStatus).toBe("done");

  // Another member takes the same piece over: `to` names it, the parent stays.
  const again = await front.client.ask({ body: "finish it", threadId: child.threadId, to: "other" });
  expect(again).toMatchObject({ threadId: child.threadId, ...parent });
  await waitFor(async () => (await meta(first.threadId)).taskStatus === "working");
  const second = await nth(work, 2);
  expect(second.order.history.map((h) => h.text)).toEqual([expect.stringMatching(/^\[Ended without an answer\. dev\S*: crashed.*\]\nwrite it$/s)]);
  await second.reply("parser done");
  await waitFor(async () => (await meta(first.threadId)).taskStatus === "awaiting_report");
  expect(closesOf(first.threadId)).toEqual([[first.orderId, child.orderId], [first.orderId, again.orderId]]);

  // The same words are a new report: work was handed out after the first one.
  const after = await front.client.report(report);
  expect(after).toMatchObject({ reported: true });
  expect(after!.eventId).not.toBe(before!.eventId);
  expect((await meta(first.threadId)).taskStatus).toBe("done");
  expect(await children(first.threadId)).toHaveLength(1);
}, 20_000);

it("moves the child to the later request that asks for its next round", async () => {
  const { d, front, asked, work, post, meta, children, nth, closesOf, first, parent, child } = await setup("rounds-later");
  await asked[0]!.reply("handed to dev");
  await (await nth(work, 1)).reply("half of it");
  await waitFor(() => closesOf(first.threadId).length === 1);
  await front.client.report({ ...first, text: "Half of the parser works." });

  const follow = await post("/api/orders", { body: "do the other half", threadId: first.threadId });
  const turn = await nth(asked, 2);
  // The front door reads what it reported, not only that it handed the work out.
  expect(turn.order.history.map((h) => h.text)).toEqual(["build the parser", "handed to dev", "[result] Half of the parser works."]);

  // What the agent works on now names the parent; the caller does not have to copy its IDs.
  const next = await front.client.ask({ body: "the other half", threadId: child.threadId, taskProvenance: follow });
  expect(next).toMatchObject({ threadId: child.threadId, parentThreadId: first.threadId, parentOrderId: follow.orderId });
  expect((await meta(child.threadId)).parentOrderId).toBe(follow.orderId);
  await turn.reply("handed to dev again");
  await waitFor(async () => (await meta(first.threadId)).taskStatus === "working");
  await (await nth(work, 2)).reply("all of it");
  await waitFor(() => closesOf(first.threadId).length === 2);
  expect(closesOf(first.threadId)).toEqual([[first.orderId, child.orderId], [follow.orderId, next.orderId]]);
  expect((await meta(first.threadId)).taskStatus).toBe("awaiting_report");
  expect(await children(first.threadId)).toHaveLength(1);
  // The first request keeps its own end.
  expect(await d.daemon.orderResult(first.threadId, first.orderId)).toMatchObject({ status: "done" });

  // It never goes back, and never to another conversation.
  await expect(front.client.ask({ body: "x", threadId: child.threadId, ...parent })).rejects.toThrow(/belongs to Thread[\s\S]*\nnext: /);
  const elsewhere = await post("/api/orders", { body: "something else", to: "front" });
  await nth(asked, 3);
  await expect(front.client.ask({ body: "x", threadId: child.threadId, parentThreadId: elsewhere.threadId, parentOrderId: elsewhere.orderId })).rejects.toMatchObject({ code: "conflict" });
  // Provenance of another conversation is not a parent.
  expect(await front.client.ask({ body: "y", threadId: child.threadId, taskProvenance: elsewhere })).toMatchObject({ parentOrderId: follow.orderId });
}, 20_000);

it("leaves the parent alone when a person continues the child", async () => {
  const { front, asked, work, post, meta, nth, closesOf, first, child } = await setup("rounds-person");
  await asked[0]!.reply("handed to dev");
  await (await nth(work, 1)).reply("done");
  await waitFor(() => closesOf(first.threadId).length === 1);
  await front.client.report({ ...first, text: "The parser is ready." });
  await post("/api/orders", { body: "why this way?", threadId: child.threadId, to: "dev" });
  await (await nth(work, 2)).reply("because");
  await waitFor(async () => (await meta(child.threadId)).status === "done" && (await meta(child.threadId)).turns === 2);
  expect((await meta(first.threadId)).taskStatus).toBe("done");
  expect(closesOf(first.threadId)).toHaveLength(1);
}, 20_000);

it("stops only the rounds of the stopped request", async () => {
  const { front, asked, work, post, meta, nth, closesOf, first, child } = await setup("rounds-stop");
  await asked[0]!.reply("handed to dev");
  await (await nth(work, 1)).reply("half of it");
  await waitFor(() => closesOf(first.threadId).length === 1);
  const follow = await post("/api/orders", { body: "do the rest", threadId: first.threadId });
  const turn = await nth(asked, 2);
  await front.client.ask({ body: "the rest", threadId: child.threadId, ...{ parentThreadId: first.threadId, parentOrderId: follow.orderId } });
  await nth(work, 2);
  await turn.reply("handed to dev again");
  await post(`/api/threads/${first.threadId}/orders/${first.orderId}/stop`, {});
  expect((await meta(child.threadId)).status).toBe("working");
  await post(`/api/threads/${first.threadId}/orders/${follow.orderId}/stop`, {});
  await waitFor(async () => (await meta(child.threadId)).status === "cancelled");
}, 20_000);

it("cancels a grandchild that an earlier round of the child left running", async () => {
  const { dev, asked, front, work, post, meta, nth, closesOf, first, child } = await setup("rounds-cancel");
  const one = await nth(work, 1);
  const deep = await dev.client.ask({ body: "a part of the part", to: "other", parentThreadId: child.threadId, parentOrderId: child.orderId });
  await nth(work, 2);
  await one.reply("other is on it");
  await waitFor(() => closesOf(first.threadId).length === 1);
  await front.client.ask({ body: "and this", threadId: child.threadId, to: "dev" });
  await nth(work, 3);
  expect(asked).toHaveLength(1);
  await post(`/api/threads/${first.threadId}/orders/${first.orderId}/cancel`, {});
  await waitFor(async () => (await meta(child.threadId)).status === "cancelled" && (await meta(deep.threadId)).status === "cancelled");
}, 20_000);

it("reads the same on both machines when the rounds cross them", async () => {
  const root = await startDaemon("rounds-root", { mode: "root" });
  cleanup.push(root.stop);
  const home = await startDaemon("rounds-home", { config: { root: root.addr } });
  cleanup.push(home.stop);
  await waitFor(() => home.daemon.rootOnline);
  const asked: OrderHandle[] = [];
  const front = await barista(home.addr, identity("front"), async (h) => { await h.ack(); asked.push(h); await new Promise(() => {}); });
  const dev = await barista(root.addr, identity("dev"), async (h) => { await h.ack(); await h.reply(`${h.order.turn}: ${h.order.history.map((x) => x.text).join(" | ")}`); });
  cleanup.push(() => front.client.close(), () => dev.client.close());
  await waitFor(() => home.daemon.registry.all().some((a) => a.name === "dev"));
  const post = async (body: unknown) => await (await fetch(`http://${home.addr}/api/orders`, { method: "POST", headers: { "content-type": "application/json", "x-cafe-order-owner": OWNER }, body: JSON.stringify(body) })).json() as { threadId: string; orderId: string };
  const states = async (threadId: string) => await Promise.all([home, root].map(async (d) => {
    const { meta } = await (await fetch(`http://${d.addr}/api/threads/${threadId}`)).json() as { meta: ThreadMeta };
    return [meta.orderId, meta.taskStatus];
  }));
  const both = async (threadId: string, orderId: string, status: string) =>
    waitFor(async () => (await states(threadId)).every(([order, task]) => order === orderId && task === status));

  const first = await post({ body: "build it", to: "front" });
  await waitFor(() => asked.length === 1);
  const child = await front.client.ask({ body: "write it", to: "dev", parentThreadId: first.threadId, parentOrderId: first.orderId });
  await asked[0]!.reply("handed out");
  await both(first.threadId, first.orderId, "awaiting_report");
  await front.client.report({ threadId: first.threadId, orderId: first.orderId, text: "written" });
  await both(first.threadId, first.orderId, "done");
  await front.client.ask({ body: "polish it", threadId: child.threadId });
  await both(first.threadId, first.orderId, "awaiting_report");
  await front.client.report({ threadId: first.threadId, orderId: first.orderId, text: "written" });
  await both(first.threadId, first.orderId, "done");

  const follow = await post({ body: "one more change", threadId: first.threadId });
  await waitFor(() => asked.length === 2);
  await front.client.ask({ body: "change it", threadId: child.threadId, parentThreadId: first.threadId, parentOrderId: follow.orderId });
  await asked[1]!.reply("handed out");
  await both(first.threadId, follow.orderId, "awaiting_report");
  await waitFor(() => [home, root].every((d) => d.daemon.thread(child.threadId)?.meta.parentOrderId === follow.orderId));
}, 30_000);

it("refuses an agent's next round for a cancelled parent, and lets the person go on", async () => {
  const { d, front, work, post, meta, nth, first, child } = await setup("rounds-cancelled");
  await nth(work, 1);
  const cancelled = await fetch(`http://${d.addr}/api/threads/${first.threadId}/cancel`, { method: "POST", headers: { "content-type": "application/json", "x-cafe-order-owner": OWNER }, body: JSON.stringify({ orderId: first.orderId }) });
  expect(cancelled.status).toBe(200);
  await waitFor(async () => (await meta(child.threadId)).status === "cancelled");
  await expect(front.client.ask({ body: "again", threadId: child.threadId })).rejects.toThrow(/the parent task is cancelled/);
  await post("/api/orders", { body: "what did you find?", threadId: child.threadId, to: "dev" });
}, 20_000);

it("gives the member whose piece it is the result of a round that another member started", async () => {
  const { front, dev, asked, work, nth, child } = await setup("rounds-foreign");
  await asked[0]!.reply("handed to dev");
  await (await nth(work, 1)).reply("half of it");
  await waitFor(async () => (await front.client.resumeOrderResults(child.threadId, child.orderId)).some((e) => e.event.type === "order.closed"));
  const round = await dev.client.ask({ body: "the other half", threadId: child.threadId, to: "other" });
  await (await nth(work, 2)).reply("all of it");
  await waitFor(async () => (await front.client.resumeOrderResults(child.threadId, round.orderId)).some((e) => e.event.type === "order.closed"));
  expect((await front.client.orderResult(child.threadId, round.orderId)).replies.map((r) => r.text)).toEqual(["all of it"]);
}, 20_000);
