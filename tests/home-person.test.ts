import { createHash } from "node:crypto";
import { chmodSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { barista, identity, startDaemon, useCleanup, waitFor } from "./helpers.ts";

/**
 * Spec 2026-12-19 one person rev.3 §4.6 (#431): the person (this Home's CLI key, or a device linked
 * to it) cancels, stops and answers for any work that began on this Home; replace stays with the owner.
 */
const cleanup = useCleanup();
const digest = (key: string) => createHash("sha256").update(key).digest("hex");

it("lets the Home's person cancel and stop other local clients' work, and nobody else", async () => {
  const d = await startDaemon("home-person", { mode: "root" });
  cleanup.push(d.stop);
  const cli = "a".repeat(64);
  const browser = "b".repeat(64);
  const mcp = "d".repeat(64);
  const phone = "e".repeat(64);
  const keyFile = join(d.home, "order-owner.key");
  writeFileSync(keyFile, cli, { mode: 0o600 });
  const slow = await barista(d.addr, identity("slow"), async (h) => { await h.ack(); await new Promise(() => {}); });
  const dev = await barista(d.addr, identity("dev"));
  cleanup.push(() => slow.client.close(), () => dev.client.close());
  const longJob = (key: string, body = "long job") => d.daemon.createOrder({ kind: "order", body, to: "slow" }, undefined, key);
  const viewer = (threadId: string, key: string) => d.daemon.viewerOf(d.daemon.metaOf(threadId)!, key);
  const closed = (o: { threadId: string; orderId: string }) => waitFor(() => d.daemon.closingEvent(o.threadId, o.orderId)?.event.type === "order.closed");

  // An MCP client's Order: the person cancels it; an unlinked browser cannot; MCP cannot touch the person's.
  const fromMcp = await longJob(mcp);
  expect(viewer(fromMcp.threadId, cli)).toEqual({ cancel: true, replace: false, stop: true });
  expect(viewer(fromMcp.threadId, browser)).toEqual({ cancel: false, replace: false, stop: false });
  await expect(d.daemon.cancel(fromMcp.threadId, fromMcp.orderId, { ownerKey: browser, loopback: true })).rejects.toMatchObject({ code: "not_order_owner" });
  const fromCli = await longJob(cli);
  expect(viewer(fromCli.threadId, mcp)).toEqual({ cancel: false, replace: false, stop: false });
  await expect(d.daemon.cancel(fromCli.threadId, fromCli.orderId, { ownerKey: mcp, loopback: true })).rejects.toMatchObject({ code: "not_order_owner" });
  await expect(d.daemon.stopTask(fromCli.threadId, fromCli.orderId, { ownerKey: mcp, loopback: true })).rejects.toMatchObject({ code: "not_order_owner" });
  await d.daemon.cancel(fromMcp.threadId, fromMcp.orderId, { ownerKey: cli, loopback: true });
  await closed(fromMcp);
  // The cancelled work is told the person did it, not the MCP client.
  const cancelled = d.daemon.store.readEvents(d.daemon.metaOf(fromMcp.threadId)!.file).find((e) => e.event.type === "order.cancelled")?.event;
  expect(cancelled).toMatchObject({ by: `the person at ${d.daemon.host}` });

  // Replace stays with the requester: the person cannot continue the MCP client's conversation as it.
  const mcpOpen = await longJob(mcp, "mcp job 2");
  await expect(d.daemon.createOrder({ kind: "order", body: "instead", to: "slow", threadId: mcpOpen.threadId, replaceOrderId: mcpOpen.orderId }, undefined, cli))
    .rejects.toMatchObject({ code: "not_order_owner" });

  // A linked browser is the person: it stops the MCP client's task; unlinked, it is refused again.
  expect(d.daemon.store.ownerLinks.link(digest(browser), digest(cli))).toBe("linked");
  expect(viewer(mcpOpen.threadId, browser)).toEqual({ cancel: true, replace: false, stop: true });
  await d.daemon.stopTask(mcpOpen.threadId, mcpOpen.orderId, { ownerKey: browser, loopback: true });
  await closed(mcpOpen);
  expect(d.daemon.store.readEvents(d.daemon.metaOf(mcpOpen.threadId)!.file).find((e) => e.event.type === "order.cancelled")?.event)
    .toMatchObject({ by: `the person at ${d.daemon.host}`, reason: "task_stopped" });
  const third = await longJob(mcp, "mcp job 3");
  expect(d.daemon.store.ownerLinks.unlink(digest(browser))).toBe(true);
  expect(viewer(third.threadId, browser)).toEqual({ cancel: false, replace: false, stop: false });
  await expect(d.daemon.cancel(third.threadId, third.orderId, { ownerKey: browser, loopback: true })).rejects.toMatchObject({ code: "not_order_owner" });

  // A device linked to some other key is not the person here, and does not read as linked.
  expect(d.daemon.store.ownerLinks.link(digest(phone), digest(mcp))).toBe("linked");
  expect(viewer(fromCli.threadId, phone)).toEqual({ cancel: false, replace: false, stop: false });
  expect(viewer(third.threadId, phone)).toEqual({ cancel: true, replace: true, stop: true }); // its own person's work
  expect(d.daemon.ownerStatus(phone)).toEqual({ linked: false });
  // Only this Home's CLI key mints codes; the Home's code replaces such a stale link.
  expect(() => d.daemon.mintPairCode(mcp)).toThrow(expect.objectContaining({ code: "not_owner" }));
  d.daemon.redeemPairCode(d.daemon.mintPairCode(cli).code, phone);
  expect(d.daemon.ownerStatus(phone)).toEqual({ linked: true });
  expect(viewer(fromCli.threadId, phone)).toEqual({ cancel: true, replace: true, stop: true });
  expect(d.daemon.store.ownerLinks.unlink(digest(phone))).toBe(true);

  // Work an agent started on this Home: the person cancels it.
  const agentOrder = await dev.client.ask({ body: "hold this one", to: "slow" });
  await waitFor(() => !!d.daemon.metaOf(agentOrder.threadId));
  expect(viewer(agentOrder.threadId, cli)).toMatchObject({ cancel: true });
  await d.daemon.cancel(agentOrder.threadId, agentOrder.orderId, { ownerKey: cli, loopback: true });
  await closed(agentOrder);

  // An MCP client has no answer tool, so a member's question on its work goes to the person:
  // listed in the person's inbox, answerable by the person, and still not by an unlinked browser.
  const asked = await d.daemon.createOrder({ kind: "order", body: "pick a date", to: "dev" }, undefined, mcp);
  await closed(asked);
  const question = await dev.client.ask({ body: "Friday or Monday?", escalate: true, parentThreadId: asked.threadId, parentOrderId: asked.orderId });
  await waitFor(() => !!d.daemon.metaOf(question.threadId) && d.daemon.answerableChildren([d.daemon.metaOf(question.threadId)!], mcp).length === 1);
  expect(d.daemon.answerableChildren([d.daemon.metaOf(question.threadId)!], cli)).toEqual([question.threadId]);
  expect(d.daemon.answerableChildren([d.daemon.metaOf(question.threadId)!], browser)).toEqual([]);
  expect((await d.daemon.inbox(cli)).questions.map((q) => q.question.threadId)).toEqual([question.threadId]);
  expect((await d.daemon.inbox(browser)).questions).toEqual([]);
  await expect(d.daemon.answerClarification(asked.threadId, question.threadId, { clarificationOrderId: question.orderId, text: "Friday" }, browser))
    .rejects.toMatchObject({ code: "not_owner" });
  await d.daemon.answerClarification(asked.threadId, question.threadId, { clarificationOrderId: question.orderId, text: "Friday" }, cli);
  expect(d.daemon.answerableChildren([d.daemon.metaOf(question.threadId)!], mcp)).toEqual([]);

  // The key file decides who the person is: a loose mode is repaired (#548), no file or a link means owners only; a new key counts at once.
  chmodSync(keyFile, 0o644);
  expect(viewer(third.threadId, cli)).toEqual({ cancel: true, replace: false, stop: true });
  expect(statSync(keyFile).mode & 0o777).toBe(0o600);
  renameSync(keyFile, `${keyFile}.real`);
  symlinkSync(`${keyFile}.real`, keyFile);
  expect(viewer(third.threadId, cli)).toEqual({ cancel: false, replace: false, stop: false });
  rmSync(keyFile);
  expect(viewer(third.threadId, cli)).toEqual({ cancel: false, replace: false, stop: false });
  const fresh = "f".repeat(64);
  writeFileSync(keyFile, fresh, { mode: 0o600 });
  expect(viewer(third.threadId, fresh)).toEqual({ cancel: true, replace: false, stop: true });
  expect(viewer(third.threadId, cli)).toEqual({ cancel: false, replace: false, stop: false });
  await d.daemon.cancel(third.threadId, third.orderId, { ownerKey: fresh, loopback: true });
  await closed(third);
  await d.daemon.cancel(fromCli.threadId, fromCli.orderId, { ownerKey: cli, loopback: true });
});
