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
    // The whole point: the promise settles on the timer, not when the reader gives up — the stream
    // never ends, so settling at all is the proof (#265: no wall-clock bound).
    await expect(follow("T1", { orderId: "O1", timeoutMs: 200 }, d)).rejects.toThrow(/gave up waiting on thread T1 after 0\.2s/);
    expect(d.cancelled).toEqual([{ threadId: "T1", orderId: "O1" }]);
  });

  it("exits on SIGINT even when the stream never ends, and cancels the Order", async () => {
    let fire!: () => void;
    const d = deps({ stream: stuckStream(), sigint: (fn) => ((fire = fn), () => {}) });
    // The stream never ends and there is no timeout: only SIGINT can settle this (#265: by cause).
    const run = follow("T2", { orderId: "O2" }, d);
    setTimeout(() => fire(), 50);
    await run;
    expect(d.cancelled).toEqual([{ threadId: "T2", orderId: "O2" }]);
  });

  // Round 192: a request waiting behind a member's goal can wait for hours; Ctrl-C used to cancel it.
  it("Ctrl-C while the Order is queued only stops waiting", async () => {
    let fire!: () => void;
    const queued = async <T>(path: string) => (path === "/api/agents" || path.includes("?parent=") ? [] : { meta: { threadId: "T2", orderId: "O2", status: "working", mode: "unicast", targetStates: [{ agentId: "dev", state: "acked" }] } }) as T;
    const d = deps({ stream: stuckStream(), api: queued, sigint: (fn) => ((fire = fn), () => {}) });
    const run = follow("T2", { orderId: "O2" }, d);
    setTimeout(() => fire(), 50);
    expect(await run).toBe("working");
    expect(d.cancelled).toEqual([]);
    expect(d.errors.join("\n")).toMatch(/queued[\s\S]*nothing was cancelled[\s\S]*cafe wait T2[\s\S]*cafe cancel T2 --order O2/);
    // --timeout says the asker no longer wants it.
    const timed = deps({ stream: stuckStream(), api: queued });
    await expect(follow("T2", { orderId: "O2", timeoutMs: 50 }, timed)).rejects.toThrow(/cancelled now/);
    expect(timed.cancelled).toEqual([{ threadId: "T2", orderId: "O2" }]);
  });

  it("--wait-timeout stops waiting, reports still running, and does not cancel", async () => {
    const d = deps({ stream: stuckStream() });
    const status = await follow("T3", { orderId: "O3", waitTimeoutMs: 150 }, d);
    expect(status).toBe("working");
    expect(d.cancelled).toEqual([]);
    expect(d.lines.join("\n")).toMatch(/stopped waiting after 0\.15s; thread T3 is still running/);
  });

  it.each(["interrupt", "timeout"] as const)("keeps an ask receipt if %s stops a stalled registry read", async (stop) => {
    let fire: (() => void) | undefined;
    let registryStarted!: () => void;
    const started = new Promise<void>((resolve) => { registryStarted = resolve; });
    let signal: AbortSignal | undefined;
    const d = deps({
      api: <T>(path: string, init?: RequestInit) => {
        if (path !== "/api/agents") return Promise.resolve([] as T);
        signal = init?.signal ?? undefined;
        registryStarted();
        return new Promise<T>(() => {});
      },
      sigint: (fn) => ((fire = fn), () => {}),
      stream: stuckStream(), jsonOut: true,
    });
    const receipt = { threadId: "T3", orderId: "O3", bodyBytes: 3, bodySha256: "a".repeat(64) };
    const followResult = follow("T3", { orderId: "O3", receipt, ...(stop === "timeout" ? { waitTimeoutMs: 40 } : {}) }, d);
    await started;
    if (stop === "interrupt") fire?.();
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([followResult, new Promise((resolve) => { watchdog = setTimeout(() => resolve("still blocked"), 1000); })]);
      expect(result).toBe(stop === "interrupt" ? "cancelled" : "working");
      expect(d.lines.map((line) => JSON.parse(line))).toEqual([expect.objectContaining(receipt)]);
      expect(signal?.aborted).toBe(true);
    } finally { clearTimeout(watchdog); }
  });

  it("returns consumed final answers exactly once when JSON stops on an open Order", async () => {
    const event = { eventId: "E1", threadId: "T3", orderId: "O3", event: { type: "order.replied" as const, agentId: "A1", text: "early conclusion", final: true } };
    const d = deps({ stream: scriptedStream([event, event]), jsonOut: true });
    expect(await follow("T3", { orderId: "O3", waitTimeoutMs: 150 }, d)).toBe("working");
    expect(d.lines.map((line) => JSON.parse(line))).toEqual([expect.objectContaining({ orderStatus: "open", replies: [{ from: "A1", text: "early conclusion", final: true }] })]);
    expect(d.cancelled).toEqual([]);
  });

  it("pins implicit wait and cancel to the originally selected Order", async () => {
    let streamPath = "";
    const d = deps({
      stream: (path, init) => { streamPath = path; return stuckStream()(path, init); },
      api: async <T>(path: string) => (path === "/api/threads/T3" ? { meta: { orderId: "O3" } } : []) as T,
    });
    await expect(follow("T3", { timeoutMs: 150 }, d)).rejects.toThrow(/it is cancelled now/);
    expect(streamPath).toContain("orderId=O3");
    expect(d.cancelled).toEqual([{ threadId: "T3", orderId: "O3" }]);
  });

  it("does not open a stream when an implicit wait failed to identify its Order", async () => {
    const d = deps({
      stream: () => { throw new Error("a stream should not be opened"); },
      api: async <T>(path: string) => {
        if (path === "/api/agents") return [] as T;
        throw new Error("Thread read unavailable");
      },
    });
    await expect(follow("T3", {}, d)).rejects.toThrow(/Thread read unavailable/);
    expect(d.cancelled).toEqual([]);
  });

  it("does not cancel a current Order that was never pinned", async () => {
    const d = deps({ stream: stuckStream(), api: async <T>(path: string) => {
      if (path === "/api/agents") return [] as T;
      return new Promise<T>(() => {});
    } });
    await expect(follow("T3", { timeoutMs: 150 }, d)).rejects.toThrow(/before an exact Order was identified; nothing was cancelled/);
    expect(d.cancelled).toEqual([]);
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

  // Round 97 (#319 v13 D5): a daemon restart ends the stream before the Order closes. `cafe ask` used
  // to finish as "unknown" (exit 1); it now resumes from the last event id it holds.
  it("resumes with after=<last event id> when the stream ends before the Order closed", async () => {
    const frame = (e: Record<string, unknown>) => `id: ${e.eventId}\ndata: ${JSON.stringify(e)}\n\n`;
    const body = (text: string) => ({ [Symbol.asyncIterator]() { let sent = false; return { next: async () => (sent ? { done: true, value: undefined } : ((sent = true), { done: false, value: new TextEncoder().encode(text) })) }; } }) as unknown as ReadableStream<Uint8Array>;
    const opened: string[] = [];
    const d = deps({
      stream: async (path) => {
        opened.push(path);
        if (opened.length === 1) return { ok: true, status: 200, body: body(frame({ eventId: "E1", threadId: "T9", orderId: "O9", event: { type: "order.acked", agentId: "A1" } })) } as unknown as Response;
        if (opened.length === 2) throw new Error("connect ECONNREFUSED"); // still restarting
        return { ok: true, status: 200, body: body(frame({ eventId: "E2", threadId: "T9", orderId: "O9", event: { type: "order.replied", agentId: "A1", text: "after the restart", final: true } }) + frame({ eventId: "E3", threadId: "T9", orderId: "O9", event: { type: "order.closed", status: "done" } })) } as unknown as Response;
      },
      api: async <T>(path: string) => (path === "/api/agents" ? ([] as T)
        : path.includes("/result") ? ({ taskStatus: "done", reports: [] } as T)
          : path.includes("?parent=") ? ([] as T) : ({ meta: { orderId: "O9" } } as T)),
    });
    const status = await follow("T9", { orderId: "O9", timeoutMs: 10_000 }, d);
    expect(status).toBe("done");
    expect(opened[0]).not.toContain("after=");
    expect(opened.at(-1)).toContain("after=E1");
    expect(d.lines.join("\n")).toContain("after the restart");
    expect(d.cancelled).toEqual([]);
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
// #120 (round 60): the front door closed its Order after delegating, so `cafe ask` exited 0 at once
// and the result report written 68 s later never reached the person who asked. The wait now lasts
// until the report; stopping it never cancels anything.
describe("follow() waits for a delegated task's result report (#120)", () => {
  const child = (status: string) => ({ threadId: "C1", parentThreadId: "T6", parentOrderId: "O6", status, summary: "implement pluralize", turns: 1 });
  const closedStream = () => scriptedStream([
    { threadId: "T6", orderId: "O6", event: { type: "order.replied", agentId: "A1", text: "delegated to dev", final: true } },
    { threadId: "T6", orderId: "O6", event: { type: "order.closed", status: "done" } },
  ]);
  /** A daemon whose task result moves working → awaiting_report → reported as it is polled. */
  const progressing = (stages: Array<{ taskStatus: string; reports?: Array<{ agentId: string; text: string }>; child: string }>) => {
    let polls = 0;
    const stage = () => stages[Math.min(polls, stages.length - 1)]!;
    return async <T>(path: string): Promise<T> => {
      if (path === "/api/agents") return [{ agentId: "A1", address: "orch#1@host", role: "barista" }] as unknown as T;
      if (path.includes("?parent=")) return [child(stage().child)] as unknown as T;
      if (path.includes("/result")) {
        const s = stage();
        polls++;
        return { taskStatus: s.taskStatus, reports: s.reports ?? [] } as T;
      }
      return { meta: { orderId: "O6" } } as T;
    };
  };

  it("keeps following until the report and prints it", async () => {
    const d = deps({
      stream: closedStream(),
      api: progressing([
        { taskStatus: "working", child: "working" },
        { taskStatus: "awaiting_report", child: "done" },
        { taskStatus: "done", child: "done", reports: [{ agentId: "A1", text: "SUMMARY: dev implemented it, rev approved" }] },
      ]),
    });
    expect(await follow("T6", { orderId: "O6", reportPollMs: 10 }, d)).toBe("done");
    const out = d.lines.join("\n");
    expect(out).toMatch(/waiting for its result report/);
    expect(out).toMatch(/linked task done: implement pluralize/);
    expect(out).toMatch(/## orch#1@host \(result report\)\nSUMMARY: dev implemented it, rev approved/);
    expect(d.cancelled).toEqual([]);
  });

  it("retains the exact linked task and coverage in JSON", async () => {
    const children = [{ threadId: "TC", orderId: "OC", status: "failed", outcome: "failed" }];
    const d = deps({
      jsonOut: true,
      stream: closedStream(),
      api: async <T>(path: string) => (path.includes("/result")
        ? { taskStatus: "done", reports: [], children, childrenPartial: true }
        : path === "/api/threads/T6" ? { meta: { orderId: "O6" } } : []) as T,
    });
    await follow("T6", { orderId: "O6" }, d);
    expect(JSON.parse(d.lines.at(-1)!)).toMatchObject({ children, childrenPartial: true });
  });

  it("--no-wait-report keeps the old early return", async () => {
    const d = deps({ stream: closedStream(), api: progressing([{ taskStatus: "working", child: "working" }]) });
    expect(await follow("T6", { orderId: "O6", reportPollMs: 10, waitReport: false }, d)).toBe("done");
    expect(d.lines.join("\n")).toMatch(/linked task still running/);
    expect(d.lines.join("\n")).not.toMatch(/result report\)/);
  });

  it("a timeout during the report wait fails the command but cancels nothing", async () => {
    const d = deps({ stream: closedStream(), api: progressing([{ taskStatus: "working", child: "working" }]) });
    await expect(follow("T6", { orderId: "O6", reportPollMs: 10, timeoutMs: 200 }, d)).rejects.toThrow(/gave up waiting for the result report of thread T6 after 0\.2s; nothing was cancelled — the delegated work continues: cafe wait T6/);
    expect(d.cancelled).toEqual([]);
  });

  it("Ctrl-C or --wait-timeout during the report wait stops waiting and cancels nothing", async () => {
    let fire!: () => void;
    const d = deps({ stream: closedStream(), api: progressing([{ taskStatus: "working", child: "working" }]), sigint: (fn) => ((fire = fn), () => {}) });
    const run = follow("T6", { orderId: "O6", reportPollMs: 10 }, d);
    setTimeout(() => fire(), 150);
    expect(await run).toBe("working");
    expect(d.cancelled).toEqual([]);
    expect(d.errors.join("\n")).toMatch(/stopped waiting for the result report; nothing was cancelled and the delegated work continues.*cafe wait T6/);
    const w = deps({ stream: closedStream(), api: progressing([{ taskStatus: "working", child: "working" }]) });
    expect(await follow("T6", { orderId: "O6", reportPollMs: 10, waitTimeoutMs: 150 }, w)).toBe("working");
    expect(w.cancelled).toEqual([]);
  });

  // Review: a stop that lands after the stream saw the close but while the result is still being
  // read must not cancel the (already closed) Order.
  it("never cancels an Order the stream already saw close", async () => {
    let release!: () => void;
    const slow = new Promise<void>((r) => { release = r; });
    const d = deps({
      stream: closedStream(),
      api: async <T>(path: string): Promise<T> => {
        if (path === "/api/agents") return [] as T;
        if (!path.includes("?parent=") && !path.includes("/result")) return { meta: { orderId: "O6" } } as T;
        await slow; // the result read hangs past the timeout
        return (path.includes("?parent=") ? [] : path.includes("/result") ? { taskStatus: "done", reports: [] } : { meta: { orderId: "O6" } }) as T;
      },
    });
    await expect(follow("T6", { orderId: "O6", timeoutMs: 150 }, d)).rejects.toThrow(/gave up waiting for the final result of thread T6.*nothing was cancelled/);
    release();
    expect(d.cancelled).toEqual([]);
  });

  it("does not report a successful resumed wait while its first exact result read stalls", async () => {
    const d = deps({
      stream: closedStream(), jsonOut: true,
      api: async <T>(path: string) => {
        if (path.includes("/result")) return await new Promise<T>(() => {});
        return (path === "/api/agents" || path.includes("?parent=") ? [] : { meta: { orderId: "O6" } }) as T;
      },
    });
    await expect(follow("T6", { orderId: "O6", resumedWait: true, waitTimeoutMs: 150 }, d)).resolves.toBe("unknown");
    expect(JSON.parse(d.lines[0]!)).toMatchObject({ status: "unknown", orderStatus: "done", orderId: "O6" });
    expect(d.cancelled).toEqual([]);
  });

  it("keeps a known closed Order distinct from its pending clarification on resumed timeout", async () => {
    const d = deps({
      stream: stuckStream(), jsonOut: true,
      api: async <T>(path: string) => {
        if (path.includes("?parent=")) return [{ ...child("done"), from: { address: "dev#1@host" }, clarification: { question: "Still needed?", state: "awaiting" } }] as unknown as T;
        return (path === "/api/agents" ? [] : { meta: { orderId: "O6", status: "done" } }) as T;
      },
    });
    await expect(follow("T6", { orderId: "O6", resumedWait: true, waitTimeoutMs: 150 }, d)).resolves.toBe("working");
    expect(JSON.parse(d.lines[0]!)).toMatchObject({ status: "working", orderStatus: "done", pending: expect.any(Array) });
    expect(d.cancelled).toEqual([]);
  });

  it("does not wait while a linked task needs the person's own answer", async () => {
    const asking = async <T>(path: string): Promise<T> => {
      if (path === "/api/agents") return [] as T;
      if (path.includes("?parent=")) return [{ ...child("done"), from: { address: "dev#1@host" }, clarification: { question: "UTC or local?", state: "awaiting" } }] as unknown as T;
      if (path.includes("/result")) return { taskStatus: "working", reports: [] } as T;
      return { meta: { orderId: "O6" } } as T;
    };
    const d = deps({ stream: closedStream(), api: asking });
    expect(await follow("T6", { orderId: "O6", reportPollMs: 10, timeoutMs: 2_000 }, d)).toBe("done");
    expect(d.lines.join("\n")).toMatch(/needs your answer: UTC or local\?/);
  });

  // Repeat the question in the closing lines, including older rows without a projected state.
  it("repeats a still-open legacy question at the end without waiting for a report (r55)", async () => {
    const asking = async <T>(path: string): Promise<T> => {
      if (path === "/api/agents") return [] as T;
      if (path.includes("?parent=")) return [{ ...child("done"), threadId: "Q7", parentThreadId: "T6", parentOrderId: "O6", turns: undefined, from: { address: "dev#1@host" }, clarification: { question: "UTC or local?" } }] as unknown as T;
      if (path.includes("/result")) return { taskStatus: "working", reports: [] } as T;
      return { meta: { orderId: "O6" } } as T;
    };
    const d = deps({ stream: closedStream(), api: asking });
    await follow("T6", { orderId: "O6", reportPollMs: 10, timeoutMs: 2_000 }, d);
    const text = d.lines.join("\n");
    const last = text.lastIndexOf("needs your answer: UTC or local?");
    expect(last).toBeGreaterThan(-1);
    expect(text.slice(last)).toContain("cafe answer T6 Q7");
  });
});

/**
 * #294: a member's clarification is a separate child Thread, so the parent stream never carries it.
 * While the followed Order is still running, the blocking command must show the question itself,
 * and stopping the wait must not cancel the parent (that would make the question unanswerable).
 */
describe("follow() shows a member's question while the Order is still running (#294)", () => {
  const question = { threadId: "Q1", parentThreadId: "T9", parentOrderId: "O9", status: "done", summary: "q", turns: 1, from: { address: "worker#1@root" }, clarification: { orderId: "QO", question: "Cover the old syntax too?", state: "awaiting" } };
  const asking = (children: unknown[]) => async <T>(path: string): Promise<T> => {
    if (path === "/api/agents") return [] as T;
    if (path.includes("?parent=")) return children as T;
    return { meta: { orderId: "O9" } } as T;
  };

  it("prints the question and the answer command before the Order closes", async () => {
    let fire!: () => void;
    const d = deps({ stream: stuckStream(), api: asking([question]), sigint: (fn) => ((fire = fn), () => {}) });
    const run = follow("T9", { orderId: "O9", reportPollMs: 10 }, d);
    const until = Date.now() + 5_000;
    while (!d.lines.some((l) => l.includes("Cover the old syntax")) && Date.now() < until) await new Promise((r) => setTimeout(r, 10));
    expect(d.lines.join("\n")).toContain("? worker#1@root needs your answer: Cover the old syntax too?\n  cafe answer T9 Q1 '<answer>'");
    fire();
    expect(await run).toBe("working");
    // Ctrl-C stops waiting but keeps the question answerable: the parent is not cancelled.
    expect(d.cancelled).toEqual([]);
    expect(d.errors.join("\n")).toMatch(/waiting for your answer[\s\S]*cafe answer T9 Q1[\s\S]*Nothing was cancelled[\s\S]*cafe wait T9/);
  });

  // r55: a script or agent driving `cafe ask --json` (or --quiet) was silent until the Order closed.
  // The question goes to stderr so stdout stays one JSON document.
  it("with --json or --quiet the question goes to stderr while the Order runs (r55)", async () => {
    for (const mode of [{ jsonOut: true }, { quiet: true }] as const) {
      let fire!: () => void;
      const d = deps({ stream: stuckStream(), api: asking([question]), sigint: (fn) => ((fire = fn), () => {}), ...("jsonOut" in mode ? { jsonOut: true } : {}) });
      const run = follow("T9", { orderId: "O9", reportPollMs: 10, ...("quiet" in mode ? { quiet: true } : {}) }, d);
      const until = Date.now() + 5_000;
      while (!d.errors.some((l) => l.includes("Cover the old syntax")) && Date.now() < until) await new Promise((r) => setTimeout(r, 10));
      expect(d.errors.join("\n")).toContain("? worker#1@root needs your answer: Cover the old syntax too?\n  cafe answer T9 Q1 '<answer>'");
      expect(d.lines.join("\n")).not.toContain("needs your answer");
      fire();
      expect(await run).toBe("working");
    }
  });

  // Round 160: an agent host has no terminal to answer at; waiting out its budget only delays the
  // person. The question comes back at once, printed once, and nothing is cancelled.
  it("an agent host hands a member's question back at once (handBackOnQuestion)", async () => {
    const d = deps({ stream: stuckStream(), api: asking([question]) });
    const started = Date.now();
    expect(await follow("T9", { orderId: "O9", reportPollMs: 10, waitTimeoutMs: 60_000, handBackOnQuestion: true }, d)).toBe("working");
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(d.cancelled).toEqual([]);
    const all = [...d.lines, ...d.errors].join("\n");
    expect(all.match(/needs your answer/g)).toHaveLength(1);
    expect(d.errors.join("\n")).toMatch(/waiting for your answer[\s\S]*cafe answer T9 Q1[\s\S]*Nothing was cancelled[\s\S]*cafe wait T9/);
  });

  it("--timeout with a pending question stops without cancelling and says how to answer", async () => {
    const d = deps({ stream: stuckStream(), api: asking([question]) });
    const run = follow("T9", { orderId: "O9", reportPollMs: 10, timeoutMs: 400 }, d);
    await expect(run).rejects.toThrow(/after 0\.4s, but it is waiting for your answer:[\s\S]*cafe answer T9 Q1[\s\S]*Nothing was cancelled/);
    expect(d.cancelled).toEqual([]);
  });

  it("still cancels on --timeout when no question is waiting", async () => {
    const d = deps({ stream: stuckStream(), api: asking([]) });
    await expect(follow("T9", { orderId: "O9", reportPollMs: 10, timeoutMs: 200 }, d)).rejects.toThrow(/it is cancelled now/);
    expect(d.cancelled).toEqual([{ threadId: "T9", orderId: "O9" }]);
  });

  it("ignores another Order's and a withdrawn clarification", async () => {
    const other = { ...question, threadId: "Q2", parentOrderId: "OTHER" };
    const withdrawn = { ...question, threadId: "Q3", clarification: { ...question.clarification, state: "expired", expiredReason: "parent_cancelled" } };
    const d = deps({ stream: stuckStream(), api: asking([other, withdrawn]) });
    await expect(follow("T9", { orderId: "O9", reportPollMs: 10, timeoutMs: 200 }, d)).rejects.toThrow(/it is cancelled now/);
    expect(d.lines.join("\n")).not.toContain("needs your answer");
  });

  it("on a terminal, an answer typed inline is sent with the clarification's ids", async () => {
    const sent: Array<{ parent: string; child: string; text: string }> = [];
    let fire!: () => void;
    const d = deps({
      stream: stuckStream(),
      api: asking([question]),
      sigint: (fn) => ((fire = fn), () => {}),
      prompt: async () => "yes, both",
      answer: async (parent, child, text) => { sent.push({ parent, child: child.threadId, text }); },
    });
    const run = follow("T9", { orderId: "O9", reportPollMs: 10 }, d);
    const until = Date.now() + 5_000;
    while (!sent.length && Date.now() < until) await new Promise((r) => setTimeout(r, 10));
    expect(sent).toEqual([{ parent: "T9", child: "Q1", text: "yes, both" }]);
    expect(d.lines.join("\n")).toContain("✓ answer sent to worker#1@root");
    fire();
    await run;
  });

  it("a Ctrl-C before the first look still keeps a waiting question (no cancel)", async () => {
    let fire!: () => void;
    const d = deps({ stream: stuckStream(), api: asking([question]), sigint: (fn) => ((fire = fn), () => {}) });
    const run = follow("T9", { orderId: "O9", reportPollMs: 60_000 }, d);
    while (!fire) await new Promise((r) => setImmediate(r));
    fire();
    expect(await run).toBe("working");
    expect(d.cancelled).toEqual([]);
  });

  it("prints each question right above its own inline prompt", async () => {
    const second = { ...question, threadId: "Q2", from: { address: "dev2#1@root" }, clarification: { ...question.clarification, orderId: "QO2", question: "Which branch?" } };
    const events: string[] = [];
    let fire!: () => void;
    const d = deps({
      stream: stuckStream(),
      api: asking([question, second]),
      sigint: (fn) => ((fire = fn), () => {}),
      log: (line: string) => { events.push(`log:${line.split("\n")[0]}`); },
      prompt: async (q) => { events.push(`prompt:${q.trim()}`); return ""; },
      answer: async () => {},
    });
    const run = follow("T9", { orderId: "O9", reportPollMs: 10 }, d);
    const until = Date.now() + 5_000;
    while (events.filter((e) => e.startsWith("prompt:")).length < 2 && Date.now() < until) await new Promise((r) => setTimeout(r, 10));
    expect(events.slice(0, 4)).toEqual([
      "log:? worker#1@root needs your answer: Cover the old syntax too?",
      "prompt:answer worker#1@root now (Enter skips):",
      "log:? dev2#1@root needs your answer: Which branch?",
      "prompt:answer dev2#1@root now (Enter skips):",
    ]);
    fire();
    await run;
  });
});

// #450: `cafe wait`/`follow` judged a relay on its own and called the person's own agent "unverified",
// against the Web, the exact result and the wait header. They all use relayUnverified() now.
describe("follow() says a relay is unverified by the one shared rule (#450)", () => {
  const closed = scriptedStream([{ threadId: "T", orderId: "O", event: { type: "order.closed", status: "done" } }]);
  const run = async (meta: Record<string, unknown>) => {
    const d = deps({
      stream: closed,
      api: async <T>(path: string) => (path === "/api/agents" ? ([] as T) : ({ meta: { orderId: "O", status: "working", from: { address: "claude-code@probe" }, ...meta } } as T)),
    });
    await follow("T", { orderId: "O" }, d).catch(() => undefined);
    return d.lines.filter((l) => l.includes("relay"));
  };
  it("stays quiet for the Home's own person and for a verified agent", async () => {
    expect(await run({ origin: "agent", personSent: true })).toEqual([]);
    expect(await run({ origin: "agent", provenanceVerified: true })).toEqual([]);
  });
  it("still warns about an agent nobody vouches for", async () => {
    expect(await run({ origin: "agent" })).toEqual(["claimed relay (unverified): claude-code@probe"]);
  });
});

// #332 (Round 170): grace ends the wait at the first answer; a member that acknowledged and had not
// answered is `unanswered` in the Thread (one projection), and follow says so instead of "skipped".
describe("follow() names members that had not answered when the question closed", () => {
  const events = [
    { eventId: "E1", threadId: "T9", orderId: "O9", event: { type: "order.replied" as const, agentId: "fast", text: "quick", final: true } },
    { eventId: "E2", threadId: "T9", orderId: "O9", event: { type: "order.closed" as const, status: "done" as const } },
  ];
  const api = async <T>(path: string) => (path === "/api/agents"
    ? [{ agentId: "fast", address: "fast@pc" }, { agentId: "slow", address: "slow@pc" }]
    : path.includes("/result") ? { reports: [] } : path.includes("?parent=") ? []
    : { meta: { orderId: "O9", targetStates: [{ agentId: "fast", state: "replied" }, { agentId: "slow", state: "unanswered" }] } }) as T;

  it("prints a line for each, pointing at the Thread", async () => {
    const d = deps({ stream: scriptedStream(events), api });
    expect(await follow("T9", { orderId: "O9", waitReport: false }, d)).toBe("done");
    expect(d.lines).toContain("… slow@pc had not answered when this question closed; if it answers, the answer is added to the Thread: cafe thread T9");
    expect(d.lines.join("\n")).not.toMatch(/fast@pc had not answered/);
  });

  it("lists them as unanswered in JSON", async () => {
    const d = deps({ stream: scriptedStream(events), api, jsonOut: true });
    await follow("T9", { orderId: "O9", waitReport: false }, d);
    expect(JSON.parse(d.lines.at(-1)!)).toMatchObject({ status: "done", unanswered: ["slow@pc"] });
  });
});

it("points at the question that took the place of the followed one (Round 193)", async () => {
  const stream = scriptedStream([{ threadId: "T", orderId: "O", event: { type: "order.closed", status: "cancelled", replacedBy: "O2" } }]);
  const d = deps({ stream, api: async <T>(path: string) => (path === "/api/agents" || path.includes("?parent=") ? [] : { meta: {}, reports: [] }) as T });
  expect(await follow("T", { orderId: "O" }, d)).toBe("cancelled");
  expect(d.lines.join("\n")).toMatch(/— cancelled\nA newer question took the place of this one\. Follow it with `cafe wait T --order O2`/);
});
