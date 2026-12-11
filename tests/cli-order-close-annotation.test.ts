import { describe, expect, it } from "vitest";
import type { AgentRecord, ThreadEnvelope } from "@cafe/protocol";
import { describe as describeEvent } from "../packages/cli/src/context.ts";
import { follow, type FollowDeps } from "../packages/cli/src/follow.ts";
import { orderCloseNote } from "../packages/cli/src/order-close-note.ts";
import { closed, envelope } from "./fixtures/envelopes.ts";

/**
 * #336: `order.closed` already records how many linked tasks were open when the Order closed.
 * That is historical evidence from the closing Host, not current progress and not a promise that a
 * result is still coming. The Thread timeline and CLI follow may say the count; neither may turn it
 * into "still running", change the terminal status, or let an earlier turn's close leak into the
 * Order being followed.
 */

const agents = new Map<string, AgentRecord>();

/** A stream that replays the given events as SSE and then ends. */
function scriptedStream(envelopes: Array<Partial<ThreadEnvelope> & { threadId: string; orderId: string; event: unknown }>): (path: string, init: RequestInit) => Promise<Response> {
  return async () => {
    const text = envelopes.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("");
    const bytes = new TextEncoder().encode(text);
    const body = {
      [Symbol.asyncIterator]() {
        let sent = false;
        return { next: async () => (sent ? { done: true, value: undefined } : ((sent = true), { done: false, value: bytes })) };
      },
    } as unknown as ReadableStream<Uint8Array>;
    return { ok: true, status: 200, body } as unknown as Response;
  };
}

function deps(overrides: Partial<FollowDeps> & { stream: FollowDeps["stream"] }): FollowDeps & { lines: string[] } {
  const lines: string[] = [];
  return {
    api: async <T>(path: string) => (path === "/api/agents" ? ([] as T) : path.includes("/result") ? ({ taskStatus: "done", reports: [] } as T) : ({ meta: {} } as T)),
    jsonOut: false,
    log: (line: string) => lines.push(line),
    logError: () => {},
    describe: () => undefined,
    sigint: () => () => {},
    cancel: async () => {},
    lines,
    ...overrides,
    stream: overrides.stream,
  } as FollowDeps & { lines: string[] };
}

describe("#336 Order close annotation", () => {
  it("uses historical wording, only for a positive count", () => {
    expect(orderCloseNote(undefined)).toBeUndefined();
    expect(orderCloseNote(0)).toBeUndefined();
    expect(orderCloseNote(1)).toBe("1 linked task was open here when this Order closed");
    expect(orderCloseNote(2)).toBe("2 linked tasks were open here when this Order closed");
    // Historical evidence, never a claim about the work now or a result that is still to come.
    expect(orderCloseNote(2)).not.toMatch(/still|running|will|waiting|report/i);
  });

  it("annotates the Thread timeline close without changing its terminal status", () => {
    expect(describeEvent(envelope(closed("done", { linkedOpen: 2 }), { orderId: "O1" }), agents))
      .toBe("— done (2 linked tasks were open here when this Order closed)");
    expect(describeEvent(envelope(closed("done"), { orderId: "O1" }), agents)).toBe("— done");
  });

  it("annotates the follow result with the historical count and the same terminal status", async () => {
    const d = deps({
      stream: scriptedStream([{ threadId: "T1", orderId: "O1", event: { type: "order.closed", status: "done", linkedOpen: 2 } }]),
      api: async <T>(path: string) => (path === "/api/agents" ? ([] as T)
        : path.includes("/result") ? ({ taskStatus: "done", reports: [] } as T)
          : path.includes("?parent=") ? ([] as T) : ({ meta: { orderId: "O1" } } as T)),
    });
    expect(await follow("T1", { orderId: "O1", timeoutMs: 5_000 }, d)).toBe("done");
    const out = d.lines.join("\n");
    expect(out).toContain("— done");
    expect(out).toContain("2 linked tasks were open here when this Order closed");
    expect(out).not.toMatch(/still running|will arrive|result is coming/i);
  });

  it("does not let a prior turn's close count leak into the followed Order", async () => {
    const events: Array<Partial<ThreadEnvelope> & { threadId: string; orderId: string; event: unknown }> = [
      { threadId: "T1", orderId: "O0", event: { type: "order.closed", status: "done", linkedOpen: 1 } },
      { threadId: "T1", orderId: "O1", event: { type: "order.closed", status: "done" } },
    ];
    // Explicit --order skips the earlier turn on the stream itself.
    const explicit = deps({
      stream: scriptedStream(events),
      api: async <T>(path: string) => (path === "/api/agents" ? ([] as T)
        : path.includes("/result") ? ({ taskStatus: "done", reports: [] } as T)
          : path.includes("?parent=") ? ([] as T) : ({ meta: { orderId: "O1" } } as T)),
    });
    expect(await follow("T1", { orderId: "O1", timeoutMs: 5_000 }, explicit)).toBe("done");
    expect(explicit.lines.join("\n")).not.toContain("were open here when this Order closed");

    // Without --order the server follows the Thread's latest Order, whose id the detail names: an
    // earlier close replayed for context still must not annotate the result.
    const implicit = deps({
      stream: scriptedStream(events),
      api: async <T>(path: string) => (path === "/api/agents" ? ([] as T)
        : path.includes("/result") ? ({ taskStatus: "done", reports: [] } as T)
          : path.includes("?parent=") ? ([] as T) : ({ meta: { orderId: "O1" } } as T)),
    });
    expect(await follow("T1", { timeoutMs: 5_000 }, implicit)).toBe("done");
    expect(implicit.lines.join("\n")).not.toContain("were open here when this Order closed");
  });

  it("a matching report leaves no outstanding-report advice", async () => {
    const d = deps({
      stream: scriptedStream([{ threadId: "T1", orderId: "O1", event: { type: "order.closed", status: "done", linkedOpen: 2 } }]),
      api: async <T>(path: string) => (path === "/api/agents" ? ([{ agentId: "A1", address: "lead#1@host", role: "barista" }] as unknown as T)
        : path.includes("/result") ? ({ taskStatus: "done", reports: [{ agentId: "A1", text: "the delegated work finished" }] } as T)
          : path.includes("?parent=") ? ([] as T) : ({ meta: { orderId: "O1" } } as T)),
    });
    expect(await follow("T1", { orderId: "O1", timeoutMs: 5_000 }, d)).toBe("done");
    const out = d.lines.join("\n");
    expect(out).toContain("the delegated work finished");
    expect(out).not.toMatch(/no result report yet|cafe wait/);
  });

  it("uses the exact Order in outstanding-report advice when --order was given", async () => {
    const d = deps({
      stream: scriptedStream([{ threadId: "T1", orderId: "O1", event: { type: "order.closed", status: "done" } }]),
      api: async <T>(path: string) => (path === "/api/agents" ? ([] as T)
        : path.includes("/result") ? ({ taskStatus: "awaiting_report", reports: [] } as T)
          : path.includes("?parent=") ? ([] as T) : ({ meta: { orderId: "O1" } } as T)),
    });
    await follow("T1", { orderId: "O1", timeoutMs: 5_000, waitReport: false }, d);
    expect(d.lines.join("\n")).toContain("cafe wait T1 --order O1");
  });
});
