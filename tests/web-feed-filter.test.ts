import { describe, expect, it } from "vitest";
import type { ThreadMeta } from "@cafe/protocol";
import { bucketOf, inFilter } from "../packages/web/src/outcome.ts";
import { typoOf } from "../packages/web/src/channels.ts";
import type { ChannelInfo } from "../packages/web/src/api.ts";

const meta = (patch: Partial<ThreadMeta>): ThreadMeta => ({
  threadId: "T", orderId: "O", kind: "order", from: { id: "c", address: "cli@h", host: "h" }, targets: [], status: "done",
  summary: "q", summaryTurn: 1, createdAt: 1, file: "f", turns: 1, replies: [], declines: [], ...patch,
} as ThreadMeta);

describe("Feed filter segments (#119)", () => {
  it("needs attention = unanswered, needs report and expired, nothing else", () => {
    expect(inFilter(meta({ status: "failed" }), "attention")).toBe(true);
    expect(inFilter(meta({ status: "done", taskStatus: "awaiting_report" }), "attention")).toBe(true);
    expect(inFilter(meta({ status: "done", replies: [{ agentId: "a", text: "x", at: 2 }] }), "attention")).toBe(false);
    expect(inFilter(meta({ status: "working" }), "attention")).toBe(false);
    expect(inFilter(meta({ status: "working" }), "all")).toBe(true);
    // v4-22 rev.3: an Agent-asked task waiting for its report is the Agent's wait, not the person's.
    const agentAsked = meta({ status: "done", taskStatus: "awaiting_report", origin: "agent", replies: [{ agentId: "a", text: "delegated", at: 2 }] } as Partial<ThreadMeta>);
    expect(bucketOf(agentAsked)).toBe("answered");
    expect(inFilter(agentAsked, "attention")).toBe(false);
  });

  // v4-20: a copy waiting on an offline machine is not in progress here.
  it("puts a waiting copy in its own bucket, not active", () => {
    const copy = meta({ status: "working", mirror: { owner: "laptop-old", state: "waiting", since: 1 } });
    expect(bucketOf(copy)).toBe("waiting_host");
    expect(inFilter(copy, "active")).toBe(false);
    expect(bucketOf(meta({ status: "working" }))).toBe("active");
  });
});

describe("channel typo hint (#119)", () => {
  const ch = (name: string, threads: number, team = false): ChannelInfo => ({ name, threads, teams: team ? [{ team: name, host: "h" }] : [] });
  it("flags a small channel a couple of letters from a bigger one or a team's", () => {
    const all = [ch("default", 48), ch("teamlab", 12, true), ch("teamlba", 1), ch("release", 5)];
    expect(typoOf(all[2]!, all)).toBe("teamlab");
    expect(typoOf(all[3]!, all)).toBeUndefined();
    expect(typoOf(all[1]!, all)).toBeUndefined();
    expect(typoOf(all[0]!, all)).toBeUndefined();
  });
});
