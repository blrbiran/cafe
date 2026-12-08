import { afterEach, describe, expect, it, vi } from "vitest";
import type { ThreadEnvelope, ThreadMeta } from "@cafe/protocol";
import { Peer } from "@cafe/protocol/peer";
import { startDaemon } from "./helpers.ts";

/**
 * Round 92 (#319 v9): one published event used to be `JSON.stringify`-ed once per receiver — every
 * Thread subscriber, every UI tab, every child Host and direct link. With 100 tabs and 100
 * subscribers that was 200 encodings (626 KiB) of the same envelope (`scripts/perf-read.ts`).
 * The deterministic gate: the envelope is encoded once, whatever the number of receivers, and every
 * receiver still gets a byte-identical frame.
 */
const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
  vi.restoreAllMocks();
});

describe("fan-out encodes a published event once (#319 v9)", () => {
  it("sends identical frames to K subscribers and K tabs with one envelope encoding", async () => {
    const d = await startDaemon("fanout", { mode: "root" });
    cleanup.push(d.stop);
    const daemon = d.daemon as unknown as {
      uis: Set<Peer>;
      subscribers: Map<string, Set<Peer>>;
      publishRecordedEvent(env: ThreadEnvelope, meta: ThreadMeta | undefined, opts: { skipTrack?: boolean }): void;
    };
    const threadId = "T-FANOUT";
    const meta = {
      threadId, orderId: "O-FANOUT", kind: "order", status: "working", summary: "q", summaryTurn: 1, turns: 1, createdAt: 1,
      from: { address: "cli@fanout", host: "fanout" }, targets: [], file: "/nonexistent", replies: [], declines: [],
    } as unknown as ThreadMeta;
    const subFrames: string[] = [];
    const uiFrames: string[] = [];
    const K = 25;
    for (let i = 0; i < K; i++) {
      const sub = new Peer({ send: (f: string) => void subFrames.push(f), close: () => {} });
      const ui = new Peer({ send: (f: string) => void uiFrames.push(f), close: () => {} });
      ui.meta.kind = "ui";
      daemon.uis.add(ui);
      let set = daemon.subscribers.get(threadId);
      if (!set) daemon.subscribers.set(threadId, (set = new Set()));
      set.add(sub);
      cleanup.push(() => { daemon.uis.delete(ui); set!.delete(sub); });
    }
    const env = { eventId: "E-FANOUT", threadId, orderId: "O-FANOUT", host: "fanout", at: 2, event: { type: "order.heartbeat", agentId: "a" } } as unknown as ThreadEnvelope;

    const stringify = vi.spyOn(JSON, "stringify");
    daemon.publishRecordedEvent(env, meta, { skipTrack: true });
    const envEncodings = stringify.mock.calls.filter(([value]) => value === env).length;
    stringify.mockRestore();

    expect(envEncodings).toBe(1);
    expect(subFrames).toHaveLength(K);
    expect(uiFrames).toHaveLength(K);
    // Byte-identical to what each Peer would have built on its own.
    expect(new Set(subFrames)).toEqual(new Set([JSON.stringify({ method: "thread/event", params: env })]));
    const ui = JSON.parse(uiFrames[0]!) as { method: string; params: { env: ThreadEnvelope; meta?: ThreadMeta } };
    expect(ui.params.env).toEqual(env);
    expect(ui.params.meta?.threadId).toBe(threadId);
    expect(new Set(uiFrames).size).toBe(1);
  });
});
