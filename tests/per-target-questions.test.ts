import { describe, expect, it } from "vitest";
import { Order, type RoutingDecision } from "@cafe/protocol";
import { LlmRouter, RulesRouter } from "../packages/daemon/src/router.ts";
import type { Router } from "@cafe/daemon";
import { agentRecords, evalOrder } from "./routing-fixtures.ts";
import { barista, customer, FAST, identity, startDaemon, untilClosed, useCleanup } from "./helpers.ts";

/**
 * #39 remainder — per-target sub-questions (docs/specs/v4-7-per-target-questions.md).
 * An Order may carry `variants` keyed by agentId; delivery sends each target only its own text,
 * and the shared `body` stays what history, the Web UI and follow-ups see.
 */

const BARISTAS = agentRecords("h");
const nameOf = (agentId: string) => BARISTAS.find((b) => b.agentId === agentId)?.name ?? agentId;

const cleanup = useCleanup();

describe("Order.variants wire type", () => {
  it("accepts an Order without variants and with a partial map", () => {
    const base = evalOrder("shared question");
    expect(Order.parse(base).variants).toBeUndefined();
    expect(Order.parse({ ...base, variants: { "id-web": "the web half" } }).variants).toEqual({ "id-web": "the web half" });
  });
});

describe("rules router splits only an explicit two-clause question", () => {
  const decide = (q: string) => new RulesRouter().decide({ order: evalOrder(q), candidates: BARISTAS });

  it("gives each separable clause to its own best match, verbatim", async () => {
    const q = "the refund page shows a hydration error, and the invoice total is wrong";
    const d = await decide(q);
    expect(d.mode).toBe("multicast");
    expect(d.variants).toBeDefined();
    const byName = new Map(Object.entries(d.variants!).map(([id, text]) => [nameOf(id), text]));
    expect(byName.get("web")).toMatch(/hydration error/);
    expect(byName.get("billing")).toMatch(/invoice total/);
    // Verbatim clauses: no rewriting of the customer's words.
    for (const text of byName.values()) {
      expect(q).toContain(text.trim());
    }
  });

  it("does not split a single-clause question", async () => {
    const d = await decide("the invoice total is wrong after a refund");
    expect(d.variants).toBeUndefined();
  });

  it("does not split when both clauses point at the same Barista", async () => {
    const d = await decide("the invoice total is wrong, and the refund is missing");
    expect(d.variants).toBeUndefined();
  });
});

