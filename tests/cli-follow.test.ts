import { describe, expect, it } from "vitest";
import type { ThreadEnvelope } from "@cafe/protocol";
import { follow, type FollowDeps } from "../packages/cli/src/follow.ts";

/**
 * #258: `cafe ask --timeout N` hung forever when the SSE reader did not observe the abort.
 * undici makes this possible: on a reused keep-alive connection with `redirect: "error"`, an
 * `AbortController.abort()` is sometimes not propagated to `for await (const chunk of res.body)`,
 * so the `catch` that cancels the Order never ran — no cancel, no exit, and a permanently `working`
 * Order. The timeout must therefore be enforced independently of the reader.
 *
 * These tests use a reader that deliberately never finishes and never notices the signal, which is
 * exactly the failure undici produces. A follow() that only relies on the reader would hang here.
 */

/** A stream whose body never yields and ignores the abort signal — the undici failure mode. */
function stuckStream(): (path: string, init: RequestInit) => Promise<Response> {
  return async (_path, _init) => {
    const body = {
      [Symbol.asyncIterator]() {
        return { next: () => new Promise<never>(() => {}) };
      },
    } as unknown as ReadableStream<Uint8Array>;
    return { ok: true, status: 200, body } as unknown as Response;
  };
}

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

function deps(overrides: Partial<FollowDeps> & { stream: FollowDeps["stream"] }): FollowDeps & { cancelled: Array<{ threadId: string; orderId?: string }>; lines: string[]; errors: string[] } {
  const cancelled: Array<{ threadId: string; orderId?: string }> = [];
  const lines: string[] = [];
  const errors: string[] = [];
  return {
    api: async <T>(path: string) => (path === "/api/agents" ? ([] as T) : ({ meta: {} } as T)),
    jsonOut: false,
    log: (line: string) => lines.push(line),
    logError: (line: string) => errors.push(line),
    describe: (env, agents: Map<string, { address?: string }>) => {
      const e = env.event as { type: string; agentId?: string; text?: string };
      return e.type === "order.replied" ? `${agents.get(e.agentId!)?.address ?? e.agentId}: ${e.text}` : undefined;
    },
    sigint: () => () => {},
    cancel: async (threadId: string, orderId?: string) => { cancelled.push({ threadId, orderId }); },
    cancelled,
    lines,
    errors,
    ...overrides,
    stream: overrides.stream,
  } as FollowDeps & { cancelled: typeof cancelled; lines: string[]; errors: string[] };
}

describe("follow() enforces its timeout without the reader's cooperation (#258)", () => {
  it("resolves a timeout and cancels the Order even when the stream never ends", async () => {
    const d = deps({ stream: stuckStream() });
    const started = Date.now();
    await expect(follow("T1", { orderId: "O1", timeoutMs: 200 }, d)).rejects.toThrow(/gave up waiting on thread T1 after 0s/);
    // The whole point: the promise settles on the timer, not when the reader gives up.
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(d.cancelled).toEqual([{ threadId: "T1", orderId: "O1" }]);
  });

  it("exits on SIGINT even when the stream never ends, and cancels the Order", async () => {
    let fire!: () => void;
    const d = deps({ stream: stuckStream(), sigint: (fn) => ((fire = fn), () => {}) });
    const started = Date.now();
    const run = follow("T2", { orderId: "O2" }, d);
    setTimeout(() => fire(), 50);
    await run;
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(d.cancelled).toEqual([{ threadId: "T2", orderId: "O2" }]);
  });

  it("--wait-timeout stops waiting, reports still running, and does not cancel", async () => {
    const d = deps({ stream: stuckStream() });
    const status = await follow("T3", { orderId: "O3", waitTimeoutMs: 150 }, d);
    expect(status).toBe("working");
    expect(d.cancelled).toEqual([]);
    expect(d.lines.join("\n")).toMatch(/stopped waiting after 0\.1s; thread T3 is still running/);
  });

  it("renders reply addresses from the registry, not raw agent IDs", async () => {
    const d = deps({
      stream: scriptedStream([
        { threadId: "T5", orderId: "O5", event: { type: "order.replied", agentId: "A1", text: "hi", final: true } },
        { threadId: "T5", orderId: "O5", event: { type: "order.closed", status: "done" } },
      ]),
      api: async <T>(path: string) => (path === "/api/agents"
        ? ([{ agentId: "A1", address: "lead#1@host", role: "barista" }] as unknown as T)
        : path.includes("/result") ? ({ taskStatus: "done", reports: [] } as T)
          : path.includes("?parent=") ? ([] as T) : ({ meta: { orderId: "O5" } } as T)),
    });
    await follow("T5", { orderId: "O5", timeoutMs: 5_000 }, d);
    expect(d.lines.join("\n")).toContain("lead#1@host");
    expect(d.lines.join("\n")).not.toContain("A1");
  });

  it("returns the final status when the stream closes normally, without cancelling", async () => {
    const d = deps({
      stream: scriptedStream([{ threadId: "T4", orderId: "O4", event: { type: "order.closed", status: "done" } }]),
      api: async <T>(path: string) => (path === "/api/agents" ? ([] as T)
        : path.includes("/result") ? ({ taskStatus: "done", reports: [] } as T)
          : path.includes("?parent=") ? ([] as T) : ({ meta: { orderId: "O4" } } as T)),
    });
    expect(await follow("T4", { orderId: "O4", timeoutMs: 5_000 }, d)).toBe("done");
    expect(d.cancelled).toEqual([]);
  });
});