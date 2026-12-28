import { describe, expect, it } from "vitest";
import type { ThreadEnvelope } from "@cafe/protocol";
import { awaitingReport, followOrder, stepReportGrace, workFinished } from "@cafe/protocol/order-wait";

/**
 * Round 97 (#319 v13 §3.6): the contract every waiter (CLI, Connector) now shares. Each entry
 * point keeps only its wording and exit-code tests; the stream behaviour is pinned once, here.
 */
type Env = Pick<ThreadEnvelope, "eventId" | "threadId" | "orderId" | "event">;
const ev = (eventId: string, orderId: string, event: ThreadEnvelope["event"]): Env => ({ eventId, threadId: "T", orderId, event });
const sse = (envs: Env[], { ids = true } = {}) => envs.map((e) => `${ids ? `id: ${e.eventId}\n` : ""}data: ${JSON.stringify(e)}\n\n`).join("");
const response = (text: string, { hang = false } = {}): Response => ({
  ok: true, status: 200,
  body: { [Symbol.asyncIterator]() { let sent = false; return { next: () => (sent ? (hang ? new Promise<never>(() => {}) : Promise.resolve({ done: true, value: undefined })) : ((sent = true), Promise.resolve({ done: false, value: new TextEncoder().encode(text) }))) }; } },
}) as unknown as Response;

async function collect(it: AsyncGenerator<ThreadEnvelope>): Promise<string[]> {
  const ids: string[] = [];
  for await (const e of it) ids.push(e.eventId);
  return ids;
}

describe("followOrder", () => {
  it("resumes after a stream that ends before the Order closed, from the last id, without repeating events", async () => {
    const afters: Array<string | undefined> = [];
    const pages = [
      sse([ev("e1", "O", { type: "order.acked", agentId: "a" }), ev("e2", "O", { type: "order.replied", agentId: "a", text: "x", final: false })]),
      sse([ev("e2", "O", { type: "order.replied", agentId: "a", text: "x", final: false }), ev("e3", "O", { type: "order.closed", status: "done" })]),
    ];
    const ids = await collect(followOrder({ orderId: "O", signal: new AbortController().signal, open: async (after) => { afters.push(after); return response(pages[afters.length - 1]!); } }));
    expect(ids).toEqual(["e1", "e2", "e3"]);
    expect(afters).toEqual([undefined, "e2"]);
  });

  it("keeps a replayed earlier turn's close from ending the wait for the latest Order", async () => {
    const ids = await collect(followOrder({ orderId: "O2", signal: new AbortController().signal, open: async () => response(sse([
      ev("a", "O1", { type: "order.closed", status: "done" }),
      ev("b", "O2", { type: "order.replied", agentId: "w", text: "y", final: true }),
      ev("c", "O2", { type: "order.closed", status: "done" }),
    ])) }));
    expect(ids).toEqual(["a", "b", "c"]);
  });

  it("without an Order id, ends when the server ends the stream after a close", async () => {
    let opens = 0;
    const ids = await collect(followOrder({ signal: new AbortController().signal, open: async () => { opens++; return response(sse([ev("a", "O1", { type: "order.closed", status: "done" }), ev("b", "O2", { type: "order.closed", status: "done" })])); } }));
    expect(ids).toEqual(["a", "b"]);
    expect(opens).toBe(1);
  });

  it("with resume off (reconnectForMs 0), ends at an early EOF", async () => {
    let opens = 0;
    const ids = await collect(followOrder({ orderId: "O", reconnectForMs: 0, signal: new AbortController().signal, open: async () => { opens++; return response(sse([ev("e1", "O", { type: "order.acked", agentId: "a" })])); } }));
    expect(ids).toEqual(["e1"]);
    expect(opens).toBe(1);
  });

  it("gives up when reconnecting makes no progress for the budget", async () => {
    let opens = 0;
    const ids = await collect(followOrder({ orderId: "O", reconnectForMs: 150, signal: new AbortController().signal, open: async () => { opens++; return response(sse([ev("e1", "O", { type: "order.acked", agentId: "a" })])); } }));
    expect(ids).toEqual(["e1"]);
    expect(opens).toBeGreaterThan(1);
  });

  it("throws when the first connection fails (a typo is an error, not a silent wait)", async () => {
    await expect(collect(followOrder({ orderId: "O", signal: new AbortController().signal, open: async () => { throw Object.assign(new Error("not found"), { status: 404 }); } }))).rejects.toThrow("not found");
  });

  it("stops at once when aborted, even while the body never yields (#258)", async () => {
    const stop = new AbortController();
    const run = collect(followOrder({ orderId: "O", signal: stop.signal, open: async () => response(sse([ev("e1", "O", { type: "order.acked", agentId: "a" })]), { hang: true }) }));
    setTimeout(() => stop.abort(), 30);
    await expect(run).resolves.toEqual(["e1"]);
  });

  it("throws on a malformed frame instead of treating it as a lost stream", async () => {
    await expect(collect(followOrder({ orderId: "O", signal: new AbortController().signal, open: async () => response("data: {malformed\n\n") }))).rejects.toBeInstanceOf(SyntaxError);
  });

  it("skips named notice frames such as a gap", async () => {
    const ids = await collect(followOrder({ orderId: "O", signal: new AbortController().signal, open: async () => response(`event: gap\ndata: {"after":"x"}\n\n${sse([ev("e1", "O", { type: "order.closed", status: "done" })])}`) }));
    expect(ids).toEqual(["e1"]);
  });
});