describe("delivery uses the per-target text", () => {
  it.each([true, false])("uses the model's exact split only when complete: %s (#331)", async (complete) => {
    const left = "the refund page shows a hydration error";
    const right = "the invoice total is wrong";
    const shared = `${left}, and ${right}`;
    // Use the registered ids to drive the real model-output adapter and the real dispatch path.
    const agentIdOf = new Map<string, string>();
    const router = new LlmRouter(async () => {
      const web = agentIdOf.get("web")!;
      const billing = agentIdOf.get("billing")!;
      return JSON.stringify({
        targets: [web, billing], mode: "multicast", reason: "test split",
        variants: { [web]: left, ...(complete ? { [billing]: right } : {}) },
      });
    });
    const d = await startDaemon("pv", { mode: "root", router, timing: { ...FAST, graceMs: 80 } });
    cleanup.push(d.stop);
    const seen = new Map<string, string>();
    const web = await barista(d.addr, identity("web", { description: "web frontend" }), async (h) => {
      await h.ack();
      seen.set("web", h.order.body);
      await h.reply("web says fixed");
    });
    const billing = await barista(d.addr, identity("billing", { description: "billing invoices" }), async (h) => {
      await h.ack();
      seen.set("billing", h.order.body);
      await h.reply("billing says fixed");
    });
    agentIdOf.set("web", web.rec.agentId);
    agentIdOf.set("billing", billing.rec.agentId);
    cleanup.push(() => web.client.close(), () => billing.client.close());
    const c = await customer(d.addr);
    cleanup.push(() => c.close());

    const res = await c.ask({ body: shared });
    await untilClosed(c, res.threadId, res.orderId);

    expect(seen.get("web")).toBe(complete ? left : shared);
    expect(seen.get("billing")).toBe(complete ? right : shared);

    // The recorded Thread keeps the shared body; variants are delivery-only.
    const thread = await fetch(`http://${d.addr}/api/threads/${res.threadId}`).then((r) => r.json());
    const created = thread.events.find((e: { event: { type: string } }) => e.event.type === "order.created");
    expect(created.event.order.body).toBe(shared);
    expect(created.event.order.variants).toBeUndefined();
    expect(res.decision.variants).toBeUndefined();
    const routed = thread.events.find((e: { event: { type: string } }) => e.event.type === "order.routed");
    expect(routed.event.decision.variants).toBeUndefined();
    expect(res.decision.downgradeReason).toBe(complete ? undefined : "variants");
    expect(routed.event.decision.downgradeReason).toBe(complete ? undefined : "variants");
    expect(JSON.stringify(thread.events)).not.toContain('"variants":');
  }, 20_000);

  it.each(["abstain", "contradictory"] as const)("settles a %s negative decision without assigning or delivering (#331)", async (kind) => {
    let target = "";
    const router: Router = kind === "abstain"
      ? new LlmRouter(async () => '{"mode":"abstain","targets":[]}')
      : { name: "llm", decide: async () => ({ router: "llm", mode: "unicast", reason: "contradictory test result", targets: [target], candidates: [], noOwner: true }) };
    const d = await startDaemon("abstain", { mode: "root", router });
    cleanup.push(d.stop);
    const seen: string[] = [];
    for (const name of ["web", "billing"]) {
      const b = await barista(d.addr, identity(name), async (h) => { seen.push(h.order.orderId); await h.ack(); await h.reply("unexpected"); });
      target = b.rec.agentId;
      cleanup.push(() => b.client.close());
    }
    const c = await customer(d.addr);
    cleanup.push(() => c.close());
    const res = await c.ask({ body: "who can tell me the weather?" });
    const events = (await untilClosed(c, res.threadId, res.orderId)).map(({ event }) => event);
    expect(res.decision).toMatchObject({ noOwner: true, targets: [] });
    expect(res.decision.failure).toBeUndefined();
    const routed = events.find((e) => e.type === "order.routed");
    expect(routed).toMatchObject({ decision: { noOwner: true, targets: [] } });
    expect(routed?.decision.failure).toBeUndefined();
    expect(events).toContainEqual(expect.objectContaining({ type: "order.failed", reason: "no Barista appears responsible for this Order" }));
    expect(events).toContainEqual(expect.objectContaining({ type: "order.closed", status: "failed" }));
    expect(events.some((e) => e.type === "order.delivered" || ("assignments" in e && !!e.assignments?.length))).toBe(false);
    expect(seen).toEqual([]);
  });

  it("falls back to the shared body for a target missing from the map", async () => {
    const shared = "shared question for everyone";
    let delivered: string | undefined;
    let dbId = "";
    const router: Router = {
      name: "rules",
      decide: async (): Promise<RoutingDecision> => ({
        targets: [dbId],
        mode: "unicast",
        reason: "test",
        router: "rules",
        candidates: [],
        variants: { "someone-else": "not for you" },
      }),
    };
    const d = await startDaemon("pv2", { mode: "root", router });
    cleanup.push(d.stop);
    const b = await barista(d.addr, identity("db", { description: "database schema" }), async (h) => {
      await h.ack();
      delivered = h.order.body;
      await h.reply("ok");
    });
    dbId = b.rec.agentId;
    cleanup.push(() => b.client.close());
    const c = await customer(d.addr);
    cleanup.push(() => c.close());
    const res = await c.ask({ body: shared });
    await untilClosed(c, res.threadId, res.orderId);
    expect(delivered).toBe(shared);
  }, 20_000);
});