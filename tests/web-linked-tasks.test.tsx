// @vitest-environment happy-dom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { dictFor, setLang } from "../packages/web/src/i18n.ts";
import { ConversationPage } from "../packages/web/src/pages/Conversation.tsx";
import { openThread } from "../packages/web/src/store.ts";
import { stubApi, thread } from "./web-dom.tsx";

// #201: the "Linked tasks" card shared the i18n key `clarifications` with the clarification card,
// so the two could not be worded differently, and a 160-char child summary looked like a conclusion.
const parent = thread({ threadId: "parent", orderId: "parent-order", summary: "ship the release" });
const child = (id: string, summary: string) =>
  thread({ threadId: id, orderId: `${id}-order`, parentThreadId: "parent", parentOrderId: "parent-order", origin: "agent", status: "done", summary });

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
  const heading = await screen.findByRole("heading", { name: t.linkedTasks(2) });
  return { t, card: heading.closest("section")! };
}

describe("linked-task wording (#201)", () => {
  it("has its own heading, not the clarification key", async () => {
    expect(dictFor("zh").linkedTasks(2)).toBe("子任务（2）");
    expect(dictFor("en").linkedTasks(2)).toBe("Linked tasks (2)");
    // The two keys are worded differently in zh, so the rendered heading tells them apart.
    const { card } = await renderConversation("zh");
    expect(screen.queryByRole("heading", { name: dictFor("zh").clarifications(2) })).toBeNull();
    const links = [...card.querySelectorAll("a")].map((a) => [a.textContent, a.getAttribute("href")]);
    expect(links).toEqual([
      [`build the package${dictFor("zh").linkedStatus.done}`, "#/threads/c1"],
      [`run the smoke test${dictFor("zh").linkedStatus.done}`, "#/threads/c2"],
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
