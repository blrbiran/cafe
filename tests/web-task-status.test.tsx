// @vitest-environment happy-dom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ThreadMeta } from "@cafe/protocol";
import { projectTaskStatus, projectThreadTaskStatus } from "@cafe/protocol";
import { dictFor, setLang } from "../packages/web/src/i18n.ts";
import { bucketOf, outcome } from "../packages/web/src/outcome.ts";
import { FeedPage } from "../packages/web/src/pages/Feed.tsx";
import type { Filter } from "../packages/web/src/route.ts";
import { mergeProjectedMeta, refreshStore } from "../packages/web/src/store.ts";
import { snapshot, stubApi } from "./web-dom.tsx";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** The Feed as a person sees it with this one Thread: its card, the card's status pill, and the list it sits in. */
async function feedCard(meta: ThreadMeta, lang: "zh" | "en", filter: Filter = "all") {
  setLang(lang);
  stubApi({ "/api/snapshot": snapshot({ threads: [meta] }), "/api/channels": [], "/api/teams": [] });
  await act(async () => refreshStore());
  render(<FeedPage filter={filter} channel="default" />);
  const card = screen.getByRole("link", { name: new RegExp(`^${meta.summary} — `) });
  const pill = card.querySelector(".pill") as HTMLElement;
  return { card, pill, list: card.closest("section")!.querySelector("h2")!.textContent };
}

const parent = (overrides: Partial<ThreadMeta> = {}): ThreadMeta => ({
  threadId: "parent",
  orderId: "parent-order",
  kind: "order",
  from: { id: "cli:owner", address: "cli@solo", host: "solo" },
  origin: "human",
  targets: ["lead"],
  status: "done",
  summary: "human task",
  summaryTurn: 1,
  createdAt: 1,
  file: "/sessions/parent.jsonl",
  turns: 1,
  replies: [{ agentId: "lead", address: "lead@solo", text: "delegated", at: 2 }],
  declines: [],
  ...overrides,
});

const child = (overrides: Partial<ThreadMeta> = {}): ThreadMeta => ({
  threadId: "child",
  orderId: "child-order",
  kind: "order",
  channel: "default",
  parentThreadId: "parent",
  parentOrderId: "parent-order",
  from: { id: "lead-id", address: "lead@solo", host: "solo" },
  origin: "agent",
  targets: ["dev"],
  status: "working",
  summary: "implementation",
  summaryTurn: 1,
  createdAt: 3,
  file: "/sessions/child.jsonl",
  turns: 1,
  replies: [],
  declines: [],
  ...overrides,
});

