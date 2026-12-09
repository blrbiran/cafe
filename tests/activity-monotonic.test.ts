import { describe, expect, it } from "vitest";
import type { ThreadEnvelope } from "@cafe/protocol";
import { barista, customer, identity, startDaemon, untilClosed, useCleanup } from "./helpers.ts";

/**
 * Round 100 (#319, v16 review 4 I7): a Thread's activity times only move forward. An old event that
 * arrives late (a gap fill, a reconnect replay) used to set `lastActivityAt` to its own time, so a
 * Thread active a minute ago could look days stale and be pruned early.
 */
const cleanup = useCleanup();

type Internal = {
  recordEvent(env: ThreadEnvelope, opts?: unknown): void;
  store: { readEvents(file: string): ThreadEnvelope[] };
  thread(id: string): { meta: { lastActivityAt: number; contentActivityAt?: number } } | undefined;
};

describe("activity times never move backwards (#319)", () => {
  it("a late, older event leaves lastActivityAt and contentActivityAt at the newest time seen", async () => {
    const origin = await startDaemon("pc1");
    cleanup.push(origin.stop);
    const worker = await barista(origin.addr, identity("worker"));
    cleanup.push(() => worker.client.close());
    const c = await customer(origin.addr);
    cleanup.push(() => c.close());
    const res = await c.ask({ body: "activity order", to: "worker" });
    await untilClosed(c, res.threadId, res.orderId);
    const events = (origin.daemon as unknown as Internal).store.readEvents(origin.daemon.thread(res.threadId)!.meta.file);

    const root = await startDaemon("root", { mode: "root" });
    cleanup.push(root.stop);
    const r = root.daemon as unknown as Internal;
    for (const env of events) r.recordEvent(env, {});
    const before = r.thread(res.threadId)!.meta;
    const newest = Math.max(...events.map((e) => e.at));
    expect(before.lastActivityAt).toBe(newest);

    // The same Thread receives an older content event late (a new id, the creation's own time).
    const created = events.find((e) => e.event.type === "order.created")!;
    const late = events.find((e) => e.event.type === "order.replied")!;
    r.recordEvent({ ...late, eventId: `${late.eventId}-late`, at: created.at, originSeq: undefined } as ThreadEnvelope, {});
    const after = r.thread(res.threadId)!.meta;
    expect(after.lastActivityAt).toBe(newest);
    expect(after.contentActivityAt).toBe(before.contentActivityAt);
  }, 30_000);
});
