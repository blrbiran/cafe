import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { expect, it } from "vitest";
import { barista, identity, startDaemon, tempDir, useCleanup, waitFor } from "./helpers.ts";

/** Spec 2026-12-19 one person §4.1: one person's linked devices pass every owner check; unlinked ones do not. */
const cleanup = useCleanup();
const digest = (key: string) => createHash("sha256").update(key).digest("hex");

it("lets a linked browser cancel, answer, see the inbox and stop as the person, and refuses it once unlinked", async () => {
  const d = await startDaemon("links", { mode: "root" });
  cleanup.push(d.stop);
  const cli = "a".repeat(64);
  const browser = "b".repeat(64);
  const stranger = "c".repeat(64);
  // `slow` holds an Order open (cancel); `dev` replies at once and later escalates a question.
  const slow = await barista(d.addr, identity("slow"), async (h) => { await h.ack(); await new Promise(() => {}); });
  const dev = await barista(d.addr, identity("dev"));
  cleanup.push(() => slow.client.close(), () => dev.client.close());

  // Before linking, the browser is someone else.
  const parent = await d.daemon.createOrder({ kind: "order", body: "pick a release date", to: "dev" }, undefined, cli);
  await waitFor(() => d.daemon.closingEvent(parent.threadId, parent.orderId)?.event.type === "order.closed");
  const question = await dev.client.ask({ body: "Friday or Monday?", escalate: true, parentThreadId: parent.threadId, parentOrderId: parent.orderId });
  await waitFor(async () => (await d.daemon.inbox(cli)).questions.length === 1);
  expect((await d.daemon.inbox(browser)).questions).toEqual([]);
  expect((await d.daemon.inbox(browser)).threads).toEqual([]);
  await expect(d.daemon.answerClarification(parent.threadId, question.threadId, { clarificationOrderId: question.orderId, text: "x" }, browser)).rejects.toMatchObject({ code: "not_owner" });

  expect(d.daemon.store.ownerLinks.link(digest(browser), digest(cli))).toBe("linked");
  // Inbox: the person's questions and conversations, from either credential.
  const view = await d.daemon.inbox(browser);
  expect(view.questions.map((q) => q.question.threadId)).toEqual([question.threadId]);
  expect(view.threads.map((t) => t.threadId)).toEqual([parent.threadId]);
  expect(d.daemon.answerableChildren([d.daemon.metaOf(question.threadId)!], browser)).toEqual([question.threadId]);
  expect(d.daemon.viewerOf(d.daemon.metaOf(parent.threadId)!, browser)).toEqual({ cancel: true, replace: true, stop: true });
  expect(d.daemon.viewerOf(d.daemon.metaOf(parent.threadId)!, stranger)).toEqual({ cancel: false, replace: false, stop: false });

  // Answer from the browser: accepted, and recorded with the parent Order's actor (replication checks it).
  const answer = await d.daemon.answerClarification(parent.threadId, question.threadId, { clarificationOrderId: question.orderId, text: "Friday" }, browser);
  const actorOf = (threadId: string, orderId: string) => d.daemon.store.readEvents(d.daemon.metaOf(threadId)!.file).find((e) => e.orderId === orderId && e.event.type === "order.created")?.actor;
  expect(actorOf(question.threadId, answer.orderId)).toEqual(actorOf(parent.threadId, parent.orderId));

  // Cancel a CLI-started open Order from the browser; a stranger cannot.
  const open = await d.daemon.createOrder({ kind: "order", body: "long job", to: "slow" }, undefined, cli);
  await expect(d.daemon.cancel(open.threadId, open.orderId, { ownerKey: stranger, loopback: true })).rejects.toMatchObject({ code: "not_order_owner" });
  await d.daemon.cancel(open.threadId, open.orderId, { ownerKey: browser, loopback: true });
  await waitFor(() => d.daemon.closingEvent(open.threadId, open.orderId)?.event.type === "order.closed");

  // A browser-started Order is the person's too: the CLI sees and cancels it.
  const fromWeb = await d.daemon.createOrder({ kind: "order", body: "web job", to: "slow" }, undefined, browser);
  expect((await d.daemon.inbox(cli)).threads.map((t) => t.threadId)).toContain(fromWeb.threadId);
  await d.daemon.cancel(fromWeb.threadId, fromWeb.orderId, { ownerKey: cli, loopback: true });

  // Unlinked: the browser is itself again (reverse check), its own Orders stay its own.
  expect(d.daemon.store.ownerLinks.unlink(digest(browser))).toBe(true);
  expect(d.daemon.viewerOf(d.daemon.metaOf(parent.threadId)!, browser)).toEqual({ cancel: false, replace: false, stop: false });
  expect((await d.daemon.inbox(browser)).threads.map((t) => t.threadId)).toEqual([fromWeb.threadId]);
  const again = await d.daemon.createOrder({ kind: "order", body: "another long job", to: "slow" }, undefined, cli);
  await expect(d.daemon.cancel(again.threadId, again.orderId, { ownerKey: browser, loopback: true })).rejects.toMatchObject({ code: "not_order_owner" });
  await expect(d.daemon.stopTask(parent.threadId, parent.orderId, { ownerKey: browser, loopback: true })).rejects.toMatchObject({ code: "not_order_owner" });
});

it("keeps links one level and never re-links a device silently", async () => {
  const d = await startDaemon("links-rules");
  cleanup.push(d.stop);
  const links = d.daemon.store.ownerLinks;
  expect(links.link("dev1", "person")).toBe("linked");
  expect(links.link("dev1", "person")).toBe("linked");
  expect(links.link("dev1", "someone-else")).toBe("conflict");
  expect(links.link("person", "person")).toBe("same");
  expect(links.link("person", "someone-else")).toBe("conflict");
  expect(links.digestsOf("person")).toEqual(["person", "dev1"]);
  // A device is never anyone's person.
  expect(links.link("dev3", "dev1")).toBe("conflict");
  expect(links.link("dev2", "person")).toBe("linked");
  expect(links.unlinkAll("person")).toBe(2);
  expect(links.person("dev1")).toBe("dev1");
});

it("starts on an old Home without the links table, and creates it on the first link", async () => {
  const home = tempDir(cleanup, "cafe-links-old-");
  const d = await startDaemon("links-old", { home });
  await d.stop();
  const db = new DatabaseSync(join(home, "cafe.db"));
  db.exec("DROP TABLE IF EXISTS state_owner_links");
  db.close();
  const again = await startDaemon("links-old", { home });
  cleanup.push(again.stop);
  expect(again.daemon.store.ownerLinks.person("dev1")).toBe("dev1");
  expect(again.daemon.store.ownerLinks.link("dev1", "person")).toBe("linked");
  await again.stop();
  const reopened = await startDaemon("links-old", { home });
  cleanup.push(reopened.stop);
  expect(reopened.daemon.store.ownerLinks.person("dev1")).toBe("person");
});
