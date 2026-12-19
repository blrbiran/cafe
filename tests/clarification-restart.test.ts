import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { TeamSpec } from "@cafe/protocol";
import { FAST, SHORT, barista, identity, startDaemon, waitFor, useCleanup } from "./helpers.ts";
import { readFileSync, existsSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";

// #208: a member that restarts keeps its roster identity but gets a new agentId. The human's answer
// to its clarification was keyed on the old agentId, so it became a permanent `requester_offline`
// even though the same member (team/channel/name) was back online.
const cleanup = useCleanup();

function seedLegacyDelivery(d: Awaited<ReturnType<typeof startDaemon>>, parent: { threadId: string; orderId: string }, agentId: string, keepAssignment: boolean): void {
  const store = d.daemon.store;
  const file = d.daemon.thread(parent.threadId)!.meta.file;
  const deliveries = () => store.readOrderEvents(file, parent.orderId).filter(({ event }) => event.type === "order.delivered" && event.agentId === agentId);
  const current = deliveries();
  expect(current).toHaveLength(1);
  const { eventId, event } = current[0]!;
  expect(event).toMatchObject({ protectedIdentity: true, assignmentId: expect.any(String) });

  // Change the exact delivery in the scratch database, including its projected query columns.
  const db = new DatabaseSync(join(d.home, "cafe.db"));
  try {
    const assignmentPath = keepAssignment ? "" : ", '$.event.assignmentId'";
    const assignmentColumn = keepAssignment ? "" : ", assignment_id = NULL";
    const { changes } = db.prepare(`
      UPDATE events
      SET json = json_remove(json, '$.event.protectedIdentity'${assignmentPath}), protected = NULL${assignmentColumn}
      WHERE event_id = ?
    `).run(eventId);
    expect(changes).toBe(1);
  } finally {
    db.close();
  }

  const legacy = deliveries()[0]!;
  expect(legacy.event).toEqual(keepAssignment ? { type: "order.delivered", agentId, assignmentId: expect.any(String) } : { type: "order.delivered", agentId });
  expect(store.debugEventsColumns(eventId)).toMatchObject({
    protected: null, assignment_id: keepAssignment ? expect.any(String) : null,
  });
}

describe("a clarification stays answerable after the asker restarts (#208)", () => {
  it("accepts the answer for the restarted member with the same roster identity", async () => {
    const d = await startDaemon("clarify-restart", { mode: "root" });
    cleanup.push(d.stop);
    const spec = TeamSpec.parse({ name: "lab", channel: "lab", members: [{ name: "dev", duty: "developer", dir: ".", mode: "headless" }] });
    d.daemon.publishRoster(d.home, spec);
    const devId = (restart: boolean) => identity("dev", { team: "lab", teamChannel: "lab", member: "dev", duty: "developer", mode: "headless", cwd: d.home, channels: ["lab"], ...(restart ? { resumeAgentId: undefined } : {}) });

    let first: Awaited<ReturnType<typeof barista>>;
    first = await barista(d.addr, devId(false), async (h) => {
      await h.ack();
      await first.client.ask({ body: "which syntax?", escalate: true, parentOrderId: h.order.orderId, parentThreadId: h.order.threadId });
    });
    // A person asks (owner key → human clarifications allowed), then the member escalates.
    const ownerFile = join(d.home, "order-owner.key");
    if (!existsSync(ownerFile)) writeFileSync(ownerFile, randomBytes(32).toString("hex"), { mode: 0o600 });
    const owner = readFileSync(ownerFile, "utf8").trim();
    const ask = await fetch(`http://${d.addr}/api/orders`, {
      method: "POST", headers: { "content-type": "application/json", "x-cafe-order-owner": owner },
      body: JSON.stringify({ body: "check the parser", to: "dev" }),
    });
    const parent = await ask.json() as { threadId: string; orderId: string };
    const children = async () => (await (await fetch(`http://${d.addr}/api/threads?parent=${parent.threadId}`)).json()) as Array<{ threadId: string; clarification?: { orderId: string }; parentThreadId?: string }>;
    await waitFor(async () => (await children()).some((c) => c.clarification && c.parentThreadId === parent.threadId), 6000);
    const clarification = (await children()).find((c) => c.clarification && c.parentThreadId === parent.threadId)!;

    // The member restarts: same roster identity, a fresh agentId.
    first.client.close();
    await waitFor(() => !d.daemon.registry.all().some((r) => r.agentId === first.rec.agentId), 4000);
    // The successor records what it actually receives, so a 200 from the answer endpoint cannot
    // hide a delivery that was journaled and then dropped (#244 review finding).
    const delivered: string[] = [];
    const second = await barista(d.addr, devId(true), async (h) => { await h.ack(); delivered.push(h.order.body); await h.reply("C syntax"); });
    cleanup.push(() => second.client.close());
    expect(second.rec.agentId).not.toBe(first.rec.agentId);

    const answer = await fetch(`http://${d.addr}/api/threads/${parent.threadId}/clarifications/${clarification.threadId}/answer`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-cafe-order-owner": owner },
      body: JSON.stringify({ clarificationOrderId: clarification.clarification!.orderId, text: "C syntax" }),
    });
    expect(answer.status, await answer.text()).toBe(200);
    await waitFor(() => delivered.includes("C syntax"), 6000);
  });
});

