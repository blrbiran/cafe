import { expect, it } from "vitest";
import { barista, identity, startDaemon, useCleanup, waitFor } from "./helpers.ts";

/** Spec 2026-12-19 one person §4.3: the Web is told what its viewer may do, by the action's own predicates. */
const cleanup = useCleanup();

it("reports cancel/stop on the detail and answerable questions on the children list, per owner credential", async () => {
  const d = await startDaemon("viewer", { mode: "root" });
  cleanup.push(d.stop);
  const dev = await barista(d.addr, identity("dev"));
  cleanup.push(() => dev.client.close());
  const mine = "b".repeat(64);
  const theirs = "c".repeat(64);
  const parent = await d.daemon.createOrder({ kind: "order", body: "pick a release date", to: "dev" }, undefined, mine);
  const get = async (path: string, key?: string) => {
    const res = await fetch(`http://${d.addr}${path}`, { headers: key ? { "x-cafe-order-owner": key } : {} });
    expect(res.status).toBe(200);
    return res.json() as Promise<Record<string, unknown>>;
  };
  const detail = (key?: string) => get(`/api/threads/${parent.threadId}`, key);

  expect((await detail(mine)).viewer).toEqual({ cancel: true, stop: true });
  expect((await detail(theirs)).viewer).toEqual({ cancel: false, stop: false });
  expect((await detail()).viewer).toBeUndefined();
  expect((await detail("not-a-key")).viewer).toEqual({ cancel: false, stop: false });

  await waitFor(() => d.daemon.closingEvent(parent.threadId, parent.orderId)?.event.type === "order.closed");
  const question = await dev.client.ask({ body: "Friday or Monday?", escalate: true, parentThreadId: parent.threadId, parentOrderId: parent.orderId });
  const children = (key?: string) => get(`/api/threads?parent=${parent.threadId}&view=1`, key);
  await waitFor(async () => ((await children(mine)).answerable as string[] | undefined)?.length === 1);
  expect((await children(mine)).answerable).toEqual([question.threadId]);
  expect((await children(theirs)).answerable).toEqual([]);
  expect((await children()).answerable).toBeUndefined();

  // Answered: no longer answerable by anyone.
  await d.daemon.answerClarification(parent.threadId, question.threadId, { clarificationOrderId: question.orderId, text: "Friday" }, mine);
  expect((await children(mine)).answerable).toEqual([]);

  // A follow-up from another client makes the current Order theirs: cancel flips, the task root stays mine.
  const follow = await d.daemon.createOrder({ kind: "order", body: "and the changelog?", to: "dev", threadId: parent.threadId }, undefined, theirs);
  expect(follow.threadId).toBe(parent.threadId);
  expect((await detail(mine)).viewer).toMatchObject({ cancel: false });
  expect((await detail(theirs)).viewer).toMatchObject({ cancel: true });
});
