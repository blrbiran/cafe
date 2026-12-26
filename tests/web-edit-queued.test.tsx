// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ThreadEventBody } from "@cafe/protocol";
import { dictFor, setLang } from "../packages/web/src/i18n.ts";
import { ConversationPage } from "../packages/web/src/pages/Conversation.tsx";
import { openThread } from "../packages/web/src/store.ts";
import { stubApi, thread } from "./web-dom.tsx";
import { order } from "./fixtures/envelopes.ts";

const t = dictFor("en");
beforeEach(() => setLang("en"));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const decision = { targets: ["dev"], mode: "unicast" as const, reason: "r", router: "explicit" as const, candidates: [] };
const event = (n: number, orderId: string, body: ThreadEventBody, threadId = "q") => ({ eventId: `${threadId}${n}`, threadId, orderId, host: "h", at: n, event: body });
const asked = (id: string, body: string, turn = 1, threadId = "q") => order({ orderId: id, threadId, body, turn, attachments: [{ id: "f", name: "spec.txt", mime: "text/plain", size: 4, sha256: "x" }] });
const queuedEvents = (threadId = "q") => [
  event(1, "o1", { type: "order.created", order: asked("o1", "dark theme", 1, threadId), decision }, threadId),
  event(2, "o1", { type: "order.replied", agentId: "dev", text: "behind the parser", final: false, queued: true }, threadId),
];
const meta = (over = {}) => thread({ threadId: "q", orderId: "o1", status: "working", summary: "dark theme", mode: "unicast", targetStates: [{ agentId: "dev", state: "acked" }], targets: ["dev"], ...over });

function page(opts: { viewer?: object; post?: () => unknown; detail?: () => object } = {}) {
  const posted: Record<string, unknown>[] = [];
  const stub = stubApi({
    "/api/threads/q": opts.detail ?? { meta: meta(), events: queuedEvents(), viewer: { cancel: true, replace: true, stop: false, ...opts.viewer } },
    "/api/threads/w": { meta: meta({ threadId: "w" }), events: queuedEvents("w"), viewer: { cancel: true, replace: true, stop: false } },
    "/api/threads": [],
    "/api/orders": (_: URL, init?: RequestInit) => { posted.push(JSON.parse(String(init!.body))); return opts.post?.() ?? { orderId: "o2", threadId: "q", decision }; },
  });
  return { posted, stub };
}
const box = () => screen.getByRole("textbox") as HTMLTextAreaElement;
const open = async (id = "q") => { await act(async () => openThread(id)); return render(<ConversationPage threadId={id} />); };
const type = (value: string) => fireEvent.change(box(), { target: { value } });
const click = (name: string) => act(async () => { fireEvent.click(screen.getByRole("button", { name })); });

it("edits the queued request in place and gives the unsent follow-up back", async () => {
  const { posted } = page();
  await open();
  type("and a red one");
  expect(screen.getByRole("button", { name: t.send })).toHaveProperty("disabled", true);
  await click(t.editQueued);
  expect(box().value).toBe("dark theme");
  expect(screen.getByText(/spec\.txt/, { selector: ".hint" })).toBeTruthy();
  type("blue theme");
  await click(t.editQueuedSave);
  expect(posted).toMatchObject([{ body: "blue theme", threadId: "q", replaceOrderId: "o1", replaceQueuedOnly: true }]);
  expect(posted[0]).not.toHaveProperty("attachments");
  await waitFor(() => expect(box().value).toBe("and a red one"));
  await click(t.editQueued);
  await click(t.editQueuedDiscard);
  expect(box().value).toBe("and a red one");
  expect(posted).toHaveLength(1);
});