describe("awaitingReport (one rule for every waiter)", () => {
  it.each([
    ["delegated, children running", { status: "done", reports: 0, taskStatus: "working", pendingChildren: 1 }, true],
    ["delegated work done, report missing", { status: "done", reports: 0, taskStatus: "awaiting_report", pendingChildren: 0 }, true],
    ["unset task status, children still running", { status: "done", reports: 0, taskStatus: undefined, pendingChildren: 2 }, true],
    ["the current report is in", { status: "done", reports: 1, taskStatus: "done", pendingChildren: 0 }, false],
    ["an earlier report does not end the wait", { status: "done", reports: 1, taskStatus: "awaiting_report", pendingChildren: 0 }, true],
    ["a linked question waits for the person", { status: "done", reports: 0, taskStatus: "working", pendingChildren: 1, openClarification: true }, false],
    ["the Order failed", { status: "failed", reports: 0, taskStatus: "working", pendingChildren: 1 }, false],
    ["nothing delegated", { status: "done", reports: 0, taskStatus: "done", pendingChildren: 0 }, false],
  ] as const)("%s", (_name, state, want) => {
    expect(awaitingReport(state as Parameters<typeof awaitingReport>[0])).toBe(want);
  });

  it("starts the grace only once the delegated work itself is finished", () => {
    expect(workFinished({ taskStatus: "awaiting_report", pendingChildren: 0 })).toBe(true);
    expect(workFinished({ taskStatus: "working", pendingChildren: 0 })).toBe(false);
    expect(workFinished({ taskStatus: undefined, pendingChildren: 1 })).toBe(false);
  });

  it("expires a continuous grace period on its boundary and restarts it after pending work", () => {
    const first = stepReportGrace(undefined, true, 100, 30);
    expect(first).toEqual({ since: 100, expired: false });
    expect(stepReportGrace(first.since, true, 129, 30)).toEqual({ since: 100, expired: false });
    expect(stepReportGrace(first.since, true, 130, 30)).toEqual({ since: 100, expired: true });
    const pending = stepReportGrace(first.since, false, 130, 30);
    expect(pending).toEqual({ since: undefined, expired: false });
    expect(stepReportGrace(pending.since, true, 131, 30)).toEqual({ since: 131, expired: false });
    expect(stepReportGrace(undefined, true, 100, 0)).toEqual({ since: 100, expired: true });
  });
});
