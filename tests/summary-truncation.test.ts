import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Daemon } from "../packages/daemon/src/daemon.ts";
import { CafeConfig } from "../packages/daemon/src/config.ts";
import type { ThreadMeta } from "@cafe/protocol";

// #212: a list card shows a reply that the daemon clipped for size, and looked like the full
// conclusion. The summary view now marks a clipped or omitted reply so the card can say so.
const meta = (over: Partial<ThreadMeta> = {}): ThreadMeta => ({
  threadId: "t", orderId: "o", kind: "order", from: { id: "x", address: "x@h", host: "h" },
  targets: [], status: "done", summary: "s", summaryTurn: 1, createdAt: 1, file: "/x",
  turns: 1, replies: [], declines: [], ...over,
});

const daemon = (): Daemon => {
  const home = mkdtempSync(join(tmpdir(), "cafe-summary-"));
  return new Daemon({ config: CafeConfig.parse({ host: "s", mode: "root", security: { mode: "plaintext" } }), home, log: () => {} });
};

describe("summary view marks clipped replies (#212)", () => {
  it("flags a reply that was cut for the list view", () => {
    const d = daemon();
    const long = { agentId: "a", address: "a@h", text: "x".repeat(400), at: 1 };
    const view = d.summaryMeta(meta({ replies: [long] }));
    expect(view.replies[0]!.text.length).toBeLessThan(200);
    expect(view.repliesTruncated).toBe(true);
  });

  it("flags replies omitted beyond the last three", () => {
    const d = daemon();
    const replies = Array.from({ length: 5 }, (_, i) => ({ agentId: "a", address: "a@h", text: `r${i}`, at: i }));
    const view = d.summaryMeta(meta({ replies }));
    expect(view.replies).toHaveLength(3);
    expect(view.repliesOmitted).toBe(2);
  });

  it("leaves a short, complete reply unmarked", () => {
    const d = daemon();
    const view = d.summaryMeta(meta({ replies: [{ agentId: "a", address: "a@h", text: "short", at: 1 }] }));
    expect(view.repliesTruncated).toBeUndefined();
    expect(view.repliesOmitted).toBeUndefined();
  });
});