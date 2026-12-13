import { describe, expect, it } from "vitest";
import { RulesRouter } from "../packages/daemon/src/router.ts";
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

  it("routes a greeting with a positive match", async () => {
    const hello = { ...BARISTAS[0]!, name: "hello" };
    const d = await new RulesRouter().decide({ order: evalOrder("Hello!"), candidates: [hello] });
    expect(d.targets).toEqual([hello.agentId]);
    expect(d.noOwner).toBeUndefined();
  });

  it.each(["what is the meaning of life", "库连不上了", "发版流程卡住了", "Hi, diagnose foobars", "工具库无法加载"])("makes one best-effort delivery for %s", async (body) => {
    const d = await decide(body);
    expect(d.noOwner).toBeUndefined();
    expect(d.mode).toBe("unicast");
    expect(d.targets).toEqual(["id-mobile"]);
    expect(d.candidates).toEqual([]);
    expect(d.confidence).toBeLessThan(0.5);
  });

  it("tries the available member when terse descriptions give no ownership signal", async () => {
    const records = BARISTAS.slice(0, 2).map((record) => ({ ...record, description: "maintains this project", tags: [] }));
    const [first, second] = records;
    const waiting = { ...first!, status: "busy" as const, activeOrders: [{ threadId: "t", orderId: "o" }], concurrency: 1 };
    const available = { ...second!, status: "idle" as const, activeOrders: [] };
    const order = evalOrder("Do the usual check");
    const router = new RulesRouter();
    await expect(router.decide({ order, candidates: [waiting, available] })).resolves.toMatchObject({ targets: [available.agentId], candidates: [] });
    await expect(router.decide({ order, candidates: [waiting] })).resolves.toMatchObject({ targets: [waiting.agentId], candidates: [] });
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

  it("keeps a comparison with CJK conjunctions in one delivery", async () => {
    const d = await decide("对比退款失败以及部署超时");
    expect(d.mode).toBe("unicast");
    expect(d.variants).toBeUndefined();
  });

  it("uses legacy activity only when the current activity list is absent", async () => {
    const billing = BARISTAS.find((b) => b.name === "billing")!;
    const legacy = { ...billing, agentId: "legacy", activeThreadId: "t" };
    const available = { ...billing, agentId: "available", activeThreadId: "t", activeOrders: [] };
    const d = await new RulesRouter().decide({ order: evalOrder("invoice"), candidates: [legacy, available] });
    expect(d.targets).toEqual(["available"]);
    expect(d.whyNot).toEqual([{ agentId: "legacy", reason: "at its order limit" }]);
  });

  it("credits availability ahead of decline history and explains an equal match honestly", async () => {
    const billing = BARISTAS.find((b) => b.name === "billing")!;
    const waiting = { ...billing, agentId: "waiting", waitingFor: { kind: "select" as const, since: 1 } };
    const idle = { ...billing, agentId: "idle" };
    const tied = { ...idle, agentId: "tied" };
    const hints = new Map([[waiting.agentId, { identity: "billing@h", answered: 0, declined: 1, failed: 0, declinedTopics: { invoice: 1 } }]]);
    const d = await new RulesRouter().decide({ order: evalOrder("invoice"), candidates: [waiting, idle, tied], hints });
    expect(d.targets).toEqual(["idle"]);
    expect(d.demoted).toBeUndefined();
    expect(d.whyNot).toEqual([
      { agentId: "tied", reason: "equal rank; candidate order broke the tie" },
      { agentId: "waiting", reason: "waiting for input" },
    ]);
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