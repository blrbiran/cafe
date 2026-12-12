import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { describe, expect, it, vi } from "vitest";
import { orderReplyView } from "@cafe/protocol";
import { CafeClient, keepAlive, type OrderHandle } from "@cafe/protocol/client";
import { restartableRoot } from "./harness/pair.ts";
import { FAST, barista, customer, identity, startDaemon, tempDir, untilClosed, waitFor, useCleanup } from "./helpers.ts";

const cleanup = useCleanup();

function enableCollection(daemon: { features(): readonly string[] }) {
  vi.spyOn(daemon, "features").mockReturnValue([...daemon.features(), "local-collection-v1"]);
}

describe("fan-out wait policy (#39)", () => {
  it("closes after the first final answer and marks silent targets skipped", async () => {
    const d = await startDaemon("pc1", { mode: "root", timing: { ...FAST, graceMs: 60 } });
    cleanup.push(d.stop);
    const fast = await barista(d.addr, identity("fast"), async (h) => {
      await h.ack();
      await h.reply("quick");
    });
    cleanup.push(() => fast.client.close());
    const silent = await barista(d.addr, identity("silent"), async (h) => {
      await h.ack();
      const stop = keepAlive(h, 50);
      await new Promise((r) => setTimeout(r, 5000));
      stop();
    });
    cleanup.push(() => silent.client.close());
    const c = await customer(d.addr);
    cleanup.push(() => c.close());

    const res = await c.ask({ body: "anything", broadcast: true });
    expect(res.decision).toMatchObject({ mode: "broadcast" });
    expect(res.decision.targets).toHaveLength(2);
    const events = await untilClosed(c, res.threadId, res.orderId);
    // Old behavior waited for the 800 ms broadcast deadline; the grace window closes it right after
    // the first answer. #265: asserted by cause (the skip says "answered first", not "deadline"),
    // not by wall-clock time, which a busy machine stretches.
    expect(events.find((e) => e.event.type === "order.closed")?.event).toMatchObject({ status: "done" });
    const skipped = events.filter((e) => e.event.type === "order.declined" && e.event.unavailable);
    expect(skipped.map((e) => (e.event as { agentId: string }).agentId)).toContain(silent.rec.agentId);
    expect(skipped.map((e) => (e.event as { reason?: string }).reason)).toEqual(["skipped: another Barista answered first"]);
  });

  it.each([
    { mode: "omitted", body: {}, collect: undefined, answers: ["quick"] },
    { mode: "any", body: { collect: "any" }, collect: "any", answers: ["quick"] },
    { mode: "all", body: { collect: "all" }, collect: "all", answers: ["quick", "slow"] },
  ])("legacy request without the marker keeps legacy settlement ($mode)", async ({ body, collect, answers }) => {
    const graceMs = 60;
    const d = await startDaemon("collect-ingress", { mode: "root", timing: { ...FAST, graceMs } });
    cleanup.push(d.stop);
    // #332 stays behind the installed-package release gate.
    expect(d.daemon.features()).not.toContain("local-collection-v1");
    let acknowledgeSlow!: () => void;
    let releaseSlow!: () => void;
    const slowAck = new Promise<void>((resolve) => { acknowledgeSlow = resolve; });
    const held = new Promise<void>((resolve) => { releaseSlow = resolve; });
    const fast = await barista(d.addr, identity("fast"), async (h) => {
      await h.ack();
      await slowAck;
      await h.reply("quick");
    });
    cleanup.push(() => fast.client.close());
    const slow = await barista(d.addr, identity("slow"), async (h) => {
      await h.ack();
      acknowledgeSlow();
      await held;
      if (collect === "all") await h.reply("slow");
    });
    cleanup.push(() => slow.client.close());
    cleanup.push(() => {
      acknowledgeSlow();
      releaseSlow();
    });
    const res = await fetch(`http://${d.addr}/api/orders`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-cafe-order-owner": "e".repeat(64) },
      body: JSON.stringify({ body: "collect test", broadcast: true, ...body }),
    });
    expect(res.status).toBe(200);
    const { threadId, orderId } = await res.json() as { threadId: string; orderId: string };
    const file = d.daemon.thread(threadId)!.meta.file;
    const readEvents = () => d.daemon.store.readOrderEvents(file, orderId);
    const created = readEvents().find(({ event }) => event.type === "order.created")?.event;
    if (created?.type !== "order.created") throw new Error("missing Order creation");
    expect(Object.hasOwn(created.order, "collect")).toBe(collect !== undefined);
    expect(created.order.collect).toBe(collect);

    if (collect === "all") {
      await waitFor(() => readEvents().some(({ event }) => orderReplyView(event)?.text === "quick"));
      await delay(3 * graceMs);
      expect(readEvents().some(({ event }) => event.type === "order.closed")).toBe(false);
      releaseSlow();
    }
    await waitFor(() => !!d.daemon.closingEvent(threadId, orderId));
    const events = readEvents();
    const closeAt = events.findIndex(({ event }) => event.type === "order.closed");
    expect(events[closeAt]?.event).toEqual(expect.objectContaining({ type: "order.closed", status: "done" }));
    const beforeClose = events.slice(0, closeAt);
    expect(beforeClose.flatMap(({ event }) => {
      const reply = orderReplyView(event);
      return reply?.final ? [reply.text] : [];
    })).toEqual(answers);
    expect(beforeClose.flatMap(({ event }) => event.type === "order.declined" && event.skipped ? [event.reason] : [])).toEqual(
      collect === "all" ? [] : ["skipped: another Barista answered first"],
    );
  });

  it("lets the CLI negotiate the policy for an explicit --collect any", async () => {
    const d = await startDaemon("collect-cli-negotiates", { mode: "root", timing: { ...FAST, graceMs: 60 } });
    cleanup.push(d.stop);
    enableCollection(d.daemon);
    const fasthandle: OrderHandle[] = [];
    const slowhandle: OrderHandle[] = [];
    const fast = await barista(d.addr, identity("fast"), async (h) => { fasthandle.push(h); });
    cleanup.push(() => fast.client.close());
    const slow = await barista(d.addr, identity("slow"), async (h) => { slowhandle.push(h); });
    cleanup.push(() => slow.client.close());
    const { stdout } = await promisify(execFile)(process.execPath, [
      resolve(import.meta.dirname, "../packages/cli/bin/cafe.js"),
      "--json", "ask", "--async", "--broadcast", "--collect", "any", "collect test",
    ], { env: { ...process.env, CAFE_HOME: d.home, CAFE_DAEMON: d.addr, CAFE_TOKEN: "t0k" } });
    const { threadId, orderId } = JSON.parse(stdout) as { threadId: string; orderId: string };
    const file = d.daemon.thread(threadId)!.meta.file;
    const created = d.daemon.store.readOrderEvents(file, orderId).find(({ event }) => event.type === "order.created")?.event;
    expect(created).toMatchObject({ type: "order.created", collectionPolicy: { version: "local-collection-v1", graceMs: 60 } });
    // Both targets acknowledged; the first answer must keep the Order open for the acknowledged one.
    await waitFor(() => fasthandle.length === 1 && slowhandle.length === 1);
    await fasthandle[0]!.ack();
    await slowhandle[0]!.ack();
    await fasthandle[0]!.reply("quick");
    await delay(3 * 60);
    expect(d.daemon.closingEvent(threadId, orderId)).toBeUndefined();
    await slowhandle[0]!.reply("slow");
    await waitFor(() => !!d.daemon.closingEvent(threadId, orderId));
    const finals = d.daemon.store.readOrderEvents(file, orderId)
      .flatMap(({ event }) => { const reply = orderReplyView(event); return reply?.final ? [reply.text] : []; });
    expect(finals).toEqual(["quick", "slow"]);
    // #332: committing the policy fenced the Home to schema 13 in the same transaction.
    const health = await (await fetch(`http://${d.addr}/api/health`)).json() as { schema?: { version: number; target: number } };
    expect(health.schema).toMatchObject({ version: 13, target: 12 });
  });

  it("commits a negotiated shared-body policy and keeps an acknowledged target past grace", async () => {
    const d = await startDaemon("collection-v1", { mode: "root", timing: { ...FAST, graceMs: 40, ackTimeoutMs: 10_000, broadcastDeadlineMs: 10_000 } });
    cleanup.push(d.stop);
    const hold = async (name: string) => {
      const handles: OrderHandle[] = [];
      const worker = await barista(d.addr, identity(name), async (handle) => { handles.push(handle); });
      cleanup.push(() => worker.client.close());
      return handles;
    };
    enableCollection(d.daemon);
    const fast = await hold("fast");
    const slow = await hold("slow");
    const silent = await hold("silent");
    const response = await fetch(`http://${d.addr}/api/orders`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-cafe-order-owner": "e".repeat(64) },
      body: JSON.stringify({ body: "collect feedback", collect: "any", collection: "local-collection-v1", broadcast: true }),
    });
    expect(response.status).toBe(200);
    const order = await response.json();
    expect(order.collectionPolicy).toEqual({ version: "local-collection-v1", graceMs: 40 });
    const readEvents = () => d.daemon.store.readOrderEvents(d.daemon.thread(order.threadId)!.meta.file, order.orderId);
    const creation = readEvents()[0]!.event;
    expect(creation).toMatchObject({ type: "order.created", collectionPolicy: order.collectionPolicy, deadlineAt: order.deadlineAt });
    expect(creation).not.toHaveProperty("order.collection");
    await waitFor(() => fast.length === 1 && slow.length === 1 && silent.length === 1);
    await slow[0]!.ack();
    await fast[0]!.reply("fast result");
    await waitFor(() => readEvents().some(({ event }) => event.type === "order.declined" && event.skipped === true));
    expect(d.daemon.closingEvent(order.threadId, order.orderId)).toBeUndefined();
    await silent[0]!.ack();
    await silent[0]!.reply("after cutoff");
    await delay(80);
    await slow[0]!.reply("slow result");
    await waitFor(() => !!d.daemon.closingEvent(order.threadId, order.orderId));
    await fast[0]!.reply("duplicate after close");
    const finals = readEvents().flatMap(({ event }) => {
      const reply = orderReplyView(event);
      return reply?.final ? [reply.text] : [];
    });
    expect(finals).toEqual(["fast result", "slow result"]);
    const result = await (await fetch(`http://${d.addr}/api/threads/${order.threadId}/result?orderId=${order.orderId}`)).json();
    expect(result).toMatchObject({ status: "done", replies: [{ text: "fast result" }, { text: "slow result" }] });
  });

  it("keeps the legacy skip for an acknowledged target without the negotiated policy (#332 fence)", async () => {
    // The policy path waits for an acknowledged target; that must not leak into an Order without a
    // committed policy. This pins the fence: legacy behaviour is unchanged.
    const d = await startDaemon("legacy-grace", { mode: "root", timing: { ...FAST, graceMs: 60 } });
    cleanup.push(d.stop);
    let fastHandle: OrderHandle | undefined;
    let slowHandle: OrderHandle | undefined;
    const fast = await barista(d.addr, identity("legacy-fast"), async (h) => { fastHandle = h; });
    cleanup.push(() => fast.client.close());
    const slow = await barista(d.addr, identity("legacy-slow"), async (h) => { slowHandle = h; });
    cleanup.push(() => slow.client.close());
    const c = await customer(d.addr);
    cleanup.push(() => c.close());
    const order = await c.ask({ body: "legacy fan-out", broadcast: true });
    await waitFor(() => !!fastHandle && !!slowHandle);
    // The slow target acknowledges and then works past grace: legacy still marks it skipped.
    await slowHandle!.ack();
    await fastHandle!.reply("first");
    await delay(3 * 60);
    const file = d.daemon.thread(order.threadId)!.meta.file;
    expect(d.daemon.store.readOrderEvents(file, order.orderId)).toEqual(expect.arrayContaining([
      expect.objectContaining({ event: expect.objectContaining({ type: "order.declined", skipped: true }) }),
    ]));
  });

  it("streams both accepted replies through the blocking CLI, including one after grace", async () => {
    const graceMs = 40;
    const d = await startDaemon("collection-cli", { mode: "root", config: { security: { mode: "tls", tls: { port: 0 } } },
      timing: { ...FAST, graceMs, ackTimeoutMs: 10_000, broadcastDeadlineMs: 10_000 } });
    cleanup.push(d.stop);
    enableCollection(d.daemon);
    let slowReady!: () => void;
    let firstAnswered!: () => void;
    const ready = new Promise<void>((resolve) => { slowReady = resolve; });
    const answered = new Promise<void>((resolve) => { firstAnswered = resolve; });
    cleanup.push(() => { slowReady(); firstAnswered(); });
    const fast = await barista(d.addr, identity("fast"), async (h) => {
      await ready;
      await h.reply("fast accepted result");
      firstAnswered();
    });
    cleanup.push(() => fast.client.close());
    const slow = await barista(d.addr, identity("slow"), async (h) => {
      // The first authenticated heartbeat supplies the durable receipt when an ACK is missing.
      await h.heartbeat();
      slowReady();
      await answered;
      await delay(3 * graceMs);
      await h.reply("slow accepted result");
    });
    cleanup.push(() => slow.client.close());
    const { stdout } = await promisify(execFile)(process.execPath, [
      resolve(import.meta.dirname, "../packages/cli/bin/cafe.js"),
      "ask", "--collect", "any", "--broadcast", "collect over the CLI",
    ], { env: { ...process.env, CAFE_HOME: d.home, CAFE_DAEMON: d.addr, CAFE_TOKEN: "t0k" }, timeout: 10_000 });
    expect(stdout).toMatch(/fast accepted result[\s\S]*slow accepted result[\s\S]*— done/);
    const threadId = /^thread (\S+)/m.exec(stdout)![1]!;
    const detail = d.daemon.thread(threadId)!;
    const events = d.daemon.store.readOrderEvents(detail.meta.file, detail.meta.orderId);
    expect(events.filter(({ event }) => event.type === "order.acked" && event.agentId === slow.rec.agentId)).toHaveLength(1);
    expect(events.filter(({ event }) => event.type === "order.final-accepted")).toHaveLength(2);
  });

  it("resumes an expired grace using the saved window, even after only one skip committed", async () => {
    const timing = { ...FAST, graceMs: 10_000, broadcastDeadlineMs: 20_000, ackTimeoutMs: 18_000 };
    const root = await restartableRoot({ host: "collection-restart", timing });
    cleanup.push(root.close);
    const handles = new Map<string, OrderHandle[]>();
    const join = async (name: string) => {
      const client = new CafeClient({ daemon: root.addr, reconnect: true });
      cleanup.push(() => client.close());
      const deliveries: OrderHandle[] = [];
      handles.set(name, deliveries);
      client.onOrder((handle) => { deliveries.push(handle); });
      return { client, agentId: (await client.connect(identity(name)))!.agentId };
    };
    await join("fast");
    const slow = await join("slow");
    const skip = await join("first-silent");
    await join("second-silent");
    const d = root.current().daemon;
    enableCollection(d);
    const order = await d.createOrder({ kind: "order", body: "recover collection", broadcast: true, collect: "any", collection: "local-collection-v1" }, undefined, "c".repeat(64));
    const events = () => root.current().daemon.store.readOrderEvents(dFile, order.orderId);
    const dFile = d.thread(order.threadId)!.meta.file;
    await waitFor(() => [...handles.values()].every((deliveries) => deliveries.length === 1));
    await handles.get("slow")![0]!.ack();
    await handles.get("fast")![0]!.reply("fast");
    const afterGrace = events().find(({ event }) => orderReplyView(event)?.text === "fast")!.at + timing.graceMs;
    // Leave the journal as it would be if the daemon exited between two dispositional appends.
    d.store.appendEvent(dFile, {
      eventId: "already-committed-skip", threadId: order.threadId, orderId: order.orderId, host: d.host, at: afterGrace,
      event: { type: "order.declined", agentId: skip.agentId, reason: "skipped: no receipt before the collection window ended", skipped: true, unavailable: true },
    });
    await root.stop();
    timing.graceMs = 100_000;
    timing.broadcastDeadlineMs = 1;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => afterGrace + 1);
    try {
      await root.restart();
      const restored = root.current().daemon;
      expect(events().filter(({ event }) => event.type === "order.declined" && event.skipped)).toHaveLength(2);
      expect(restored.closingEvent(order.threadId, order.orderId)).toBeUndefined();
      await waitFor(() => slow.client.connected && restored.registry.get(slow.agentId)?.status !== undefined);
      await handles.get("slow")![0]!.reply("slow after restart");
      await waitFor(() => !!restored.closingEvent(order.threadId, order.orderId));
      expect(events().flatMap(({ event }) => orderReplyView(event)?.text ?? [])).toEqual(["fast", "slow after restart"]);
      expect([...handles.values()].map((deliveries) => deliveries.length)).toEqual([1, 1, 1, 1]);
    } finally {
      clock.mockRestore();
    }
  });

  it.each(["admissible", "expired", "owner-decided"] as const)("recovers an interrupted authenticated final (%s)", async (scenario) => {
    const home = tempDir(cleanup, "cafe-collection-raw-");
    const timing = { ...FAST, graceMs: 10_000, broadcastDeadlineMs: 30_000, ackTimeoutMs: 25_000 };
    const start = () => startDaemon("collection-raw", { home, mode: "root", config: { security: { mode: "tls", tls: { port: 0 } } }, timing });
    const d = await start();
    cleanup.push(d.stop);
    const fast: OrderHandle[] = [];
    const staged: OrderHandle[] = [];
    for (const [name, deliveries] of [["fast", fast], ["staged", staged]] as const) {
      const worker = await barista(d.addr, identity(name), async (h) => { deliveries.push(h); });
      cleanup.push(() => worker.client.close());
    }
    enableCollection(d.daemon);
    const order = await d.daemon.createOrder({ kind: "order", body: "recover raw", collect: "any", collection: "local-collection-v1", broadcast: true }, undefined, "a".repeat(64));
    const file = d.daemon.thread(order.threadId)!.meta.file;
    await waitFor(() => fast.length === 1 && staged.length === 1);
    await fast[0]!.reply("first answer");
    const before = d.daemon.store.readOrderEvents(file, order.orderId);
    const graceAt = before.find(({ event }) => event.type === "order.final-accepted")!.at + timing.graceMs;
    // Simulate exit after the raw row's append but before the owner's decision.
    const interrupted = vi.spyOn(d.daemon as unknown as { acceptAgentFinal(): void }, "acceptAgentFinal").mockImplementation(() => {});
    await staged[0]!.reply("staged answer");
    expect(d.daemon.store.readOrderEvents(file, order.orderId).filter(({ event }) => event.type === "order.final-accepted")).toHaveLength(1);
    interrupted.mockRestore();
    if (scenario === "owner-decided") {
      const raw = d.daemon.store.readOrderEvents(file, order.orderId).find(({ event }) => event.type === "order.replied" && event.text === "staged answer")!;
      if (raw.event.type !== "order.replied" || !raw.event.assignmentId) throw new Error("missing exact reply");
      const { actor: _actor, ...origin } = raw;
      d.daemon.store.stagePendingEvent({ ...origin, eventId: "already-staged-owner-acceptance", at: graceAt - 1,
        event: { type: "order.final-accepted", agentId: raw.event.agentId, assignmentId: raw.event.assignmentId, replyEventId: raw.eventId },
      }, { kind: "reply", id: raw.eventId });
    }
    await d.stop();
    const clock = vi.spyOn(Date, "now").mockReturnValue(graceAt + (scenario === "admissible" ? -1 : 1));
    try {
      const recovered = await start();
      cleanup.push(recovered.stop);
      const events = recovered.daemon.store.readOrderEvents(file, order.orderId);
      expect(events.filter(({ event }) => event.type === "order.replied" && event.awaitingOwner)).toHaveLength(2);
      expect(events.filter(({ event }) => event.type === "order.final-accepted")).toHaveLength(scenario === "expired" ? 1 : 2);
      expect(events.some(({ event }) => event.type === "order.declined" && event.skipped)).toBe(scenario === "expired");
      expect(recovered.daemon.closingEvent(order.threadId, order.orderId)?.event).toMatchObject({ type: "order.closed", status: "done" });
    } finally {
      clock.mockRestore();
    }
  });

  it("records a delayed shared route, not a policy for private variants or unicast", async () => {
    let targets: string[] = [];
    const d = await startDaemon("collection-routed", { mode: "root", router: {
      name: "rules",
      decide: async ({ order }) => ({ router: "rules", mode: "multicast", reason: "fixture", targets, candidates: [],
        ...(order.body === "private parts" ? { variants: { [targets[0]!]: "one", [targets[1]!]: "two" } } : {}),
      }),
    } });
    cleanup.push(d.stop);
    const a = await barista(d.addr, identity("first"));
    cleanup.push(() => a.client.close());
    const b = await barista(d.addr, identity("second"));
    cleanup.push(() => b.client.close());
    enableCollection(d.daemon);
    targets = [a.rec.agentId, b.rec.agentId];
    const c = new CafeClient({ daemon: d.addr });
    cleanup.push(() => c.close());
    await c.connect(identity("asker", { role: "customer" }));
    const opts = { collect: "any", collection: "local-collection-v1" } as const;
    const shared = await c.ask({ ...opts, body: "shared body" });
    await untilClosed(c, shared.threadId, shared.orderId);
    const file = d.daemon.thread(shared.threadId)!.meta.file;
    const route = d.daemon.store.readOrderEvents(file, shared.orderId).find(({ event }) => event.type === "order.routed");
    expect(route?.event).toMatchObject({ collectionPolicy: { version: "local-collection-v1" }, deadlineAt: expect.any(Number) });
    const agent = await c.orderResult(shared.threadId, shared.orderId);
    const http = await d.daemon.orderResult(shared.threadId, shared.orderId);
    expect(agent.replies).toEqual(http?.replies);
    expect(agent.replies).toHaveLength(2);
    const split = await c.ask({ ...opts, body: "private parts" });
    expect(split).not.toHaveProperty("collectionPolicy");
    const unicast = await c.ask({ ...opts, body: "to first", to: "first" });
    expect(unicast).not.toHaveProperty("collectionPolicy");
  });

  it.each(["deadline", "cancel", "replace"] as const)("does not admit a final after %s on the selected Order", async (terminal) => {
    const d = await startDaemon("collection-terminal", { mode: "root", timing: { ...FAST, graceMs: 15_000, broadcastDeadlineMs: 10_000 } });
    cleanup.push(d.stop);
    const handles: OrderHandle[] = [];
    const worker = await barista(d.addr, identity("worker"), async (h) => { await h.ack(); handles.push(h); });
    cleanup.push(() => worker.client.close());
    const second = await barista(d.addr, identity("second"), async (h) => { await h.ack(); });
    cleanup.push(() => second.client.close());
    enableCollection(d.daemon);
    const owner = "a".repeat(64);
    const order = await d.daemon.createOrder({ kind: "order", body: "original", broadcast: true, collect: "any", collection: "local-collection-v1" }, undefined, owner);
    await waitFor(() => handles.length === 1);
    const old = handles[0]!;
    if (terminal === "deadline") {
      // The timer hasn't run yet: ingress must apply the stored deadline synchronously.
      const clock = vi.spyOn(Date, "now").mockReturnValue(order.deadlineAt!);
      try { await old.reply("late"); } finally { clock.mockRestore(); }
    } else if (terminal === "cancel") {
      await d.daemon.cancel(order.threadId, order.orderId, { ownerKey: owner });
      await old.reply("late");
    } else {
      const replacement = await d.daemon.createOrder({ kind: "order", body: "replacement", threadId: order.threadId, replaceOrderId: order.orderId,
        broadcast: true, collect: "any", collection: "local-collection-v1" }, undefined, owner);
      expect(replacement.collectionPolicy?.version).toBe("local-collection-v1");
      await old.reply("late");
    }
    expect(await d.daemon.orderResult(order.threadId, order.orderId)).toMatchObject({
      status: terminal === "deadline" ? "failed" : "cancelled", replies: [],
    });
  });

  // #101: the skip is audit-worthy, but booking it as a *decline* made `cafe stats` say the slow
  // Barista refused work it actually did, and put the same agent in `meta.declines` and `meta.replies`.
  it("keeps a grace skip out of the decline books when the answer arrives anyway", async () => {
    const d = await startDaemon("pc1", { mode: "root", timing: { ...FAST, graceMs: 60 } });
    cleanup.push(d.stop);
    const fast = await barista(d.addr, identity("fast"), async (h) => {
      await h.ack();
      await h.reply("quick");
    });
    cleanup.push(() => fast.client.close());
    const slow = await barista(d.addr, identity("slow"), async (h) => {
      await h.ack();
      await new Promise((r) => setTimeout(r, 250));
      await h.reply("late but done");
    });
    cleanup.push(() => slow.client.close());
    const c = await customer(d.addr);
    cleanup.push(() => c.close());

    const res = await c.ask({ body: "anything", broadcast: true });
    const events = await untilClosed(c, res.threadId, res.orderId);
    // The skip is still on the wire, for audit.
    const skipped = events.filter((e) => e.event.type === "order.declined");
    expect(skipped.map((e) => (e.event as { agentId: string }).agentId)).toContain(slow.rec.agentId);

    // The late reply lands, and the books no longer contradict themselves.
    await waitFor(() => (d.daemon.thread(res.threadId)?.meta.replies ?? []).some((r) => r.agentId === slow.rec.agentId), 5000);
    const meta = d.daemon.thread(res.threadId)!.meta;
    expect(meta.declines ?? []).not.toContainEqual(expect.objectContaining({ agentId: slow.rec.agentId }));
    expect(d.daemon.hints.current()[`slow@pc1`]?.declined ?? 0).toBe(0);
  });
});