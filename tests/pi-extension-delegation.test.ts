import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { keepAlive } from "@cafe/protocol/client";
import { FAST, barista, identity, untilClosed, waitFor } from "./helpers.ts";
import { asCustom, assistant, fakePi, orders, usePiExtensionFixture } from "./harness/pi-extension.ts";

let dir: string;
const { cleanup, setup, runTurn } = usePiExtensionFixture((cwd) => { dir = cwd; });

describe("delegation continuation (#120/#197 rev.4)", () => {
  it("wakes once with the parent IDs when the delegated child closes, and delegates the next step against the closed parent", async () => {
    const { pi, c, root } = await setup();
    // A worker that answers immediately.
    const worker = await barista(root.addr, identity("worker", { description: "works" }), async (h) => {
      await h.ack();
      await h.reply(`done ${h.order.body.slice(0, 8)}`);
    });
    cleanup.push(() => worker.client.close());

    // A human Order to widgets (this session) that it will delegate.
    const parent = await c.ask({ body: "build the feature", to: "widgets", deadlineMs: 60_000 });
    await waitFor(() => orders(pi).length === 1);
    const first = await pi.tools.get("cafe_ask").execute("d1", { body: "step one", to: "worker", delegate: true });
    const childA = /threadId ([A-Z0-9]+)/.exec(first.content[0].text)?.[1]!;
    expect(root.daemon.thread(childA)?.meta.parentThreadId).toBe(parent.threadId);

    // The parent closes (the closing turn auto-finals). The child then closes.
    await runTurn(pi, "delegated, waiting");
    await untilClosed(c, childA);

    // Exactly one wake for the child's close, carrying the exact parent IDs.
    await waitFor(() => pi.sent.some((s) => s.message.customType === "cafe-reply" && String(s.message.content).includes(`Delegated child ${childA}`)));
    const wakes = pi.sent.filter((s) => s.message.customType === "cafe-reply" && String(s.message.content).includes(`Delegated child ${childA}`));
    expect(wakes).toHaveLength(1);
    expect(String(wakes[0]!.message.content)).toContain(`Parent Thread ${parent.threadId}`);
    expect(String(wakes[0]!.message.content)).toContain(`parent Order ${parent.orderId}`);
    expect(wakes[0]!.options?.triggerTurn).toBe(true);

    // A second step against the now-closed parent, using the explicit IDs (no `current`).
    const second = await pi.tools.get("cafe_ask").execute("d2", { body: "step two", to: "worker", delegate: true, parentThreadId: parent.threadId, parentOrderId: parent.orderId });
    const childB = /threadId ([A-Z0-9]+)/.exec(second.content[0].text)?.[1]!;
    expect(childB).not.toBe(childA);
    expect(root.daemon.thread(childB)?.meta.parentThreadId).toBe(parent.threadId);
    expect(root.daemon.thread(childB)?.meta.parentOrderId).toBe(parent.orderId);

    // The final step reports through the explicit path (still no `current`).
    await untilClosed(c, childB);
    await waitFor(() => pi.sent.filter((s) => s.message.customType === "cafe-reply" && String(s.message.content).includes(`Delegated child ${childB}`)).length === 1);
    const childOrderId = root.daemon.thread(childB)!.meta.orderId;
    const replyTool = pi.tools.get("cafe_reply");
    await expect(replyTool.execute("wrong-child", { finalResult: true, reportThreadId: childB, reportOrderId: childOrderId, text: "not a recipient" }))
      .rejects.toThrow(/only a recipient of the original Order/);
    await expect(replyTool.execute("missing-thread", { finalResult: true, reportOrderId: childOrderId, text: "missing the Thread ID" }))
      .rejects.toThrow(/both original identifiers/);
    expect(root.daemon.thread(parent.threadId)!.meta.finalReport).toBeUndefined();
    const report = await replyTool.execute("r1", { finalResult: true, text: "feature complete: two steps done" });
    expect(String(report.content[0].text)).toContain("Report added");
    // The report projects `done` on the human parent Thread (no longer awaiting_report).
    await waitFor(async () => {
      const detail = await (await fetch(`http://${root.addr}/api/threads/${parent.threadId}`)).json() as { meta: { taskStatus?: string } };
      return detail.meta.taskStatus === "done";
    }, 5000);
  }, 30_000);

  it("still refuses delegate without a current Order and without explicit parent IDs", async () => {
    const { pi } = await setup();
    await expect(pi.tools.get("cafe_ask").execute("x", { body: "hi", to: "worker", delegate: true })).rejects.toThrow(/parent Thread and Order/);
  });

  it("keeps an unavailable parent a blocker instead of suggesting fresh unlinked work", async () => {
    const { pi } = await setup();
    await expect(pi.tools.get("cafe_ask").execute("missing-parent", {
      body: "continue", to: "worker", delegate: true, parentThreadId: "absent-thread", parentOrderId: "absent-order",
    })).rejects.toMatchObject({ code: "unknown_parent", message: expect.stringContaining("absent-order") });
  });

  // #260: one child close used to produce two triggerTurn messages (the delegation wake with no body,
  // plus the regular `asked` path with the body). One close must wake exactly once, carrying the body.
  it("wakes the front door exactly once per delegated child close, with the child's reply text", async () => {
    const { pi, c, root } = await setup();
    const worker = await barista(root.addr, identity("worker", { description: "works" }), async (h) => {
      await h.ack();
      await h.reply(`CHILD-RESULT: did ${h.order.body.slice(0, 6)}`);
    });
    cleanup.push(() => worker.client.close());
    const parent = await c.ask({ body: "build the feature", to: "widgets", deadlineMs: 60_000 });
    await waitFor(() => orders(pi).length === 1);
    const first = await pi.tools.get("cafe_ask").execute("d1", { body: "step one", to: "worker", delegate: true });
    const childA = /threadId ([A-Z0-9]+)/.exec(first.content[0].text)?.[1]!;
    await runTurn(pi, "delegated, waiting");
    await untilClosed(c, childA);
    await waitFor(() => pi.sent.some((s) => s.message.customType === "cafe-reply" && String(s.message.content).includes(childA)), 5000);
    // Let any duplicate wake land before counting.
    await new Promise((r) => setTimeout(r, 600));
    const wakes = pi.sent.filter((s) => s.message.customType === "cafe-reply" && s.options?.triggerTurn === true);
    expect(wakes).toHaveLength(1);
    const text = String(wakes[0]!.message.content);
    expect(text).toContain("CHILD-RESULT");
    expect(text).toContain(`Parent Thread ${parent.threadId}`);
    expect(text).toContain(`parent Order ${parent.orderId}`);
  }, 30_000);

  // r57: a child whose close reached this session more than 250 ms after its final reply woke twice:
  // the reply batch, then the close wake. The close wake alone carries the parent IDs, so the reply
  // of a delegated child is shown without waking and the close wakes once.
  it("wakes once when a delegated child's close arrives well after its final reply", async () => {
    const { pi, c, root } = await setup();
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const worker = await barista(root.addr, identity("worker", { description: "works" }), async (h) => {
      await h.ack();
      await gate;
      await h.reply("SLOW-CLOSE-RESULT");
    });
    cleanup.push(() => worker.client.close());
    const parent = await c.ask({ body: "build the feature", to: "widgets", deadlineMs: 60_000 });
    await waitFor(() => orders(pi).length === 1);
    const first = await pi.tools.get("cafe_ask").execute("d1", { body: "step one", to: "worker", delegate: true });
    const childA = /threadId ([A-Z0-9]+)/.exec(first.content[0].text)?.[1]!;
    await runTurn(pi, "delegated, waiting");
    // Hold every subscriber's copy of this child's close for 600 ms (a loaded machine or a slow link).
    const subs = (root.daemon as unknown as { subscribers: Map<string, Set<{ notify: (m: string, p: any) => void }>> }).subscribers;
    await waitFor(() => (subs.get(childA)?.size ?? 0) > 0);
    for (const peer of subs.get(childA)!) {
      const notify = peer.notify.bind(peer);
      peer.notify = (method: string, env: any) => {
        if (env?.event?.type === "order.closed") setTimeout(() => notify(method, env), 600);
        else notify(method, env);
      };
    }
    release();
    await untilClosed(c, childA);
    await waitFor(() => pi.sent.some((s) => s.message.customType === "cafe-reply" && String(s.message.content).includes(`Parent Thread ${parent.threadId}`)), 5000);
    await new Promise((r) => setTimeout(r, 400));
    const wakes = pi.sent.filter((s) => s.message.customType === "cafe-reply" && s.options?.triggerTurn === true);
    expect(wakes).toHaveLength(1);
    expect(String(wakes[0]!.message.content)).toContain(`parent Order ${parent.orderId}`);
    // The answer itself still reached the session (shown without a wake, or carried by the wake).
    expect(pi.sent.some((s) => s.message.customType === "cafe-reply" && String(s.message.content).includes("SLOW-CLOSE-RESULT"))).toBe(true);
  }, 30_000);

  // r57 (review): after a delegated child closed, a plain follow-up on its Thread must wake as an
  // ordinary ask (its reply), not be treated as the old child finishing again.
  it("a follow-up on a closed delegated child's Thread wakes with its reply", async () => {
    const { pi, c, root } = await setup();
    const worker = await barista(root.addr, identity("worker", { description: "works" }), async (h) => {
      await h.ack();
      await h.reply(h.order.body.includes("again") ? "FOLLOW-UP-ANSWER" : "FIRST-ANSWER");
    });
    cleanup.push(() => worker.client.close());
    await c.ask({ body: "build the feature", to: "widgets", deadlineMs: 60_000 });
    await waitFor(() => orders(pi).length === 1);
    const first = await pi.tools.get("cafe_ask").execute("d1", { body: "step one", to: "worker", delegate: true });
    const child = /threadId ([A-Z0-9]+)/.exec(first.content[0].text)?.[1]!;
    await runTurn(pi, "delegated, waiting");
    await untilClosed(c, child);
    await waitFor(() => pi.sent.some((s) => s.message.customType === "cafe-reply" && s.options?.triggerTurn === true), 5000);
    const before = pi.sent.length;
    await pi.tools.get("cafe_ask").execute("f1", { body: "ask again", threadId: child });
    await waitFor(() => pi.sent.slice(before).some((s) => s.message.customType === "cafe-reply" && String(s.message.content).includes("FOLLOW-UP-ANSWER")), 5000);
    await new Promise((r) => setTimeout(r, 600));
    const later = pi.sent.slice(before).filter((s) => s.message.customType === "cafe-reply");
    expect(later.filter((s) => s.options?.triggerTurn === true)).toHaveLength(1);
    expect(later.some((s) => String(s.message.content).includes("Delegated child"))).toBe(false);
  }, 30_000);

  // #286: the delegation branch used to consume the child's close before the waiter saw it, so
  // `delegate + wait` never returned although the child was done.
  it("returns a delegated wait with the child's answer and the parent IDs, without a second wake", async () => {
    const { pi, c, root } = await setup();
    const worker = await barista(root.addr, identity("worker", { description: "works" }), async (h) => {
      await h.ack();
      await h.reply("CHILD-ANSWER: branch dev at c727a30");
    });
    cleanup.push(() => worker.client.close());
    const parent = await c.ask({ body: "find out the branch", to: "widgets", deadlineMs: 60_000 });
    await waitFor(() => orders(pi).length === 1);
    const started = Date.now();
    const result = await pi.tools.get("cafe_ask").execute("dw", { body: "which branch?", to: "worker", delegate: true, wait: true });
    expect(Date.now() - started).toBeLessThan(5_000);
    const text = String(result.content[0].text);
    expect(text).toContain("CHILD-ANSWER");
    expect(text).toMatch(/ done\./);
    expect(text).toContain(`parentThreadId: "${parent.threadId}"`);
    expect(text).toContain(`parentOrderId: "${parent.orderId}"`);
    await new Promise((r) => setTimeout(r, 600));
    // The answer came back in the tool result; no extra model turn for the same close (#260).
    expect(pi.sent.filter((s) => s.message.customType === "cafe-reply" && s.options?.triggerTurn === true)).toHaveLength(0);
  }, 30_000);

  it("stops a delegated wait on abort without cancelling the child, and still wakes once when it finishes", async () => {
    const { pi, c, root } = await setup();
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const worker = await barista(root.addr, identity("worker", { description: "works" }), async (h) => {
      await h.ack();
      await gate;
      await h.reply("CHILD-LATE: finished after the wait stopped");
    });
    cleanup.push(() => worker.client.close());
    const parent = await c.ask({ body: "build it", to: "widgets", deadlineMs: 60_000 });
    await waitFor(() => orders(pi).length === 1);
    const ac = new AbortController();
    const pending = pi.tools.get("cafe_ask").execute("da", { body: "slow step", to: "worker", delegate: true, wait: true }, ac.signal);
    let child = "";
    await waitFor(async () => {
      const page = await (await fetch(`http://${root.addr}/api/threads?parent=${parent.threadId}`)).json() as Array<{ threadId: string; status: string }>;
      child = page.find((m) => m.status === "working")?.threadId ?? "";
      return child !== "";
    });
    ac.abort();
    await expect(pending).rejects.toThrow(/work continues/);
    await new Promise((r) => setTimeout(r, 300));
    expect(root.daemon.thread(child)?.meta.status).not.toBe("cancelled");
    release();
    await untilClosed(c, child);
    expect(root.daemon.thread(child)?.meta.status).toBe("done");
    // #410: a managed session wakes for the child only once its current run is over.
    await runTurn(pi, "slow step delegated");
    await waitFor(() => pi.sent.some((s) => s.message.customType === "cafe-reply" && String(s.message.content).includes(`Delegated child ${child}`)), 5000);
    await new Promise((r) => setTimeout(r, 300));
    const wakes = pi.sent.filter((s) => s.message.customType === "cafe-reply" && s.options?.triggerTurn === true);
    expect(wakes).toHaveLength(1);
    expect(String(wakes[0]!.message.content)).toContain("CHILD-LATE");
  }, 30_000);

  // r56 (#289): a busy or stuck target's heartbeat keeps its Order alive for hours; a blocking ask
  // must not hold the asker that long. Past the limit it returns, never cancels, and the late
  // answer still wakes this session once.
  it("returns a plain wait at the limit without cancelling, and the late answer wakes once (r56 #289)", async () => {
    const before = process.env.CAFE_ASK_WAIT_MS;
    process.env.CAFE_ASK_WAIT_MS = "800";
    try {
      const { pi, root } = await setup();
      let release!: () => void;
      const gate = new Promise<void>((r) => { release = r; });
      const worker = await barista(root.addr, identity("worker", { description: "works" }), async (h) => {
        await h.ack();
        await h.reply("PROGRESS: started", false);
        await gate;
        await h.reply("LATE-ANSWER: all clear");
      });
      cleanup.push(() => worker.client.close());
      const started = Date.now();
      const result = await pi.tools.get("cafe_ask").execute("wl", { body: "anything odd?", to: "worker", wait: true });
      expect(Date.now() - started).toBeLessThan(5_000);
      const text = String(result.content[0].text);
      expect(text).toMatch(/still running after 1 s; stopped waiting \(the Order is not cancelled\)/);
      expect(text).toContain("Do not resend");
      expect(text).toContain("PROGRESS: started");
      const threadId = /threadId ([A-Z0-9]+)/.exec(text)![1]!;
      await new Promise((r) => setTimeout(r, 300));
      expect(root.daemon.thread(threadId)?.meta.status).toBe("working");
      release();
      await waitFor(() => root.daemon.thread(threadId)?.meta.status === "done", 5000);
      await waitFor(() => pi.sent.some((s) => s.message.customType === "cafe-reply" && String(s.message.content).includes("LATE-ANSWER")), 5000);
      await new Promise((r) => setTimeout(r, 600));
      const wakes = pi.sent.filter((s) => s.message.customType === "cafe-reply" && s.options?.triggerTurn === true);
      expect(wakes).toHaveLength(1);
      expect(String(wakes[0]!.message.content)).toContain("LATE-ANSWER");
    } finally {
      if (before === undefined) delete process.env.CAFE_ASK_WAIT_MS;
      else process.env.CAFE_ASK_WAIT_MS = before;
    }
  }, 30_000);

  it("returns a delegated wait at the limit; the child keeps working and its close wakes once (r56 #289)", async () => {
    const before = process.env.CAFE_ASK_WAIT_MS;
    process.env.CAFE_ASK_WAIT_MS = "800";
    try {
      const { pi, c, root } = await setup();
      let release!: () => void;
      const gate = new Promise<void>((r) => { release = r; });
      const worker = await barista(root.addr, identity("worker", { description: "works" }), async (h) => {
        await h.ack();
        await gate;
        await h.reply("CHILD-AFTER-LIMIT");
      });
      cleanup.push(() => worker.client.close());
      await c.ask({ body: "build it", to: "widgets", deadlineMs: 60_000 });
      await waitFor(() => orders(pi).length === 1);
      const result = await pi.tools.get("cafe_ask").execute("dl", { body: "slow step", to: "worker", delegate: true, wait: true });
      const text = String(result.content[0].text);
      expect(text).toContain("stopped waiting");
      const child = /threadId ([A-Z0-9]+)/.exec(text)![1]!;
      expect(root.daemon.thread(child)?.meta.status).toBe("working");
      release();
      await untilClosed(c, child);
      // #410: a managed session wakes for the child only once its current run is over.
      await runTurn(pi, "slow step delegated");
      await waitFor(() => pi.sent.some((s) => s.message.customType === "cafe-reply" && String(s.message.content).includes(`Delegated child ${child}`)), 5000);
      await new Promise((r) => setTimeout(r, 300));
      const wakes = pi.sent.filter((s) => s.message.customType === "cafe-reply" && s.options?.triggerTurn === true);
      expect(wakes).toHaveLength(1);
      expect(String(wakes[0]!.message.content)).toContain("CHILD-AFTER-LIMIT");
    } finally {
      if (before === undefined) delete process.env.CAFE_ASK_WAIT_MS;
      else process.env.CAFE_ASK_WAIT_MS = before;
    }
  }, 30_000);

  // Review r56: a handed-back Order that ends without an answer, or is cancelled, was promised more.
  it("wakes once when a handed-back Order ends without an answer or is cancelled (r56 #289)", async () => {
    const before = process.env.CAFE_ASK_WAIT_MS;
    process.env.CAFE_ASK_WAIT_MS = "800";
    try {
      const { pi, root } = await setup();
      // Each Order stays alive (heartbeats) well past the wait limit and never gets an answer.
      const worker = await barista(root.addr, identity("worker", { description: "works" }), async (h) => {
        await h.ack();
        const stop = keepAlive(h, FAST.heartbeatIntervalMs);
        await new Promise((r) => setTimeout(r, 5_000));
        stop();
      });
      cleanup.push(() => worker.client.close());
      const first = await pi.tools.get("cafe_ask").execute("wf", { body: "first", to: "worker", wait: true });
      const t1 = /threadId ([A-Z0-9]+)/.exec(String(first.content[0].text))![1]!;
      expect(String(first.content[0].text)).toContain("Anything further will arrive");
      const o1 = /Order ([A-Z0-9]+) \(threadId/.exec(String(first.content[0].text))![1]!;
      // The person at this Host (Web/CLI) cancels it, not the asker.
      const operatorKey = readFileSync(join(root.home, "operator.key"), "utf8");
      await root.daemon.cancel(t1, o1, { loopback: true, operatorKey });
      await waitFor(() => pi.sent.some((s) => s.message.customType === "cafe-reply" && String(s.message.content).includes("no answer will come")), 5000);
      const cancelWakes = pi.sent.filter((s) => s.message.customType === "cafe-reply" && s.options?.triggerTurn === true);
      expect(cancelWakes).toHaveLength(1);
      expect(String(cancelWakes[0]!.message.content)).toContain(`Order`);
      // A second Order whose worker goes away: the Order closes without any reply.
      const second = await pi.tools.get("cafe_ask").execute("wg", { body: "second", to: "worker", wait: true });
      const t2 = /threadId ([A-Z0-9]+)/.exec(String(second.content[0].text))![1]!;
      expect(String(second.content[0].text)).toContain("stopped waiting");
      await worker.client.close();
      await waitFor(() => { const st = root.daemon.thread(t2)?.meta.status; return st !== undefined && st !== "working" && st !== "routing" && st !== "delivering"; }, 15_000);
      await waitFor(() => pi.sent.some((s) => s.message.customType === "cafe-reply" && s.options?.triggerTurn === true && String(s.message.content).includes(`Order`) && (s.message.details as { threadId?: string })?.threadId === t2), 5000);
      await new Promise((r) => setTimeout(r, 400));
      expect(pi.sent.filter((s) => s.options?.triggerTurn === true && (s.message.details as { threadId?: string })?.threadId === t2)).toHaveLength(1);
    } finally {
      if (before === undefined) delete process.env.CAFE_ASK_WAIT_MS;
      else process.env.CAFE_ASK_WAIT_MS = before;
    }
  }, 40_000);

  // Review r56: a closed wait's limit must never fire later and replace a follow-up's entry.
  it("a wait that already closed leaves a later follow-up in the Thread alone (r56 #289)", async () => {
    const before = process.env.CAFE_ASK_WAIT_MS;
    process.env.CAFE_ASK_WAIT_MS = "600";
    try {
      const { pi, root } = await setup();
      let n = 0;
      const worker = await barista(root.addr, identity("worker", { description: "works" }), async (h) => {
        await h.ack();
        n += 1;
        if (n === 1) return h.decline("not mine");
        await new Promise((r) => setTimeout(r, 1_200));
        await h.reply("FOLLOWUP-ANSWER");
      });
      cleanup.push(() => worker.client.close());
      const first = await pi.tools.get("cafe_ask").execute("w1", { body: "quick", to: "worker", wait: true });
      expect(String(first.content[0].text)).not.toContain("stopped waiting");
      const threadId = /threadId ([A-Z0-9]+)/.exec(String(first.content[0].text))![1]!;
      await pi.tools.get("cafe_ask").execute("w2", { body: "then this", threadId });
      await waitFor(() => pi.sent.some((s) => s.message.customType === "cafe-reply" && String(s.message.content).includes("FOLLOWUP-ANSWER")), 8_000);
    } finally {
      if (before === undefined) delete process.env.CAFE_ASK_WAIT_MS;
      else process.env.CAFE_ASK_WAIT_MS = before;
    }
  }, 30_000);

  it("keeps collect mode when a blocking ask is handed back (r56 #289)", async () => {
    const before = process.env.CAFE_ASK_WAIT_MS;
    process.env.CAFE_ASK_WAIT_MS = "800";
    try {
      const { pi, root } = await setup(undefined, { broadcastDeadlineMs: 20_000 });
      let release!: () => void;
      const gate = new Promise<void>((r) => { release = r; });
      for (const name of ["one", "two"]) {
        const w = await barista(root.addr, identity(name, { description: "answers" }), async (h) => { await h.ack(); await gate; await h.reply(`ANSWER-${name}`); });
        cleanup.push(() => w.client.close());
      }
      const res = await pi.tools.get("cafe_ask").execute("wc", { body: "everyone", broadcast: true, collect: "all", wait: true });
      expect(String(res.content[0].text)).toContain("stopped waiting");
      release();
      await waitFor(() => pi.sent.some((s) => s.message.customType === "cafe-reply" && String(s.message.content).includes("ANSWER-one") && String(s.message.content).includes("ANSWER-two")), 10_000);
      await new Promise((r) => setTimeout(r, 400));
      const wakes = pi.sent.filter((s) => s.message.customType === "cafe-reply" && s.options?.triggerTurn === true);
      expect(wakes).toHaveLength(1);
    } finally {
      if (before === undefined) delete process.env.CAFE_ASK_WAIT_MS;
      else process.env.CAFE_ASK_WAIT_MS = before;
    }
  }, 30_000);

  it("injects a long delegated child's conclusion once, clipped for the model and whole for the person (v4-21)", async () => {
    const { pi, c, root } = await setup();
    const rootAddr = root.addr;
    const long = `CHILD-${"c".repeat(6_000)}-TAIL`;
    const worker = await barista(rootAddr, identity("worker", { description: "works" }), async (h) => { await h.ack(); await h.reply(long); });
    cleanup.push(() => worker.client.close());
    await c.ask({ body: "build the feature", to: "widgets", deadlineMs: 60_000 });
    await waitFor(() => orders(pi).length === 1);
    const first = await pi.tools.get("cafe_ask").execute("d421", { body: "step one", to: "worker", delegate: true });
    const child = /threadId ([A-Z0-9]+)/.exec(first.content[0].text)![1]!;
    await runTurn(pi, "delegated, waiting");
    await untilClosed(c, child);
    await waitFor(() => pi.sent.some((s) => s.message.customType === "cafe-reply" && s.options?.triggerTurn === true), 5000);
    await new Promise((r) => setTimeout(r, 600));
    const carrying = pi.sent.filter((s) => s.message.customType === "cafe-reply" && String(s.message.content).includes("CHILD-"));
    expect(carrying).toHaveLength(1);
    const content = String(carrying[0]!.message.content);
    expect(content.length).toBeLessThan(5_500);
    expect(content).toContain("cafe_result(");
    expect(String((carrying[0]!.message.details as { fullText?: string }).fullText)).toContain(long);
  }, 30_000);

  // #260 (second defect): `delegation` was a single variable, so delegating a second child dropped
  // the first one's binding. Both children must come back with their own body and the same parent IDs.
  it("keeps a binding per delegated child so two children each wake with their own parent IDs", async () => {
    const { pi, c, root } = await setup();
    const worker = await barista(root.addr, identity("worker", { description: "works" }), async (h) => {
      await h.ack();
      await h.reply(`RESULT-${h.order.body}`);
    });
    cleanup.push(() => worker.client.close());
    const parent = await c.ask({ body: "fan out", to: "widgets", deadlineMs: 60_000 });
    await waitFor(() => orders(pi).length === 1);
    const a = await pi.tools.get("cafe_ask").execute("d1", { body: "alpha", to: "worker", delegate: true });
    const alpha = /threadId ([A-Z0-9]+)/.exec(a.content[0].text)?.[1]!;
    const b = await pi.tools.get("cafe_ask").execute("d2", { body: "bravo", to: "worker", delegate: true });
    const bravo = /threadId ([A-Z0-9]+)/.exec(b.content[0].text)?.[1]!;
    await runTurn(pi, "both delegated");
    await untilClosed(c, alpha, undefined, 20_000);
    await untilClosed(c, bravo, undefined, 20_000);
    await waitFor(() => pi.sent.filter((s) => s.message.customType === "cafe-reply" && s.options?.triggerTurn === true).length >= 2, 8000);
    for (const [child, body] of [[alpha, "RESULT-alpha"], [bravo, "RESULT-bravo"]] as const) {
      const wake = pi.sent.find((s) => s.message.customType === "cafe-reply" && s.options?.triggerTurn === true && String(s.message.content).includes(`Delegated child ${child}`));
      expect(wake, `no delegation wake for ${child}`).toBeTruthy();
      expect(String(wake!.message.content)).toContain(body);
      expect(String(wake!.message.content)).toContain(`Parent Thread ${parent.threadId}`);
      expect(String(wake!.message.content)).toContain(`parent Order ${parent.orderId}`);
    }
  }, 40_000);
});

// v4-22 (r48 live run B): an Agent asked a front door, which delegated, closed, and reported later.
// The asking session had stopped listening when its Order closed, so the report never reached it.
describe("a report reaches the Agent that asked (v4-22)", () => {
  async function reporter(root: Awaited<ReturnType<typeof setup>>["root"], opts: { holdFollowups?: boolean } = {}) {
    const { CafeClient } = await import("@cafe/protocol/client");
    const { teamResumeStore } = await import("@cafe/pi-extension");
    const { TeamSpec } = await import("@cafe/protocol");
    root.daemon.publishRoster(root.home, TeamSpec.parse({ name: "lab", channel: "lab", members: [{ name: "orch", duty: "orchestrator", channels: ["lab"] }] }));
    const me = identity("orch", { team: "lab", teamChannel: "lab", member: "orch", duty: "orchestrator", channels: ["lab"], mode: "headless" });
    const held: Array<{ reply: (t: string, f?: boolean) => Promise<void> }> = [];
    const client = new CafeClient({ daemon: root.addr, resumeStore: teamResumeStore(me) });
    cleanup.push(() => client.close());
    client.onOrder((h) => void h.ack().then(() => {
      h.markDispatched?.();
      if (opts.holdFollowups && held.length === 0 && h.order.turn && h.order.turn > 1) { held.push(h); return; }
      return h.reply("delegated; I will report when it is done", true);
    }).catch(() => {}));
    await client.connect(me);
    return { client, held };
  }
  /** cafe_ask names the Thread in its text; the asked Order is that Thread's current Order. */
  const idsOf = async (root: Awaited<ReturnType<typeof setup>>["root"], out: any) => {
    const threadId = /threadId "?([0-9A-Z]{26})/.exec(JSON.stringify(out.content))?.[1];
    if (!threadId) throw new Error(`no threadId in ${JSON.stringify(out.content)}`);
    await waitFor(() => root.daemon.thread(threadId) !== undefined);
    return { threadId, orderId: root.daemon.thread(threadId)!.meta.orderId };
  };
  const reportWakes = (pi: ReturnType<typeof fakePi>) => pi.sent.filter((s) => s.message.customType === "cafe-reply" && s.message.details?.event === "order.reported");

  it("wakes once for the first report after the asked Order closed; a later one is shown without a wake", async () => {
    const { pi, root } = await setup();
    const orch = await reporter(root);
    const asked = await idsOf(root, await pi.tools.get("cafe_ask").execute("a1", { body: "check the failed run", to: "orch", channel: "lab" }));
    await waitFor(() => root.daemon.thread(asked.threadId)?.meta.status === "done");
    await orch.client.report({ threadId: asked.threadId, orderId: asked.orderId, text: "rev says OK to merge" });
    await waitFor(() => reportWakes(pi).length === 1);
    expect(reportWakes(pi)[0]!.options.triggerTurn).toBe(true);
    expect(String(reportWakes(pi)[0]!.message.content)).toContain("rev says OK to merge");
    expect(String(reportWakes(pi)[0]!.message.content)).toMatch(/Report from orch#1@root on your earlier request/);
    await orch.client.report({ threadId: asked.threadId, orderId: asked.orderId, text: "correction: one nit left" });
    await waitFor(() => reportWakes(pi).length === 2);
    expect(reportWakes(pi)[1]!.options.triggerTurn).toBe(false);
  });

  it("keeps a report for an earlier Order when a follow-up is open in the same Thread", async () => {
    const { pi, root } = await setup();
    const orch = await reporter(root, { holdFollowups: true });
    const asked = await idsOf(root, await pi.tools.get("cafe_ask").execute("a2", { body: "check the failed run", to: "orch", channel: "lab" }));
    await waitFor(() => root.daemon.thread(asked.threadId)?.meta.status === "done");
    await pi.tools.get("cafe_ask").execute("a3", { body: "and the other one?", threadId: asked.threadId });
    await waitFor(() => orch.held.length === 1);
    await orch.client.report({ threadId: asked.threadId, orderId: asked.orderId, text: "first result" });
    await waitFor(() => reportWakes(pi).length === 1);
    expect(String(reportWakes(pi)[0]!.message.content)).toContain("first result");
    await orch.held[0]!.reply("second answer", true);
  });

  it("remembers an Order asked in wait mode", async () => {
    const { pi, root } = await setup();
    const orch = await reporter(root);
    const out = await pi.tools.get("cafe_ask").execute("a4", { body: "check the failed run", to: "orch", channel: "lab", wait: true });
    const { threadId, orderId } = await idsOf(root, out);
    await orch.client.report({ threadId, orderId, text: "waited result" });
    await waitFor(() => reportWakes(pi).length === 1);
  });

  it("catches up on a report sent while the asker was disconnected", async () => {
    const { pi, root } = await setup();
    const orch = await reporter(root);
    const asked = await idsOf(root, await pi.tools.get("cafe_ask").execute("a5", { body: "check the failed run", to: "orch", channel: "lab" }));
    await waitFor(() => root.daemon.thread(asked.threadId)?.meta.status === "done");
    const sender = root.daemon.registry.all().find((r) => r.name === "widgets")!;
    root.daemon.kick(sender.agentId);
    await waitFor(() => !root.daemon.registry.get(sender.agentId));
    await orch.client.report({ threadId: asked.threadId, orderId: asked.orderId, text: "sent while you were away" });
    await waitFor(() => reportWakes(pi).length === 1, 15_000);
    expect(String(reportWakes(pi)[0]!.message.content)).toContain("sent while you were away");
  }, 30_000);
});

// v4-22 §2.2: finishing an Order that another Agent asked.
describe("finalResult on an Agent's Order (v4-22)", () => {
  it("sends one final reply and no report", async () => {
    const { pi, root } = await setup();
    const asker = await barista(root.addr, identity("mon"));
    cleanup.push(() => asker.client.close());
    const res = await asker.client.ask({ body: "summarize the failures", to: "widgets" });
    await waitFor(() => orders(pi).length === 1);
    await pi.fire("agent_start", { type: "agent_start" }, dir);
    await pi.fire("message_end", { type: "message_end", message: asCustom(orders(pi).at(-1)!) }, dir);
    const out = await pi.tools.get("cafe_reply").execute("f1", { finalResult: true, text: "two failures, both typos" });
    expect(String(out.content[0].text)).toMatch(/Final reply sent/);
    await pi.fire("message_end", { type: "message_end", message: assistant("Sent.") }, dir);
    await pi.fire("agent_settled", { type: "agent_settled", aborted: false }, dir);
    await untilClosed(asker.client, res.threadId, res.orderId);
    const events = root.daemon.thread(res.threadId)!.events.map((e) => e.event);
    expect(events.filter((e) => e.type === "order.replied")).toMatchObject([{ final: true, text: "two failures, both typos" }]);
    expect(events.some((e) => e.type === "order.reported")).toBe(false);
  });

  // An older daemon has no start grants, so a wake can still land inside another Order's run.
  it("refuses when a delegated task of another Order woke this session after the active Order arrived", async () => {
    const { pi, c, root } = await setup(undefined, {}, { legacyDaemon: true });
    let finishChild!: () => Promise<void>;
    const worker = await barista(root.addr, identity("worker", { description: "works" }), async (h) => {
      await h.ack();
      finishChild = () => h.reply("CHILD-RESULT");
    });
    cleanup.push(() => worker.client.close());
    const parent = await c.ask({ body: "build the feature", to: "widgets", deadlineMs: 60_000 });
    await waitFor(() => orders(pi).length === 1);
    const first = await pi.tools.get("cafe_ask").execute("d1", { body: "step one", to: "worker", delegate: true });
    const child = /threadId ([A-Z0-9]+)/.exec(first.content[0].text)?.[1]!;
    await runTurn(pi, "delegated, waiting");
    await untilClosed(c, parent.threadId, parent.orderId);
    await waitFor(() => typeof finishChild === "function");

    const asker = await barista(root.addr, identity("mon"));
    cleanup.push(() => asker.client.close());
    await asker.client.ask({ body: "status?", to: "widgets" });
    await waitFor(() => orders(pi).length === 2);
    await pi.fire("agent_start", { type: "agent_start" }, dir);
    await pi.fire("message_end", { type: "message_end", message: asCustom(orders(pi).at(-1)!) }, dir);
    await finishChild();
    await waitFor(() => pi.sent.some((s) => s.message.customType === "cafe-reply" && String(s.message.content).includes(`Delegated child ${child}`)));
    await expect(pi.tools.get("cafe_reply").execute("f2", { finalResult: true, text: "CHILD-RESULT summary" }))
      .rejects.toThrow(new RegExp(`reportThreadId: "${parent.threadId}".*reportOrderId: "${parent.orderId}"`));
    // Following the advice clears the ambiguity: report the delegated task, then finish the active Order.
    await pi.tools.get("cafe_reply").execute("r2", { reportThreadId: parent.threadId, reportOrderId: parent.orderId, text: "feature done" });
    const out = await pi.tools.get("cafe_reply").execute("f3", { finalResult: true, text: "status: feature done" });
    expect(String(out.content[0].text)).toMatch(/Final reply sent/);
  }, 30_000);
});

// #348 (spec 2026-12-20 one agent per .cafe §2.4): a final reply is the result, for a person too.
describe("finalResult on a person's Order (#348)", () => {
  it("sends one final reply and no report with the same text", async () => {
    const { pi, c, root } = await setup();
    const res = await c.ask({ body: "summarize the failures", to: "widgets" });
    await waitFor(() => orders(pi).length === 1);
    await pi.fire("agent_start", { type: "agent_start" }, dir);
    await pi.fire("message_end", { type: "message_end", message: asCustom(orders(pi).at(-1)!) }, dir);
    const out = await pi.tools.get("cafe_reply").execute("f1", { finalResult: true, text: "two failures, both typos" });
    expect(String(out.content[0].text)).toMatch(/Final reply sent/);
    await pi.fire("message_end", { type: "message_end", message: assistant("Sent.") }, dir);
    await pi.fire("agent_settled", { type: "agent_settled", aborted: false }, dir);
    await untilClosed(c, res.threadId, res.orderId);
    // Give a late report every chance to land before asserting there is none.
    await new Promise((r) => setTimeout(r, 300));
    const events = root.daemon.thread(res.threadId)!.events.map((e) => e.event);
    expect(events.filter((e) => e.type === "order.replied")).toMatchObject([{ final: true, text: "two failures, both typos" }]);
    expect(events.some((e) => e.type === "order.reported")).toBe(false);
    expect(root.daemon.thread(res.threadId)!.meta.finalReport).toBeUndefined();
  });

  it("a final sent while delegated work is open waits for its report once that work closes", async () => {
    const { pi, c, root } = await setup();
    let finishChild!: () => Promise<void>;
    const worker = await barista(root.addr, identity("worker", { description: "works" }), async (h) => {
      await h.ack();
      finishChild = () => h.reply("CHILD-RESULT");
    });
    cleanup.push(() => worker.client.close());
    const parent = await c.ask({ body: "build the feature", to: "widgets", deadlineMs: 60_000 });
    await waitFor(() => orders(pi).length === 1);
    await pi.fire("agent_start", { type: "agent_start" }, dir);
    await pi.fire("message_end", { type: "message_end", message: asCustom(orders(pi).at(-1)!) }, dir);
    await pi.tools.get("cafe_ask").execute("d1", { body: "step one", to: "worker", delegate: true });
    await pi.tools.get("cafe_reply").execute("f1", { finalResult: true, text: "started; worker is on it" });
    await pi.fire("agent_settled", { type: "agent_settled", aborted: false }, dir);
    await untilClosed(c, parent.threadId, parent.orderId);
    await waitFor(() => typeof finishChild === "function");
    await finishChild();
    await waitFor(async () => {
      const detail = await (await fetch(`http://${root.addr}/api/threads/${parent.threadId}`)).json() as { meta: { taskStatus?: string } };
      return detail.meta.taskStatus === "awaiting_report";
    }, 5000);
  }, 30_000);
});