it("keeps the text when the request has started meanwhile", async () => {
  page({ post: () => new Response(JSON.stringify({ error: "order_started", message: "x" }), { status: 400 }) });
  await open();
  type("and a red one");
  await click(t.editQueued);
  expect(document.activeElement).toBe(box());
  type("blue theme");
  await click(t.editQueuedSave);
  expect((await screen.findByRole("alert")).textContent).toBe(t.editQueuedStarted);
  expect(box().value).toBe("blue theme\n\nand a red one");
});

it("is not offered to someone who did not ask, nor once the work has begun", async () => {
  page({ viewer: { replace: false } });
  await open();
  expect(screen.queryByRole("button", { name: t.editQueued })).toBeNull();
  cleanup();
  page({ detail: () => ({ meta: meta({ targetStates: [{ agentId: "dev", state: "acked", startedAt: 3 }] }), events: queuedEvents(), viewer: { cancel: true, replace: true, stop: false } }) });
  await open();
  expect(screen.queryByRole("button", { name: t.editQueued })).toBeNull();
});

it("does not carry a draft into another conversation", async () => {
  page();
  const view = await open();
  type("half a thought");
  await act(async () => openThread("w"));
  view.rerender(<ConversationPage threadId="w" />);
  expect(box().value).toBe("");
});

it("shows an edited request once, with its earlier wording on demand", async () => {
  page({ detail: () => ({
    meta: meta({ orderId: "o2", summary: "blue theme", turns: 2, summaryTurn: 2 }), viewer: { cancel: true, replace: true, stop: false },
    events: [...queuedEvents(), event(3, "o2", { type: "order.replaced", previousOrderId: "o1", order: asked("o2", "blue theme", 2), decision: { ...decision, router: "followup" }, assignments: [], unstarted: true })],
  }) });
  await open();
  expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("blue theme");
  expect(screen.queryByText("dark theme")).toBeNull();
  expect(screen.getByText(t.whyExplicit, { exact: false })).toBeTruthy();
  await click(t.earlierWordingShow);
  expect(screen.getByText("dark theme")).toBeTruthy();
});

it("keeps a replaced request that had started, with its report and its running linked task", async () => {
  const replaced = event(3, "o2", { type: "order.replaced", previousOrderId: "o1", order: asked("o2", "blue theme", 2), decision, assignments: [] });
  const detail = (events: object[]) => () => ({ meta: meta({ orderId: "o2", turns: 2, targetStates: [{ agentId: "dev", state: "acked", startedAt: 3 }] }), viewer: { cancel: true, replace: true, stop: false }, events: [...queuedEvents(), ...events] });
  page({ detail: detail([replaced, event(4, "o1", { type: "order.reported", agentId: "dev", text: "I had already changed the header", reportId: "r" } as never)]) });
  await open();
  expect(screen.getByText("I had already changed the header")).toBeTruthy();
  expect(screen.queryByRole("button", { name: t.earlierWordingShow })).toBeNull();
  cleanup();
  const child = thread({ threadId: "c", orderId: "co", parentThreadId: "q", parentOrderId: "o1", status: "working", summary: "paint the header" });
  stubApi({ "/api/threads/q": detail([replaced]), "/api/threads": { children: [child], partial: false } });
  await open();
  fireEvent.click(await screen.findByRole("button", { name: `${t.linkedTasks(1)} · ${t.linkedRunning(1)}` }));
  expect(screen.getByText("paint the header")).toBeTruthy();
});

it("keeps an edited request whose answer was already on its way", async () => {
  page({ detail: () => ({
    meta: meta({ orderId: "o2", summary: "blue theme", turns: 2, editedTurns: 1 }), viewer: { cancel: true, replace: true, stop: false },
    events: [...queuedEvents(),
      event(3, "o2", { type: "order.replaced", previousOrderId: "o1", order: asked("o2", "blue theme", 2), decision, assignments: [], unstarted: true }),
      event(4, "o1", { type: "order.replied", agentId: "dev", text: "the dark theme is in", final: true })],
  }) });
  await open();
  expect(screen.getByText("the dark theme is in")).toBeTruthy();
});