describe("projectTaskStatus", () => {
  it("reports working while a linked child is open, even if the parent Order is terminal", () => {
    expect(projectTaskStatus(parent({ status: "failed" }), [child()])).toBe("working");
  });

  it("reports unknown for a partial view when visible linked work is already closed", () => {
    expect(projectTaskStatus(parent(), [child({ status: "done", closedAt: 10 })], true)).toBe("unknown");
  });

  it("still reports working when a partial view shows a running child", () => {
    expect(projectTaskStatus(parent(), [child()], true)).toBe("working");
  });

  it("does not label an ordinary conversation unknown when its child view is partial", () => {
    expect(projectTaskStatus(parent(), [], true)).toBeUndefined();
  });

  it("ignores children linked to a prior parent Order turn", () => {
    expect(projectTaskStatus(parent(), [child({ parentOrderId: "previous-order" })])).toBeUndefined();
  });

  it("does not count a human clarification as delegated work", () => {
    expect(projectTaskStatus(parent(), [child({ clarification: { orderId: "clarification", question: "need a choice?" } })])).toBeUndefined();
  });

  it("tracks an accepted clarification continuation against its exact parent Order", () => {
    const continuation = child({ turns: 2, clarification: { orderId: "clarification", question: "need a choice?", acknowledged: true } });
    const finished = { ...continuation, status: "done" as const };
    expect(projectTaskStatus(parent(), [continuation])).toBe("working");
    expect(projectTaskStatus(parent(), [finished])).toBe("awaiting_report");
    expect(projectTaskStatus(parent({ reportedOrderId: "previous-order" }), [finished])).toBe("awaiting_report");
    expect(projectTaskStatus(parent({ reportedOrderId: "parent-order" }), [finished])).toBe("done");
    expect(projectTaskStatus(parent(), [finished], true)).toBe("unknown");
    expect(projectTaskStatus(parent({ status: "cancelled" }), [continuation])).toBe("cancelled");
    expect(projectTaskStatus(parent({ status: "failed" }), [continuation])).toBe("failed");
    expect(projectTaskStatus(parent(), [{ ...finished, parentOrderId: "previous-order" }])).toBeUndefined();
  });

  it("waits for a report after agent work closes and marks the exact reported Order done", () => {
    const closedChild = child({ status: "done", closedAt: 10 });
    expect(projectTaskStatus(parent(), [closedChild])).toBe("awaiting_report");
    expect(projectTaskStatus(parent({ reportedOrderId: "parent-order" }), [closedChild])).toBe("done");
    expect(projectTaskStatus(parent({ reportedOrderId: "previous-order" }), [closedChild])).toBe("awaiting_report");
  });

  // v4-22 rev.3 (r49): an Agent asker waits for the report too; it reaches the Agent since v4-22.
  it("waits for the report when an Agent asked and the delegated child closed", () => {
    const agentParent = parent({ from: { id: "front-door", address: "front-door@solo", host: "solo" }, origin: "agent" });
    expect(projectTaskStatus(agentParent, [child({ status: "done", closedAt: 10 })])).toBe("awaiting_report");
    expect(projectTaskStatus({ ...agentParent, reportedOrderId: agentParent.orderId }, [child({ status: "done", closedAt: 10 })])).toBe("done");
  });

  it("uses done after an owner-created child closes without requiring a front-door report", () => {
    expect(projectTaskStatus(parent(), [child({ from: { id: "cli:owner", address: "cli@solo", host: "solo" }, origin: "human", status: "done", closedAt: 10 })])).toBe("done");
  });

  it("preserves projected parent state when an event supplies raw metadata for the same Order", () => {
    const previous = parent({ taskStatus: "working", pendingChildren: 1, childrenPartial: false });
    const incoming = parent({ status: "done", taskStatus: undefined, pendingChildren: undefined, childrenPartial: undefined });
    expect(mergeProjectedMeta(previous, incoming, "raw")).toMatchObject({ status: "done", taskStatus: "working", pendingChildren: 1, childrenPartial: false });
  });

  it("keeps open questions across a raw push, and drops them when a projected read reports none (#397)", () => {
    const previous = parent({ openQuestions: 1 });
    expect(mergeProjectedMeta(previous, parent(), "raw").openQuestions).toBe(1);
    expect(mergeProjectedMeta(previous, parent(), "projected").openQuestions).toBeUndefined();
  });

  it("keeps the task stop state across a raw push (#410)", () => {
    const taskStop = { threadId: "t", orderId: "o", requestedAt: 1, state: "stopping" as const, reasons: [] };
    const previous = parent({ taskStop });
    expect(mergeProjectedMeta(previous, parent(), "raw").taskStop).toEqual(taskStop);
    expect(mergeProjectedMeta(previous, parent(), "projected").taskStop).toBeUndefined();
  });

  it("clears a stale projection when a complete projected response reports none", () => {
    const previous = parent({ taskStatus: "awaiting_report", reportedOrderId: "parent-order" });
    const incoming = parent({ status: "done", taskStatus: undefined, pendingChildren: 0, childrenPartial: false });
    expect(mergeProjectedMeta(previous, incoming, "projected").taskStatus).toBeUndefined();
  });

  it("preserves or marks unknown when the projected view is partial", () => {
    const previous = parent({ taskStatus: "working", pendingChildren: 1, childrenPartial: false });
    const partial = parent({ status: "done", taskStatus: undefined, pendingChildren: undefined, childrenPartial: true });
    expect(mergeProjectedMeta(previous, partial, "projected").taskStatus).toBe("working");
    expect(mergeProjectedMeta(undefined, partial, "projected").taskStatus).toBe("unknown");
  });

  it("drops a prior task projection when a new parent Order turn starts", () => {
    const previous = parent({ taskStatus: "awaiting_report", reportedOrderId: "parent-order" });
    const next = parent({ orderId: "next-order", taskStatus: undefined, reportedOrderId: undefined });
    expect(mergeProjectedMeta(previous, next, "projected").taskStatus).toBeUndefined();
  });

  it.each([
    ["working", "Delegated work is still running", "info", "active"],
    // #237: "needs a report" is not "in progress", so it leaves the active bucket.
    ["awaiting_report", "Work is done; the front door has not reported yet — ask it to report, or close this", "warn", "needs_report"],
    ["unknown", "Task status is incomplete in this view", "warn", "active"],
  ] as const)("shows parent taskStatus %s on a completed Order", async (taskStatus, text, tone, bucket) => {
    const meta = parent({ threadId: `parent-${taskStatus}`, summary: `human task ${taskStatus}`, taskStatus, pendingChildren: 0 });
    const labels = dictFor("en");
    expect(bucketOf(meta)).toBe(bucket);
    expect(outcome(labels, meta, {}, undefined, 10)).toMatchObject({ text, tone });
    // On the Feed card: the same wording and tone, and "needs a report" is filed under its own
    // filter instead of In progress.
    const { pill, list } = await feedCard(meta, "en", bucket === "needs_report" ? "needs_report" : "all");
    expect(pill.textContent).toBe(text);
    expect(pill.dataset.tone).toBe(tone);
    expect(list).toBe(bucket === "active" ? labels.inProgress : labels.recent);
  });

  it.each(["zh", "en"] as const)("uses task labels from the %s dictionary", async (lang) => {
    const labels = dictFor(lang);
    const metas = {
      working: parent({ threadId: `w-${lang}`, summary: "task working", taskStatus: "working" }),
      // Children already done, no report yet (#237): the honest "done but unreported" wording.
      waiting: parent({ threadId: `a-${lang}`, summary: "task waiting", taskStatus: "awaiting_report", pendingChildren: 0 }),
      // Children still running: the older "waiting" wording is still correct.
      waitingRunning: parent({ threadId: `r-${lang}`, summary: "task waiting running", taskStatus: "awaiting_report", pendingChildren: 2 }),
      unknown: parent({ threadId: `u-${lang}`, summary: "task unknown", taskStatus: "unknown" }),
    };
    const expected = lang === "zh"
      ? { working: "子任务仍在进行", waiting: "子任务已完成，但前门还没汇报；可让前门补报，或直接关闭", waitingRunning: "子任务已完成，等待前门汇报", unknown: "此视图中的子任务状态不完整" }
      : { working: "Delegated work is still running", waiting: "Work is done; the front door has not reported yet — ask it to report, or close this", waitingRunning: "Delegated work finished; waiting for the front-door report", unknown: "Task status is incomplete in this view" };
    for (const key of Object.keys(metas) as (keyof typeof metas)[]) {
      expect(outcome(labels, metas[key], {}, undefined, 10).text, key).toBe(expected[key]);
      const { pill } = await feedCard(metas[key], lang, "all");
      expect(pill.textContent, key).toBe(expected[key]);
      cleanup();
    }
  });
});

