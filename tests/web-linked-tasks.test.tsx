// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { dictFor, setLang } from "../packages/web/src/i18n.ts";
import { ConversationPage } from "../packages/web/src/pages/Conversation.tsx";
import { openThread } from "../packages/web/src/store.ts";
import { stubApi, thread } from "./web-dom.tsx";
import { order } from "./fixtures/envelopes.ts";

// #201: the "Linked tasks" card shared the i18n key `clarifications` with the clarification card,
// so the two could not be worded differently, and a 160-char child summary looked like a conclusion.
const parent = thread({ threadId: "parent", orderId: "parent-order", summary: "ship the release" });
const child = (id: string, summary: string) =>
  thread({ threadId: id, orderId: `${id}-order`, parentThreadId: "parent", parentOrderId: "parent-order", origin: "agent", status: "done", summary, replies: [{ agentId: "dev", address: "dev#1@solo", text: `${summary}: ok`, at: 2 }] });

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function renderConversation(lang: "zh" | "en") {
  setLang(lang);
  stubApi({
    "/api/threads/parent": { meta: parent, events: [] },
    "/api/threads": (url: URL) => url.searchParams.get("parent") === "parent"
      ? { children: [child("c1", "build the package"), child("c2", "run the smoke test")], partial: false }
      : [],
  });
  await act(async () => openThread("parent"));
  render(<ConversationPage threadId="parent" />);
  const t = dictFor(lang);
  // Finished tasks are folded: the answers of this conversation come first (#568).
  const heading = await screen.findByRole("heading", { name: t.linkedTasks(2) });
  expect(screen.queryByText("build the package")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: t.linkedTasks(2) }));
  return { t, card: heading.closest("section")! };
}

it("offers one reply form for an awaiting clarification and none for an accepted one (#397)", async () => {
  setLang("en");
  const t = dictFor("en");
  const pending = { ...child("q1", "Pending"), clarification: { orderId: "q1-order", question: "Which branch?", state: "awaiting" } };
  const accepted = { ...child("q2", "Accepted"), clarification: { orderId: "q2-order", question: "Which release?", state: "accepted" } };
  stubApi({
    "/api/threads/parent": { meta: parent, events: [] },
    // Spec 2026-12-19 one person §4.3: the daemon names the questions this browser can answer.
    "/api/threads": { children: [pending, accepted], partial: false, answerable: ["q1"] },
  });
  await act(async () => openThread("parent"));
  render(<ConversationPage threadId="parent" />);
  await screen.findByText("Which release?");
  const replies = screen.getAllByRole("textbox", { name: t.clarificationReply });
  expect(replies).toHaveLength(1);
  fireEvent.click(screen.getByRole("button", { name: "Answer question" }));
  expect(document.activeElement).toBe(replies[0]);
  expect(screen.getByText((text) => text.startsWith(t.clarificationAccepted))).toBeTruthy();
  expect(screen.getByText((text) => text.startsWith(t.needsHuman))).toBeTruthy();
});

it("offers no reply form for a question this browser cannot answer, and says why", async () => {
  setLang("en");
  const t = dictFor("en");
  const pending = { ...child("q1", "Pending"), clarification: { orderId: "q1-order", question: "Which branch?", state: "awaiting" } };
  stubApi({
    "/api/threads/parent": { meta: parent, events: [] },
    "/api/threads": { children: [pending], partial: false, answerable: [] },
  });
  await act(async () => openThread("parent"));
  render(<ConversationPage threadId="parent" />);
  await screen.findByText("Which branch?");
  expect(screen.queryByRole("textbox", { name: t.clarificationReply })).toBeNull();
  expect(screen.queryByRole("button", { name: "Answer question" })).toBeNull();
  expect(screen.getByText((text) => text.startsWith(t.waitingPerson))).toBeTruthy();
  expect(screen.getByRole("note")).toBeTruthy();
});

it.each(["accepted", "expired"] as const)("reads an %s clarification accurately in its own conversation (#397)", async (state) => {
  setLang("en");
  const t = dictFor("en");
  const id = `q-${state}`;
  const q = thread({ threadId: id, orderId: `${id}-order`, clarification: { orderId: `${id}-order`, question: "Which release?", state } });
  const event = { eventId: `routed-${id}`, threadId: q.threadId, orderId: q.orderId, host: "solo", at: 3,
    event: { type: "order.routed", decision: { needsHuman: true, targets: [], candidates: [], mode: "unicast", reason: "clarification", router: "rules" } } };
  stubApi({ [`/api/threads/${id}`]: { meta: q, events: [event] }, "/api/threads": [] });
  await act(async () => openThread(q.threadId));
  render(<ConversationPage threadId={q.threadId} />);
  expect(screen.queryByText(t.needsHuman)).toBeNull();
  expect(screen.getByText(state === "accepted" ? t.clarificationAccepted : t.clarificationExpired)).toBeTruthy();
});

describe("linked-task wording (#201)", () => {
  it("has its own heading, not the clarification key", async () => {
    expect(dictFor("zh").linkedTasks(2)).toBe("子任务（2）");
    expect(dictFor("en").linkedTasks(2)).toBe("Linked tasks (2)");
    // The two keys are worded differently in zh, so the rendered heading tells them apart.
    const { card } = await renderConversation("zh");
    expect(screen.queryByRole("heading", { name: dictFor("zh").clarifications(2) })).toBeNull();
    const links = [...card.querySelectorAll("a")].map((a) => [a.textContent, a.getAttribute("href")]);
    expect(links).toEqual([
      ["build the package", "#/threads/c1"],
      ["run the smoke test", "#/threads/c2"],
    ]);
  });

  it("says a linked card is a summary, not the conclusion", async () => {
    expect(dictFor("zh").linkedTaskSummaryNote).toContain("摘要");
    expect(dictFor("en").linkedTaskSummaryNote.toLowerCase()).toContain("summary");
    for (const lang of ["en", "zh"] as const) {
      const { t, card } = await renderConversation(lang);
      expect(card.contains(screen.getByText(t.linkedTaskSummaryNote))).toBe(true);
      cleanup();
    }
  });
});

