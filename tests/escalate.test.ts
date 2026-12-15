import { describe, expect, it, vi } from "vitest";
import type { Order } from "@cafe/protocol";
import { CafeClient, keepAlive } from "@cafe/protocol/client";
import { FAST, barista, customer, identity, startDaemon, untilClosed, waitFor, useCleanup } from "./helpers.ts";
import { restartableRoot, rootChild } from "./harness/pair.ts";

const cleanup = useCleanup();

type Delegated = { orderId: string; threadId: string; decision: { mode: string; targets: string[]; reason: string; failure?: string } };

it("reconciles a question's exact parent before reading the owner and recording its answer", async () => {
  const d = await startDaemon("exact-question-parent", { mode: "root" });
  cleanup.push(d.stop);
  const dev = await barista(d.addr, identity("dev"));
  cleanup.push(() => dev.client.close());
  const ask = (body: string, key: string) => d.daemon.createOrder({ kind: "order", body, to: "dev" }, undefined, key);
  const earlier = await ask("first parent", "a".repeat(64));
  const ownerKey = "b".repeat(64);
  const exact = await ask("exact parent", ownerKey);
  await waitFor(() => [earlier, exact].every(({ threadId, orderId }) => d.daemon.closingEvent(threadId, orderId)?.event.type === "order.closed"));
  const question = await dev.client.ask({ body: "which option?", escalate: true, parentThreadId: exact.threadId, parentOrderId: exact.orderId });
  const cached = d.daemon.thread(earlier.threadId)?.events.find(({ event }) => event.type === "order.created")?.event;
  if (cached?.type !== "order.created") throw new Error("fixture has no earlier creation");
  // Model a retained cache hint for an earlier publication, without changing any authoritative row.
  (d.daemon as unknown as { parentLinks: Map<string, Order> }).parentLinks.set(question.threadId, cached.order);
  const answer = await d.daemon.answerClarification(exact.threadId, question.threadId, { clarificationOrderId: question.orderId, text: "first option" }, ownerKey);
  expect(d.daemon.thread(question.threadId)?.events).toContainEqual(expect.objectContaining({ orderId: answer.orderId, event: expect.objectContaining({
    type: "order.created", order: expect.objectContaining({ parentThreadId: exact.threadId, parentOrderId: exact.orderId }),
  }) }));
});

describe("escalation context (#187)", () => {
  it("carries the original task through a second hop", async () => {
    const d = await startDaemon("esc187", { mode: "root", timing: { ...FAST, graceMs: 60 } });
    cleanup.push(d.stop);

    // person asks "Render the CSV report with timestamps" → lead → delegates "subtask" to dev →
    // dev escalates "UTC or local time?" back to its sender (lead). That escalation is the second
    // hop: it must still carry the original task, not only dev's sub-question.
    let escalatedToLead: { parentContext?: string; rootContext?: string; body: string } | undefined;

    let dev!: Awaited<ReturnType<typeof barista>>;
    dev = await barista(d.addr, identity("dev"), async (h) => {
      const stop = keepAlive(h, FAST.heartbeatIntervalMs);
      try {
        if (h.order.body === "subtask") {
          await dev.client.ask({ body: "UTC or local time?", escalate: true, parentOrderId: h.order.orderId, parentThreadId: h.order.threadId });
          await h.reply("implemented");
        } else {
          await h.reply("ok");
        }
      } finally {
        stop();
      }
    });
    cleanup.push(() => dev.client.close());

    let lead!: Awaited<ReturnType<typeof barista>>;
    lead = await barista(d.addr, identity("lead"), async (h) => {
      const stop = keepAlive(h, FAST.heartbeatIntervalMs);
      try {
        if (h.order.body === "Render the CSV report with timestamps") {
          await lead.client.ask({ body: "subtask", to: "dev", parentThreadId: h.order.threadId, parentOrderId: h.order.orderId });
          await h.reply("delegated");
        } else if (h.order.body === "UTC or local time?") {
          escalatedToLead = h.order;
          await h.reply("use UTC");
        } else {
          await h.reply("answer");
        }
      } finally {
        stop();
      }
    });
    cleanup.push(() => lead.client.close());

    const c = await customer(d.addr);
    cleanup.push(() => c.close());
    await c.ask({ body: "Render the CSV report with timestamps", to: "lead" });

    await waitFor(() => !!escalatedToLead, 8000);
    if (!escalatedToLead) throw new Error("the escalation never reached the lead");
    // The second hop still knows what the work is, not only the immediate question.
    expect(escalatedToLead.rootContext).toContain("Render the CSV report");
    expect(escalatedToLead.parentContext).toContain("subtask");
  });
});