describe("notice outcome", () => {
  const notice = (overrides: Partial<ThreadMeta> = {}) => parent({ kind: "notice", replies: [], ...overrides });

  it("does not bucket a delivered notice as unanswered", () => {
    expect(bucketOf(notice())).toBe("notice");
  });

  it("shows a delivered notice without a danger tone", () => {
    const labels = dictFor("en");
    expect(outcome(labels, notice(), {}, undefined, 10)).toEqual({ tone: "ok", text: labels.noticeSent });
  });

  it("keeps an ordinary Order without replies unanswered", () => {
    expect(bucketOf(parent({ replies: [] }))).toBe("unanswered");
  });
});

describe("projectThreadTaskStatus", () => {
  const followUp = (overrides: Partial<ThreadMeta> = {}) => parent({ orderId: "turn-2", status: "done", ...overrides });

  it("keeps working for an open child from an earlier turn", () => {
    expect(projectThreadTaskStatus(followUp(), [
      child({ parentOrderId: "turn-1", status: "working" }),
    ])).toBe("working");
  });

  // #219: a follow-up used to erase the task entirely. It now keeps the whole-thread view, so an
  // earlier turn's finished child still owes its front-door report.
  it("keeps the earlier turn's task visible across a follow-up (#219)", () => {
    expect(projectThreadTaskStatus(followUp(), [
      child({ parentOrderId: "turn-1", status: "done", closedAt: 9 }),
    ])).toBe("awaiting_report");
  });

  it("uses the latest turn's own child for awaiting_report", () => {
    const p = followUp({ reportedOrderId: undefined });
    expect(projectThreadTaskStatus(p, [
      child({ parentOrderId: "turn-2", status: "done", closedAt: 9, origin: "agent" }),
    ])).toBe("awaiting_report");
  });

  it("reports unknown for a partial view with visible closed children", () => {
    expect(projectThreadTaskStatus(followUp(), [
      child({ parentOrderId: "turn-2", status: "done", closedAt: 9 }),
    ], true)).toBe("unknown");
  });

  it("reports working for a partial view with a visible open child", () => {
    expect(projectThreadTaskStatus(followUp(), [
      child({ parentOrderId: "turn-2", status: "working" }),
    ], true)).toBe("working");
  });

  it("does not count an unanswered clarification as delegated work", () => {
    expect(projectThreadTaskStatus(followUp(), [
      child({ parentOrderId: "turn-1", status: "working", clarification: { orderId: "c", question: "?" }, turns: 1 }),
    ])).toBeUndefined();
  });

  it("counts an answered clarification continuation", () => {
    expect(projectThreadTaskStatus(followUp(), [
      child({ parentOrderId: "turn-1", status: "working", clarification: { orderId: "c", question: "?" }, turns: 2 }),
    ])).toBe("working");
  });
});

