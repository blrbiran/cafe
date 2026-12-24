import { request as httpRequest } from "node:http";
import { networkInterfaces } from "node:os";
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

  expect((await detail(mine)).viewer).toEqual({ cancel: true, replace: true, stop: true });
  expect((await detail(theirs)).viewer).toEqual({ cancel: false, replace: false, stop: false });
  expect((await detail()).viewer).toBeUndefined();
  expect((await detail("not-a-key")).viewer).toEqual({ cancel: false, replace: false, stop: false });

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

/** The machine's LAN address, so a request reaches the daemon as a remote (non-loopback) caller. */
function lanAddress(): string | undefined {
  for (const list of Object.values(networkInterfaces())) for (const ni of list ?? []) if (ni.family === "IPv4" && !ni.internal) return ni.address;
  return undefined;
}

function remote(addr: string, path: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port: Number(addr.split(":")[1]), path, method: init.method ?? "GET", headers: { authorization: "Bearer t0k", ...init.headers }, localAddress: lanAddress() }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on("error", reject);
    req.end(init.body);
  });
}

it("ignores the owner key on a remote plain-HTTP read and refuses it on a cancel (§4.3)", async () => {
  // Without a non-loopback interface every request is loopback; nothing remote to check.
  if (!lanAddress()) return;
  const d = await startDaemon("viewer-remote", { mode: "root" });
  cleanup.push(d.stop);
  const mine = "b".repeat(64);
  const order = await d.daemon.createOrder({ kind: "order", body: "hold", to: "nobody" }, undefined, mine).catch(() => undefined);
  const threadId = order?.threadId ?? (await d.daemon.createOrder({ kind: "order", body: "hold" }, undefined, mine)).threadId;
  const detail = await remote(d.addr, `/api/threads/${threadId}`, { headers: { "x-cafe-order-owner": mine } });
  expect(detail.status).toBe(200);
  expect(JSON.parse(detail.body).viewer).toBeUndefined();
  const cancel = await remote(d.addr, `/api/threads/${threadId}/cancel`, { method: "POST", headers: { "x-cafe-order-owner": mine, "content-type": "application/json" }, body: JSON.stringify({ orderId: order?.orderId ?? "x" }) });
  expect(cancel.status).toBe(403);
  expect(JSON.parse(cancel.body).error).toBe("tls_required");
});