// #568: one team request with seven tasks filled nine screens; its status stood in four places and
// each finished task was listed among the answers and again among the tasks.
describe("what the conversation page shows first (#568)", () => {
  const event = (n: number, e: object) => ({ eventId: `e${n}`, threadId: "parent", orderId: "parent-order", host: "solo", at: n, event: e });
  const events = [
    event(1, { type: "order.created", order: order({ orderId: "parent-order", threadId: "parent", body: "ship the release" }), decision: { targets: ["orch"], mode: "unicast", reason: "r", router: "explicit", candidates: [] } }),
    event(2, { type: "order.acked", agentId: "orch" }),
    event(3, { type: "order.replied", agentId: "orch", text: "Handed out.", final: true }),
    event(4, { type: "subthread.closed", childThreadId: "c1", childOrderId: "c1-order", status: "done", summary: "build the package", lastReply: { agentId: "dev", text: "packed" } }),
  ];
  const meta = thread({ ...parent, targets: ["orch"], targetStates: [{ agentId: "orch", state: "replied", address: "orch#1@solo" }], replies: [{ agentId: "orch", address: "orch#1@solo", text: "Handed out.", at: 3 }] });
  const show = async (children: object[]) => {
    setLang("en");
    stubApi({ "/api/threads/parent": { meta, events }, "/api/threads": { children, partial: false, answerable: [] } });
    await act(async () => openThread("parent"));
    render(<ConversationPage threadId="parent" />);
    return dictFor("en");
  };

  it("says the status once, and keeps finished tasks out of the answers", async () => {
    const t = await show([child("c1", "build the package")]);
    await screen.findByRole("button", { name: t.linkedTasks(1) });
    expect(screen.getAllByText((text) => text.startsWith(t.answeredBy("orch")))).toHaveLength(1);
    expect(screen.getByText("Handed out.")).toBeTruthy();
    expect(screen.queryByText(/packed/)).toBeNull();
    expect(screen.queryByText(new RegExp(t.linkedEnded("done")))).toBeNull();
    // The process log still has the event.
    fireEvent.click(screen.getByRole("button", { name: t.processShow }));
    expect(screen.getByText(`${t.linkedEnded("done")} · build the package`)).toBeTruthy();
  });

  it("opens the tasks by itself when one ended without an answer", async () => {
    const t = await show([child("c1", "build the package"), { ...child("c2", "run the smoke test"), status: "failed", replies: [] }]);
    const button = await screen.findByRole("button", { name: `${t.linkedTasks(2)} · ${t.linkedComplete(1)} · ${t.linkedUnanswered(1)}` });
    expect(screen.getByText("run the smoke test")).toBeTruthy();
    fireEvent.click(button);
    expect(screen.queryByText("run the smoke test")).toBeNull();
  });

  it("keeps how a piece ended in the request that a later one continued", async () => {
    setLang("en");
    const t = dictFor("en");
    const failed = { ...events[3]!, event: { ...events[3]!.event, status: "failed" } };
    const next = { eventId: "n1", threadId: "parent", orderId: "o2", host: "solo", at: 9, event: { type: "order.created", order: order({ orderId: "o2", threadId: "parent", body: "try again", turn: 2 }), decision: { targets: ["orch"], mode: "unicast", reason: "r", router: "followup", candidates: [] } } };
    stubApi({ "/api/threads/parent": { meta: { ...meta, orderId: "o2", turns: 2, status: "working", replies: [], targetStates: [{ agentId: "orch", state: "acked", startedAt: 9 }] }, events: [...events.slice(0, 3), failed, next] },
      "/api/threads": { children: [{ ...child("c1", "build the package"), parentOrderId: "o2", status: "working", turns: 2 }], partial: false, answerable: [] } });
    await act(async () => openThread("parent"));
    render(<ConversationPage threadId="parent" />);
    fireEvent.click(await screen.findByRole("button", { name: `${t.linkedTasks(1)} · ${t.linkedUnanswered(1)}` }));
    expect(screen.getByText(t.linkedEnded("failed"))).toBeTruthy();
    expect(await screen.findByRole("button", { name: `${t.linkedTasks(1)} · ${t.linkedRunning(1)}` })).toBeTruthy();
  });

  it("names whoever did not answer when several were asked", async () => {
    setLang("en");
    const t = dictFor("en");
    stubApi({ "/api/threads/parent": { meta: { ...meta, targets: ["orch", "b", "c"], targetStates: [...meta.targetStates!, { agentId: "b", state: "failed", address: "b#1@solo" }, { agentId: "c", state: "unanswered", address: "c#1@solo" }] }, events }, "/api/threads": { children: [], partial: false } });
    await act(async () => openThread("parent"));
    render(<ConversationPage threadId="parent" />);
    expect(await screen.findByText(t.noAnswerFrom("b, c"))).toBeTruthy();
  });

  it("folds a settled question to one line", async () => {
    const t = await show([{ ...child("q", "Which?"), clarification: { orderId: "q-order", question: "Which branch?", state: "accepted" } }]);
    const fold = (await screen.findByText("Which branch?")).closest("details")!;
    expect(fold.open).toBe(false);
    expect(fold.querySelector("summary")!.textContent).toContain(t.clarificationAccepted);
  });
});