describe("a clarification is answerable without protected assignment evidence (#244)", () => {
  it("accepts the answer for a legacy journal whose delivery predates protected identity", async () => {
    // The observed case (#244): the clarification was written on 2026-11-27, before
    // `order.delivered { protectedIdentity: true }` existed (added 2026-11-28). Requiring ONLY
    // protected evidence made that clarification permanently unanswerable. The plain delivery to
    // the same asker still resolves, so the answer goes through.
    // The parent closes when the member's heartbeat lease expires (it never replies): a short one.
    const d = await startDaemon("clarify-noproof", { timing: { ...FAST, heartbeatIntervalMs: SHORT.heartbeatIntervalMs }, config: { mode: "root", security: { mode: "tls", tls: { port: 0 } } } });
    cleanup.push(d.stop);
    const spec = TeamSpec.parse({ name: "lab", channel: "lab", members: [{ name: "dev", duty: "developer", dir: ".", mode: "headless" }] });
    d.daemon.publishRoster(d.home, spec);
    let member!: Awaited<ReturnType<typeof barista>>;
    member = await barista(d.addr, identity("dev", { team: "lab", teamChannel: "lab", member: "dev", duty: "developer", cwd: d.home, channels: ["lab"] }), async (h) => {
      await h.ack();
      await member.client.ask({ body: "which syntax?", escalate: true, parentOrderId: h.order.orderId, parentThreadId: h.order.threadId });
    });
    cleanup.push(() => member.client.close());

    const ownerFile = join(d.home, "order-owner.key");
    if (!existsSync(ownerFile)) writeFileSync(ownerFile, randomBytes(32).toString("hex"), { mode: 0o600 });
    const owner = readFileSync(ownerFile, "utf8").trim();
    const ask = await fetch(`http://${d.addr}/api/orders`, {
      method: "POST", headers: { "content-type": "application/json", "x-cafe-order-owner": owner },
      body: JSON.stringify({ body: "check the parser", to: "dev" }),
    });
    const parent = await ask.json() as { threadId: string; orderId: string };
    type Child = { threadId: string; clarification?: { orderId: string; state?: string }; turns: number };
    const children = async () => (await (await fetch(`http://${d.addr}/api/threads?parent=${parent.threadId}`)).json()) as Child[];
    await waitFor(async () => (await children()).some((c) => c.clarification), 6000);
    const clarification = (await children()).find((c) => c.clarification)!;
    expect(clarification.clarification!.state).toBe("awaiting");
    // This delivery predates `protectedIdentity` but still carries its assignment ID.
    seedLegacyDelivery(d, parent, member.rec.agentId, true);
    // The observed case: the parent Order is already closed by the time the person answers.
    await waitFor(async () => {
      const t = (await (await fetch(`http://${d.addr}/api/threads/${parent.threadId}`)).json()) as { meta: { status: string } };
      return t.meta.status === "done" || t.meta.status === "failed";
    }, 8000);

    const answer = await fetch(`http://${d.addr}/api/threads/${parent.threadId}/clarifications/${clarification.threadId}/answer`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-cafe-order-owner": owner },
      body: JSON.stringify({ clarificationOrderId: clarification.clarification!.orderId, text: "C syntax" }),
    });
    expect(answer.status, await answer.clone().text()).toBe(200);
  });

  it("reports an expired clarification and explains how to retry when the asker is gone", async () => {
    const d = await startDaemon("clarify-expired", { config: { mode: "root", security: { mode: "tls", tls: { port: 0 } } } });
    cleanup.push(d.stop);
    const spec = TeamSpec.parse({ name: "lab", channel: "lab", members: [{ name: "dev", duty: "developer", dir: ".", mode: "headless" }] });
    d.daemon.publishRoster(d.home, spec);
    let member!: Awaited<ReturnType<typeof barista>>;
    member = await barista(d.addr, identity("dev", { team: "lab", teamChannel: "lab", member: "dev", duty: "developer", cwd: d.home, channels: ["lab"] }), async (h) => {
      await h.ack();
      await member.client.ask({ body: "which syntax?", escalate: true, parentOrderId: h.order.orderId, parentThreadId: h.order.threadId });
    });
    const ownerFile = join(d.home, "order-owner.key");
    if (!existsSync(ownerFile)) writeFileSync(ownerFile, randomBytes(32).toString("hex"), { mode: 0o600 });
    const owner = readFileSync(ownerFile, "utf8").trim();
    const ask = await fetch(`http://${d.addr}/api/orders`, {
      method: "POST", headers: { "content-type": "application/json", "x-cafe-order-owner": owner },
      body: JSON.stringify({ body: "check the parser", to: "dev" }),
    });
    const parent = await ask.json() as { threadId: string };
    type Child = { threadId: string; clarification?: { orderId: string; state?: string } };
    const children = async () => (await (await fetch(`http://${d.addr}/api/threads?parent=${parent.threadId}`)).json()) as Child[];
    await waitFor(async () => (await children()).some((c) => c.clarification), 6000);
    const clarification = (await children()).find((c) => c.clarification)!;

    // The asker disappears; the clarification is no longer answerable, and says so.
    member.client.close();
    await waitFor(async () => (await children()).find((c) => c.clarification)?.clarification?.state === "expired", 6000);
    const answer = await fetch(`http://${d.addr}/api/threads/${parent.threadId}/clarifications/${clarification.threadId}/answer`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-cafe-order-owner": owner },
      body: JSON.stringify({ clarificationOrderId: clarification.clarification!.orderId, text: "C syntax" }),
    });
    expect(answer.status).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(await answer.json())).toContain("offline");
  });

  // #244: the list view and `cafe answer` used two different tests. A clarification from a journal
  // written before `order.delivered` carried an assignmentId is answerable to the first (the asker
  // is online) but was rejected by the second (`clarification_expired`), and the Web kept counting
  // it as "in progress" forever. Both must use one predicate: when the asker is online, the answer
  // is accepted and actually delivered.
  it("agrees with the list: an online asker's legacy clarification is answerable, not expired (#244)", async () => {
    const d = await startDaemon("clarify-agree", { config: { mode: "root", security: { mode: "tls", tls: { port: 0 } } } });
    cleanup.push(d.stop);
    const spec = TeamSpec.parse({ name: "lab", channel: "lab", members: [{ name: "dev", duty: "developer", dir: ".", mode: "headless" }] });
    d.daemon.publishRoster(d.home, spec);
    const delivered: string[] = [];
    let member!: Awaited<ReturnType<typeof barista>>;
    member = await barista(d.addr, identity("dev", { team: "lab", teamChannel: "lab", member: "dev", duty: "developer", cwd: d.home, channels: ["lab"] }), async (h) => {
      if (h.order.clarificationRecipient) { delivered.push(h.order.body); await h.ack(); await h.reply("answer accepted"); return; }
      await h.ack();
      await member.client.ask({ body: "which syntax?", escalate: true, parentOrderId: h.order.orderId, parentThreadId: h.order.threadId });
    });
    cleanup.push(() => member.client.close());
    const ownerFile = join(d.home, "order-owner.key");
    if (!existsSync(ownerFile)) writeFileSync(ownerFile, randomBytes(32).toString("hex"), { mode: 0o600 });
    const owner = readFileSync(ownerFile, "utf8").trim();
    const ask = await fetch(`http://${d.addr}/api/orders`, {
      method: "POST", headers: { "content-type": "application/json", "x-cafe-order-owner": owner },
      body: JSON.stringify({ body: "check the parser", to: "dev" }),
    });
    const parent = await ask.json() as { threadId: string; orderId: string };
    type Child = { threadId: string; clarification?: { orderId: string; state?: string }; turns: number };
    const children = async () => (await (await fetch(`http://${d.addr}/api/threads?parent=${parent.threadId}`)).json()) as Child[];
    await waitFor(async () => (await children()).some((c) => c.clarification), 6000);
    const clarification = (await children()).find((c) => c.clarification)!;
    // This older delivery has neither protected identity nor an assignment ID.
    seedLegacyDelivery(d, parent, member.rec.agentId, false);
    await waitFor(async () => (await children()).find((c) => c.clarification)?.clarification?.state === "awaiting", 4000);

    const answer = await fetch(`http://${d.addr}/api/threads/${parent.threadId}/clarifications/${clarification.threadId}/answer`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-cafe-order-owner": owner },
      body: JSON.stringify({ clarificationOrderId: clarification.clarification!.orderId, text: "C syntax" }),
    });
    expect(answer.status, await answer.clone().text()).toBe(200);
    await waitFor(() => delivered.includes("C syntax"), 6000);
  }, 30_000);
});

