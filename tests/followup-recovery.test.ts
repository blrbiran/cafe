import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ThreadEnvelope } from "@cafe/protocol";
import { stringify } from "yaml";
import { CafeClient, keepAlive } from "@cafe/protocol/client";
import { managedAgentResumeStore } from "@cafe/protocol/cafe-file";
import type { Order, ThreadMeta } from "@cafe/protocol";
import { Store } from "../packages/daemon/src/store.ts";
import { runDaemon } from "@cafe/daemon";
import { barista, customer, FAST, identity, startDaemon, untilClosed, waitFor } from "./helpers.ts";

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

describe("follow-ups", () => {
  it("routes a follow-up to whoever answered, with the earlier turns as history", async () => {
    const root = await startDaemon("root", { mode: "root" });
    cleanup.push(root.stop);
    const seen: Array<{ turn: number; history: unknown[] }> = [];
    const billing = await barista(root.addr, identity("billing", { tags: ["vat"] }), async (h) => {
      seen.push({ turn: h.order.turn, history: h.order.history });
      await h.ack();
      await h.reply(h.order.turn === 1 ? "VAT is 17.5%" : "Rounding is half-even");
    });
    const other = await barista(root.addr, identity("rounding-expert", { tags: ["rounding"] }));
    cleanup.push(() => billing.client.close(), () => other.client.close());
    const c = await customer(root.addr);
    cleanup.push(() => c.close());

    const first = await c.ask({ body: "what is the vat rate?" });
    await untilClosed(c, first.threadId, first.orderId);
    // Legacy logs may have hundreds of events between a question and its final answer.
    const metaBefore = root.daemon.thread(first.threadId)!.meta;
    for (let i = 0; i < 220; i++) root.daemon.store.appendEvent(metaBefore.file, {
      eventId: `legacy-heartbeat-${i}`, threadId: first.threadId, orderId: first.orderId,
      host: "root", at: Date.now(), event: { type: "order.heartbeat", agentId: billing.rec.agentId },
    });

    // The follow-up mentions "rounding" but must still go to billing, who answered.
    const follow = await c.ask({ body: "and how is rounding done?", threadId: first.threadId });
    expect(follow.threadId).toBe(first.threadId);
    expect(follow.decision).toMatchObject({ router: "followup", targets: [billing.rec.agentId] });
    const events = await untilClosed(c, first.threadId, follow.orderId);
    expect(events.find((e) => e.event.type === "order.replied")?.event).toMatchObject({ text: "Rounding is half-even" });

    expect(seen[1]).toMatchObject({
      turn: 2,
      history: [
        { role: "customer", text: "what is the vat rate?" },
        { role: "barista", text: "VAT is 17.5%", from: billing.rec.address },
      ],
    });
    const meta = root.daemon.thread(first.threadId)!.meta;
    expect(meta).toMatchObject({ turns: 2, status: "done", orderId: follow.orderId });
    expect(meta.replies).toEqual([expect.objectContaining({ agentId: billing.rec.agentId, text: "Rounding is half-even" })]);
  });

  it("rejects a follow-up while the previous turn is still open", async () => {
    const root = await startDaemon("root", { mode: "root" });
    cleanup.push(root.stop);
    const slow = await barista(root.addr, identity("slow"), async (h) => {
      await h.ack();
    });
    cleanup.push(() => slow.client.close());
    const c = await customer(root.addr);
    cleanup.push(() => c.close());
    const first = await c.ask({ body: "q", to: "slow" });
    await expect(c.ask({ body: "again?", threadId: first.threadId })).rejects.toMatchObject({ code: "thread_busy" });
  });

  it("records declines on the thread metadata", async () => {
    const root = await startDaemon("root", { mode: "root" });
    cleanup.push(root.stop);
    const b = await barista(root.addr, identity("nope"), async (h) => {
      await h.ack();
      await h.decline("not my area");
    });
    cleanup.push(() => b.client.close());
    const c = await customer(root.addr);
    cleanup.push(() => c.close());
    const res = await c.ask({ body: "x", to: "nope" });
    await untilClosed(c, res.threadId, res.orderId);
    expect(root.daemon.thread(res.threadId)!.meta).toMatchObject({ status: "failed", declines: [{ agentId: b.rec.agentId, reason: "not my area" }] });
  });
});

