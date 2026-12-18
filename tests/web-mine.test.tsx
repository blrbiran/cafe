// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { dictFor, setLang } from "../packages/web/src/i18n.ts";
import { FeedPage } from "../packages/web/src/pages/Feed.tsx";
import { MinePage } from "../packages/web/src/pages/Mine.tsx";
import { refreshInbox, refreshStore } from "../packages/web/src/store.ts";
import { snapshot, stubApi, thread } from "./web-dom.tsx";

/** Spec 2026-12-19 one person §4.4: the Web's "Mine" view over `/api/inbox`. */
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const parent = thread({ threadId: "p1", orderId: "p1-o", summary: "ship the release", channel: "ops" });
const question = thread({ threadId: "q1", orderId: "q1-o", parentThreadId: "p1", parentOrderId: "p1-o", origin: "agent",
  from: { id: "dev-1", address: "dev@solo", host: "solo" }, summary: "Which branch?", status: "done",
  clarification: { orderId: "q1-o", question: "Which branch?\nmain or next", state: "awaiting" } });

it("lists the questions first, then the conversations, with paging and the partial note", async () => {
  setLang("en");
  const t = dictFor("en");
  const api = stubApi({
    "/api/snapshot": snapshot(),
    "/api/channels": [],
    "/api/teams": [],
    "/api/inbox": (url: URL) => url.searchParams.get("cursor")
      ? { questions: [], threads: [thread({ threadId: "older", orderId: "older-o", summary: "older work" })], hasMore: false }
      : { questions: [{ parent, question }], questionsOmitted: 2, threads: [parent], hasMore: true, nextCursor: "5:p1", partial: true },
  });
  await act(async () => { await refreshStore(); await refreshInbox(); });
  render(<MinePage />);
  expect(screen.getByRole("heading", { name: t.mineQuestions(3) })).toBeTruthy();
  expect(screen.getByText("Which branch?")).toBeTruthy();
  expect(screen.queryByText(/main or next/)).toBeNull();
  expect(screen.getByRole("link", { name: t.mineAnswerIt }).getAttribute("href")).toBe("#/threads/p1?channel=ops");
  expect(screen.getByText(t.mineQuestionsOmitted(2))).toBeTruthy();
  expect(screen.getByText(t.minePartial)).toBeTruthy();
  expect(api.calls.find((c) => c.url.pathname === "/api/inbox")?.headers.get("x-cafe-order-owner")).toMatch(/^[0-9a-f]{64}$/);
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: t.mineLoadMore })); });
  expect(await screen.findByText("older work")).toBeTruthy();
  expect(screen.queryByRole("button", { name: t.mineLoadMore })).toBeNull();
  expect(api.calls.at(-1)?.url.searchParams.get("cursor")).toBe("5:p1");
  // A refresh of the head keeps the loaded page.
  await act(async () => { await refreshInbox(); });
  expect(screen.getByText("older work")).toBeTruthy();
});

it("points the Feed at the questions waiting for this viewer", async () => {
  setLang("zh");
  const t = dictFor("zh");
  stubApi({
    "/api/snapshot": snapshot(),
    "/api/channels": [],
    "/api/teams": [],
    "/api/inbox": { questions: [{ parent, question }], threads: [parent], hasMore: false },
  });
  await act(async () => { await refreshStore(); await refreshInbox(); });
  render(<FeedPage filter="all" channel="default" />);
  expect(screen.getByRole("link", { name: t.mineBanner(1) }).getAttribute("href")).toBe("#/mine");
});

it("says a plain-HTTP page has no Mine view, and sends no owner key there", async () => {
  setLang("en");
  const t = dictFor("en");
  vi.stubGlobal("location", new URL("http://192.168.1.20:4777/#/mine"));
  const api = stubApi({ "/api/snapshot": snapshot(), "/api/channels": [], "/api/teams": [], "/api/inbox": { questions: [], threads: [], hasMore: false } });
  await act(async () => { await refreshInbox(); });
  render(<MinePage />);
  expect(screen.getByText(t.mineKeyless)).toBeTruthy();
  expect(api.count("/api/inbox")).toBe(0);
});
