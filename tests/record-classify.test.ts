import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import type { ThreadEnvelope } from "@cafe/protocol";
import { Peer, RpcError } from "@cafe/protocol/peer";
import { classifyRecordFailure, OrderVerdictPending, Stopped, VALIDATION_CODES } from "../packages/daemon/src/record-outcome.ts";
import { InvariantError, PendingFull, StorageConflict } from "../packages/daemon/src/store.ts";
import { barista, customer, identity, startDaemon, tempDir, untilClosed, useCleanup } from "./helpers.ts";
import { openStore, originsOf } from "./harness/store.ts";

/**
 * #319 v16 §3.4 (rev.2 I3, rev.3 M2/M8), N27 and N34: every way applying a received event can fail
 * falls in one class of the table — a deterministic refusal is an outcome counted per code, a
 * storage, stop or wiring failure is retried and never skipped as poison — and what follows a commit
 * only logs.
 */
const cleanup = useCleanup();

type Internal = {
  applyReceived(env: ThreadEnvelope, opts: { from?: Peer }, peer?: string): { kind: string; code?: string };
  publishRecordedEvent(...args: unknown[]): void;
  seen: Set<string>;
};

/** The bodies of the functions `writeRecordedEvent` reaches before its unit (the validation path). */
function reachableBodies(): string {
  const source = readFileSync(new URL("../packages/daemon/src/daemon.ts", import.meta.url), "utf8");
  const names = ["writeRecordedEvent", "missingAssignmentEvidence", "missingOwnerEvidence", "missingClarificationEvidence", "consumeRecordedEvent"];
  return names.map((name) => {
    const start = source.indexOf(`  private ${name}(`);
    expect(start, name).toBeGreaterThan(0);
    return source.slice(start, source.indexOf("\n  }\n", start));
  }).join("\n");
}

