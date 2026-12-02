import { describe, expect, it } from "vitest";
import type { ThreadMeta } from "@cafe/protocol";
import { dictFor } from "../packages/web/src/i18n.ts";
import { bucketOf, currentReport, outcome } from "../packages/web/src/outcome.ts";

// #292 (Web, prototype web-waiting-and-report-2026-12-02 approved): the card's conclusion is the
// front door's result report, never an interim reply; a stale or after-cancel report is not.
const meta = (overrides: Partial<ThreadMeta> = {}): ThreadMeta => ({
  threadId: "t1",
  orderId: "o1",
  kind: "order",
  from: { id: "cli:owner", address: "cli@solo", host: "solo" },
  origin: "human",
  targets: ["orch"],
  status: "done",
  taskStatus: "done",
  summary: "two developers in parallel",
  summaryTurn: 1,
  createdAt: 1,
  file: "/sessions/t1.jsonl",
  turns: 1,
  replies: [{ agentId: "orch", address: "orch#1@solo", text: "dev's fix order is running", at: 2 }],
  declines: [],
  ...overrides,
});
const report = { orderId: "o1", agentId: "orch", address: "orch#1@solo", text: "R74 done. Both developers…", at: 9, truncated: true, length: 1500 };

describe("#292 result report as the Feed conclusion", () => {
  it("uses the report of the current Order", () => {
    expect(currentReport(meta({ finalReport: report }))?.text).toBe(report.text);
  });

  it("ignores a report on an older turn and one that arrived after a cancel", () => {
    expect(currentReport(meta({ finalReport: { ...report, orderId: "older" } }))).toBeUndefined();
    expect(currentReport(meta({ finalReport: { ...report, afterCancel: true } }))).toBeUndefined();
  });

  it("a Thread concluded only by a report is answered, not unanswered", () => {
    const m = meta({ replies: [], finalReport: report });
    expect(bucketOf(m)).toBe("answered");
    const t = dictFor("en");
    const o = outcome(t, m, {}, undefined, 20);
    expect(o.tone).toBe("ok");
    expect(o.text).toContain("orch");
  });

  it("a Thread without a report keeps today's buckets", () => {
    expect(bucketOf(meta({ replies: [] }))).toBe("unanswered");
    expect(bucketOf(meta())).toBe("answered");
  });
});
