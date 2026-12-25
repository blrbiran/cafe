import { describe, expect, it, vi } from "vitest";
import type { AgentRecord, Order, RoutingHint } from "@cafe/protocol";
import { loadConfig, setConfigValue } from "@cafe/daemon";
import { LlmRouter, RulesRouter } from "../packages/daemon/src/router.ts";
import * as routerModule from "../packages/daemon/src/router.ts";
import { barista, customer, identity, startDaemon, useCleanup } from "./helpers.ts";

const cleanup = useCleanup();

function latch() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

const rec = (id: string, name: string): AgentRecord => ({
  name,
  description: `owns ${name}`,
  tags: [name],
  scope: [],
  role: "barista",
  concurrency: 1,
  mode: "headless",
  cwd: "/tmp",
  agentId: id,
  address: `${name}#1@host`,
  host: "host",
  status: "idle",
  registeredAt: 0,
  lastSeenAt: 0,
  aliases: [],
  legacyAliases: [],
});

const order: Order = {
  orderId: "O1",
  threadId: "T1",
  body: "how do widgets work?",
  kind: "order",
  turn: 1,
  from: { id: "me", address: "me#1@host", host: "host" },
  chain: [],
  depth: 0,
  history: [],
  createdAt: Date.now(),
};

const input = (candidates: AgentRecord[], hints?: Map<string, RoutingHint>) => ({ order, candidates, hints });

