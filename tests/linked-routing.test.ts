import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { CafeClient } from "@cafe/protocol/client";
import { FAST, identity, startDaemon, tempDir, useCleanup, waitFor } from "./helpers.ts";
import { startEnrolledChild } from "./tls-helpers.ts";

const cleanup = useCleanup();
type Created = { threadId: string; orderId: string; decision: { needsHuman?: boolean } };

/** Three TLS Hosts: the person asks on `owner`; the member answering it lives on `worker`. */
async function network(name: string) {
  const temp = tempDir(cleanup, `cafe-${name}-`);
  const home = (host: string) => { const dir = join(temp, host); mkdirSync(dir); return dir; };
  const root = await startDaemon(`${name}-hub`, { mode: "root", home: home("root"), config: { security: { mode: "tls", tls: { port: 0 } } } });
  cleanup.push(root.stop);
  const timing = { ...FAST, unicastDeadlineMs: 15_000, linkConnectTimeoutMs: 2000 };
  const owner = await startEnrolledChild(root, `${name}-owner`, { home: home("owner"), timing });
  cleanup.push(owner.stop);
  const worker = await startEnrolledChild(root, `${name}-worker`, { home: home("worker"), timing });
  cleanup.push(worker.stop);
  const client = new CafeClient({ daemon: worker.addr });
  client.onOrder((h) => { void h.ack().then(() => h.reply(h.order.clarificationRecipient ? "used the answer" : "need a decision")).catch(() => {}); });
  const member = await client.connect(identity("tester"));
  cleanup.push(() => client.close());
  await waitFor(() => owner.daemon.rootOnline && worker.daemon.rootOnline && !!owner.daemon.registry.get(member!.agentId));
  const ownerKey = "a".repeat(64);
  const response = await fetch(`http://${owner.addr}/api/orders`, {
    method: "POST", headers: { "content-type": "application/json", "x-cafe-order-owner": ownerKey }, body: JSON.stringify({ body: "check parsing", to: "tester" }),
  });
  expect(response.status, await response.clone().text()).toBe(200);
  const parent = await response.json() as Created;
  await waitFor(() => owner.daemon.closingEvent(parent.threadId, parent.orderId)?.event.type === "order.closed");
  await waitFor(() => !!root.daemon.store.threads.get(parent.threadId) && !!worker.daemon.closingEvent(parent.threadId, parent.orderId));
  const ask = (body: string) => client.ask({ body, escalate: true, parentOrderId: parent.orderId, parentThreadId: parent.threadId }) as Promise<Created>;
  /** Wait until the owner Home committed the member's own publication and close events. */
  const arrived = async (question: Created) => {
    await waitFor(() => !!worker.daemon.closingEvent(question.threadId, question.orderId));
    const file = worker.daemon.store.threads.get(question.threadId)!.file;
    const publication = worker.daemon.store.orderFacts.clarificationQuestion(file, question.orderId)!;
    const close = worker.daemon.closingEvent(question.threadId, question.orderId)!;
    await waitFor(() => committed(owner.home, publication.eventId!) === "order.created" && committed(owner.home, close.eventId!) === "order.closed");
    return publication;
  };
  return { root, owner, worker, parent, ask, arrived, ownerKey };
}

function committed(home: string, eventId: string): string | undefined {
  const db = new DatabaseSync(join(home, "cafe.db"), { readOnly: true });
  try { return (db.prepare("SELECT type FROM events WHERE event_id = ?").get(eventId) as { type?: string } | undefined)?.type; }
  finally { db.close(); }
}

