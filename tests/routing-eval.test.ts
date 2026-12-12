import { describe, expect, it } from "vitest";
import type { RoutingDecision, RoutingHint } from "@cafe/protocol";
import { RulesRouter, splitClauses } from "../packages/daemon/src/router.ts";
import { hintsFromSummary, identityOf, orderKeywords } from "../packages/daemon/src/hints.ts";
import { EVAL_CASES, EXTRA_CASES, TEAM_CASES, agentRecords, evalOrder, routingOutcome, type EvalCase } from "./routing-fixtures.ts";

/**
 * Routing eval: a fixed set of Baristas and Orders with the expected receiver.
 * Compares the rules router without and with routing hints built from a replayed
 * decline history. Rules only: no model calls. The same fixtures feed
 * `npm run routing:eval` (scripts/router-eval.ts), which can call a real model.
 */

const BARISTAS = agentRecords("h");

/**
 * Mobile declined web-style react hooks questions recently; web answered them. One outcome-summary
 * row per outcome, each decline weighted by its own time.
 */
function history(now: number): Parameters<typeof hintsFromSummary>[0] {
  const mobile = identityOf(BARISTAS[0]!);
  const web = identityOf(BARISTAS[1]!);
  const asked = ["react hooks state bug in the dashboard", "react hooks memo question", "useEffect react hooks cleanup"];
  return asked.flatMap((q, i) => [
    { identity: mobile, answered: 0, declined: 1, failed: 0, declinedTopics: orderKeywords(q), declinedAt: now - (i + 1) * 3600_000 },
    { identity: web, answered: 1, declined: 0, failed: 0 },
  ]);
}

async function run(cases: EvalCase[], hints?: Map<string, RoutingHint>) {
  const router = new RulesRouter();
  return Promise.all(cases.map(async (fixture) => {
    const decision = await router.decide({ order: evalOrder(fixture.q), candidates: BARISTAS, hints });
    return { fixture, ...routingOutcome(fixture, decision) };
  }));
}

describe("routing eval (rules)", () => {
  it("checks every offline fixture against the exact recipients and delivered texts", async () => {
    const rows = await run([...EVAL_CASES, ...EXTRA_CASES, ...TEAM_CASES.filter((c) => !c.blocked)]);
    for (const row of rows) expect(row.actual, row.fixture.q).toEqual(row.expected);
  });

  it("keeps clear routes and respects decline hints in the fallback ranking", async () => {
    const now = Date.now();
    const byIdentity = hintsFromSummary(history(now), now);
    const hints = new Map(BARISTAS.filter((b) => byIdentity[identityOf(b)]).map((b) => [b.agentId, byIdentity[identityOf(b)]!]));

    const before = await run(EVAL_CASES);
    const after = await run(EVAL_CASES, hints);
    for (const [i, row] of after.entries()) {
      const { q, clear } = row.fixture;
      if (clear) expect(row.actual, q).toEqual(before[i]!.actual);
      // Mobile's decline of a question containing "the" moves it behind docs for this zero-match order.
      const expected = q === "what is the meaning of life"
        ? { mode: "multicast", deliveries: ["id-billing", "id-db", "id-docs"].map((id) => [id, q]) }
        : row.expected;
      expect(row.actual, q).toEqual(expected);
    }
  });
});
describe("per-target sub-questions in the eval (v4-7 #39)", () => {
  it("splits exactly the explicit two-clause structures, verbatim", () => {
    expect(splitClauses("the refund page is broken, and the invoice total is wrong")).toEqual(["the refund page is broken", "the invoice total is wrong"]);
    expect(splitClauses("页面崩了；发票也不对")).toEqual(["页面崩了", "发票也不对"]);
    expect(splitClauses("页面崩了以及发票也不对")).toEqual(["页面崩了", "发票也不对"]);
    // A bare "and", or a conjunction inside one clause, is not a split.
    expect(splitClauses("the refund page is broken and the invoice total is wrong")).toBeUndefined();
    expect(splitClauses("the refund page is broken")).toBeUndefined();
  });

  const split = EXTRA_CASES.find((c) => c.variantText?.web)!;
  const decision: RoutingDecision = {
    mode: "multicast", router: "rules", reason: "test", candidates: [], targets: ["id-web", "id-billing"],
    variants: { "id-web": split.variantText!.web!, "id-billing": split.variantText!.billing! },
  };

  it("rejects extra recipients and partial or swapped partitions", () => {
    expect(routingOutcome(split, decision).pass).toBe(true);
    expect(routingOutcome(split, { ...decision, targets: [...decision.targets, "id-mobile"] }).pass).toBe(false);
    expect(routingOutcome(split, { ...decision, variants: { "id-web": decision.variants!["id-web"]! } }).pass).toBe(false);
    expect(routingOutcome(split, { ...decision, variants: {
      "id-web": decision.variants!["id-billing"]!, "id-billing": decision.variants!["id-web"]!,
    } }).pass).toBe(false);
  });

  it("rejects private parts on shared-body cases and unexpected abstentions", () => {
    const shared = { ...split, variantText: undefined };
    expect(routingOutcome(shared, decision).pass).toBe(false);
    expect(routingOutcome(shared, { ...decision, variants: undefined }).pass).toBe(true);
    expect(routingOutcome(shared, { ...decision, noOwner: true, targets: [] }).pass).toBe(false);
  });
});

describe("team cases (#71/#72) are recorded without changing routing", () => {
  it("keeps the team cases the rules router can answer, with no decision blockers left", () => {
    // Escalation/collect-all are daemon behavior covered by tests/escalate.test.ts and
    // tests/collect-all.test.ts; the eval only keeps the routing shapes.
    expect(TEAM_CASES.filter((c) => c.blocked)).toHaveLength(0);
    expect(TEAM_CASES.length).toBeGreaterThanOrEqual(2);
    for (const c of TEAM_CASES) expect(c.mode).toBe("multicast");
  });
});
