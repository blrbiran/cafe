import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentRecord, Order, RoutingHint } from "@cafe/protocol";
import { LlmRouter, RulesRouter } from "../packages/daemon/src/router.ts";

function rec(id: string, extra: Partial<AgentRecord> = {}): AgentRecord {
  return {
    name: id.toLowerCase(),
    description: `owns ${id.toLowerCase()}`,
    tags: [id.toLowerCase()],
    scope: [],
    role: "barista",
    concurrency: 1,
    mode: "headless",
    cwd: "/tmp",
    agentId: id,
    address: `${id.toLowerCase()}#1@host`,
    host: "host",
    status: "idle",
    registeredAt: 0,
    lastSeenAt: 0,
    aliases: [],
    legacyAliases: [],
    ...extra,
  };
}

function order(body: string, from = "me#1@host"): Order {
  return {
    orderId: "O1",
    threadId: "T1",
    body,
    kind: "order",
    turn: 1,
    from: { id: "me", address: from, host: "host" },
    chain: [],
    depth: 0,
    history: [],
    createdAt: Date.now(),
  };
}

function hint(topics: Record<string, number>): RoutingHint {
  return { identity: "x@host", answered: 0, declined: 1, failed: 0, declinedTopics: topics };
}

const answer = (target: string) => JSON.stringify({ targets: [target], mode: "unicast", reason: "ok" });

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("LlmRouter decision cache (#334)", () => {
  const candidates = [rec("A", { description: "widgets", tags: ["widgets"] }), rec("B", { description: "gadgets", tags: ["gadgets"] })];

  it("re-queries when a hint changes the prompt", async () => {
    const complete = vi.fn(async (_system: string, prompt: string) => answer(prompt.includes("history (weak hint)") ? "B" : "A"));
    const router = new LlmRouter(complete, new RulesRouter());
    const hints = new Map([["A", hint({ widget: 5 })]]);

    expect((await router.decide({ order: order("fix widgets"), candidates })).targets).toEqual(["A"]);
    expect((await router.decide({ order: order("fix widgets"), candidates, hints })).targets).toEqual(["B"]);
    expect(complete).toHaveBeenCalledTimes(2);
  });

  it("reuses the cache when a hint does not overlap the Order", async () => {
    const complete = vi.fn(async () => answer("A"));
    const router = new LlmRouter(complete, new RulesRouter());
    const o = order("fix widgets");

    await router.decide({ order: o, candidates, hints: new Map([["A", hint({ css: 20 })]]) });
    await router.decide({ order: o, candidates, hints: new Map([["A", hint({ sql: 20 })]]) });
    expect(complete).toHaveBeenCalledTimes(1);
  });

  it("re-queries when the sender address changes", async () => {
    const complete = vi.fn(async (_system: string, prompt: string) => answer(prompt.includes("Order from you#1@host") ? "B" : "A"));
    const router = new LlmRouter(complete, new RulesRouter());

    expect((await router.decide({ order: order("fix widgets"), candidates })).targets).toEqual(["A"]);
    expect((await router.decide({ order: order("fix widgets", "you#1@host"), candidates })).targets).toEqual(["B"]);
    expect(complete).toHaveBeenCalledTimes(2);
  });

  it("re-queries when a candidate's scope or address changes", async () => {
    const complete = vi.fn(async () => answer("A"));
    const router = new LlmRouter(complete, new RulesRouter());
    const b = candidates[1]!;
    const first = { ...candidates[0]!, scope: ["docs"] };

    await router.decide({ order: order("fix widgets"), candidates: [first, b] });
    await router.decide({ order: order("fix widgets"), candidates: [{ ...first, scope: ["infra"] }, b] });
    await router.decide({ order: order("fix widgets"), candidates: [{ ...first, address: "a2#1@host" }, b] });
    expect(complete).toHaveBeenCalledTimes(3);
  });

  it("keeps the cache bounded", async () => {
    const router = new LlmRouter(async () => answer("A"), new RulesRouter());
    for (let i = 0; i < 205; i++) {
      await router.decide({ order: { ...order(`task ${i}`), orderId: `O${i}` }, candidates });
    }
    const cache = (router as unknown as { cache: Map<string, unknown> }).cache;
    expect(cache.size).toBe(200);
  });
});

