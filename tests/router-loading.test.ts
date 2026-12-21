import { describe, expect, it } from "vitest";
import { LlmRouter, RulesRouter } from "../packages/daemon/src/router.ts";
import { barista, customer, identity, startDaemon, untilClosed, useCleanup } from "./helpers.ts";

// Seen live: loading the LLM router took 26–47 s, and the daemon opened no port until it was done — the
// Web, the Agents and every CLI command were unreachable meanwhile. The ports open first; an Order that
// arrives while the router loads waits for it, so routing decisions are unchanged.
const cleanup = useCleanup();

describe("a slow router load does not hold the daemon closed", () => {
  it("answers health while the router loads, then routes a waiting Order with that router", async () => {
    let loaded = false;
    // #265: the load finishes when the test says so, not after a fixed 1.5 s that a busy machine
    // could spend inside startDaemon; health is asked strictly before the release.
    let finishLoad!: () => void;
    const loading = new Promise<void>((r) => { finishLoad = r; });
    const d = await startDaemon("slowrouter", {
      mode: "root",
      config: { router: { model: "slow/model" } },
      routerFactory: async () => {
        await loading;
        loaded = true;
        return new LlmRouter(async () => JSON.stringify({ targets: [], mode: "broadcast", reason: "slow llm" }), new RulesRouter());
      },
    });
    cleanup.push(d.stop);
    expect(loaded).toBe(false);
    const health = (await (await fetch(`http://${d.addr}/api/health`)).json()) as { router: string; routerLoading?: boolean };
    expect(health.routerLoading).toBe(true);

    const b = await barista(d.addr, identity("helper"));
    cleanup.push(() => b.client.close());
    const c = await customer(d.addr);
    cleanup.push(() => c.close());
    // The Order is sent while the router is still loading; it waits for the load.
    const asking = c.ask({ body: "who can help?" });
    await new Promise((r) => setTimeout(r, 50));
    expect(loaded).toBe(false);
    finishLoad();
    const res = await asking;
    expect(res.decision.router).toBe("llm");
    expect(loaded).toBe(true);
    await untilClosed(c, res.threadId, res.orderId);
    const after = (await (await fetch(`http://${d.addr}/api/health`)).json()) as { router: string; routerLoading?: boolean };
    expect(after).toMatchObject({ router: "llm" });
    expect(after.routerLoading).toBeUndefined();
  }, 20_000);

  it("publishing a newer model releases waiting Orders before the old startup load finishes", async () => {
    let finishOld!: () => void;
    const old = new Promise<void>((resolve) => { finishOld = resolve; });
    const make = (reason: string) => new LlmRouter(async () => JSON.stringify({ targets: [], mode: "broadcast", reason }), new RulesRouter());
    const d = await startDaemon("switchrouter", {
      mode: "root",
      config: { router: { model: "slow/a" } },
      routerFactory: async (model) => {
        if (model === "slow/a") await old;
        return make(model);
      },
    });
    cleanup.push(d.stop, finishOld);
    const b = await barista(d.addr, identity("helper"));
    cleanup.push(() => b.client.close());
    const c = await customer(d.addr);
    cleanup.push(() => c.close());
    const waiting = c.ask({ body: "who can help?" });
    void waiting.catch(() => {});
    expect(await d.daemon.setRouterModel("fast/b")).toMatchObject({ ok: true, model: "fast/b" });
    expect(d.daemon.routerStatus().routerLoading).toBeUndefined();
    const res = await waiting;
    expect(res.decision.router).toBe("llm");
    await untilClosed(c, res.threadId, res.orderId);
    finishOld();
    expect(d.daemon.routerStatus()).toMatchObject({ router: "llm", model: "fast/b" });
  }, 20_000);

  it("keeps the saved model when a non-model setting is changed during startup", async () => {
    let finish!: () => void;
    const load = new Promise<void>((resolve) => { finish = resolve; });
    const d = await startDaemon("start-router-setting", {
      mode: "root", config: { router: { model: "slow/a", fallback: "root" } },
      routerFactory: async () => { await load; return new LlmRouter(async () => ""); },
    });
    cleanup.push(d.stop, finish);
    const change = d.daemon.setRouterSetting({ key: "learn", value: false });
    finish();
    expect(await change).toMatchObject({ ok: true, router: "llm", model: "slow/a" });
    expect(d.daemon.runtimeConfig()).toMatchObject({ router: { learn: false, model: "slow/a", fallback: "root" } });
  });

  it("keeps the configured rules fallback if the startup model cannot load", async () => {
    const d = await startDaemon("startup-fallback", {
      config: { router: { model: "bad/model", fallback: "root", learn: false } },
      routerFactory: async () => { throw new Error("fixture provider unavailable"); },
    });
    cleanup.push(d.stop);
    expect(await d.daemon.applySavedRouter()).toMatchObject({ ok: false, router: "rules" });
    expect(d.daemon.runtimeConfig()).toMatchObject({ router: { fallback: "root", learn: false } });
  });

  it("doctor reports a loading router as a warning, not a failure", async () => {
    const d = await startDaemon("docrouter", {
      mode: "root",
      config: { router: { model: "slow/c" } },
      routerFactory: async (model) => {
        await new Promise((r) => setTimeout(r, 1500));
        return new LlmRouter(async () => JSON.stringify({ targets: [], mode: "broadcast", reason: model }), new RulesRouter());
      },
    });
    cleanup.push(d.stop);
    const check = d.daemon.doctor().checks.find((c) => c.name === "router");
    expect(check).toMatchObject({ level: "warn" });
    expect(check?.detail).toMatch(/loading/);
  }, 20_000);
});

