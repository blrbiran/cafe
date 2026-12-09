import { describe, expect, it, vi } from "vitest";
import type { ThreadEnvelope } from "@cafe/protocol";
import { barista, customer, identity, untilClosed, useCleanup } from "./helpers.ts";
import { restartableRoot } from "./harness/pair.ts";

/**
 * #319 v16 §3.4 (rev.2 I6), N22: redelivering an event this Host already holds has no side effect.
 * After a restart `seen` is empty, so without the key read an old event went through
 * `noteHostSeen`, `updateMeta` (its older time could move `lastActivityAt` back) and publication.
 */
const cleanup = useCleanup();

type Internal = {
  applyReceived(env: ThreadEnvelope, opts: object, peer?: string): { kind: string };
  publishRecordedEvent(...args: unknown[]): void;
  seen: Set<string>;
  store: { db: { prepare(sql: string): unknown } };
};

describe("redelivery of a held event (#319 v16 §3.4)", () => {
  it("N22: after a restart, a held event is consumed by one key read: no write, no metadata change, no publication", async () => {
    const root = await restartableRoot();
    cleanup.push(root.close);
    const worker = await barista(root.addr, identity("held-worker"));
    const c = await customer(root.addr);
    const ref = await c.ask({ body: "held redelivery", to: "held-worker" });
    await untilClosed(c, ref.threadId, ref.orderId);
    worker.client.close();
    c.close();
    await root.restart();
    const d = root.current().daemon;
    const meta = d.thread(ref.threadId)!.meta;
    const events = d.store.readEvents(meta.file);
    const old = events.find((e) => e.event.type === "order.replied")!;
    expect(old).toBeDefined();
    const before = { lastActivityAt: meta.lastActivityAt, status: meta.status };
    const internal = d as unknown as Internal;
    expect(internal.seen.has(old.eventId)).toBe(false);
    const publish = vi.spyOn(internal, "publishRecordedEvent");
    const db = internal.store.db;
    const prepare = db.prepare.bind(db);
    const statements: string[] = [];
    db.prepare = (sql: string) => { statements.push(sql); return prepare(sql); };
    let outcome: { kind: string };
    try {
      outcome = internal.applyReceived(structuredClone(old), {}, "child");
    } finally {
      db.prepare = prepare;
    }
    expect(outcome).toEqual({ kind: "consumed" });
    expect(statements).toEqual(["SELECT 1 FROM events WHERE event_id = ?"]);
    expect(publish).not.toHaveBeenCalled();
    const after = d.thread(ref.threadId)!.meta;
    expect({ lastActivityAt: after.lastActivityAt, status: after.status }).toEqual(before);
    expect(d.store.readEvents(meta.file)).toHaveLength(events.length);
    // Now remembered: the next copy is not even read.
    expect(internal.seen.has(old.eventId)).toBe(true);
  }, 60_000);
});
