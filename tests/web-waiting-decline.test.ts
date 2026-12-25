import { describe, expect, it } from "vitest";
import type { AgentRecord, ThreadMeta } from "@cafe/protocol";
import { dictFor } from "../packages/web/src/i18n.ts";
import { cancelledWaitingText, outcome } from "../packages/web/src/outcome.ts";

it.each(["zh", "en"] as const)("%s: the Web keeps waiting visible without sending someone to close the exact OMP ask", (lang) => {
  const cancelled = { status: "cancelled", orderId: "o1", threadId: "t1" } as const;
  const prompt = { kind: "ask", threadId: "t1", orderId: "o1", since: 1, title: "Pick" } as const;
  const t = dictFor(lang);
  const action = lang === "zh" ? "需要有人" : "someone has to";
  const exact = cancelledWaitingText(t, cancelled, "o1", "dev", prompt);
  expect(exact).toMatch(/dev.*Pick/);
  expect(exact).not.toContain(action);
  expect(cancelledWaitingText(t, cancelled, "o1", "dev", { ...prompt, orderId: "other" })).toContain(action);
  expect(cancelledWaitingText(t, cancelled, "o1", "dev", { ...prompt, kind: "custom" })).toContain(action);
  expect(cancelledWaitingText(t, cancelled, "newer", "dev", prompt)).toBeUndefined();
});

// r55 (v4-25 live run): an Order queued behind a member's dialog read "tui is working … will not time
// out", and the decline it got after 120 s read "not mine". Both were untrue.
const meta = (overrides: Partial<ThreadMeta> = {}): ThreadMeta => ({
  threadId: "t1", orderId: "o1", kind: "order",
  from: { id: "cli:owner", address: "cli@solo", host: "solo" }, origin: "human",
  targets: ["tui"], status: "working", summary: "reply PONG", summaryTurn: 1, createdAt: 1,
  file: "/sessions/t1.jsonl", turns: 1, replies: [], declines: [], ...overrides,
});
const agent = (over: Partial<AgentRecord> = {}) => ({ agentId: "tui", name: "tui", address: "tui#1@solo", status: "busy", ...over }) as unknown as AgentRecord;

describe("r55 waiting and unavailable in the Web outcome", () => {
  for (const lang of ["zh", "en"] as const) {
    const t = dictFor(lang);
    it(`${lang}: a target waiting at a dialog is not shown as working`, () => {
      const waiting = agent({ waitingFor: { kind: "select", title: "Pick", since: 1 } } as Partial<AgentRecord>);
      const o = outcome(t, meta(), { tui: waiting }, undefined, 10);
      expect(o.text).toBe(t.waitingOutcome("tui"));
      expect(outcome(t, meta(), { tui: agent() }, undefined, 10).text).not.toBe(t.waitingOutcome("tui"));
    });
    it(`${lang}: a target that already answered is not what the task waits on (review r55)`, () => {
      const waiting = agent({ waitingFor: { kind: "select", since: 1 } } as Partial<AgentRecord>);
      const m = meta({ targets: ["tui", "dev"], replies: [{ agentId: "tui", text: "done", at: 3 }] });
      expect(outcome(t, m, { tui: waiting, dev: agent({ agentId: "dev", name: "dev" } as Partial<AgentRecord>) }, undefined, 10).text).not.toBe(t.waitingOutcome("tui"));
    });
    it(`${lang}: an earlier Order's prompt does not label the current turn as waiting`, () => {
      const earlier = agent({ waitingFor: { kind: "select", since: 1, threadId: "t1", orderId: "older" } });
      expect(outcome(t, meta(), { tui: earlier }, undefined, 10).text).not.toBe(t.waitingOutcome("tui"));
    });
    it(`${lang}: an unavailable decline is not "not mine"`, () => {
      const declined = meta({ status: "failed", declines: [{ agentId: "tui", reason: "tui is waiting for an answer in its terminal", at: 5, unavailable: true }] });
      expect(outcome(t, declined, { tui: agent({ status: "idle" } as Partial<AgentRecord>) }, undefined, 10).text).toBe(t.nobodyUnavailable("tui"));
      const notMine = meta({ status: "failed", declines: [{ agentId: "tui", reason: "not my area", at: 5 }] });
      expect(outcome(t, notMine, {}, undefined, 10).text).toBe(t.nobody(1));
    });
  }
});

it.each(["zh", "en"] as const)("%s: an Order its member put off reads as queued, not as being worked on (#552)", (lang) => {
  const t = dictFor(lang);
  expect(outcome(t, meta({ mode: "unicast", targetStates: [{ agentId: "tui", state: "acked" }] }), { tui: agent() }, undefined, 1_000)).toEqual({ tone: "info", text: t.queuedAt("tui") });
  expect(outcome(t, meta(), { tui: agent() }, undefined, 1_000).text).not.toContain(t.statusQueued);
});

it("names the candidate that has the request now, not the one that gave it up", () => {
  const t = dictFor("en");
  const gaveUp = { agentId: "other", state: "declined" as const, startedAt: 1 };
  const next = (startedAt?: number) => meta({ mode: "unicast", targets: ["other", "tui"], targetStates: [gaveUp, { agentId: "tui", state: "acked", ...(startedAt ? { startedAt } : {}) }] });
  expect(outcome(t, next(), { tui: agent() }, undefined, 1_000).text).toBe(t.queuedAt("tui"));
  expect(outcome(t, next(61_000), { tui: agent() }, undefined, 121_000).text).toBe(t.working("tui", t.dur(60_000)));
});