it.each([
  { reason: "manual", answered: false, expected: { state: "expired", expiredReason: "parent_deleted" } },
  { reason: "retention", answered: false, expected: { state: "awaiting", expiredReason: undefined } },
  { reason: "manual", answered: true, expected: { state: "accepted", expiredReason: undefined } },
] as const)("projects the exact deleted parent's clarification ($reason, answered=$answered) (#401)", async ({ reason, answered, expected }) => {
  const d = await startDaemon("clarification-parent-deleted", { mode: "root" });
  cleanup.push(d.stop);
  const owner = randomBytes(32).toString("hex");
  const post = (path: string, data: unknown) => fetch(`http://${d.addr}${path}`, {
    method: "POST", headers: { "content-type": "application/json", "x-cafe-order-owner": owner }, body: JSON.stringify(data),
  });
  const member = await barista(d.addr, identity("dev"), async (h) => {
    await h.ack();
    if (!h.order.clarificationRecipient) {
      await member.client.ask({ body: "which syntax?", escalate: true, parentThreadId: h.order.threadId, parentOrderId: h.order.orderId });
    }
    await h.reply("done");
  });
  cleanup.push(() => member.client.close());
  const created = await post("/api/orders", { body: "check parser", to: "dev" });
  expect(created.status).toBe(200);
  const parent = await created.json() as { threadId: string; orderId: string };
  const children = async () => (await (await fetch(`http://${d.addr}/api/threads?parent=${parent.threadId}`)).json()) as import("@cafe/protocol").ThreadMeta[];
  await waitFor(() => d.daemon.thread(parent.threadId)?.meta.status === "done", 6000);
  const question = (await children()).find((c) => c.clarification)!;
  expect(question.clarification!.state).toBe("awaiting");
  if (answered) {
    const response = await post(`/api/threads/${parent.threadId}/clarifications/${question.threadId}/answer`, { clarificationOrderId: question.clarification!.orderId, text: "C syntax" });
    expect(response.status, await response.clone().text()).toBe(200);
    await waitFor(() => d.daemon.thread(question.threadId)?.meta.status === "done", 6000);
  }
  if (reason === "manual") {
    if (!answered) {
      const ownQuestion = await fetch(`http://${d.addr}/api/threads/${question.threadId}`, { method: "DELETE" });
      expect(ownQuestion.status).toBe(400);
      expect(await ownQuestion.json()).toMatchObject({ error: "thread_has_dependents" });
      const refused = await fetch(`http://${d.addr}/api/threads/${parent.threadId}`, { method: "DELETE" });
      expect(refused.status).toBe(400);
      expect(await refused.json()).toMatchObject({ error: "thread_has_dependents" });
      expect(d.daemon.store.threads.get(parent.threadId)?.orderId).toBe(parent.orderId);
    }
    d.daemon.store.deleteThreads([d.daemon.store.threads.get(parent.threadId)!], "manual");
  } else {
    d.daemon.store.deleteThreads([d.daemon.store.threads.get(parent.threadId)!], "retention");
  }
  const view = async (id: string) => (await (await fetch(`http://${d.addr}/api/threads/${id}?limit=1`)).json()).meta.clarification;
  for (const projected of [await view(question.threadId), (await children()).find((c) => c.threadId === question.threadId)?.clarification]) {
    expect({ state: projected?.state, expiredReason: projected?.expiredReason }).toEqual(expected);
  }
  if (reason === "manual" && !answered) {
    // The tombstone is still present for this Thread ID; it does not name this newer parent Order.
    const threadId = "clarification-of-newer-run";
    d.daemon.store.putThread({ ...question, threadId, file: d.daemon.store.threadFile(threadId, question.createdAt), parentOrderId: "newer-parent-order" });
    const newer = await view(threadId);
    expect(newer.state).toBe("awaiting");
    expect(newer.expiredReason).toBeUndefined();
  }
});

