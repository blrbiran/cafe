// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { dictFor, setLang } from "../packages/web/src/i18n.ts";
import { ConversationPage } from "../packages/web/src/pages/Conversation.tsx";
import { openThread } from "../packages/web/src/store.ts";
import { stubApi, thread } from "./web-dom.tsx";

// #410: a task still running after the front door's reply has one Stop task action, and a stopped
// task says how far the stop got, in the person's language.
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const running = thread({ threadId: "front", orderId: "front-order", status: "done", closedAt: 2, summary: "ship it", taskStatus: "working" });

it.each(["en", "zh"] as const)("offers Stop task for delegated work still running and posts the exact Order (%s)", async (lang) => {
  setLang(lang);
  const t = dictFor(lang);
  const api = stubApi({
    "/api/threads/front": { meta: running, events: [], viewer: { cancel: false, stop: true } },
    "/api/threads": [],
    "/api/threads/front/orders/front-order/stop": { threadId: "front", orderId: "front-order", requestedAt: 3, state: "stopping", reasons: [] },
  });
  await act(async () => openThread("front"));
  render(<ConversationPage threadId="front" />);
  fireEvent.click(await screen.findByRole("button", { name: t.stopTask }));
  expect(screen.getByText(t.stopTaskConfirm)).toBeTruthy();
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: t.stopTaskGo })); });
  const call = api.calls.find((c) => c.url.pathname === "/api/threads/front/orders/front-order/stop");
  expect(call?.method).toBe("POST");
  // No thread update was pushed, and GET still serves the pre-stop snapshot.
  expect(screen.getAllByText(t.taskStopping).length).toBeGreaterThan(0);
  expect(screen.queryByRole("button", { name: t.stopTask })).toBeNull();
  expect(call?.headers.get("x-cafe-order-owner")).toMatch(/^[0-9a-f]{64}$/);
  // The detail read asked as this browser, so the daemon could say what it may do.
  expect(api.calls.find((c) => c.url.pathname === "/api/threads/front")?.headers.get("x-cafe-order-owner")).toMatch(/^[0-9a-f]{64}$/);
});

it("keeps the stop receipt over a stale detail that also contains a stop", async () => {
  setLang("en");
  const { taskStopUnconfirmed, taskStopped, stopTask, stopTaskGo } = dictFor("en");
  const base = { threadId: "front", orderId: "front-order", requestedAt: Date.now(), reasons: [] };
  let finish!: (view: unknown) => void;
  let detail = running;
  const stopped = { ...base, state: "stopped" };
  stubApi({
    "/api/threads/front": () => ({ meta: detail, events: [], viewer: { cancel: false, stop: true } }),
    "/api/threads": [],
    "/api/threads/front/orders/front-order/stop": (_url: URL, init?: RequestInit) => init?.method === "POST" ? new Promise((r) => { finish = r; }) : stopped,
  });
  await act(async () => openThread("front"));
  render(<ConversationPage threadId="front" />);
  fireEvent.click(await screen.findByRole("button", { name: stopTask }));
  fireEvent.click(screen.getByRole("button", { name: stopTaskGo }));
  detail = { ...running, taskStop: { ...base, state: "unconfirmed" } };
  await act(async () => openThread("front"));
  expect(screen.getAllByText(taskStopUnconfirmed).length).toBeGreaterThan(0);
  await act(async () => finish(stopped));
  expect(screen.getAllByText(taskStopped).length).toBeGreaterThan(0);
  expect(screen.queryByText(taskStopUnconfirmed)).toBeNull();
});

it("offers no Stop task to a viewer the daemon says may not stop it, and says why (spec 2026-12-19 one person)", async () => {
  setLang("en");
  const t = dictFor("en");
  stubApi({ "/api/threads/front": { meta: running, events: [], viewer: { cancel: false, stop: false } }, "/api/threads": [] });
  await act(async () => openThread("front"));
  render(<ConversationPage threadId="front" />);
  expect(await screen.findByRole("note")).toBeTruthy();
  expect(screen.queryByRole("button", { name: t.stopTask })).toBeNull();
});

it("shows a stop that could not be confirmed, with its reasons, and no second Stop button", async () => {
  setLang("zh");
  const t = dictFor("zh");
  const taskStop = { threadId: "front", orderId: "front-order", requestedAt: 3, state: "unconfirmed" as const, reasons: [{ code: "outside" as const, who: "dev#1@solo" }] };
  stubApi({ "/api/threads/front": { meta: { ...running, taskStop }, events: [] }, "/api/threads": [] });
  await act(async () => openThread("front"));
  render(<ConversationPage threadId="front" />);
  expect(await screen.findByText(t.taskStopUnconfirmed)).toBeTruthy();
  expect(screen.getByText(`· ${t.taskStopReason(taskStop.reasons[0]!)}`)).toBeTruthy();
  expect(screen.queryByRole("button", { name: t.stopTask })).toBeNull();
});