describe("explicit escalation (v4-11)", () => {
  it("creates a sub-thread and reaches the parent sender", async () => {
    const d = await startDaemon("esc1", { mode: "root", timing: { ...FAST, graceMs: 60 } });
    cleanup.push(d.stop);

    let delegated: Delegated | undefined;
    let escalated: Delegated | undefined;

    // `leader` is declared before its behavior uses it.
    let leader!: Awaited<ReturnType<typeof barista>>;
    leader = await barista(d.addr, identity("leader"), async (h) => {
      const stop = keepAlive(h, FAST.heartbeatIntervalMs);
      try {
        if (h.order.body === "task") {
          delegated = (await leader.client.ask({ body: "subtask", to: "dev" })) as Delegated;
          await h.reply("delegated");
        } else if (h.order.body === "clarify") {
          await h.reply("because reasons");
        } else {
          await h.reply("ok");
        }
      } finally {
        stop();
      }
    });
    cleanup.push(() => leader.client.close());

    let dev!: Awaited<ReturnType<typeof barista>>;
    dev = await barista(d.addr, identity("dev"), async (h) => {
      const stop = keepAlive(h, FAST.heartbeatIntervalMs);
      try {
        if (h.order.body === "subtask") {
          escalated = (await dev.client.ask({
            body: "clarify",
            escalate: true,
            parentOrderId: h.order.orderId,
            parentThreadId: h.order.threadId,
          })) as Delegated;
          await h.reply("doing it");
        } else {
          await h.reply("ok");
        }
      } finally {
        stop();
      }
    });
    cleanup.push(() => dev.client.close());

    const c = await customer(d.addr);
    cleanup.push(() => c.close());
    await c.ask({ body: "task" });

    await waitFor(() => !!escalated, 5000);
    expect(escalated!.decision).toMatchObject({ mode: "unicast", targets: [leader.rec.agentId] });
    expect(escalated!.decision.reason).toContain("escalate to parent");
    await untilClosed(dev.client, escalated!.threadId, escalated!.orderId);

    await waitFor(() => d.daemon.thread(escalated!.threadId) !== undefined, 5000);
    const child = d.daemon.thread(escalated!.threadId)!.meta;
    expect(child.parentThreadId).toBe(delegated!.threadId);
    expect(child.replies.some((r) => r.agentId === leader.rec.agentId)).toBe(true);
    // The parent Thread did not absorb the clarification.
    const parent = d.daemon.thread(delegated!.threadId)!.meta;
    expect(parent.replies.some((r) => r.text.includes("because reasons"))).toBe(false);
  });

  it("fails parent_offline instead of broadcasting to strangers", async () => {
    const d = await startDaemon("esc2", { mode: "root", timing: { ...FAST, graceMs: 60 } });
    cleanup.push(d.stop);

    let delegated: Delegated | undefined;
    let leader!: Awaited<ReturnType<typeof barista>>;
    leader = await barista(d.addr, identity("leader"), async (h) => {
      const stop = keepAlive(h, FAST.heartbeatIntervalMs);
      try {
        if (h.order.body === "task") {
          delegated = (await leader.client.ask({ body: "subtask", to: "dev" })) as Delegated;
          await h.reply("delegated");
        } else {
          await h.reply("ok");
        }
      } finally {
        stop();
      }
    });
    cleanup.push(() => leader.client.close());

    let dev!: Awaited<ReturnType<typeof barista>>;
    dev = await barista(d.addr, identity("dev"), async (h) => {
      await h.reply("doing it");
    });
    cleanup.push(() => dev.client.close());

    let bystanderSaw = 0;
    const bystander = await barista(d.addr, identity("bystander"), async (h) => {
      bystanderSaw++;
      await h.reply("unrelated");
    });
    cleanup.push(() => bystander.client.close());

    const c = await customer(d.addr);
    cleanup.push(() => c.close());
    await c.ask({ body: "task", to: "leader" });
    await waitFor(() => !!delegated, 5000);

    leader.client.close();
    await waitFor(() => d.daemon.registry.get(leader.rec.agentId) === undefined, 5000);

    const res = await dev.client.ask({
      body: "clarify",
      escalate: true,
      parentOrderId: delegated!.orderId,
      parentThreadId: delegated!.threadId,
    });
    expect(res.decision).toMatchObject({ failure: "parent_offline", targets: [] });
    const events = await untilClosed(dev.client, res.threadId, res.orderId);
    expect(events.find((e) => e.event.type === "order.failed")?.event).toMatchObject({ reason: "parent_offline" });
    expect(bystanderSaw).toBe(0);
  });

  it("answers an owner-bound clarification on a remote member's child Thread", async () => {
    const { root, child: remote, close } = await rootChild({ rootHost: "clar-root", childHost: "clar-member" });
    cleanup.push(close);
    const received: Array<{ threadId: string; body: string }> = [];
    const worker = await barista(remote.addr, identity("tester"), async (h) => {
      await h.ack();
      received.push(h.order);
      await h.reply(h.order.turn === 1 ? "will confirm" : "continuing the parser checks");
    });
    cleanup.push(() => worker.client.close());
    await waitFor(() => !!root.daemon.registry.get(worker.rec.agentId));
    const owner = "a".repeat(64);
    const post = (path: string, value: unknown, key?: string) => fetch(`http://${root.addr}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(key ? { "x-cafe-order-owner": key } : {}) },
      body: JSON.stringify(value),
    });
    const parent = await (await post("/api/orders", { body: "check parsing", to: "tester" }, owner)).json() as Delegated;
    await waitFor(() => remote.daemon.thread(parent.threadId)?.meta.status === "done");
    const question = await worker.client.ask({ body: `${"Background. ".repeat(400)}Include old syntax too?`, escalate: true, parentOrderId: parent.orderId, parentThreadId: parent.threadId });
    expect(question.decision).toMatchObject({ needsHuman: true, targets: [] });
    const path = `/api/threads/${parent.threadId}/clarifications/${question.threadId}/answer`;
    const input = { clarificationOrderId: question.orderId, text: "yes, cover old syntax" };
    expect((await post(path, input, "b".repeat(64))).ok).toBe(false);
    expect((await post(path, { ...input, clarificationOrderId: parent.orderId }, owner)).ok).toBe(false);
    const accepted = await post(path, input, owner);
    expect(accepted.ok).toBe(true);
    const answer = await accepted.json() as Delegated;
    expect(await (await post(path, input, owner)).json()).toMatchObject({ orderId: answer.orderId });
    expect((await post(path, { ...input, text: "a conflicting answer" }, owner)).ok).toBe(false);
    await waitFor(() => root.daemon.thread(question.threadId)?.meta.replies.some((r) => r.text === "continuing the parser checks") === true);
    expect(received).toHaveLength(2);
    expect(received[1]).toMatchObject({ threadId: question.threadId, body: input.text, history: [{ text: expect.stringContaining("Include old syntax too?") }] });
    expect(root.daemon.thread(parent.threadId)?.meta).toMatchObject({ status: "done", turns: 1 });
  });

  it("keeps a pending clarification across a daemon restart and refuses a namesake", async () => {
    const root = await restartableRoot({ host: "clar-restart" });
    cleanup.push(root.close);
    const daemon = root.current();
    const client = new CafeClient({ daemon: daemon.addr });
    cleanup.push(() => client.close());
    const handled: string[] = [];
    client.onOrder((h) => void (async () => {
      handled.push(h.order.body);
      await h.ack();
      await h.reply("done");
    })().catch(() => {}));
    const worker = (await client.connect(identity("tester")))!;
    const owner = "d".repeat(64);
    const parent = await daemon.daemon.createOrder({ body: "check parser", kind: "order", to: "tester" }, undefined, owner);
    await waitFor(() => daemon.daemon.thread(parent.threadId)?.meta.status === "done");
    const clarification = await client.ask({ body: "include old syntax?", escalate: true, parentOrderId: parent.orderId, parentThreadId: parent.threadId });
    expect(clarification.decision.needsHuman).toBe(true);
    client.close();
    await root.restart();
    const restored = root.current();
    const namesake = await barista(restored.addr, identity("tester"));
    cleanup.push(() => namesake.client.close());
    const input = { clarificationOrderId: clarification.orderId, text: "yes" };
    await expect(restored.daemon.answerClarification(parent.threadId, clarification.threadId, input, owner)).rejects.toThrow(/offline/);
    const impostor = new CafeClient({ daemon: restored.addr });
    cleanup.push(() => impostor.close());
    await expect(impostor.connect(identity("tester", { resumeAgentId: worker.agentId }))).rejects.toMatchObject({ code: "bad_identity" });
    await client.connect(identity("tester"));
    const answer = await restored.daemon.answerClarification(parent.threadId, clarification.threadId, input, owner);
    expect(answer.decision.targets).toEqual([worker.agentId]);
    await waitFor(() => handled.includes("yes"));
    await waitFor(() => restored.daemon.thread(clarification.threadId)?.meta.clarification?.acknowledged === true);
    await waitFor(() => restored.daemon.thread(clarification.threadId)?.meta.status === "done");
    expect(await restored.daemon.orderResult(parent.threadId, parent.orderId)).toMatchObject({ taskStatus: "awaiting_report" });
    await expect(namesake.client.report({ threadId: parent.threadId, orderId: parent.orderId, text: "wrong reporter" })).rejects.toMatchObject({ code: "not_a_target" });
    await client.report({ threadId: parent.threadId, orderId: parent.orderId, text: "Parser checked with old syntax." });
    await client.report({ threadId: parent.threadId, orderId: parent.orderId, text: "Parser checked with old syntax." });
    expect(await restored.daemon.orderResult(parent.threadId, parent.orderId)).toMatchObject({
      taskStatus: "done",
      finalReplyAt: expect.any(Number),
      replies: [{ agentId: worker.agentId, text: "done", final: true }],
      reports: [{ agentId: worker.agentId, text: "Parser checked with old syntax." }],
    });
  });

  it("replays an accepted answer after restart using its original Order ID", async () => {
    const root = await restartableRoot({ host: "answer-recovery" });
    cleanup.push(root.close);
    const first = root.current();
    const worker = new CafeClient({ daemon: first.addr, reconnect: true });
    cleanup.push(() => worker.close());
    let answerHandle: import("@cafe/protocol/client").OrderHandle | undefined;
    let answerCount = 0;
    worker.onOrder((h) => {
      if (h.order.clarificationRecipient) {
        answerCount++;
        answerHandle = h;
      } else void h.ack().then(() => h.reply("checking scope")).catch(() => {});
    });
    await worker.connect(identity("tester"));
    const owner = "f".repeat(64);
    const parent = await first.daemon.createOrder({ body: "check parsing", kind: "order", to: "tester" }, undefined, owner);
    await waitFor(() => first.daemon.thread(parent.threadId)?.meta.status === "done");
    const question = await worker.ask({ body: "Include old syntax?", escalate: true, parentOrderId: parent.orderId, parentThreadId: parent.threadId });
    const input = { clarificationOrderId: question.orderId, text: "include it" };
    const answer = await first.daemon.answerClarification(parent.threadId, question.threadId, input, owner);
    await waitFor(() => answerHandle?.order.orderId === answer.orderId);
    await root.stop();
    await waitFor(() => !worker.connected);
    const originalAck = answerHandle!.ack().then(
      () => answerHandle!.reply("tests complete"),
      (error: unknown) => error,
    );
    await root.restart();
    const restored = root.current();
    expect(await originalAck).toBeUndefined();
    await waitFor(() => restored.daemon.thread(question.threadId)?.meta.clarification?.acknowledged === true);
    expect(answerCount).toBe(1);
    await expect(restored.daemon.answerClarification(parent.threadId, question.threadId, input, owner)).resolves.toMatchObject({ orderId: answer.orderId });
    await waitFor(() => restored.daemon.thread(question.threadId)?.meta.status === "done");
  });

  it.each([false, true])("recovers a journaled answer when a crash leaves its SQLite metadata behind (transient assignment write failure: %s)", async (failAssignmentWrite) => {
    // Round 102 (#319): the recovered answer is handed off when the worker re-registers, not after a lease.
    const root = await restartableRoot({ host: "answer-journal", timing: FAST });
    cleanup.push(root.close);
    const first = root.current();
    const worker = new CafeClient({ daemon: first.addr, reconnect: true });
    cleanup.push(() => worker.close());
    const received: string[] = [];
    worker.onOrder((h) => void h.ack().then(() => {
      if (h.order.clarificationRecipient) received.push(h.order.orderId);
      return h.reply("done");
    }).catch(() => {}));
    await worker.connect(identity("tester"));
    const owner = "9".repeat(64);
    const parent = await first.daemon.createOrder({ body: "check parsing", kind: "order", to: "tester" }, undefined, owner);
    await waitFor(() => first.daemon.thread(parent.threadId)?.meta.status === "done");
    const question = await worker.ask({ body: "cover older syntax?", escalate: true, parentOrderId: parent.orderId, parentThreadId: parent.threadId });
    const input = { clarificationOrderId: question.orderId, text: "yes" };
    // Round 93 (events/journal core §3.4): the event and its metadata commit together, so the crash
    // is modelled after the commit — the process dies before anything consumes the recorded answer.
    const write = vi.spyOn(first.daemon as never as { consumeRecordedEvent: () => void }, "consumeRecordedEvent").mockImplementationOnce(() => { throw new Error("simulated index interruption"); });
    await expect(first.daemon.answerClarification(parent.threadId, question.threadId, input, owner)).rejects.toThrow("simulated index interruption");
    write.mockRestore();
    const original = first.daemon.thread(question.threadId)!.meta.orderId;
    await root.restart();
    const restored = root.current();
    let failures = 0;
    const append = restored.daemon.store.appendEvent.bind(restored.daemon.store);
    const interrupted = vi.spyOn(restored.daemon.store, "appendEvent").mockImplementation((file, env) => {
      if (failAssignmentWrite && env.orderId === original && env.event.type === "order.assigned" && failures === 0) {
        failures++;
        throw new Error("simulated assignment write failure");
      }
      return append(file, env);
    });
    cleanup.push(() => { interrupted.mockRestore(); });
    await expect(restored.daemon.answerClarification(parent.threadId, question.threadId, input, owner)).resolves.toMatchObject({ orderId: original });
    await waitFor(() => received.length === 1, FAST.ackTimeoutMs / 2);
    // v14 L9: the recorded answer carries its assignment, so resuming it writes no new assignment.
    expect(failures).toBe(0);
    expect(received).toEqual([original]);
    expect(restored.daemon.thread(question.threadId)?.meta.turns).toBe(2);
  });

  // v14 L9: an answer's creation carries its route and assignment; that is the one write that can fail.
  it.each(["order.created"] as const)("closes an accepted clarification at its deadline when %s persistence fails and the member goes offline", async (failedEvent) => {
    const d = await startDaemon("answer-deadline", { mode: "root", timing: { ...FAST, unicastDeadlineMs: 1000 } });
    cleanup.push(d.stop);
    const worker = await barista(d.addr, identity("tester"));
    cleanup.push(() => worker.client.close());
    const owner = "9".repeat(64);
    const parent = await d.daemon.createOrder({ body: "check parsing", kind: "order", to: "tester" }, undefined, owner);
    await waitFor(() => d.daemon.thread(parent.threadId)?.meta.status === "done");
    const question = await worker.client.ask({ body: "cover older syntax?", escalate: true, parentOrderId: parent.orderId, parentThreadId: parent.threadId });
    const input = { clarificationOrderId: question.orderId, text: "yes" };
    const append = d.daemon.store.appendEvent.bind(d.daemon.store);
    const interrupted = vi.spyOn(d.daemon.store, "appendEvent").mockImplementation((file, env) => {
      const bytes = append(file, env);
      if (env.threadId === question.threadId && env.event.type === failedEvent) throw new Error("simulated journal interruption");
      return bytes;
    });
    try {
      await expect(d.daemon.answerClarification(parent.threadId, question.threadId, input, owner)).rejects.toThrow("simulated journal interruption");
    } finally {
      interrupted.mockRestore();
      worker.client.close();
    }
    const answer = await d.daemon.answerClarification(parent.threadId, question.threadId, input, owner);
    await waitFor(() => d.daemon.thread(question.threadId)?.events.some(({ orderId, event }) =>
      orderId === answer.orderId && event.type === "order.closed" && event.status === "failed") ?? false);
  });

  it("does not deliver a clarification answer whose deadline elapsed as it was recorded", async () => {
    const d = await startDaemon("answer-expired", { mode: "root", timing: { ...FAST, unicastDeadlineMs: 1000 } });
    cleanup.push(d.stop);
    const worker = await barista(d.addr, identity("tester"));
    cleanup.push(() => worker.client.close());
    const owner = "9".repeat(64);
    const parent = await d.daemon.createOrder({ body: "check parsing", kind: "order", to: "tester" }, undefined, owner);
    await waitFor(() => d.daemon.thread(parent.threadId)?.meta.status === "done");
    const question = await worker.client.ask({ body: "cover older syntax?", escalate: true, parentOrderId: parent.orderId, parentThreadId: parent.threadId });
    const now = Date.now.bind(Date);
    let offset = 0;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now() + offset);
    const append = d.daemon.store.appendEvent.bind(d.daemon.store);
    const routing = vi.spyOn(d.daemon.store, "appendEvent").mockImplementation((file, env) => {
      const bytes = append(file, env);
      if (env.threadId === question.threadId && env.event.type === "order.created") offset = 2000;
      return bytes;
    });
    const answer = await d.daemon.answerClarification(parent.threadId, question.threadId, { clarificationOrderId: question.orderId, text: "yes" }, owner).finally(() => {
      routing.mockRestore();
      clock.mockRestore();
    });
    const events = d.daemon.thread(question.threadId)!.events.filter(({ orderId }) => orderId === answer.orderId);
    expect(events.some(({ event }) => event.type === "order.delivered")).toBe(false);
    await waitFor(() => d.daemon.thread(question.threadId)!.events.some(({ orderId, event }) => orderId === answer.orderId && event.type === "order.closed" && event.status === "failed"));
  });

  it("lets a front door relay the person's scope decision back to the assigned member", async () => {
    const d = await startDaemon("clar-team", { mode: "root", timing: { ...FAST, heartbeatIntervalMs: 1000 } });
    cleanup.push(d.stop);
    let original: { threadId: string; orderId: string } | undefined;
    let workerQuestion: import("@cafe/protocol/client").OrderHandle | undefined;
    let humanQuestion: Delegated | undefined;
    let assignment: Delegated | undefined;
    let workerQuestionId: string | undefined;
    const worker = await barista(d.addr, identity("tester"), async (h) => {
      await h.ack();
      const q = await worker.client.ask({ body: "Legacy syntax too?", parentThreadId: h.order.threadId, parentOrderId: h.order.orderId, escalate: true });
      workerQuestionId = q.threadId;
      await waitFor(() => d.daemon.thread(q.threadId)?.meta.status === "done");
      const decision = d.daemon.thread(q.threadId)?.meta.replies[0]?.text;
      await h.reply(`tested with decision: ${decision}`);
    });
    cleanup.push(() => worker.client.close());
    const lead = await barista(d.addr, identity("front-door"), async (h) => {
      await h.ack();
      if (h.order.clarificationRecipient) {
        await workerQuestion!.reply(h.order.body);
        await h.reply("relayed to tester");
      } else if (h.order.escalate) {
        workerQuestion = h;
        humanQuestion = await lead.client.ask({ body: h.order.body, parentThreadId: original!.threadId, parentOrderId: original!.orderId, escalate: true });
        await waitFor(() => d.daemon.thread(h.order.threadId)?.meta.status === "done");
      } else {
        original = h.order;
        assignment = await lead.client.ask({ body: "test parsing", to: "tester", parentThreadId: h.order.threadId, parentOrderId: h.order.orderId });
        await h.reply("tester is working", false);
        await waitFor(() => d.daemon.thread(assignment!.threadId)?.meta.status === "done");
        const outcome = d.daemon.thread(assignment!.threadId)?.meta.replies[0]?.text;
        await h.reply(`Result: ${outcome}`);
      }
    });
    cleanup.push(() => lead.client.close());
    const owner = "e".repeat(64);
    const parent = await d.daemon.createOrder({ body: "verify parser", kind: "order", to: "front-door" }, undefined, owner);
    await waitFor(() => humanQuestion?.threadId !== undefined && workerQuestionId !== undefined);
    expect(d.daemon.thread(parent.threadId)?.meta.status).toBe("working");
    expect(humanQuestion!.decision).toMatchObject({ needsHuman: true });
    await d.daemon.answerClarification(parent.threadId, humanQuestion!.threadId, { clarificationOrderId: humanQuestion!.orderId, text: "include legacy" }, owner);
    await waitFor(() => d.daemon.thread(parent.threadId)?.meta.status === "done");
    expect(d.daemon.thread(parent.threadId)?.meta.replies[0]?.text).toBe("Result: tested with decision: include legacy");
  });

  it("opens and answers a clarification whose live updates the human Host missed", async () => {
    const { root, child: origin, close } = await rootChild({ rootHost: "catchup-root", childHost: "catchup-origin" });
    cleanup.push(close);
    const worker = await barista(root.addr, identity("tester"));
    cleanup.push(() => worker.client.close());
    await waitFor(() => !!origin.daemon.registry.get(worker.rec.agentId));
    const owner = "c".repeat(64);
    const parent = await origin.daemon.createOrder({ body: "check parsing", kind: "order", to: "tester" }, undefined, owner);
    await waitFor(() => origin.daemon.thread(parent.threadId)?.meta.status === "done");
    const record = origin.daemon.recordEvent.bind(origin.daemon);
    // Simulate the requester missing the publication while Root retains its real journal.
    const missed = vi.spyOn(origin.daemon, "recordEvent").mockImplementation((env, options) => {
      if (env.threadId === parent.threadId) return record(env, options);
      return { kind: "consumed" };
    });
    cleanup.push(() => { missed.mockRestore(); });
    const question = await worker.client.ask({ body: "old syntax too?", escalate: true, parentOrderId: parent.orderId, parentThreadId: parent.threadId });
    expect(question.decision).toMatchObject({ needsHuman: true });
    expect(origin.daemon.thread(question.threadId)).toBeUndefined();
    missed.mockRestore();
    const response = await fetch(`http://${origin.addr}/api/threads/${question.threadId}`);
    expect(await response.json()).toMatchObject({ meta: { clarification: { orderId: question.orderId } } });
    const answer = await fetch(`http://${origin.addr}/api/threads/${parent.threadId}/clarifications/${question.threadId}/answer`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-cafe-order-owner": owner },
      body: JSON.stringify({ clarificationOrderId: question.orderId, text: "yes" }),
    });
    expect(answer.ok).toBe(true);
    await waitFor(() => origin.daemon.thread(question.threadId)?.meta.clarification?.acknowledged === true);
  });

  it("explains when the parent requester is a person", async () => {
    const d = await startDaemon("human-parent", { mode: "root" });
    cleanup.push(d.stop);
    const dev = await barista(d.addr, identity("dev"));
    cleanup.push(() => dev.client.close());
    const c = await customer(d.addr);
    cleanup.push(() => c.close());
    const parent = await c.ask({ body: "check the parser", to: "dev" });
    await untilClosed(c, parent.threadId);
    const question = await dev.client.ask({ body: "which syntax?", escalate: true, parentOrderId: parent.orderId, parentThreadId: parent.threadId });
    expect(question.decision.targets).toEqual([]);
    expect(question.decision.failure).toBe("parent_not_agent");
    expect(question.decision.reason).toMatch(/original conversation/);
  });

  it("rejects an escalation whose parent cannot be resolved", async () => {
    const d = await startDaemon("esc3", { mode: "root", timing: FAST });
    cleanup.push(d.stop);
    const c = await customer(d.addr);
    cleanup.push(() => c.close());
    await expect(c.ask({ body: "clarify", escalate: true, parentOrderId: "nope" })).rejects.toMatchObject({ code: "unknown_parent" });
  });

  it("distinguishes a parent Thread it holds but cannot read from a missing one (#157)", async () => {
    const d = await startDaemon("esc-read", { mode: "root", timing: FAST });
    cleanup.push(d.stop);
    const c = await customer(d.addr);
    cleanup.push(() => c.close());
    // A Thread that exists but has no such Order: the message points at reading it, not "not found".
    d.daemon.store.putThread({
      threadId: "pt", orderId: "real-order", kind: "order",
      from: { id: "cli", address: "cli@esc-read", host: d.daemon.host },
      targets: [], status: "done", summary: "x", summaryTurn: 1, createdAt: Date.now(),
      file: "/nonexistent/pt.jsonl", turns: 1, replies: [], declines: [],
    } as never);
    await expect(c.ask({ body: "q", escalate: true, parentOrderId: "ghost", parentThreadId: "pt" }))
      .rejects.toMatchObject({ code: "unknown_parent", message: expect.stringMatching(/exists but/) });
  });

  // #157: the parent chain is read from the JSONL backwards to the parent Order, not from a
  // 500-event tail, so a parent Thread full of heartbeats can still be escalated to.
  it("escalates into a parent Thread after 600 heartbeat events (#157)", async () => {
    const d = await startDaemon("esc-beats", { mode: "root", timing: { ...FAST, graceMs: 60 } });
    cleanup.push(d.stop);
    const c = await customer(d.addr);
    cleanup.push(() => c.close());
    let childId = "";
    const dev = await barista(d.addr, identity("dev"), async (h) => {
      const stop = keepAlive(h, FAST.heartbeatIntervalMs);
      try {
        await h.ack();
        const q = await dev.client.ask({ body: "which syntax?", escalate: true, parentOrderId: h.order.orderId, parentThreadId: h.order.threadId });
        childId = q.threadId;
      } finally {
        stop();
      }
    });
    cleanup.push(() => dev.client.close());
    const parent = await c.ask({ body: "check the parser", to: "dev" });
    // Pad the parent Thread with the same persisted heartbeat rows an older build wrote.
    for (let i = 0; i < 600; i++) {
      d.daemon.store.appendEvent(d.daemon.thread(parent.threadId)!.meta.file, {
        eventId: `hb-${i}`, threadId: parent.threadId, orderId: parent.orderId, host: d.daemon.host, at: Date.now(),
        event: { type: "order.heartbeat", agentId: dev.rec.agentId },
      });
    }
    await waitFor(() => !!childId, 5000);
    const child = d.daemon.thread(childId);
    expect(child?.meta.parentThreadId).toBe(parent.threadId);
    // Not `unknown_parent`: the parent Order was found even though it sits behind 600 heartbeats.
    expect(child?.events.some((e) => e.event.type === "order.failed" && (e.event as { reason?: string }).reason === "unknown_parent")).toBe(false);
  });

  it("lets an explicit address name a chain member", async () => {
    const d = await startDaemon("esc4", { mode: "root", timing: { ...FAST, graceMs: 60 } });
    cleanup.push(d.stop);

    let leader!: Awaited<ReturnType<typeof barista>>;
    let sawExplicit = false;
    leader = await barista(d.addr, identity("leader"), async (h) => {
      const stop = keepAlive(h, FAST.heartbeatIntervalMs);
      try {
        if (h.order.body === "task") {
          await leader.client.ask({ body: "subtask", to: "dev" });
          await h.reply("delegated");
        } else if (h.order.body === "explicit ask") {
          sawExplicit = true;
          await h.reply("reached me");
        } else {
          await h.reply("ok");
        }
      } finally {
        stop();
      }
    });
    cleanup.push(() => leader.client.close());

    let dev!: Awaited<ReturnType<typeof barista>>;
    dev = await barista(d.addr, identity("dev"), async (h) => {
      const stop = keepAlive(h, FAST.heartbeatIntervalMs);
      try {
        if (h.order.body === "subtask") {
          const r = await dev.client.ask({ body: "explicit ask", to: leader.rec.address, parentOrderId: h.order.orderId, parentThreadId: h.order.threadId });
          expect(r.decision.targets).toEqual([leader.rec.agentId]);
          await h.reply("doing it");
        } else {
          await h.reply("ok");
        }
      } finally {
        stop();
      }
    });
    cleanup.push(() => dev.client.close());

    const c = await customer(d.addr);
    cleanup.push(() => c.close());
    await c.ask({ body: "task", to: "leader" });
    await waitFor(() => sawExplicit, 5000);
  });
});