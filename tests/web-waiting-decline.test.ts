import { describe, expect, it } from "vitest";
import type { AgentRecord, ThreadMeta } from "@cafe/protocol";
import { dictFor } from "../packages/web/src/i18n.ts";
import { outcome } from "../packages/web/src/outcome.ts";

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
    it(`${lang}: an unavailable decline is not "not mine"`, () => {
      const declined = meta({ status: "failed", declines: [{ agentId: "tui", reason: "tui is waiting for an answer in its terminal", at: 5, unavailable: true }] });
      expect(outcome(t, declined, { tui: agent({ status: "idle" } as Partial<AgentRecord>) }, undefined, 10).text).toBe(t.nobodyUnavailable("tui"));
      const notMine = meta({ status: "failed", declines: [{ agentId: "tui", reason: "not my area", at: 5 }] });
      expect(outcome(t, notMine, {}, undefined, 10).text).toBe(t.nobody(1));
    });
  }
});
