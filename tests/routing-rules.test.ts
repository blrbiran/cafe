import { describe, expect, it } from "vitest";
import { RulesRouter, TOP_K } from "../packages/daemon/src/router.ts";
import { tokenize } from "../packages/daemon/src/hints.ts";
import { agentRecords, evalOrder } from "./routing-fixtures.ts";

const BARISTAS = agentRecords("h");
const decide = (q: string, broadcast = false) => new RulesRouter().decide({ order: evalOrder(q), candidates: BARISTAS, broadcast });

describe("rules tokenizer (#39)", () => {
  it("stems English plurals so a singular tag matches a plural question", () => {
    expect(tokenize("ledgers")).toContain("ledger");
    expect(tokenize("invoices")).toContain("invoice");
    expect(tokenize("policies")).toContain("policy");
    expect(tokenize("boxes")).toContain("box");
  });

  it("does not over-stem words that end in s for another reason", () => {
    expect(tokenize("status")).toContain("status");
    expect(tokenize("class")).toContain("class");
    expect(tokenize("analysis")).toContain("analysis");
    expect(tokenize("aws")).toContain("aws");
  });
});

describe("rules routing decisions (#39)", () => {
  it("lets the action word beat a domain word", async () => {
    const d = await decide("Please update the README for the billing service");
    expect(d.mode).toBe("unicast");
    expect(BARISTAS.find((b) => b.agentId === d.targets[0])?.name).toBe("docs");
  });

  it("matches a plural in the question to a singular tag", async () => {
    const d = await decide("invoices are out of sync with payments");
    expect(d.mode).toBe("unicast");
    expect(BARISTAS.find((b) => b.agentId === d.targets[0])?.name).toBe("billing");
  });

  it("declares no owner when nobody shares anything, and never asks everyone (#333)", async () => {
    const d = await decide("what is the meaning of life");
    expect(d.noOwner).toBe(true);
    expect(d.failure).toBe("no_owner");
    expect(d.targets).toEqual([]);
  });

  it("still fans out to at most TOP_K when the overlap is weak but real (#39)", async () => {
    // `react hooks` shares tokens with several Baristas: a real question, not a no-owner answer.
    const d = await decide("which react hooks should we use for data fetching");
    expect(d.noOwner).toBeUndefined();
    expect(d.targets.length).toBeGreaterThanOrEqual(1);
    expect(d.targets.length).toBeLessThanOrEqual(TOP_K);
  });

  it("broadcasts only when the customer asks everyone", async () => {
    const d = await decide("hello", true);
    expect(d.mode).toBe("broadcast");
    expect(d.targets).toHaveLength(BARISTAS.length);
  });

  it("keeps the billing question with its owner when a comma introduces background", async () => {
    const d = await decide("the invoice total is wrong because of proration, it started after the CSS hydration change");
    expect(d.mode).toBe("unicast");
    expect(d.targets.map((id) => BARISTAS.find((b) => b.agentId === id)?.name)).toEqual(["billing"]);
  });

  it.each(["and", ", and"])("keeps a comparison together across %s", async (separator) => {
    const d = await decide(`Compare Billing ${separator} Search latency`);
    expect(d.mode).toBe("unicast");
    expect(d.targets).toHaveLength(1);
    expect(d.variants).toBeUndefined();
  });

  it("selects only the owners of independently matched clauses, even with a third strong match", async () => {
    const web = BARISTAS.find((barista) => barista.name === "web")!;
    const billing = BARISTAS.find((barista) => barista.name === "billing")!;
    const overlap = { ...web, agentId: "overlap", name: "overlap", address: "overlap@h", description: "hydration invoice", tags: ["hydration", "invoice"] };
    const parts = ["fix the CSS hydration error", "correct the invoice proration"];
    const d = await new RulesRouter().decide({ order: evalOrder(parts.join(", and ")), candidates: [overlap, billing, web] });
    expect(d.targets).toHaveLength(2);
    expect(d.variants).toEqual({ [web.agentId]: parts[0], [billing.agentId]: parts[1] });
  });

  it("multicasts a question with two separable owners", async () => {
    const d = await decide("the refund page shows a hydration error and the invoice total is wrong");
    expect(d.mode).toBe("multicast");
    const names = d.targets.map((id) => BARISTAS.find((b) => b.agentId === id)?.name);
    expect(names).toEqual(expect.arrayContaining(["web", "billing"]));
  });

  it("prefers an available member among equals and never overrides a better owner (#333)", async () => {
    const billing = BARISTAS.find((b) => b.name === "billing")!;
    const waiting = { ...billing, agentId: "waiting", address: "waiting@h", status: "busy" as const, waitingFor: { kind: "select" as const, since: 1 } };
    const idle = { ...billing, agentId: "idle", address: "idle@h", status: "idle" as const };
    const tie = await new RulesRouter().decide({ order: evalOrder("the invoice total is wrong"), candidates: [waiting, idle] });
    expect(tie.targets).toEqual(["idle"]);

    const saturated = { ...billing, agentId: "saturated", address: "saturated@h", activeOrders: [{ threadId: "t", orderId: "o" }], concurrency: 1 };
    const tie2 = await new RulesRouter().decide({ order: evalOrder("the invoice total is wrong"), candidates: [saturated, idle] });
    expect(tie2.targets).toEqual(["idle"]);

    // A clearly better owner still wins while it is waiting: availability is a tie-break only.
    const web = BARISTAS.find((b) => b.name === "web")!;
    const strong = { ...billing, tags: [...billing.tags], description: "invoices and refunds and VAT" };
    const weak = { ...web, agentId: "weak", address: "weak@h", tags: ["css"], description: "css only", waitingFor: undefined };
    const owned = await new RulesRouter().decide({ order: evalOrder("the invoice refund is wrong"), candidates: [{ ...strong, waitingFor: { kind: "select" as const, since: 1 } }, weak] });
    expect(owned.targets).toEqual([strong.agentId]);
  });
});