// Round 160 (new-user walkthrough): a member asked, then went away for good. Nobody could answer the
// question, yet deleting refused ("is waiting for an answer") and cancel said stale: no way forward.
it("a question whose asker is gone no longer blocks the person's delete; an answerable one says how to answer", async () => {
  const d = await startDaemon("clarification-asker-gone", { mode: "root" });
  cleanup.push(d.stop);
  const owner = randomBytes(32).toString("hex");
  const post = (path: string, data: unknown) => fetch(`http://${d.addr}${path}`, {
    method: "POST", headers: { "content-type": "application/json", "x-cafe-order-owner": owner }, body: JSON.stringify(data),
  });
  const member = await barista(d.addr, identity("dev"), async (h) => {
    await h.ack();
    await member.client.ask({ body: "which syntax?", escalate: true, parentThreadId: h.order.threadId, parentOrderId: h.order.orderId });
    await h.reply("asked");
  });
  const parent = await (await post("/api/orders", { body: "check parser", to: "dev" })).json() as { threadId: string; orderId: string };
  await waitFor(() => d.daemon.thread(parent.threadId)?.meta.status === "done", 6000);
  const children = async () => (await (await fetch(`http://${d.addr}/api/threads?parent=${parent.threadId}`)).json()) as import("@cafe/protocol").ThreadMeta[];
  const question = (await children()).find((c) => c.clarification)!;
  const kept = await fetch(`http://${d.addr}/api/threads/${parent.threadId}`, { method: "DELETE" });
  expect(kept.status).toBe(400);
  expect((await kept.json() as { message: string }).message).toContain(`cafe answer ${parent.threadId} ${question.threadId}`);

  member.client.close();
  await waitFor(async () => (await children()).find((c) => c.threadId === question.threadId)?.clarification?.state === "expired", 6000);
  const removed = await fetch(`http://${d.addr}/api/threads/${parent.threadId}`, { method: "DELETE" });
  expect(removed.status, await removed.clone().text()).toBe(200);
  const after = (await (await fetch(`http://${d.addr}/api/threads/${question.threadId}?limit=1`)).json()).meta.clarification;
  expect({ state: after.state, expiredReason: after.expiredReason }).toEqual({ state: "expired", expiredReason: "parent_deleted" });
});