describe("LlmRouter", () => {
  it("routes to the only candidate without calling the model", async () => {
    const complete = vi.fn(async () => "{}");
    const d = await new LlmRouter(complete, new RulesRouter()).decide(input([rec("A", "widgets")]));
    expect(complete).not.toHaveBeenCalled();
    expect(d).toMatchObject({ mode: "unicast", targets: ["A"], router: "llm", reason: expect.stringContaining("no model call") });
    expect(d.confidence).toBeLessThan(0.5);
  });

  it("falls back to rules when the model does not answer before the timeout", async () => {
    const complete = (_s: string, _p: string, signal?: AbortSignal) =>
      new Promise<string>((_resolve, reject) => signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
    const d = await new LlmRouter(complete, new RulesRouter(), { timeoutMs: 30 }).decide(input([rec("A", "widgets"), rec("B", "gadgets")]));
    expect(d.router).toBe("rules");
    expect(d.llmError).toMatch(/timeout/i);
  });

  it("limits concurrent model calls", async () => {
    let active = 0;
    let max = 0;
    const complete = async () => {
      active++;
      max = Math.max(max, active);
      await new Promise((r) => setTimeout(r, 20));
      active--;
      return JSON.stringify({ targets: ["A"], mode: "unicast", reason: "ok" });
    };
    const router = new LlmRouter(complete, new RulesRouter(), { concurrency: 2 });
    const candidates = [rec("A", "widgets"), rec("B", "gadgets"), rec("C", "sprockets")];
    await Promise.all(Array.from({ length: 6 }, () => router.decide(input(candidates))));
    expect(max).toBeLessThanOrEqual(2);
  });
});

describe("LlmRouter output policy (#39)", () => {
  const three = [rec("A", "widgets"), rec("B", "gadgets"), rec("C", "sprockets"), rec("D", "cogs")];

  it("downgrades an unrequested broadcast to a bounded top-k fan-out", async () => {
    const complete = async () => JSON.stringify({ targets: ["A", "B", "C", "D"], mode: "broadcast", reason: "unsure" });
    const d = await new LlmRouter(complete, new RulesRouter()).decide(input(three));
    expect(d.mode).toBe("multicast");
    expect(d.targets).toEqual(["A", "B", "C"]); // TOP_K, in candidate order
    // Round 120 (#331): the cut is a structured fact, not only prose.
    expect(d).toMatchObject({ downgraded: true, downgradeReason: "broadcast" });
  });

  it("records the fan-out limit ahead of rejected parts and names the dropped target", async () => {
    const complete = async () => JSON.stringify({
      targets: ["D", "B", "A", "C"], mode: "multicast", variants: { A: "check widgets", B: "check gadgets" },
    });
    const d = await new LlmRouter(complete).decide(input(three));
    expect(d).toMatchObject({ targets: ["A", "B", "C"], downgraded: true, downgradeReason: "fanout" });
    expect(d.whyNot).toEqual([{ agentId: "D", reason: "outside the fan-out limit" }]);
    expect(d.variants).toBeUndefined();
  });

  it("names every target dropped by the fan-out limit, not only the first three (#331)", async () => {
    const nine = Array.from({ length: 9 }, (_, i) => rec(String.fromCharCode(65 + i), `topic${i}`));
    const complete = async () => JSON.stringify({ targets: nine.map((c) => c.agentId), mode: "multicast" });
    const d = await new LlmRouter(complete).decide(input(nine));
    expect(d.targets).toEqual(["A", "B", "C"]);
    expect(d.whyNot?.map((w) => w.agentId)).toEqual(["D", "E", "F", "G", "H", "I"]);
    expect(d.whyNot?.every((w) => w.reason === "outside the fan-out limit")).toBe(true);
  });

  it("honours an explicit broadcast without calling the model", async () => {
    const complete = vi.fn(async () => "{}");
    const d = await new LlmRouter(complete, new RulesRouter()).decide({ ...input(three), broadcast: true });
    expect(complete).not.toHaveBeenCalled();
    expect(d).toMatchObject({ mode: "broadcast", targets: ["A", "B", "C", "D"] });
  });

  it("de-duplicates targets and keeps the candidate order", async () => {
    const complete = async () => JSON.stringify({ targets: ["C", "A", "C"], mode: "multicast", reason: "two parts" });
    const d = await new LlmRouter(complete, new RulesRouter()).decide(input(three));
    expect(d).toMatchObject({ mode: "multicast", targets: ["A", "C"] });
  });

  it("caches a successful decision for the same question and candidates", async () => {
    const complete = vi.fn(async () => JSON.stringify({ targets: ["A"], mode: "unicast", reason: "ok" }));
    const router = new LlmRouter(complete, new RulesRouter());
    await router.decide(input(three));
    await router.decide(input(three));
    expect(complete).toHaveBeenCalledTimes(1);
  });

  it("can disable the cache so a stability eval re-queries the model", async () => {
    const complete = vi.fn(async () => JSON.stringify({ targets: ["A"], mode: "unicast", reason: "ok" }));
    const router = new LlmRouter(complete, new RulesRouter(), { cache: false });
    await router.decide(input(three));
    await router.decide(input(three));
    expect(complete).toHaveBeenCalledTimes(2);
  });

  it("does not reinterpret an explicit abstention as a delivery or fallback (#331)", async () => {
    const fallback = new RulesRouter();
    const decide = vi.spyOn(fallback, "decide");
    const complete = vi.fn(async () => '{"mode":"abstain","targets":[]}');
    const router = new LlmRouter(complete, fallback);
    for (let i = 0; i < 2; i++) {
      const d = await router.decide(input(three));
      expect(d).toMatchObject({ targets: [], candidates: [], fanout: 0, router: "llm", noOwner: true });
      expect(d.llmError).toBeUndefined();
    }
    expect(decide).not.toHaveBeenCalled();
    expect(complete).toHaveBeenCalledTimes(1);
  });

  it.each([
    '{"mode":"unicast","targets":[]}',
    '{"mode":"unicast"}',
    '{"mode":"unicast","targets":"A"}',
    '{"mode":"unicast","targets":["X-sensitive"]}',
    '{"mode":"multicast","targets":["A","X-sensitive"]}',
    '{"mode":"unicast","targets":["A","B"]}',
    '{"mode":"unspecified","targets":["A"]}',
    '{"mode":"abstain","targets":["A"]}',
    '[{"mode":"abstain","targets":[]}]',
    '{"mode":"abstain","targets":[]} X-sensitive',
  ])("makes malformed output fall back without echoing the model response: %s (#331)", async (text) => {
    const d = await new LlmRouter(async () => text).decide(input(three));
    expect(d.router).toBe("rules");
    expect(d.targets).toEqual(["A"]);
    expect(d.llmError).toMatch(/model/);
    expect(JSON.stringify(d)).not.toContain("X-sensitive");
    expect(d).not.toHaveProperty("noOwner");
  });

  it("keeps distinct exact variants for all selected targets and ignores surplus keys", async () => {
    const complete = async () => JSON.stringify({
      targets: ["A", "B"], mode: "multicast", reason: "two halves",
      variants: { A: "check widgets", B: "check gadgets", Z: "unknown target" },
    });
    const d = await new LlmRouter(complete).decide({ order: { ...order, body: "check widgets; check gadgets" }, candidates: three });
    expect(d.mode).toBe("multicast");
    expect(d.variants).toEqual({ A: "check widgets", B: "check gadgets" });
  });

  it.each([
    { A: "check widgets" },
    { A: "check widgets", B: "widgets" },
    { A: "check widgets", B: "added by the model" },
    { A: "check widgets", B: "check widgets" },
  ])("omits the whole partition when selected text is not a complete exact split: %j (#331)", async (variants) => {
    const complete = async () => JSON.stringify({ targets: ["A", "B"], mode: "multicast", variants });
    const d = await new LlmRouter(complete).decide({ order: { ...order, body: "check widgets; check gadgets" }, candidates: three });
    expect(d.targets).toEqual(["A", "B"]);
    expect(d.variants).toBeUndefined();
    expect(d.llmError).toBeUndefined();
  });

  it("keeps original instructions when apparently valid parts leave text behind (#331)", async () => {
    const complete = async () => JSON.stringify({ targets: ["A", "B"], mode: "multicast", variants: { A: "check widgets", B: "check gadgets" } });
    const d = await new LlmRouter(complete).decide({ order: { ...order, body: "check widgets; check gadgets; do both in staging only" }, candidates: three });
    expect(d.variants).toBeUndefined();
    expect(d.targets).toEqual(["A", "B"]);
  });

  it("keeps the shared text when a proposed part bundles two of three mechanical clauses", async () => {
    const variants = { A: "check widgets", B: "check gadgets; update the docs" };
    const complete = async () => JSON.stringify({ targets: ["A", "B"], mode: "multicast", variants });
    const d = await new LlmRouter(complete).decide({ order: { ...order, body: `${variants.A}; ${variants.B}` }, candidates: three });
    expect(d).toMatchObject({ targets: ["A", "B"], downgraded: true, downgradeReason: "variants" });
    expect(d.variants).toBeUndefined();
  });

  it("drops variants for a unicast decision: there is nothing to split", async () => {
    const complete = async () => JSON.stringify({ targets: ["A"], mode: "unicast", reason: "one owner", variants: { A: "half", B: "other half" } });
    const d = await new LlmRouter(complete, new RulesRouter()).decide(input(three));
    expect(d).toMatchObject({ mode: "unicast", downgraded: true, downgradeReason: "variants" });
    expect(d.variants).toBeUndefined();
  });

  it("a model that omits variants still routes the shared body", async () => {
    const complete = async () => JSON.stringify({ targets: ["A", "B"], mode: "multicast", reason: "two parts" });
    const d = await new LlmRouter(complete, new RulesRouter()).decide(input(three));
    expect(d.variants).toBeUndefined();
  });

  it.each([
    ["compare billing", ", and ", "search latency"],
    ["compare why widgets fail", ", and ", "why gadgets are slow"],
    ["对比退款失败", "以及", "部署超时"],
  ])("refuses private parts of a comparison starting with %s (#333)", async (first, separator, second) => {
    const complete = async () => JSON.stringify({
      targets: ["A", "B"], mode: "multicast", variants: { A: first, B: second },
    });
    const d = await new LlmRouter(complete).decide({ order: { ...order, body: first + separator + second }, candidates: three });
    expect(d).toMatchObject({ targets: ["A", "B"], downgraded: true, downgradeReason: "variants" });
    expect(d.variants).toBeUndefined();
  });

  it.each([
    ["页面崩了", "；", "发票也不对"],
    ["页面崩了", "以及", "发票也不对"],
    ["页面崩了", "；", "check the invoices"],
    ["the invoice total is wrong", ", and ", "the CSS comparison chart is broken"],
  ])("keeps independent verbatim parts: %s%s%s", async (first, separator, second) => {
    const variants = { A: first, B: second };
    const complete = async () => JSON.stringify({ targets: ["A", "B"], mode: "multicast", variants });
    const d = await new LlmRouter(complete).decide({ order: { ...order, body: first + separator + second }, candidates: three });
    expect(d.variants).toEqual(variants);
    expect(d.downgraded).toBeUndefined();
  });

  it("tries one member for an unfamiliar request if the model fails", async () => {
    const d = await new LlmRouter(async () => "invalid JSON").decide({ order: { ...order, body: "库连不上了" }, candidates: three });
    expect(d).toMatchObject({ router: "rules", targets: ["A"], candidates: [], llmError: expect.stringMatching(/invalid JSON/) });
  });

  it("refreshes the model prompt when activity reaches capacity", async () => {
    const complete = vi.fn(async (_system: string, _prompt: string) => '{"mode":"unicast","targets":["A"]}');
    const router = new LlmRouter(complete);
    await router.decide(input(three));
    await router.decide(input([{ ...three[0]!, activeOrders: [{ threadId: "private-thread", orderId: "o" }] }, ...three.slice(1)]));
    expect(complete).toHaveBeenCalledTimes(2);
    expect(complete.mock.calls[1]?.[1]).toContain("available: 1/1 orders");
    expect(complete.mock.calls[1]?.[1]).not.toContain("private-thread");
  });
});

describe("initRouter", () => {
  it("switches rules → llm → another llm → rules, and keeps the old router on failure", async () => {
    const root = await startDaemon("root", {
      mode: "root",
      routerFactory: async (model) => {
        if (model === "bad/model") throw new Error(`unknown model ${model}`);
        return new LlmRouter(async () => JSON.stringify({ targets: [], mode: "broadcast", reason: model }), new RulesRouter());
      },
    });
    cleanup.push(root.stop);
    const d = root.daemon;

    setConfigValue("router.model", "good/one", root.home);
    expect(await d.applySavedRouter()).toMatchObject({ ok: true, router: "llm", model: "good/one" });
    expect(d.snapshot()).toMatchObject({ router: "llm", routerModel: "good/one" });

    setConfigValue("router.model", "good/two", root.home);
    expect(await d.applySavedRouter()).toMatchObject({ ok: true, router: "llm", model: "good/two" });
    expect(d.snapshot()).toMatchObject({ router: "llm", routerModel: "good/two" });

    setConfigValue("router.model", "bad/model", root.home);
    const bad = await d.applySavedRouter();
    expect(bad).toMatchObject({ ok: false, router: "llm", model: "good/two", error: expect.stringContaining("unknown model") });
    expect(d.snapshot()).toMatchObject({ router: "llm", routerModel: "good/two", routerError: expect.stringContaining("unknown model") });
    expect(d.runtimeConfig().pending).toContainEqual({ key: "router.model", file: "bad/model", running: "good/two", mode: "hot" });

    setConfigValue("router.model", "", root.home);
    expect(d.doctor().checks.find(({ name }) => name === "router")).toMatchObject({ level: "warn", detail: expect.stringContaining("good/two") });
    expect(await d.applySavedRouter()).toMatchObject({ ok: true, router: "rules" });
    expect(d.snapshot()).toMatchObject({ router: "rules" });
    expect(d.snapshot().routerModel).toBeUndefined();
  });

  it("prepares the same model once without saving it until the latest intent commits", async () => {
    const entered = latch();
    const prepared = latch();
    const build = vi.fn(async () => {
      entered.resolve();
      await prepared.promise;
      return new LlmRouter(async () => '');
    });
    const root = await startDaemon("router-prepare", { mode: "root", routerFactory: build });
    cleanup.push(root.stop);
    const d = root.daemon;
    const older = d.setRouterModel("test/slow");
    await entered.promise;
    const before = loadConfig(root.home).router.model;
    const newer = d.setRouterModel("test/slow");
    setConfigValue("retention.days", "17", root.home);
    prepared.resolve();
    expect(await older).toMatchObject({ ok: false, code: "router_superseded" });
    expect(before).toBeUndefined();
    expect(await newer).toMatchObject({ ok: true, model: "test/slow" });
    expect(build).toHaveBeenCalledTimes(1);
    expect(loadConfig(root.home)).toMatchObject({ router: { model: "test/slow" }, retention: { days: 17 } });
  });

  it("does not overwrite a later disk edit to the setting while the candidate loads", async () => {
    const entered = latch();
    const prepared = latch();
    const root = await startDaemon("router-conflict", { mode: "root", routerFactory: async () => {
      entered.resolve();
      await prepared.promise;
      return new LlmRouter(async () => '');
    } });
    cleanup.push(root.stop);
    const switching = root.daemon.setRouterModel("test/slow");
    await entered.promise;
    setConfigValue("router.model", "test/newer", root.home);
    prepared.resolve();
    expect(await switching).toMatchObject({ ok: false, code: "router_conflict", router: "rules" });
    expect(loadConfig(root.home).router.model).toBe("test/newer");
    expect(root.daemon.routerStatus()).toMatchObject({ router: "rules" });
  });

  it("installs the new timeout for real routing without reloading the same provider", async () => {
    const load = vi.spyOn(routerModule, "piComplete").mockResolvedValue(async () => new Promise<string>(() => {}));
    cleanup.push(() => { load.mockRestore(); });
    const root = await startDaemon("router-limits", { mode: "root" });
    cleanup.push(root.stop);
    expect(await root.daemon.setRouterModel("test/model")).toMatchObject({ ok: true });
    expect(await root.daemon.setRouterSetting({ key: "timeoutMs", value: 1 })).toMatchObject({ ok: true });
    for (const name of ["one", "two"]) {
      const { client } = await barista(root.addr, identity(name));
      cleanup.push(() => client.close());
    }
    const c = await customer(root.addr);
    cleanup.push(() => c.close());
    const { decision } = await c.ask({ body: "What should we do?" });
    expect(decision.llmError).toBe("llm timeout after 1ms");
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("setRouterModel applies, preserves the previous model on failure, and clears to rules", async () => {
    const root = await startDaemon("root", {
      mode: "root",
      routerFactory: async (model) => {
        if (model === "bad/model") throw new Error(`unknown model ${model}`);
        return new LlmRouter(async () => JSON.stringify({ targets: [], mode: "broadcast", reason: model }), new RulesRouter());
      },
    });
    cleanup.push(root.stop);
    const d = root.daemon;

    expect(await d.setRouterModel("good/one")).toMatchObject({ ok: true, router: "llm", model: "good/one" });
    expect(loadConfig(root.home).router.model).toBe("good/one");

    const bad = await d.setRouterModel("bad/model");
    expect(bad).toMatchObject({ ok: false, router: "llm", model: "good/one", error: expect.stringMatching(/unknown model/) });
    // A rejected switch is not written: config and the running router still agree.
    expect(loadConfig(root.home).router.model).toBe("good/one");
    expect(d.routerStatus()).toMatchObject({ router: "llm", model: "good/one" });

    expect(await d.setRouterModel(null)).toMatchObject({ ok: true, router: "rules" });
    expect(loadConfig(root.home).router.model).toBeUndefined();
    expect(d.routerStatus()).toMatchObject({ router: "rules" });
  });
});