describe("LlmRouter queue and model budgets (#334)", () => {
  const candidates = [rec("A", { description: "widgets" }), rec("B", { description: "gadgets" })];

  it("distinguishes a queue timeout, skips the model, and releases the gate", async () => {
    vi.useFakeTimers();
    const held = deferred<string>();
    const complete = vi.fn((_system: string, prompt: string) =>
      prompt.includes("slow one") ? held.promise : Promise.resolve(answer("A")));
    const router = new LlmRouter(complete, new RulesRouter(), { concurrency: 1, timeoutMs: 1_000, queueTimeoutMs: 20 });

    const first = router.decide({ order: order("slow one about widgets"), candidates });
    await vi.advanceTimersByTimeAsync(0);
    const queued = router.decide({ order: order("second widgets task"), candidates });
    await vi.advanceTimersByTimeAsync(20);

    const queuedDecision = await queued;
    expect(queuedDecision.router).toBe("rules");
    expect(queuedDecision.llmError).toMatch(/queue timeout/i);
    expect(complete).toHaveBeenCalledTimes(1);

    held.resolve(answer("A"));
    await vi.advanceTimersByTimeAsync(0);
    const firstDecision = await first;
    expect(firstDecision.router).toBe("llm");
    expect(firstDecision.llmError).toBeUndefined();

    // The timed-out request was not cached and the slot was returned: this re-queries the model.
    const retry = await router.decide({ order: order("second widgets task"), candidates });
    expect(retry.router).toBe("llm");
    expect(complete).toHaveBeenCalledTimes(2);
  });

  it("does not admit a waiter whose monotonic deadline passed before its timer could run", async () => {
    const clock = vi.spyOn(performance, "now").mockReturnValue(0);
    try {
      const held = deferred<string>();
      const entered = deferred<void>();
      const complete = vi.fn(() => { entered.resolve(); return held.promise; });
      const router = new LlmRouter(complete, new RulesRouter(), { concurrency: 1, timeoutMs: 10_000, queueTimeoutMs: 5_000 });
      const first = router.decide({ order: order("first"), candidates });
      await entered.promise;
      const queued = router.decide({ order: order("second"), candidates });
      clock.mockReturnValue(5_001);
      held.resolve(answer("A"));
      await first;
      expect((await queued).llmError).toMatch(/queue timeout/i);
      expect(complete).toHaveBeenCalledTimes(1);
    } finally {
      clock.mockRestore();
    }
  });

  it("reports a model timeout separately and gives an admitted request a fresh budget", async () => {
    vi.useFakeTimers();
    let calls = 0;
    const complete = vi.fn((_system: string, _prompt: string, signal?: AbortSignal) => {
      calls++;
      if (calls === 1) {
        return new Promise<string>((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
      }
      return new Promise<string>((resolve) => setTimeout(() => resolve(answer("A")), 20));
    });
    const router = new LlmRouter(complete, new RulesRouter(), { concurrency: 1, timeoutMs: 50, queueTimeoutMs: 200 });

    const first = router.decide({ order: order("first widgets task"), candidates });
    await vi.advanceTimersByTimeAsync(0);
    const second = router.decide({ order: order("second widgets task"), candidates });
    await vi.advanceTimersByTimeAsync(50);

    const firstDecision = await first;
    expect(firstDecision.router).toBe("rules");
    expect(firstDecision.llmError).toMatch(/^llm timeout/i);
    expect(firstDecision.llmError).not.toMatch(/queue/i);

    // The second request waited 50 ms for the slot, then gets a full 50 ms model budget;
    // its 20 ms answer completes even though the total wait already exceeds one timeout.
    await vi.advanceTimersByTimeAsync(20);
    const secondDecision = await second;
    expect(secondDecision.router).toBe("llm");
    expect(secondDecision.llmError).toBeUndefined();
    expect(complete).toHaveBeenCalledTimes(2);
  });
});