// #294: cancelling the parent made its clarification permanently unanswerable, yet every view kept
// offering `cafe answer`. The list must say so (one predicate with the answer path), and a late
// reply on the cancelled Order is recorded but marked as arriving after the cancel.
describe("a cancelled parent withdraws its clarification (#294)", () => {
  it("reports expired/parent_cancelled, refuses the answer, and marks a late reply", async () => {
    const { afterCancelEventIds } = await import("@cafe/protocol");
    const d = await startDaemon("clarify-cancel", { mode: "root" });
    cleanup.push(d.stop);
    const spec = TeamSpec.parse({ name: "lab", channel: "lab", members: [{ name: "dev", duty: "developer", dir: ".", mode: "headless" }] });
    d.daemon.publishRoster(d.home, spec);
    let member!: Awaited<ReturnType<typeof barista>>;
    let held: { reply(text: string): Promise<void> } | undefined;
    member = await barista(d.addr, identity("dev", { team: "lab", teamChannel: "lab", member: "dev", duty: "developer", mode: "headless", cwd: d.home, channels: ["lab"] }), async (h) => {
      await h.ack();
      held = h;
      await member.client.ask({ body: "Cover the old syntax too?", escalate: true, parentOrderId: h.order.orderId, parentThreadId: h.order.threadId });
    });
    cleanup.push(() => member.client.close());
    const ownerFile = join(d.home, "order-owner.key");
    if (!existsSync(ownerFile)) writeFileSync(ownerFile, randomBytes(32).toString("hex"), { mode: 0o600 });
    const owner = readFileSync(ownerFile, "utf8").trim();
    const parent = await (await fetch(`http://${d.addr}/api/orders`, {
      method: "POST", headers: { "content-type": "application/json", "x-cafe-order-owner": owner },
      body: JSON.stringify({ body: "verify the parser", to: "dev" }),
    })).json() as { threadId: string; orderId: string };
    type Child = { threadId: string; clarification?: { orderId: string; state?: string; expiredReason?: string } };
    const children = async () => (await (await fetch(`http://${d.addr}/api/threads?parent=${parent.threadId}`)).json()) as Child[];
    await waitFor(async () => (await children()).some((c) => c.clarification?.state === "awaiting"), 6000);
    const clarification = (await children()).find((c) => c.clarification)!;

    const cancel = await fetch(`http://${d.addr}/api/threads/${parent.threadId}/orders/${parent.orderId}/cancel`, { method: "POST", headers: { "x-cafe-order-owner": owner } });
    expect(cancel.status, await cancel.clone().text()).toBe(200);
    // The asker is still online: only the cancelled parent makes it unanswerable.
    await waitFor(async () => (await children()).find((c) => c.clarification)?.clarification?.state === "expired", 6000);
    expect((await children()).find((c) => c.clarification)!.clarification!.expiredReason).toBe("parent_cancelled");
    const answer = await fetch(`http://${d.addr}/api/threads/${parent.threadId}/clarifications/${clarification.threadId}/answer`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-cafe-order-owner": owner },
      body: JSON.stringify({ clarificationOrderId: clarification.clarification!.orderId, text: "yes" }),
    });
    expect(answer.status).toBe(409);

    // The member finishes anyway: its reply is kept, and every view can tell it came too late.
    await held!.reply("parser verified");
    type Detail = { meta: { status: string }; events: Array<{ eventId: string; orderId: string; event: { type: string; text?: string } }> };
    const detail = async () => (await (await fetch(`http://${d.addr}/api/threads/${parent.threadId}`)).json()) as Detail;
    await waitFor(async () => (await detail()).events.some((e) => e.event.type === "order.replied" && e.event.text === "parser verified"), 6000);
    const t = await detail();
    expect(t.meta.status).toBe("cancelled");
    const late = afterCancelEventIds(t.events as never);
    const reply = t.events.find((e) => e.event.type === "order.replied" && e.event.text === "parser verified")!;
    expect(late.has(reply.eventId)).toBe(true);
  });
});
