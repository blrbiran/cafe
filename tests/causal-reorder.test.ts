import { describe, expect, it, vi } from "vitest";
import type { ThreadEnvelope } from "@cafe/protocol";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { barista, customer, FAST, identity, startDaemon, untilClosed, waitFor, useCleanup, tempDir } from "./helpers.ts";
import { startEnrolledChild } from "./tls-helpers.ts";

/**
 * User decision 2026-12-08, revised in Round 93 (ADR-0009): `pending_events` is the causal buffer and
 * stays. The staging table exists because events of one Thread can cross Hosts out of causal order
 * (an assignment or a reply before the creation it depends on). This pins the end state it, or any
 * future replacement, must keep: every Host converges on the same finished Thread, with the same events,
 * and nothing left staged.
 */
const cleanup = useCleanup();

type Recorder = { recordEvent: (env: ThreadEnvelope, opts?: unknown) => unknown };

/** Hold the first `order.created` from `host` until a later event of the same Thread has been recorded. */
/** Park the first `type` event from `host` until another event of the same Thread was recorded. */
function holdFirst(daemon: unknown, type: string, host: string): { held: () => number } {
  const d = daemon as Recorder;
  const original = d.recordEvent.bind(d);
  const parked = new Map<string, { env: ThreadEnvelope; opts: unknown }>();
  let count = 0;
  d.recordEvent = (env: ThreadEnvelope, opts?: unknown) => {
    if (env.event.type === type && env.host === host && !parked.has(env.threadId) && count === 0) {
      parked.set(env.threadId, { env, opts });
      count++;
      return { kind: "skipped" };
    }
    // #319 v16 stage 2: a stored event may arrive twice (the protocol-4 push and the log); the hold
    // covers every copy, or the second one would apply the event the test means to hold back.
    if ([...parked.values()].some((p) => p.env.eventId === env.eventId)) return { kind: "consumed" };
    const result = original(env, opts);
    const waiting = parked.get(env.threadId);
    if (waiting && waiting.env.eventId !== env.eventId) {
      parked.delete(env.threadId);
      setImmediate(() => original(waiting.env, waiting.opts));
    }
    return result;
  };
  return { held: () => count };
}

const eventIds = (daemon: { store: { readEvents(file: string): ThreadEnvelope[] }; thread(id: string): { meta: { file: string } } | undefined }, threadId: string) =>
  daemon.store.readEvents(daemon.thread(threadId)!.meta.file).map((e) => e.eventId).sort();

describe("three-Host causal reorder (pending_events causal buffer, ADR-0009)", () => {
  it("converges when the Root sees an Order's later events before the delivery they depend on", async () => {
    // Staging applies to events on authenticated Host links, so this is a TLS network.
    const temp = tempDir(cleanup, "cafe-causal-");
    const root = await startDaemon("cr-root", { mode: "root", home: mkdtempSync(join(temp, "root-")), config: { security: { mode: "tls", tls: { port: 0 } } } });
    cleanup.push(root.stop);
    const timing = { ...FAST, unicastDeadlineMs: 15_000, linkConnectTimeoutMs: 2000 };
    const owner = await startEnrolledChild(root, "cr-owner", { home: mkdtempSync(join(temp, "owner-")), timing });
    cleanup.push(owner.stop);
    const target = await startEnrolledChild(root, "cr-target", { home: mkdtempSync(join(temp, "target-")), timing });
    cleanup.push(target.stop);
    await waitFor(() => owner.daemon.rootOnline && target.daemon.rootOnline, 10_000);
    const b = await barista(target.addr, identity("worker"));
    cleanup.push(() => b.client.close());
    await waitFor(() => owner.daemon.registry.all().some((r) => r.name === "worker"));

    // v14 L9: a creation carries its assignments and the relay carries the creation, so nothing can
    // overtake it. The target's delivery is what its ACK and reply depend on: hold that instead.
    const hold = holdFirst(root.daemon, "order.delivered", "cr-target");
    const staged = vi.spyOn(root.daemon.store, "stagePendingEvent");
    const c = await customer(owner.addr);
    cleanup.push(() => c.close());
    const o = await c.ask({ to: "worker@cr-target", body: "reordered question" });
    await untilClosed(c, o.threadId, o.orderId, 20_000);

    expect(hold.held()).toBe(1);
    expect(staged).toHaveBeenCalled();
    for (const d of [root, owner, target]) {
      await waitFor(() => d.daemon.thread(o.threadId)?.meta.status === "done", 10_000);
      await waitFor(() => d.daemon.store.pending.list(o.threadId).length === 0, 10_000);
    }
    const ownerEvents = eventIds(owner.daemon as never, o.threadId);
    await waitFor(() => JSON.stringify(eventIds(root.daemon as never, o.threadId)) === JSON.stringify(ownerEvents), 10_000);
    expect(eventIds(root.daemon as never, o.threadId)).toEqual(ownerEvents);
    expect(owner.daemon.thread(o.threadId)!.meta.replies.at(-1)?.text).toBe("worker says: reordered question");
  }, 40_000);
});
