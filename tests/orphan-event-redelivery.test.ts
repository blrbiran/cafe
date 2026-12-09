import { describe, expect, it } from "vitest";
import type { ThreadEnvelope } from "@cafe/protocol";
import { barista, customer, identity, startDaemon, untilClosed, useCleanup } from "./helpers.ts";

/**
 * #319: an event for a Thread this Host does not know yet (an "orphan": a reply that arrives before
 * its creation) is written nowhere. It must not be remembered as seen either, or its redelivery after
 * the creation arrives (the position pull that fills the hole, a reconnect replay) is dropped as a
 * duplicate and the event is lost for good. On a plaintext link nothing stages the orphan, so the
 * redelivery is the only way it lands.
 */
const cleanup = useCleanup();

type Internal = {
  recordEvent(env: ThreadEnvelope, opts?: unknown): void;
  store: { readEvents(file: string): ThreadEnvelope[] };
  thread(id: string): { meta: { file: string; status: string } } | undefined;
};

const eventIds = (daemon: Internal, threadId: string): string[] => {
  const t = daemon.thread(threadId);
  return t ? daemon.store.readEvents(t.meta.file).map((e) => e.eventId).sort() : [];
};

describe("an orphan event is not remembered as seen (#319)", () => {
  it("a reply that arrived before its Thread's creation lands when it is delivered again", async () => {
    // A real Order, answered on its own Host: its journal is what a peer would push or serve.
    const origin = await startDaemon("pc1");
    cleanup.push(origin.stop);
    const worker = await barista(origin.addr, identity("worker"));
    cleanup.push(() => worker.client.close());
    const c = await customer(origin.addr);
    cleanup.push(() => c.close());
    const res = await c.ask({ body: "orphan reply", to: "worker" });
    await untilClosed(c, res.threadId, res.orderId);
    const events = (origin.daemon as unknown as Internal).store.readEvents(origin.daemon.thread(res.threadId)!.meta.file);
    const reply = events.find((e) => e.event.type === "order.replied")!;
    expect(reply).toBeDefined();

    // A plaintext Root receives the reply first (its creation was not pushed yet), then the whole
    // Thread in order, as the pull that fills the hole delivers it.
    const root = await startDaemon("root", { mode: "root" });
    cleanup.push(root.stop);
    const r = root.daemon as unknown as Internal;
    r.recordEvent(reply, {});
    expect(r.thread(res.threadId)).toBeUndefined();
    for (const env of events) r.recordEvent(env, {});

    expect(eventIds(r, res.threadId)).toEqual(events.map((e) => e.eventId).sort());
    expect(r.thread(res.threadId)!.meta.status).toBe("done");
  }, 30_000);
});
