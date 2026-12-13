import { projectTaskStatus, type ThreadEnvelope, type ThreadEventBody, type ThreadMeta } from "@cafe/protocol";
import { describe, expect, it, vi } from "vitest";
import { projectOrderResult } from "../packages/daemon/src/domain/order-result.ts";
import { FIXTURE_AT, envelope, threadMeta } from "./fixtures/envelopes.ts";

const at = FIXTURE_AT;
const base = threadMeta({
  threadId: "thread", orderId: "order", file: "/journal", from: { id: "cli:owner", address: "cli@owner", host: "owner" }, summary: "question",
});
const env = (orderId: string, when: number, event: ThreadEventBody, eventId = `${event.type}-${when}`): ThreadEnvelope =>
  envelope(event, { eventId, threadId: "thread", orderId, host: "owner", at: when });
const args = (events: ThreadEnvelope[], meta: Partial<ThreadMeta> = {}, extra: Partial<Parameters<typeof projectOrderResult>[0]> = {}) => ({
  threadId: "thread", orderId: "order", meta: { ...base, ...meta }, events,
  children: () => [], replyAddress: () => undefined, declineAddress: () => ({}), ...extra,
});

describe("projectOrderResult", () => {
  it("uses the last appended final's timestamp and keeps replies in append order", () => {
    const events = [
      env("order", at + 30, { type: "order.replied", agentId: "late", final: true, text: "first appended" }),
      env("order", at + 20, { type: "order.replied", agentId: "early", final: true, text: "second appended" }),
    ];
    const { result } = projectOrderResult(args(events));
    expect(result.finalReplyAt).toBe(at + 20);
    expect(result.replies.map((r) => r.text)).toEqual(["first appended", "second appended"]);
  });

  it("takes a reply address only from the live registry callback", () => {
    const events = [env("order", at, { type: "order.replied", agentId: "present", final: true, text: "a" }),
      env("order", at + 1, { type: "order.replied", agentId: "gone", final: true, text: "b" })];
    const { result } = projectOrderResult(args(events, {}, {
      replyAddress: (agentId) => (agentId === "present" ? "present@host" : undefined),
    }));
    expect(result.replies[0]).toMatchObject({ agentId: "present", address: "present@host" });
    expect(result.replies[1]).not.toHaveProperty("address");
  });

  it("falls back to the metadata final timestamp when the window has no final", () => {
    const withMeta = projectOrderResult(args([env("order", at, { type: "order.reported", agentId: "w", text: "done" })], { finalReplyAt: at + 7 }));
    expect(withMeta.result.replies).toEqual([]);
    expect(withMeta.result.finalReplyAt).toBe(at + 7);
    const withoutMeta = projectOrderResult(args([]));
    expect(withoutMeta.result).toHaveProperty("finalReplyAt", undefined);
  });

  it("lets a window final at zero win over the metadata timestamp", () => {
    const { result } = projectOrderResult(args([env("order", 0, { type: "order.replied", agentId: "w", final: true, text: "zero" })], { finalReplyAt: at + 7 }));
    expect(result.finalReplyAt).toBe(0);
  });

  it("keeps decline fields exactly as the journal recorded them", () => {
    const events = [
      env("order", at, { type: "order.declined", agentId: "stopped", reason: "busy", unavailable: true, started: false }),
      env("order", at + 1, { type: "order.declined", agentId: "unknown", reason: "no idea", unavailable: true }),
      env("order", at + 2, { type: "order.declined", agentId: "topic", reason: "not mine" }),
    ];
    const { declines, result } = projectOrderResult(args(events, {}, {
      authorized: base, declineAddress: (agentId) => (agentId === "topic" ? {} : { address: `${agentId}@host` }),
    }));
    expect(result).not.toHaveProperty("failures");
    expect(declines).toEqual([
      { agentId: "stopped", address: "stopped@host", reason: "busy", unavailable: true, started: false },
      { agentId: "unknown", address: "unknown@host", reason: "no idea", unavailable: true },
      { agentId: "topic", reason: "not mine" },
    ]);
  });

  it("leaves declines empty unless the caller is authorized", () => {
    const events = [env("order", at, { type: "order.declined", agentId: "a", reason: "no", unavailable: true })];
    expect(projectOrderResult(args(events)).declines).toEqual([]);
  });

  it("includes the order only when the window holds its creation or replacement", () => {
    const order = { threadId: "thread", orderId: "order", kind: "order" as const, body: "why", turn: 1, createdAt: at, from: { id: "cli:o", host: "owner", address: "cli@owner" }, chain: [], depth: 0, history: [] };
    const withCreate = projectOrderResult(args([env("order", at, { type: "order.created", order } as ThreadEventBody)]));
    expect(withCreate.result.order).toEqual({ from: "cli@owner", body: "why" });
    expect(projectOrderResult(args([env("order", at, { type: "order.reported", agentId: "w", text: "x" })])).result).not.toHaveProperty("order");
  });

  it("retains exact failures and declines as distinct journal facts (#347)", () => {
    const failure = { type: "order.failed", reason: "deadline" } as const;
    const decline = { type: "order.declined", agentId: "w", reason: "model_error (module load failure)", unavailable: true } as const;
    const events = [
      env("order", at, decline, "decline-1"),
      env("order", at + 1, { ...decline, started: false }, "decline-2"),
      env("order", at + 2, failure, "fail-1"),
      env("order", at + 3, { ...decline, skipped: true }, "skip"),
      env("later", at + 4, failure, "fail-other"),
    ];
    const { result } = projectOrderResult(args(events));
    expect(result).toHaveProperty("failures", [
      { ...decline, at, eventId: "decline-1" },
      { ...decline, started: false, at: at + 1, eventId: "decline-2" },
      { ...failure, at: at + 2, eventId: "fail-1" },
    ]);
  });

  it("bounds the exact failure preview, keeps newest event IDs, and says what was omitted", () => {
    const events = Array.from({ length: 40 }, (_, i) => env("order", at + i,
      { type: "order.failed", reason: i === 39 ? "x".repeat(5000) : "timeout" }, `failure-${i}`));
    const { result } = projectOrderResult(args(events));
    expect(result).toHaveProperty("failuresPartial", true);
    expect(result.failures).toHaveLength(32);
    expect(result.failures?.[0]?.eventId).toBe("failure-8");
    expect(result.failures?.at(-1)).toMatchObject({ eventId: "failure-39", reason: `${"x".repeat(1024)}…` });
  });

  it("carries only the exact Order's close-time linkedOpen", () => {
    const events = [
      env("order", at, { type: "order.closed", status: "done", linkedOpen: 1 }),
      // A wider read must not let a later turn's close annotate this Order.
      env("later", at + 1, { type: "order.closed", status: "done", linkedOpen: 4 }),
    ];
    expect(projectOrderResult(args(events)).result.linkedOpen).toBe(1);
    expect(projectOrderResult(args([env("order", at, { type: "order.closed", status: "done" })])).result)
      .not.toHaveProperty("linkedOpen");
    expect(projectOrderResult(args([env("order", at, { type: "order.replied", agentId: "w", final: true, text: "done" })])).result)
      .not.toHaveProperty("linkedOpen");
  });

  it("omits failures when the exact window recorded none (#347)", () => {
    expect(projectOrderResult(args([env("order", at, { type: "order.replied", agentId: "w", final: true, text: "done" })])).result)
      .not.toHaveProperty("failures");
  });

  it("derives taskStatus from the children callback, exactly as the Thread reducer would", () => {
    const child: ThreadMeta = { ...base, threadId: "child", orderId: "c1", parentThreadId: "thread", parentOrderId: "order", status: "done", origin: "agent" };
    const children = vi.fn(() => [child]);
    const events = [env("order", at, { type: "order.replied", agentId: "w", final: true, text: "done" })];
    const { result } = projectOrderResult(args(events, {}, { children }));
    expect(children).toHaveBeenCalledTimes(1);
    expect(result.taskStatus).toBe(projectTaskStatus({ ...base, finalReplyAt: at }, [child], false));
    expect(result.taskStatus).toBe("awaiting_report");
  });

  // The status must read the window's final, not the metadata row: with a final at 0 and a child
  // that closed later, only `replies.at(-1)?.at` makes `taskReported` false (awaiting_report);
  // the metadata timestamp would let the child count as reported (done).
  it("lets the window final, not the metadata timestamp, decide taskStatus", () => {
    const child: ThreadMeta = {
      ...base, threadId: "child", orderId: "c1", parentThreadId: "thread", parentOrderId: "order",
      status: "done", origin: "agent", closedAt: 5,
    };
    const atZero = projectOrderResult(args([env("order", 0, { type: "order.replied", agentId: "w", final: true, text: "zero" })], { finalReplyAt: 100 }, { children: () => [child] }));
    expect(atZero.result.finalReplyAt).toBe(0);
    expect(atZero.result.taskStatus).toBe("awaiting_report");
    const atHundred = projectOrderResult(args([], { finalReplyAt: 100 }, { children: () => [child] }));
    expect(atHundred.result.taskStatus).toBe("done");
  });
});
