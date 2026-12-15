// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TeamView } from "../packages/web/src/api.ts";
import { dictFor, setLang } from "../packages/web/src/i18n.ts";
import { TeamsPage } from "../packages/web/src/pages/Teams.tsx";
import { parseRoute } from "../packages/web/src/route.ts";
import { refreshStore } from "../packages/web/src/store.ts";
import { snapshot, stubApi } from "./web-dom.tsx";

// #122: Teams used a colour emoji 👁 as the observer marker, next to single-colour line icons,
// in two different layouts. It is now one SVG badge with a real label and an accessible name.
const team: TeamView = {
  team: "lab",
  host: "solo",
  channel: "teamlab",
  online: 2,
  total: 2,
  openThreads: 0,
  roster: [
    { name: "lead", mode: "headless", dir: "/w/lead", status: "idle", address: "lead@solo" },
    { name: "watcher", mode: "headless", dir: "/w/watcher", status: "idle", address: "watcher@solo", observer: true },
  ],
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  location.hash = "";
});

async function renderTeams(lang: "zh" | "en", view: TeamView = team) {
  setLang(lang);
  stubApi({ "/api/snapshot": snapshot(), "/api/channels": [], "/api/teams": [view] });
  await act(async () => refreshStore());
  render(<TeamsPage />);
  const card = await screen.findByRole("button", { name: /^lab/ });
  return card;
}

/** The observer badge: its accessible name, a visible label, and a single-colour line icon. */
function expectBadge(scope: HTMLElement, label: string) {
  const badges = within(scope).getAllByLabelText(label);
  expect(badges).toHaveLength(1);
  const badge = badges[0]!;
  expect(badge.textContent).toBe(label);
  const icon = badge.querySelector("svg");
  expect(icon?.getAttribute("stroke")).toBe("currentColor");
  expect(icon?.getAttribute("fill")).toBe("none");
  expect(icon?.getAttribute("aria-hidden")).toBe("true");
  return badge;
}

describe("team roster health", () => {
  it.each([
    ["en", "2 open", "11 failed in #teamlab"],
    ["zh", "2 进行中", "#teamlab 里失败 11"],
  ] as const)("does not present historical outcomes as warnings in %s", async (lang, open, failed) => {
    const t = dictFor(lang);
    const card = await renderTeams(lang, {
      ...team, openThreads: 2, failedThreads: 11, doneThreads: 20, partial: true,
      roster: team.roster.map((m) => m.name === "lead" ? { ...m, waitingFor: { kind: "select", since: 1, title: "Choose target" } } : m),
      rosterFile: { state: "missing", onlyInFile: [], onlyRunning: [], changed: [] },
    });
    expect(card.textContent).toContain(open);
    expect(card.textContent).toContain(t.waiting);
    expect(card.textContent).toContain(t.partialTeam);
    expect(card.textContent).toContain(t.rosterFileMissing);

    fireEvent.click(card);
    const drawer = await screen.findByRole("dialog", { name: "lab" });
    expect(drawer.textContent).toContain(open);
    expect(drawer.textContent).toContain(t.waiting);
    expect(drawer.textContent).toContain(t.partialTeam);
    expect(drawer.textContent).toContain(t.rosterFileMissing);
    const outcomes = [card.textContent, drawer.textContent].filter((text) => text?.includes(failed));
    expect(outcomes).toEqual([]);

    fireEvent.click(within(drawer).getByRole("button", { name: t.openChannel }));
    expect(parseRoute(location.hash)).toMatchObject({ page: "feed", channel: team.channel });
  });
});

describe("observer badge (#122)", () => {
  it("no longer puts an emoji eye in the roster", async () => {
    const card = await renderTeams("en");
    expect(document.body.textContent).not.toContain("👁");
    fireEvent.click(card);
    await screen.findByRole("dialog", { name: "lab" });
    expect(document.body.textContent).not.toContain("👁");
  });

  it("uses one shared badge in both places (team card and roster drawer)", async () => {
    const card = await renderTeams("en");
    const onCard = expectBadge(card, "observer");
    // Only the observer member carries it.
    expect(within(card).getByText("lead").querySelector("[aria-label]")).toBeNull();

    fireEvent.click(card);
    const drawer = await screen.findByRole("dialog", { name: "lab" });
    const inDrawer = expectBadge(drawer, "observer");
    expect(inDrawer.outerHTML).toBe(onCard.outerHTML);
    expect(within(drawer).getByRole("row", { name: /watcher/ }).contains(inDrawer)).toBe(true);
  });

  it("the badge is a currentColor line icon with an accessible label, in both languages", async () => {
    expect(dictFor("zh").observer).toBe("观察者");
    expect(dictFor("en").observer).toBe("observer");
    const card = await renderTeams("zh");
    expectBadge(card, "观察者");
  });
});
