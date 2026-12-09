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
  const card = screen.getByRole("link", { name: new RegExp(`^build the thing — ${t.statusWorking}`) });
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