describe("classifying a received event (#319 v16 §3.4)", () => {
  it("N27: every RpcError code writeRecordedEvent can throw is a classified validation failure", () => {
    const codes = new Set([...reachableBodies().matchAll(/new RpcError\("([a-z_]+)"/g)].map((m) => m[1]!));
    expect(codes.size).toBeGreaterThan(0);
    for (const code of codes) expect(VALIDATION_CODES.has(code), `unclassified RpcError code on the record path: ${code}`).toBe(true);
    // The only bare throws on the path are typed.
    expect(reachableBodies()).not.toMatch(/throw new Error\(/);
  });

  it("N27: the table — rejections, retries that are never poison, and the rest", () => {
    const busy = Object.assign(new Error("database is locked"), { code: "ERR_SQLITE_ERROR", errcode: 5 });
    const io = Object.assign(new Error("disk I/O error"), { code: "ERR_SQLITE_ERROR", errcode: 10 | (3 << 8) });
    const rows: Array<[unknown, boolean, ReturnType<typeof classifyRecordFailure>]> = [
      [new RpcError("bad_identity", "x"), true, { kind: "rejected", code: "bad_identity" }],
      [new RpcError("bad_assignment", "x"), false, { kind: "rejected", code: "bad_assignment" }],
      [new RpcError("bad_request", "x"), true, { kind: "rejected", code: "bad_request" }],
      [new StorageConflict("assignment_conflict", "x"), true, { kind: "rejected", code: "assignment_conflict" }],
      [new StorageConflict("event_conflict", "x"), true, { kind: "rejected", code: "event_conflict" }],
      [new StorageConflict("pending_invalid", "x"), true, { kind: "rejected", code: "pending_invalid" }],
      [new PendingFull("x"), true, { kind: "retry", reason: "pending_full", poison: false }],
      [new PendingFull("x"), false, { kind: "rejected", code: "pending_full" }],
      [new OrderVerdictPending(), true, { kind: "retry", reason: "order_verdict_pending", poison: false }],
      [new Stopped(), true, { kind: "retry", reason: "stopped", poison: false }],
      [new InvariantError("log_not_open", "x"), true, { kind: "retry", reason: "invariant:log_not_open", poison: false }],
      [new InvariantError("publication_in_transaction", "x"), false, { kind: "retry", reason: "invariant:publication_in_transaction", poison: false }],
      [busy, true, { kind: "retry", reason: "storage", poison: false }],
      [io, false, { kind: "retry", reason: "storage", poison: false }],
      [new RpcError("closed", "link closed"), true, { kind: "retry", reason: "rpc:closed", poison: false }],
      [new RpcError("something_new", "x"), true, { kind: "retry", reason: "rpc:something_new", poison: true }],
      [new TypeError("x is undefined"), true, { kind: "retry", reason: "error", poison: true }],
    ];
    for (const [error, towardRoot, expected] of rows) expect(classifyRecordFailure(error, towardRoot), String(error)).toEqual(expected);
  });

  it("N27: the Store's deterministic conflicts are typed", () => {
    const store = openStore(tempDir(cleanup, "cafe-classify-store-"));
    cleanup.push(() => store.close());
    const file = store.threadFile("t", 1);
    const assigned = (eventId: string, orderId: string) => ({
      eventId, threadId: "t", orderId, host: "h", at: 1,
      event: { type: "order.assigned", assignment: { assignmentId: "as-1", targetAgentId: "a", targetHostId: "h2", deadlineAt: 5, bodyHash: "b".repeat(64) } },
    } as unknown as ThreadEnvelope);
    store.appendEvent(file, assigned("e1", "o1"));
    expect(() => store.appendEvent(file, assigned("e2", "o2"))).toThrow(StorageConflict);
    expect(() => store.appendEvent(file, { ...assigned("e1", "o1"), at: 2 })).toThrow(expect.objectContaining({ code: "event_conflict" }));
    const env = { eventId: "p1", threadId: "t", orderId: "o", host: "h", at: 1, event: { type: "order.acked", agentId: "a" } } as unknown as ThreadEnvelope;
    expect(() => store.stagePendingEvent(env, { kind: "order", id: "o" })).toThrow(expect.objectContaining({ code: "pending_invalid" }));
    store.stagePendingEvent({ ...env, eventHostId: "hid" }, { kind: "order", id: "o" });
    expect(() => store.stagePendingEvent({ ...env, eventHostId: "hid", at: 9 }, { kind: "order", id: "o" })).toThrow(expect.objectContaining({ code: "event_conflict" }));
  });

  it("N27: a TLS child's subthread.closed is refused at once (not retried); a plaintext orphan is refused and never seen", async () => {
    const root = await startDaemon("root", { mode: "root" });
    cleanup.push(root.stop);
    const worker = await barista(root.addr, identity("classify-worker"));
    cleanup.push(() => worker.client.close());
    const c = await customer(root.addr);
    cleanup.push(() => c.close());
    const ref = await c.ask({ body: "classify", to: "classify-worker" });
    await untilClosed(c, ref.threadId, ref.orderId);
    const d = root.daemon as unknown as Internal;
    const child = new Peer({ send() {}, close() {} });
    child.meta.host = "tls-child";
    child.bindHostIdentity({ hostId: "hid-tls-child", keyFingerprint: "fixture" });
    const closedEvent = {
      eventId: "sub-closed", threadId: ref.threadId, orderId: ref.orderId, host: "tls-child", eventHostId: "hid-tls-child", at: Date.now(),
      event: { type: "subthread.closed", childThreadId: "x", childOrderId: "y", status: "done", summary: "done" },
    } as unknown as ThreadEnvelope;
    expect(d.applyReceived(closedEvent, { from: child }, "tls-child")).toEqual({ kind: "rejected", code: "bad_identity" });
    expect(root.daemon.replicationHealth().skipped).toMatchObject({ bad_identity: 1 });
    expect(d.seen.has("sub-closed")).toBe(false);
    // A plaintext orphan (no Thread here) is refused, never remembered, so it can land later (N9).
    const orphan = { eventId: "orphan-1", threadId: "unknown-thread", orderId: "o", host: "child", at: Date.now(), event: { type: "order.acked", agentId: "a" } } as unknown as ThreadEnvelope;
    expect(d.applyReceived(orphan, {}, "child")).toEqual({ kind: "rejected", code: "orphan" });
    expect(d.seen.has("orphan-1")).toBe(false);
    expect(originsOf(root.daemon.store, "unknown-thread")).toEqual([]);
  }, 60_000);

  it("N34: a failure after the commit (publication) is logged; the event is stored and not retried", async () => {
    const root = await startDaemon("root", { mode: "root" });
    cleanup.push(root.stop);
    const worker = await barista(root.addr, identity("after-commit-worker"));
    cleanup.push(() => worker.client.close());
    const c = await customer(root.addr);
    cleanup.push(() => c.close());
    const ref = await c.ask({ body: "after commit", to: "after-commit-worker" });
    await untilClosed(c, ref.threadId, ref.orderId);
    const d = root.daemon as unknown as Internal;
    vi.spyOn(d, "publishRecordedEvent").mockImplementation(() => { throw new Error("publish broke"); });
    const note = {
      eventId: "late-report", threadId: ref.threadId, orderId: ref.orderId, host: "root", at: Date.now(),
      event: { type: "order.reported", agentId: "operator", source: "operator", text: "late" }, actor: { kind: "operator", principalId: "op" },
    } as unknown as ThreadEnvelope;
    expect(d.applyReceived(note, {}, "child")).toEqual({ kind: "stored" });
    expect(root.daemon.replicationHealth().afterCommitFailed).toBe(1);
    expect(root.daemon.store.logScan.holds("late-report")).toBe(true);
  }, 60_000);
});
