// @vitest-environment happy-dom
import { act, cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { dictFor, setLang } from "../packages/web/src/i18n.ts";
import { FeedPage } from "../packages/web/src/pages/Feed.tsx";
import { refreshStore } from "../packages/web/src/store.ts";
import { snapshot, stubApi, thread } from "./web-dom.tsx";

// #33: an in-progress Feed card ran `useNow(1_000)` at the top of ThreadCardImpl, so the whole card
// (status, asker, summary, preview) re-rendered every second while anything was in progress. Only the
// elapsed-time text needs a 1 s tick; it lives in its own small component, like <OutcomeText> in
// Conversation.tsx. The card's own "N s ago" text shows which clock the card itself follows: a
// card that re-renders each second would move it each second.
const t = dictFor("en");

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function renderActiveCard() {
  setLang("en");
  // Only the clocks the tick uses are fake; promises and RTL's own timeouts stay real.
  vi.useFakeTimers({ now: Date.now(), toFake: ["Date", "setInterval", "clearInterval"] });
  const start = Date.now();
  stubApi({
    "/api/snapshot": snapshot({
      threads: [thread({ threadId: "live", status: "working", summary: "build the thing", createdAt: start - 10_000, turnStartedAt: start - 10_000, reason: "rule" })],
    }),
    "/api/channels": [],
    "/api/teams": [],
  });
  await act(async () => refreshStore());
  render(<FeedPage filter="all" channel="default" />);
  const card = screen.getByRole("link", { name: new RegExp(`^build the thing — ${t.working(".+")}$`) });
  const tick = (ms: number) => act(() => void vi.advanceTimersByTime(ms));
  return { card, tick };
}

describe("Feed card ticking (#33)", () => {
  it("does not tick the whole card every second", async () => {
    const { card, tick } = await renderActiveCard();
    await tick(1_000);
    const agoText = `· ${t.ago(10, "s")}`;
    expect(within(card).getByText(agoText)).toBeTruthy();
    for (let i = 0; i < 5; i++) {
      await tick(1_000);
      // The card's relative time is not re-rendered by the 1 s clock.
      expect(within(card).getByText(agoText)).toBeTruthy();
    }
    // It still follows its own coarse (30 s) clock.
    await tick(30_000 - 6_000);
    expect(within(card).getByText(`· ${t.ago(40, "s")}`)).toBeTruthy();
  });

  it("ticks only the elapsed-time text each second", async () => {
    const { card, tick } = await renderActiveCard();
    for (let s = 11; s <= 15; s++) {
      await tick(1_000);
      expect(within(card).getByText(t.dur(s * 1_000))).toBeTruthy();
    }
  });
});

// #566: two running cards both said "Working"; only opening them told which developer had which.
describe("who has the request (#566)", () => {
  const card = (name: string) => screen.getByRole("link", { name });
  const running = (id: string, over: object) => thread({ threadId: id, orderId: `${id}-o`, summary: id, status: "working", createdAt: 1, turnStartedAt: 1, mode: "unicast", ...over });

  it.each(["en", "zh"] as const)("names every holder on the card and to a screen reader (%s)", async (lang) => {
    setLang(lang);
    const words = dictFor(lang);
    const at = (agentId: string, startedAt?: number) => ({ agentId, state: "acked" as const, address: `${agentId}#3@solo`, ...(startedAt ? { startedAt } : {}) });
    stubApi({
      "/api/snapshot": snapshot({ threads: [
        running("one", { targets: ["dev"], targetStates: [at("dev", 2)] }),
        running("two", { targets: ["dev2"], targetStates: [at("dev2", 2)] }),
        running("many", { mode: "broadcast", targets: ["dev", "dev2", "rev"], targetStates: [at("dev", 2), at("dev2", 2), { agentId: "rev", state: "replied", address: "rev#1@solo" }] }),
        running("waits", { targets: ["dev"], targetStates: [at("dev")] }),
        running("new", { status: "routing", targets: [], targetStates: [] }),
      ] }),
      "/api/channels": [],
      "/api/teams": [],
    });
    await act(async () => refreshStore());
    render(<FeedPage filter="all" channel="default" />);
    for (const [id, text] of [
      ["one", words.working("dev")],
      ["two", words.working("dev2")],
      ["many", words.working(words.list(["dev", "dev2"]))],
      ["waits", words.queuedAt("dev")],
      ["new", words.routing],
    ] as const) expect(within(card(`${id} — ${text}`)).getByText(text)).toBeTruthy();
  });
});
