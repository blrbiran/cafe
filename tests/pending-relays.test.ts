import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { RelayRefItem } from "@cafe/protocol";
import { PendingRelays, PENDING_RELAYS_MAX } from "../packages/daemon/src/store/pending-relays.ts";
import { openStore } from "./harness/store.ts";
import { useCleanup } from "./helpers.ts";

/**
 * #319 v18 §3.F (protocol 7): the waiting table for a relayed target whose creation/assignment rows
 * have not applied yet. Store-level round trip; the delivery replay itself is in `relay-ref.test.ts`.
 */
const cleanup = useCleanup();

function table(): PendingRelays {
  const home = mkdtempSync(join(tmpdir(), "cafe-pending-relay-"));
  const store = openStore(home);
  cleanup.push(() => { store.close(); rmSync(home, { recursive: true, force: true }); });
  return new PendingRelays((store as unknown as { db: ConstructorParameters<typeof PendingRelays>[0] }).db);
}

const item = (assignmentId: string, extra: Partial<RelayRefItem> = {}): RelayRefItem => ({
  threadId: "t", orderId: "o", agentId: "a", assignmentId, targetHostId: "h2",
  orderCreatedEventId: "c", assignmentEventId: "e", ownerHostId: "h1", ...extra,
});

describe("pending relay targets (#319 v18 §3.F)", () => {
  it("stages, returns in order, and removes", () => {
    const p = table();
    expect(p.isEmpty()).toBe(true);
    expect(p.stage(item("s1"), undefined, 1000)).toBe(true);
    expect(p.stage(item("s2", { body: "target text", history: [{ from: "cli@h1", role: "customer", text: "q" }] }), undefined, 1001)).toBe(true);
    expect(p.isEmpty()).toBe(false);
    expect(p.backlog().count).toBe(2);
    const taken = p.takeFor("t", "o");
    expect(taken.map((x) => x.assignmentId)).toEqual(["s1", "s2"]);
    expect(taken[1]).toMatchObject({ body: "target text", stagedAt: 1001 });
    expect(taken[1]!.history).toEqual([{ from: "cli@h1", role: "customer", text: "q" }]);
    p.remove("s1");
    p.remove("s2");
    expect(p.isEmpty()).toBe(true);
    expect(p.takeFor("t", "o")).toEqual([]);
  });

  it("replaces a resent item instead of duplicating it", () => {
    const p = table();
    p.stage(item("s1"), undefined, 1000);
    p.stage(item("s1", { body: "newer" }), undefined, 2000);
    expect(p.backlog().count).toBe(1);
    expect(p.takeFor("t", "o")[0]).toMatchObject({ body: "newer", stagedAt: 2000 });
  });

  it("fails closed at the cap", () => {
    const p = table();
    for (let i = 0; i < PENDING_RELAYS_MAX; i++) p.stage(item(`s${i}`));
    expect(p.backlog().count).toBe(PENDING_RELAYS_MAX);
    expect(p.stage(item("overflow"))).toBe(false);
    // A resend of an existing item is still accepted at the cap (it adds no row).
    expect(p.stage(item("s0", { body: "again" }))).toBe(true);
  });

  it("expires a proof that never arrives", () => {
    const p = table();
    const now = 10_000 + 7 * 24 * 3600_000 + 1;
    p.stage(item("old"), undefined, 1_000);
    p.stage(item("fresh"), undefined, now);
    expect(p.expire(now)).toBe(1);
    expect(p.takeFor("t", "o").map((x) => x.assignmentId)).toEqual(["fresh"]);
  });
});