describe("channel outcomes", () => {
  it("counts terminal Threads by outcome for a health view (#190)", async () => {
    const { mkdtempSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { Store } = await import("../packages/daemon/src/store.ts");
    const store = new Store(mkdtempSync(join(tmpdir(), "cafe-outcomes-")));
    const put = (id: string, status: string) => store.putThread({
      threadId: id, orderId: `o-${id}`, kind: "order", channel: "ops",
      from: { id: "cli:x", address: "cli@x", host: "x" }, targets: [], status: status as never,
      summary: id, summaryTurn: 1, createdAt: 1, file: store.threadFile(id, 1), turns: 1, replies: [], declines: [],
    });
    put("a", "done");
    put("b", "failed");
    put("c", "working");
    expect(store.threads.channelOutcomes().get("ops")).toEqual({ done: 1, failed: 1, cancelled: 0, open: 1 });
  });
});

describe("clarification answerability (#244)", () => {
  const clarify = (overrides: Partial<ThreadMeta> = {}): ThreadMeta =>
    parent({ status: "done", replies: [], targets: [], clarification: { orderId: "q", question: "1024 or 1000?" }, ...overrides });

  it("keeps an answerable clarification in progress", () => {
    expect(bucketOf(clarify({ clarification: { orderId: "q", question: "?", state: "awaiting" } }))).toBe("active");
  });

  it("treats a missing state as an older daemon and keeps today's behaviour", () => {
    expect(bucketOf(clarify())).toBe("active");
  });

  it("moves an expired clarification out of In progress", () => {
    const meta = clarify({ clarification: { orderId: "q", question: "?", state: "expired" } });
    expect(bucketOf(meta)).toBe("expired");
    expect(outcome(dictFor("en"), meta, {}, undefined, 10)).toEqual({
      tone: "warn",
      text: dictFor("en").clarificationExpired,
    });
  });

  it("files a clarification withdrawn by a cancelled task under Cancelled, not Needs attention (#294)", () => {
    const meta = clarify({ clarification: { orderId: "q", question: "?", state: "expired", expiredReason: "parent_cancelled" } });
    expect(bucketOf(meta)).toBe("cancelled");
    expect(outcome(dictFor("en"), meta, {}, undefined, 10)).toEqual({ tone: "warn", text: dictFor("en").clarificationWithdrawn });
  });

  it("shows an accepted clarification even before the new turn is visible (#397)", () => {
    const meta = clarify({ clarification: { orderId: "q", question: "?", state: "accepted" } });
    expect(bucketOf(meta)).toBe("answered");
    expect(outcome(dictFor("en"), meta, {}, undefined, 10).text).toBe(dictFor("en").clarificationAccepted);
  });

  it("leaves an answered clarification (turns > 1) unaffected", () => {
    const meta = clarify({ turns: 2, clarification: { orderId: "q", question: "?", state: "accepted" }, replies: [{ agentId: "lead", address: "lead@solo", text: "1024", at: 3 }] });
    expect(bucketOf(meta)).toBe("answered");
  });
});

describe("clarification state survives a raw Thread push (#244)", () => {
  it("keeps the projected expired state when a live event carries no derived state", () => {
    const previous = parent({ clarification: { orderId: "q", question: "?", state: "expired" } });
    const raw = parent({ clarification: { orderId: "q", question: "?" } });
    expect(mergeProjectedMeta(previous, raw, "raw").clarification?.state).toBe("expired");
  });

  it("retains a committed answer across a partial stale copy of the same question (#397)", () => {
    const prior = parent({ clarification: { orderId: "q", question: "?", state: "accepted" } });
    const stale = parent({ clarification: { orderId: "q", question: "?", state: "awaiting" }, childrenPartial: true });
    expect(mergeProjectedMeta(prior, stale, "projected").clarification?.state).toBe("accepted");
    const different = { ...stale, clarification: { orderId: "different", question: "??", state: "awaiting" as const } };
    expect(mergeProjectedMeta(prior, different, "projected").clarification?.state).toBe("awaiting");
  });

  it("keeps the exact parent-deletion reason across a raw push (#401)", () => {
    const previous = parent({ status: "done", clarification: { orderId: "q", question: "?", state: "expired", expiredReason: "parent_deleted" } });
    const raw = { ...previous, clarification: { orderId: "q", question: "?" } };
    const projected = mergeProjectedMeta(previous, raw, "raw");
    expect(projected.clarification?.expiredReason).toBe("parent_deleted");
    expect(bucketOf(projected)).toBe("expired");
    expect(outcome(dictFor("en"), projected, {}, undefined, 10).text).toContain("parent record was deleted");
  });

  it("does not invent a state for a Thread that never had one", () => {
    const raw = parent({ clarification: { orderId: "q", question: "?" } });
    expect(mergeProjectedMeta(undefined, raw, "raw").clarification?.state).toBeUndefined();
  });
});
