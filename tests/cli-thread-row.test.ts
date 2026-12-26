import { describe, expect, it } from "vitest";
import { formatThreadRow, openQuestionsLine, queuedLine, stampLine, taskStopLines } from "../packages/cli/src/thread-row.ts";

// #143: a notice is fire-and-forget. The Web shows it as "notice sent", but `cafe threads` printed a
// bare status, so a delivered notice read like an ordinary failed conversation.
const row = (over: Record<string, unknown> = {}) => ({
  threadId: "T1", status: "done", kind: "notice", createdAt: 1, from: { address: "cli@h" }, targets: [], summary: "deploy finished", ...over,
});

describe("cafe threads row (#143)", () => {
  it("marks a notice as a notice, not as an unanswered question", () => {
    expect(formatThreadRow(row() as never, new Map())).toContain("notice");
  });

  it.each([
    [{ state: "awaiting" }, "needs your answer"],
    [{ state: "accepted" }, "answer accepted"],
    [{ state: "expired", expiredReason: "parent_cancelled" }, "withdrawn"],
    [{ state: "expired", expiredReason: "parent_deleted" }, "parent record was deleted"],
  ])("shows the projected clarification outcome (%j)", (clarification, label) => {
    const item = row({ kind: "order", turns: 1, clarification: { question: "Which build?", ...clarification } });
    expect(formatThreadRow(item as never, new Map())).toContain(label);
  });

  // #397: a finished parent with a linked question waiting for this person no longer reads "done".
  it("labels a parent whose linked question waits for the person's answer", () => {
    const parent = row({ kind: "order", openQuestions: 2 });
    expect(formatThreadRow(parent as never, new Map())).toContain("needs your answer");
    expect(openQuestionsLine(parent as never)).toBe("2 questions need your answer: cafe thread T1 --children");
    expect(openQuestionsLine(row({ kind: "order" }) as never)).toBeUndefined();
  });

  // #554: the row said "queued" and `cafe thread` said nothing about it.
  it("says that a request waits, and who holds it now", () => {
    const at = (agentId: string, state: string, startedAt?: number) => ({ agentId, state, address: `${agentId}#1@h`, ...(startedAt ? { startedAt } : {}) });
    const waits = row({ kind: "order", status: "working", mode: "unicast", targets: ["dev", "dev2"], targetStates: [at("dev", "declined"), at("dev2", "acked")] });
    const address = (id: string) => `${id}#1@h`;
    expect(formatThreadRow(waits as never, new Map())).toMatch(/^queued .*→ dev2#1@h /);
    expect(queuedLine(waits as never, address)).toBe("queued: starts by itself when dev2#1@h finishes its current work");
    const runs = row({ kind: "order", status: "working", mode: "unicast", targets: ["dev"], targetStates: [at("dev", "acked", 5)] });
    expect(formatThreadRow(runs as never, new Map())).toMatch(/^working /);
    expect(queuedLine(runs as never, address)).toBeUndefined();
  });

  it("leaves an ordinary conversation unchanged", () => {
    const line = formatThreadRow(row({ kind: "order" }) as never, new Map());
    expect(line).not.toContain("notice");
    expect(line).toContain("done");
  });
});

describe("task stop lines (#410)", () => {
  it("says what happened in plain words", () => {
    expect(taskStopLines("T1", { state: "stopped", reasons: [] })).toEqual(["stopped the task in T1: nothing of it is running and nothing new will start"]);
    expect(taskStopLines("T1", { state: "unconfirmed", reasons: [{ code: "outside", who: "dev#1@h" }, { code: "elsewhere", host: "lab" }] })).toEqual([
      "stop requested for the task in T1; nothing new will start, but Cafe cannot confirm everything stopped:",
      "  dev#1@h cannot confirm it stopped (an older Cafe extension or another kind of agent)",
      "  work on Host lab cannot be confirmed from here",
    ]);
  });
});

// Round 165 walkthrough: an agent that went offline showed as its internal ID in `cafe threads`.
describe("cafe threads target column", () => {
  it("names an offline agent by the address its reply recorded, never by its ID", () => {
    const base = { threadId: "T1", status: "done", kind: "order", createdAt: 1, closedAt: 2, from: { id: "cli:x", address: "cli@mac", host: "mac" }, summary: "q" };
    const answered = formatThreadRow({ ...base, targets: ["01AGENT"], replies: [{ agentId: "01AGENT", address: "project-agent#1@mac", text: "a", at: 1 }] } as never, new Map());
    expect(answered).toContain("→ project-agent#1@mac");
    const silent = formatThreadRow({ ...base, targets: ["01AGENT"], replies: [] } as never, new Map());
    expect(silent).toContain("→ an agent no longer online");
    expect(silent).not.toContain("01AGENT");
  });

  // #451: an agent that never replied (offline, removed) is still named by the address its target
  // state, decline or earlier turn recorded — the same rule as `cafe thread` and the Web.
  it.each([
    ["targetStates", { targetStates: [{ agentId: "01AGENT", state: "acked", address: "dev#1@lab" }] }],
    ["declines", { declines: [{ agentId: "01AGENT", address: "dev#1@lab", reason: "busy", at: 1 }] }],
    ["earlierAddresses", { earlierAddresses: [{ agentId: "01AGENT", address: "dev#1@lab" }] }],
  ])("names an offline target from %s", (_source, recorded) => {
    const base = { threadId: "T1", status: "done", kind: "order", createdAt: 1, closedAt: 2, from: { id: "cli:x", address: "cli@mac", host: "mac" }, summary: "q", targets: ["01AGENT"], replies: [] };
    expect(formatThreadRow({ ...base, ...recorded } as never, new Map())).toContain("→ dev#1@lab ");
  });

  it("prefers the online address over a recorded one", () => {
    const base = { threadId: "T1", status: "done", kind: "order", createdAt: 1, closedAt: 2, from: { id: "cli:x", address: "cli@mac", host: "mac" }, summary: "q", targets: ["01AGENT"], replies: [], targetStates: [{ agentId: "01AGENT", state: "acked", address: "dev#1@old" }] };
    expect(formatThreadRow(base as never, new Map([["01AGENT", { address: "dev#1@new" } as never]]))).toContain("→ dev#1@new ");
  });
});

// Walkthrough P3-2: every failed ask to a mistyped name used to read "→ nobody".
describe("a question nobody got", () => {
  const base = { threadId: "T1", kind: "order", createdAt: 1, closedAt: 2, from: { id: "cli:x", address: "cli@mac", host: "mac" }, summary: "q", targets: [], replies: [] };
  it("names the address it was sent to", () => {
    expect(formatThreadRow({ ...base, status: "failed", to: "nobody-here" } as never, new Map())).toContain("cli@mac → nobody-here (not delivered) ");
  });
  it("still says nobody when no name was asked for, and (choosing) while open", () => {
    expect(formatThreadRow({ ...base, status: "failed" } as never, new Map())).toContain("→ nobody ");
    expect(formatThreadRow({ ...base, status: "routing", closedAt: undefined, to: "x" } as never, new Map())).toContain("→ (choosing) ");
  });
});

// Walkthrough P3-5: a follow-up opens with a blank line; its time used to sit alone on that line.
describe("stamping one event line", () => {
  it("keeps a leading blank line first and stamps the text after it", () => {
    expect(stampLine("\n> follow-up from cli@mac: again?\n… routed", "01:46:17")).toBe("\n01:46:17  > follow-up from cli@mac: again?\n… routed");
    expect(stampLine("— done", "01:46:17")).toBe("01:46:17  — done");
  });
  it("puts the time after a speaker heading", () => {
    expect(stampLine("\n## dev#1@lab\nthe answer\n", "01:46:17")).toBe("\n## dev#1@lab  · 01:46:17\nthe answer\n");
    expect(stampLine("\n## dev#1@lab", "t", " ")).toBe("\n## dev#1@lab  · t");
  });
});
