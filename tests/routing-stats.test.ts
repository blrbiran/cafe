import { describe, expect, it } from "vitest";
import type { ThreadMeta } from "@cafe/protocol";
import { routingStats, formatRoutingStats } from "../packages/daemon/src/routing-stats.ts";
import { threadMeta } from "./fixtures/envelopes.ts";

const meta = (over: Partial<ThreadMeta>): ThreadMeta =>
  threadMeta({ threadId: "t", orderId: "o", from: { id: "you", address: "you@here", host: "here" }, createdAt: 1_000, file: "/tmp/t.jsonl", ...over });

describe("routingStats", () => {
  it("summarises modes, fan-out and the time to first reply / close", () => {
    const s = routingStats([
      meta({ threadId: "a", mode: "unicast", targets: ["x"], firstReplyAt: 2_000, closedAt: 3_000 }),
      meta({ threadId: "b", mode: "multicast", targets: ["x", "y"], firstReplyAt: 1_500, closedAt: 4_000 }),
      meta({ threadId: "c", mode: "broadcast", targets: ["x", "y", "z"], status: "working" }),
      meta({ threadId: "d" }), // older Thread with no mode
    ]);
    expect(s).toMatchObject({ threads: 4, unicast: 1, multicast: 1, broadcast: 1, unknownMode: 1, open: 1 });
    expect(s.avgFanout).toBe(2); // (1 + 2 + 3) / 3 selected routes
    expect(s.avgFirstReplyMs).toBe(750); // (1000 + 500) / 2
    expect(s.avgWorkMs).toBeUndefined(); // nothing says when these began
  });

  it("does not count empty routes or previous-turn targets as broadcasts", () => {
    const s = routingStats([
      meta({ mode: "broadcast", router: "followup", status: "failed", targetStates: [], targets: ["earlier"] }),
      meta({ mode: "broadcast", status: "failed", targets: [] }),
      meta({ mode: "broadcast", status: "failed", targets: ["x", "y", "earlier"], targetStates: [{ agentId: "x", state: "failed" }, { agentId: "y", state: "failed" }] }),
    ]);
    expect(s).toMatchObject({ broadcast: 1, noTargets: 2, avgFanout: 2, failedThreads: 3 });
    expect(formatRoutingStats(s)).toContain("2 without recipients");
  });

  it.each(["routing", "failed"] as const)("ignores inherited mode without a decision for a %s follow-up", (status) => {
    const s = routingStats([meta({ mode: "broadcast", status, targets: ["earlier"], targetStates: [] })]);
    expect(s).toMatchObject({ broadcast: 0, noTargets: 0, unknownMode: 1, avgFanout: 0 });
  });

  it("counts terminal Thread failures separately from undelivered Orders (#234)", () => {
    const s = routingStats([
      meta({ threadId: "a", status: "failed", closedAt: 2_000 }),
      meta({ threadId: "b", status: "cancelled", closedAt: 2_000 }),
      meta({ threadId: "c", status: "done", closedAt: 2_000 }),
      meta({ threadId: "d", status: "working" }),
    ]);
    expect(s).toMatchObject({ failedThreads: 1, doneThreads: 2, open: 1 });
    expect(formatRoutingStats(s)).toContain("1 failed, 2 done");
    expect(formatRoutingStats(s)).toContain("1 open");
  });

  it("measures the latest turn, and the wait apart from the work", () => {
    const began = (startedAt: number) => [{ agentId: "x", state: "replied" as const, startedAt }];
    const s = routingStats([
      // Asked a day after the first turn, waited 60 s, worked 5 s.
      meta({ mode: "unicast", targets: ["x"], status: "done", turns: 2, turnStartedAt: 90_000_000, firstReplyAt: 90_065_000, closedAt: 90_065_000, targetStates: began(90_060_000) }),
      // An older row still holds the first reply of an earlier turn.
      meta({ mode: "unicast", targets: ["x"], status: "done", turns: 2, turnStartedAt: 90_000_000, firstReplyAt: 2_000, closedAt: 90_020_000, targetStates: began(90_000_000) }),
    ]);
    expect(s).toMatchObject({ avgWaitMs: 30_000, avgFirstReplyMs: 65_000, avgWorkMs: 12_500 });
    expect(formatRoutingStats(s)).toContain("waiting 30.0s · first reply 65.0s · work 12.5s");
  });

  it("returns zeroed averages for an empty list", () => {
    const s = routingStats([]);
    expect(s).toMatchObject({ threads: 0, avgFanout: 0, open: 0 });
    expect(s.avgFirstReplyMs).toBeUndefined();
    expect(s.avgWorkMs).toBeUndefined();
  });

  it("counts decisions the model asked for more than it got (#331)", () => {
    const s = routingStats([
      meta({ threadId: "a", mode: "multicast", targets: ["x", "y"], routingDowngraded: true }),
      meta({ threadId: "b", mode: "unicast", targets: ["x"] }),
    ]);
    expect(s.downgraded).toBe(1);
    expect(formatRoutingStats(s)).toContain("1 downgraded");
  });

  it("formats one line for cafe stats", () => {
    const line = formatRoutingStats(
      routingStats([meta({ threadId: "a", mode: "unicast", targets: ["x"], firstReplyAt: 2_000, closedAt: 3_500 }), meta({ threadId: "b", mode: "multicast", targets: ["x", "y"] })]),
    );
    expect(line).toContain("routing (recent 2 threads)");
    expect(line).toContain("unicast 1");
    expect(line).toContain("avg fanout 1.5");
    expect(line).toContain("first reply 1.0s");
  });
});