it("routes a question to the requester's Home when the Root cannot derive its parent, and the answer completes", async () => {
  const { root, owner, parent, ask, arrived, ownerKey } = await network("route-derive");
  // The member got the parent over its direct link before the Root had it: the Root's own lookup
  // finds nothing at the moment the question is written.
  const daemon = root.daemon as unknown as { orderCreatorHost(threadId: string, orderId: string): string | undefined };
  const derive = daemon.orderCreatorHost.bind(daemon);
  daemon.orderCreatorHost = (threadId, orderId) => threadId === parent.threadId ? undefined : derive(threadId, orderId);
  let question: Created;
  try {
    question = await ask("include an example?");
    expect(question.decision.needsHuman).toBe(true);
    const publication = await arrived(question);
    expect(publication.event.type === "order.created" && publication.event.order.parentHost).toBe(owner.daemon.hostId);
  } finally {
    daemon.orderCreatorHost = derive;
  }
  const parentView = async () => (await owner.daemon.projectTaskMetas([owner.daemon.metaOf(parent.threadId)!]))[0]!;
  expect((await parentView()).openQuestions).toBe(1);
  const answer = await owner.daemon.answerClarification(parent.threadId, question.threadId, { clarificationOrderId: question.orderId, text: "yes" }, ownerKey);
  await waitFor(() => owner.daemon.closingEvent(answer.threadId, answer.orderId)?.event.type === "order.closed");
  expect(owner.daemon.closingEvent(answer.threadId, answer.orderId)?.event).toMatchObject({ status: "done" });
  expect((await parentView()).openQuestions).toBeUndefined();
}, 60_000);

it("routes a question to the requester's Home after the Root pruned the parent", async () => {
  const { root, parent, ask, arrived } = await network("route-pruned");
  await waitFor(() => Date.now() > (root.daemon.store.threads.get(parent.threadId)?.lastActivityAt ?? Infinity));
  root.daemon.prune(0, false);
  expect(root.daemon.store.threads.get(parent.threadId)).toBeUndefined();
  const question = await ask("include an example?");
  await arrived(question);
}, 60_000);

it("the Root keeps a parent with an unanswered question through retention, and the answer completes", async () => {
  const { root, owner, parent, ask, arrived, ownerKey } = await network("route-retain");
  const question = await ask("include an example?");
  await arrived(question);
  await waitFor(() => root.daemon.store.pendingQuestionIds().has(question.threadId));
  await waitFor(() => Date.now() > (root.daemon.store.threads.get(parent.threadId)?.lastActivityAt ?? Infinity));
  root.daemon.prune(0, false);
  expect(root.daemon.store.threads.get(parent.threadId)).toBeDefined();
  const answer = await owner.daemon.answerClarification(parent.threadId, question.threadId, { clarificationOrderId: question.orderId, text: "yes" }, ownerKey);
  await waitFor(() => owner.daemon.closingEvent(answer.threadId, answer.orderId)?.event.type === "order.closed");
  expect(owner.daemon.closingEvent(answer.threadId, answer.orderId)?.event).toMatchObject({ status: "done" });
}, 60_000);

it("a question an older Root never routed is fetched when the person lists their work", async () => {
  const { root, owner, ask, worker, parent } = await network("route-old");
  const { threadHosts } = root.daemon.store;
  const original = threadHosts.parentHostOf;
  threadHosts.parentHostOf = undefined;
  let eventId: string;
  try {
    const question = await ask("include an example?");
    await waitFor(() => !!root.daemon.closingEvent(question.threadId, question.orderId));
    const file = worker.daemon.store.threads.get(question.threadId)!.file;
    eventId = worker.daemon.store.orderFacts.clarificationQuestion(file, question.orderId)!.eventId!;
    expect(committed(owner.home, eventId)).toBeUndefined();
  } finally {
    threadHosts.parentHostOf = original;
  }
  const parentView = async () => (await owner.daemon.projectTaskMetas([owner.daemon.metaOf(parent.threadId)!]))[0]!;
  expect((await parentView()).openQuestions).toBeUndefined();
  await waitFor(() => committed(owner.home, eventId) === "order.created");
  await waitFor(async () => (await parentView()).openQuestions === 1);
}, 60_000);

it("a child that names a parent its asker never received is not an open question", async () => {
  const { owner, parent } = await network("route-stray");
  const { store } = owner.daemon;
  const at = Date.now();
  const threadId = "stray-question";
  const from = { id: "stray-agent", address: "stray#1@elsewhere", host: "elsewhere" };
  const file = store.threadFile(threadId, at);
  store.putThread({ threadId, orderId: "stray-order", kind: "order", status: "done", from, parentThreadId: parent.threadId, parentOrderId: parent.orderId,
    createdAt: at, lastActivityAt: at, file, turns: 1, targets: [], summary: "question", summaryTurn: 1, replies: [], declines: [],
    clarification: { orderId: "stray-order", question: "pick one" } });
  const [view] = await owner.daemon.projectTaskMetas([owner.daemon.metaOf(parent.threadId)!]);
  expect(view!.openQuestions).toBeUndefined();
}, 60_000);