describe("restart & reconnect", () => {
  it("keeps the agentId and address when a barista reconnects", async () => {
    const root = await startDaemon("root", { mode: "root" });
    cleanup.push(root.stop);
    const c = new CafeClient({ daemon: root.addr });
    const first = await c.connect(identity("sticky"));
    c.close();
    await waitFor(() => !root.daemon.registry.get(first!.agentId));
    const again = await c.connect({ ...identity("sticky"), resumeAgentId: first!.agentId });
    cleanup.push(() => c.close());
    expect(again).toMatchObject({ agentId: first!.agentId, address: first!.address });
  });

  it("recovers an in-flight order after the daemon restarts", async () => {
    const home = mkdtempSync(join(tmpdir(), "cafe-restart-"));
    cleanup.push(() => rmSync(home, { recursive: true, force: true }));
    writeFileSync(join(home, "config.yml"), stringify({ host: "solo", token: "t", port: 0, mode: "root", advertise: "127.0.0.1", security: { mode: "plaintext" } }));
    const timing = { ...FAST, heartbeatIntervalMs: 1000 };
    const opts = { home, timing, log: () => {}, noSupervisor: true, webDist: join(home, "none") };
    let d = await runDaemon(opts);
    const port = d.server.port;
    const addr = `127.0.0.1:${port}`;

    // Barista acks, keeps heartbeating, and replies only after the restart.
    let release!: () => void;
    const released = new Promise<void>((r) => (release = r));
    const b = new CafeClient({ daemon: addr, reconnect: true });
    b.onOrder((h) =>
      void (async () => {
        await h.ack();
        const stop = keepAlive(h, 150);
        await released;
        await waitFor(() => b.connected, 5000);
        await h.reply("answered after restart");
        stop();
      })().catch(() => {}),
    );
    const rec = await b.connect(identity("worker"));
    cleanup.push(() => b.close());

    const res = await fetch(`http://${addr}/api/orders`, { method: "POST", headers: { "x-cafe-order-owner": "a".repeat(64) }, body: JSON.stringify({ body: "long job", to: "worker" }) }).then((r) => r.json());
    await waitFor(() => d.daemon.thread(res.threadId)?.meta.status === "working");

    await d.stop();
    d = await runDaemon({ ...opts, port });
    cleanup.push(() => d.stop());
    await waitFor(() => d.daemon.registry.get(rec!.agentId) !== undefined, 5000);
    release();
    await waitFor(() => d.daemon.thread(res.threadId)?.meta.status === "done", 5000);
    expect(d.daemon.thread(res.threadId)!.meta.replies[0]).toMatchObject({ agentId: rec!.agentId, text: "answered after restart" });
  });

  it("re-arms a recovered unicast collect:all deadline", async () => {
    const home = mkdtempSync(join(tmpdir(), "cafe-restart-"));
    cleanup.push(() => rmSync(home, { recursive: true, force: true }));
    writeFileSync(join(home, "config.yml"), stringify({ host: "solo", token: "t", port: 0, mode: "root", advertise: "127.0.0.1", security: { mode: "plaintext" } }));
    const timing = { ...FAST, heartbeatIntervalMs: 800 };
    const opts = { home, timing, log: () => {}, noSupervisor: true, webDist: join(home, "none") };
    let d = await runDaemon(opts);
    const port = d.server.port;
    const addr = `127.0.0.1:${port}`;

    // Acked, heartbeating, never answering: without a recovered deadline it would stay open.
    const b = new CafeClient({ daemon: addr, reconnect: true });
    b.onOrder((h) =>
      void (async () => {
        await h.ack();
        const stop = keepAlive(h, 300);
        await new Promise((r) => setTimeout(r, 5000));
        stop();
      })().catch(() => {}),
    );
    await b.connect(identity("slow"));
    cleanup.push(() => b.close());

    const res = await fetch(`http://${addr}/api/orders`, {
      method: "POST",
      headers: { "x-cafe-order-owner": "a".repeat(64) },
      body: JSON.stringify({ body: "slow job", to: "slow", collect: "all", deadlineMs: 2000 }),
    }).then((r) => r.json());
    await waitFor(() => d.daemon.thread(res.threadId)?.meta.status === "working", 5000);

    await d.stop();
    d = await runDaemon({ ...opts, port });
    cleanup.push(() => d.stop());
    await waitFor(() => d.daemon.thread(res.threadId)?.meta.status !== "working", 6000);
    // The deadline, not a lost heartbeat: a silent collect:all target is recorded as skipped.
    const events = d.daemon.thread(res.threadId)!.events;
    expect(events.some((e) => e.event.type === "order.declined" && e.event.skipped)).toBe(true);
  });

  it("fails a recovered order whose barista never comes back", async () => {
    const home = mkdtempSync(join(tmpdir(), "cafe-restart-"));
    cleanup.push(() => rmSync(home, { recursive: true, force: true }));
    writeFileSync(join(home, "config.yml"), stringify({ host: "solo", token: "t", port: 0, mode: "root", advertise: "127.0.0.1", security: { mode: "plaintext" } }));
    const opts = { home, timing: FAST, log: () => {}, noSupervisor: true, webDist: join(home, "none") };
    let d = await runDaemon(opts);
    const addr = `127.0.0.1:${d.server.port}`;
    const b = new CafeClient({ daemon: addr });
    b.onOrder((h) => void h.ack().catch(() => {}));
    await b.connect(identity("ghost"));
    const res = await fetch(`http://${addr}/api/orders`, { method: "POST", headers: { "x-cafe-order-owner": "a".repeat(64) }, body: JSON.stringify({ body: "job", to: "ghost" }) }).then((r) => r.json());
    await waitFor(() => d.daemon.thread(res.threadId)?.meta.status === "working");
    b.close();
    await d.stop();
    d = await runDaemon(opts);
    cleanup.push(() => d.stop());
    await waitFor(() => d.daemon.thread(res.threadId)?.meta.status === "failed", 5000);
  });

  it.each([false, true])("recovers a committed fallback before delivery and replays ready replies (ready reply: %s)", async (readyReply) => {
    const home = mkdtempSync(join(tmpdir(), "cafe-fallback-recovery-"));
    cleanup.push(() => rmSync(home, { recursive: true, force: true }));
    const store = new Store(home);
    const order: Order = {
      orderId: "fallback-order", threadId: "fallback-thread", kind: "order",
      from: { id: "cli:seed", address: "cli@fallback", host: "fallback" },
      body: "check the parser", createdAt: Date.now(), turn: 1, chain: [], depth: 0, history: [],
    };
    const file = store.threadFile(order.threadId, order.createdAt);
    const append = (eventId: string, event: import("@cafe/protocol").ThreadEnvelope["event"]) =>
      store.appendEvent(file, { eventId, orderId: order.orderId, threadId: order.threadId, host: "fallback", at: order.createdAt, event });
    append("created", { type: "order.created", order });
    append("routed", { type: "order.routed", decision: { targets: ["primary"], candidates: ["backup"], mode: "unicast", reason: "test", router: "rules" } });
    append("failed", { type: "order.failed", agentId: "primary", reason: "no ack" });
    append("assigned", { type: "order.assigned", assignment: { assignmentId: "backup-assignment", targetAgentId: "backup", targetHostId: "fallback", bodyHash: "a".repeat(64) } });
    store.putThread({
      threadId: order.threadId, orderId: order.orderId, kind: "order", from: order.from, targets: ["primary"],
      status: "delivering", summary: order.body, summaryTurn: 1, createdAt: order.createdAt, file, turns: 1, replies: [], declines: [],
    });
    if (readyReply) {
      const identity = { orderId: order.orderId, threadId: order.threadId, host: "backup-host", eventHostId: "fallback", at: order.createdAt + 1 };
      store.appendEvent(file, { ...identity, eventId: "delivered", event: { type: "order.delivered", agentId: "backup", assignmentId: "backup-assignment" } });
      store.stagePendingEvent({ ...identity, eventId: "pending-reply", actor: { kind: "agent", principalId: "backup" },
        event: { type: "order.replied", agentId: "backup", assignmentId: "backup-assignment", text: "finished before restart", final: true },
      }, { kind: "delivery", id: "backup-assignment" });
    }
    const d = await startDaemon("fallback", { home, mode: "root", timing: { ...FAST, ackTimeoutMs: 60_000 } });
    cleanup.push(d.stop);
    if (readyReply) {
      expect(d.daemon.thread(order.threadId)?.meta.status).toBe("done");
      expect(d.daemon.thread(order.threadId)?.meta.replies[0]?.text).toBe("finished before restart");
      expect(d.daemon.store.pending.list(order.threadId)).toEqual([]);
    } else {
      expect(d.daemon.thread(order.threadId)?.meta.status).toBe("delivering");
    }
  });

  it("recovers a committed replacement when the SQLite index still names the old Order", async () => {
    const home = mkdtempSync(join(tmpdir(), "cafe-replace-recovery-"));
    cleanup.push(() => rmSync(home, { recursive: true, force: true }));
    const store = new Store(home);
    const old: Order = {
      orderId: "previous-order", threadId: "replace-thread", kind: "order",
      from: { id: "cli:seed", address: "cli@replacing", host: "replacing" },
      body: "old task", createdAt: Date.now(), turn: 1, chain: [], depth: 0, history: [],
    };
    const next: Order = { ...old, orderId: "replacement-order", body: "new task", turn: 2 };
    const file = store.threadFile(old.threadId, old.createdAt);
    const common = { threadId: old.threadId, host: "replacing", at: old.createdAt };
    store.appendEvent(file, { ...common, eventId: "created", orderId: old.orderId, event: { type: "order.created", order: old } });
    store.putThread({
      threadId: old.threadId, orderId: old.orderId, kind: "order", from: old.from, targets: ["worker"],
      status: "working", summary: old.body, summaryTurn: 1, createdAt: old.createdAt, file, turns: 1, replies: [], declines: [],
    });
    store.appendEvent(file, { ...common, eventId: "replacement", orderId: next.orderId, event: {
      type: "order.replaced", previousOrderId: old.orderId, order: next,
      decision: { targets: ["worker"], candidates: [], mode: "unicast", reason: "test", router: "explicit" },
      assignments: [{ assignmentId: "replacement-assignment", targetAgentId: "worker", targetHostId: "replacing", bodyHash: "a".repeat(64) }],
    } });
    store.close();
    const d = await startDaemon("replacing", { home, mode: "root", timing: { ...FAST, ackTimeoutMs: 60_000 } });
    cleanup.push(d.stop);
    expect(d.daemon.thread(old.threadId)?.meta).toMatchObject({ orderId: next.orderId, status: "delivering", turns: 2 });
    expect(d.daemon.closingEvent(old.threadId, old.orderId)?.event).toEqual({ type: "order.closed", status: "cancelled" });
    expect(d.daemon.hasOrder(old.threadId, next.orderId)).toBe(true);
  });

  it("delivers a committed replacement after a restart before dispatch", async () => {
    const home = mkdtempSync(join(tmpdir(), "cafe-replace-redelivery-"));
    cleanup.push(() => rmSync(home, { recursive: true, force: true }));
    const first = await startDaemon("replace-resume", { home, mode: "root" });
    cleanup.push(first.stop);
    const worker = new CafeClient({ daemon: first.addr, reconnect: true });
    cleanup.push(() => worker.close());
    let received: string | undefined;
    worker.onOrder((h) => {
      if (h.order.body === "replacement task") {
        received = h.order.orderId;
        void h.ack().then(() => h.reply("replacement complete")).catch(() => {});
      }
    });
    await worker.connect(identity("worker"));
    const owner = "b".repeat(64);
    const previous = await first.daemon.createOrder({ kind: "order", body: "original task", to: "worker" }, undefined, owner);
    const append = first.daemon.store.appendEvent.bind(first.daemon.store);
    let committed: ThreadEnvelope | undefined;
    const interruption = vi.spyOn(first.daemon.store, "appendEvent").mockImplementation((file, env) => {
      const bytes = append(file, env);
      if (env.event.type === "order.replaced") {
        committed = env;
        throw new Error("interrupted after replacement append");
      }
      return bytes;
    });
    try {
      await expect(first.daemon.createOrder({ kind: "order", body: "replacement task", to: "worker", threadId: previous.threadId, replaceOrderId: previous.orderId }, undefined, owner))
        .rejects.toThrow("interrupted after replacement append");
    } finally {
      interruption.mockRestore();
    }
    expect(committed).toBeDefined();
    await first.stop();
    const restored = await startDaemon("replace-resume", { home, mode: "root", port: first.server.port });
    cleanup.push(restored.stop);
    await waitFor(() => restored.daemon.thread(previous.threadId)?.meta.status === "done");
    expect(received).toBe(committed?.orderId);
  });

  it.each([
    { boundary: "order.cancelled", wrongHostClose: false },
    { boundary: "order.closed", wrongHostClose: false },
    { boundary: "order.cancelled", wrongHostClose: true },
  ] as const)("recovers interrupted cancellation after $boundary (conflicting journal close: $wrongHostClose)", async ({ boundary, wrongHostClose }) => {
    const home = mkdtempSync(join(tmpdir(), "cafe-cancel-recovery-"));
    cleanup.push(() => rmSync(home, { recursive: true, force: true }));
    const opts = { home, mode: "root" as const, timing: { ...FAST, ackTimeoutMs: 15_000, heartbeatIntervalMs: 10_000 } };
    const first = await startDaemon("cancel-recovery", opts);
    cleanup.push(first.stop);
    const owner = "a".repeat(64);
    const resumeFile = join(home, "worker-identity.json");
    const resume = managedAgentResumeStore(resumeFile)!;
    const worker = new CafeClient({ daemon: first.addr, resumeStore: resume });
    cleanup.push(() => worker.close());
    worker.onOrder((h) => { void h.ack().catch(() => {}); }); // Leave an ack-only row in the durable intake.
    const record = await worker.connect(identity("worker"));
    const cancelled = await first.daemon.createOrder({ kind: "order", body: "do not rerun", to: "worker" }, undefined, owner);
    await waitFor(() => first.daemon.thread(cancelled.threadId)?.meta.status === "working");
    const open = structuredClone(first.daemon.thread(cancelled.threadId)!.meta);
    let recorded: ThreadEnvelope | undefined;
    // Round 93 (events/journal core §3.4): the append commits with the rest of its event, so the
    // interruption is modelled after that commit — before anything consumes the recorded event.
    const internal = first.daemon as never as { consumeRecordedEvent: (written: { env: ThreadEnvelope }, opts: unknown) => void };
    const consume = internal.consumeRecordedEvent.bind(first.daemon);
    const fault = vi.spyOn(internal, "consumeRecordedEvent").mockImplementation((written, opts) => {
      if (written.env.event.type === boundary) {
        recorded = written.env;
        throw new Error(`interrupted after ${boundary}`);
      }
      return consume(written, opts);
    });
    try {
      await expect(first.daemon.cancel(cancelled.threadId, cancelled.orderId, { ownerKey: owner }))
        .rejects.toThrow(`interrupted after ${boundary}`);
    } finally {
      fault.mockRestore();
    }
    expect(recorded).toBeDefined();
    await first.stop();

    // Model process death before the SQLite update: normal teardown flushes dirty in-memory rows.
    // Keep the real bytes appended by cancel(), but replace the test DB row with its pre-cancel snapshot.
    const crashed = new Store(home);
    try {
      crashed.putThread(open);
      if (wrongHostClose) {
        // Round 86: a genuinely foreign event carries no position from this Host's sequence; copying
        // one would claim a slot already taken. Strip the pair so the Store assigns a fresh one.
        const { originHost: _h, originSeq: _s, ...fresh } = recorded!;
        crashed.appendEvent(open.file, { ...fresh, eventId: "foreign-close-fixture", host: "foreign-host", event: { type: "order.closed", status: "done" } });
      }
    } finally {
      crashed.close();
    }
    expect(resume.queue!.list().map(({ order }) => order.orderId)).toEqual([cancelled.orderId]);

    if (wrongHostClose) {
      const startup = startDaemon("cancel-recovery", opts).then(async (unexpected) => {
        await unexpected.stop();
        throw new Error("the daemon started with an unrepairable cancellation");
      });
      await expect(startup).rejects.toThrow(/could not repair interrupted cancellation/);
      return;
    }
    const restored = await startDaemon("cancel-recovery", opts);
    cleanup.push(restored.stop);
    const view = restored.daemon.thread(cancelled.threadId)!;
    expect(view.meta.status).toBe("cancelled");
    expect(restored.daemon.recoveredOpenOrders).toBe(0);
    expect(view.events.filter(({ event }) => event.type === "order.cancelled")).toHaveLength(1);
    const closes = view.events.filter(({ event }) => event.type === "order.closed");
    expect(closes).toMatchObject([{ threadId: cancelled.threadId, orderId: cancelled.orderId, event: { status: "cancelled" } }]);
    if (boundary === "order.closed") expect(closes[0]).toEqual(recorded);
    expect(restored.daemon.store.threads.get(cancelled.threadId)?.closedAt).toBe(closes[0]!.at);

    const resumed = new CafeClient({ daemon: restored.addr, resumeStore: resume });
    cleanup.push(() => resumed.close());
    const delivered: string[] = [];
    resumed.onOrder((h) => {
      delivered.push(h.order.orderId);
      if (h.order.orderId !== cancelled.orderId) {
        void h.ack().then(() => { h.markDispatched?.(); return h.reply("next succeeded"); }).catch(() => {});
      }
    });
    expect((await resumed.connect(identity("worker")))?.agentId).toBe(record?.agentId);
    await waitFor(() => resume.queue!.list().length === 0);
    const next = await restored.daemon.createOrder({ kind: "order", body: "next", to: "worker" }, undefined, owner);
    await waitFor(() => restored.daemon.thread(next.threadId)?.meta.status === "done");
    expect(delivered).toEqual([next.orderId]);
    await restored.stop();
    const again = await startDaemon("cancel-recovery", opts);
    cleanup.push(again.stop);
    const reread = again.daemon.thread(cancelled.threadId)!;
    expect(reread.meta.closedAt).toBe(closes[0]!.at);
    expect(reread.events).toEqual(view.events);
  });

  it("recovers an open Order older than the first 1,000 Threads", async () => {
    const home = mkdtempSync(join(tmpdir(), "cafe-recover-many-"));
    cleanup.push(() => rmSync(home, { recursive: true, force: true }));
    writeFileSync(join(home, "config.yml"), stringify({ host: "solo", token: "t", port: 0, mode: "root", advertise: "127.0.0.1", security: { mode: "plaintext" } }));
    const d = await runDaemon({ home, timing: { ...FAST, ackTimeoutMs: 60_000, heartbeatIntervalMs: 10_000, unicastDeadlineMs: 120_000 }, log: () => {}, noSupervisor: true, webDist: join(home, "none") });
    cleanup.push(() => d.stop());
    const b = new CafeClient({ daemon: `127.0.0.1:${d.server.port}` });
    const registered = await b.connect(identity("worker"));
    cleanup.push(() => b.close());

    const store = d.daemon.store;
    const from = { id: "cli:seed", address: "cli@solo", host: "solo" };
    const baseAt = Date.now() - 2000;
    for (let i = 0; i < 1005; i++) {
      const suffix = String(i).padStart(4, "0");
      const threadId = `thread-${suffix}`;
      const orderId = `order-${suffix}`;
      const createdAt = baseAt + i;
      const file = store.threadFile(threadId, createdAt);
      const order: Order = {
        orderId, threadId, kind: "order", channel: "default", from,
        body: `recover ${suffix}`, chain: [], depth: 0, createdAt, turn: 1, history: [],
      };
      const meta: ThreadMeta = {
        threadId, orderId, kind: "order", channel: "default", from,
        targets: [registered!.agentId], mode: "unicast", status: "working", summary: order.body,
        summaryTurn: 1, createdAt, file, turns: 1, replies: [], declines: [],
        targetStates: [{ agentId: registered!.agentId, state: "pending" }],
      };
      store.putThread(meta);
      store.appendEvent(file, { eventId: `created-${suffix}`, threadId, orderId, host: "solo", at: createdAt, event: { type: "order.created", order } });
      store.appendEvent(file, {
        eventId: `routed-${suffix}`, threadId, orderId, host: "solo", at: createdAt + 1,
        event: { type: "order.routed", decision: { targets: [registered!.agentId], mode: "unicast", reason: "explicit", router: "explicit", candidates: [] } },
      });
    }

    expect(d.daemon.recover()).toBe(1005);
    d.daemon.replyAs("thread-0000", { orderId: "order-0000", agent: registered!.address, text: "recovered oldest Order" });
    const result = d.daemon.thread("thread-0000")!;
    expect(result.meta.status).toBe("done");
    expect(result.events.find((env) => env.event.type === "order.overridden")?.orderId).toBe("order-0000");
  });

  // #154: a replicated mirror of another Host's open Order cannot be resumed or cancelled here.
  // That used to look like "nothing to recover"; it is now counted and visible on /api/health.
  it("counts open mirrors owned by another Host instead of silently ignoring them", async () => {
    const home = mkdtempSync(join(tmpdir(), "cafe-recover-mirror-"));
    cleanup.push(() => rmSync(home, { recursive: true, force: true }));
    writeFileSync(join(home, "config.yml"), stringify({ host: "solo", token: "t", port: 0, mode: "root", advertise: "127.0.0.1", security: { mode: "plaintext" } }));
    const d = await runDaemon({ home, timing: FAST, log: () => {}, noSupervisor: true, webDist: join(home, "none") });
    cleanup.push(() => d.stop());
    const store = d.daemon.store;
    const threadId = "mirror-thread";
    const orderId = "mirror-order";
    const createdAt = Date.now() - 5000;
    const file = store.threadFile(threadId, createdAt);
    const from = { id: "cli:remote", address: "cli@remote", host: "other-host" };
    const order: Order = {
      orderId, threadId, kind: "order", channel: "default", from,
      body: "remote work", chain: [], depth: 0, createdAt, turn: 1, history: [],
    };
    store.putThread({
      threadId, orderId, kind: "order", channel: "default", from, targets: ["agent:remote"], mode: "unicast",
      status: "working", summary: order.body, summaryTurn: 1, createdAt, file, turns: 1, replies: [], declines: [],
    });
    store.appendEvent(file, { eventId: "mirror-created", threadId, orderId, host: "other-host", at: createdAt, event: { type: "order.created", order } });

    expect(d.daemon.recover()).toBe(0);
    expect(d.daemon.recoverySkippedMirrors).toBe(1);
    const health = await fetch(`http://127.0.0.1:${d.server.port}/api/health`).then((response) => response.json()) as { recoverySkippedMirrors?: number; recoveredOpenOrders?: number };
    expect(health.recoverySkippedMirrors).toBe(1);
    expect(health.recoveredOpenOrders).toBe(0);
  });
});
