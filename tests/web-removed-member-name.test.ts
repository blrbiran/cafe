import { describe, expect, it } from "vitest";
import type { ThreadMeta } from "@cafe/protocol";
import { whoAddress, whoName } from "../packages/web/src/outcome.ts";

// r56: a member removed from the roster read as an id fragment ("70JAYV") on old task pages.
const meta = (overrides: Partial<ThreadMeta> = {}): ThreadMeta => ({
  threadId: "t1", orderId: "o1", kind: "order",
  from: { id: "cli:owner", address: "cli@solo", host: "solo" }, origin: "human",
  targets: ["01M8VPTF4YFQD5NQR0WZ70JAYV"], status: "working", summary: "q", summaryTurn: 1, createdAt: 1,
  file: "/sessions/t1.jsonl", turns: 1, replies: [], declines: [], ...overrides,
});

describe("r56 a removed member keeps its name", () => {
  const id = "01M8VPTF4YFQD5NQR0WZ70JAYV";
  it("uses the address recorded on the target state", () => {
    const m = meta({ targetStates: [{ agentId: id, state: "acked", address: "tui#1@solo" }] });
    expect(whoName(id, {}, m)).toBe("tui");
    expect(whoAddress(id, {}, m)).toBe("tui@solo");
  });
  it("still uses a reply's address, and falls back to the fragment only with nothing recorded", () => {
    expect(whoName(id, {}, meta({ replies: [{ agentId: id, address: "tui#1@solo", text: "B", at: 2 }] }))).toBe("tui");
    expect(whoName(id, {}, meta())).toBe("70JAYV");
  });
  it("r57: uses an address kept from an earlier turn", () => {
    const m = meta({ earlierAddresses: [{ agentId: id, address: "tui#1@solo" }] });
    expect(whoName(id, {}, m)).toBe("tui");
  });
});
