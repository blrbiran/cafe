// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { agentLabel } from "../packages/web/src/display.ts";
import { dictFor, setLang } from "../packages/web/src/i18n.ts";
import { hashFor, parseRoute } from "../packages/web/src/route.ts";
import { Shell } from "../packages/web/src/Shell.tsx";
import { refreshStore } from "../packages/web/src/store.ts";
import { barista, snapshot, stubApi } from "./web-dom.tsx";

// #259: the sidebar's team row is a link, but each member row was a <div>: it looked clickable and
// did nothing. The routing and filter already exist (#255: `#/?agent=<id>`), so the row itself must
// navigate to this Agent's conversations while keeping the current channel.
const t = dictFor("en");
const dev = barista({ name: "dev", agentId: "A1" });

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  location.hash = "";
});

async function renderRail(agent = dev) {
  setLang("en");
  location.hash = hashFor({ page: "feed", filter: "all", channel: "teamlab" });
  stubApi({ "/api/snapshot": snapshot({ agents: [agent] }), "/api/channels": [], "/api/teams": [] });
  await act(async () => refreshStore());
  const noop = () => {};
  render(
    <Shell route={parseRoute(location.hash)} detailOpen={false} settingsOpen={false} settingsClosing={false} onOpenSettings={noop} onCloseSettings={noop} onBlankClick={noop} onScrim={noop}>
      <div />
    </Shell>,
  );
  return screen.getByRole("link", { name: t.navAgentConversations(agentLabel(agent, [])) });
}

describe("sidebar Agent row navigates to its conversations (#259)", () => {
  it("builds a feed route carrying the agent and the current channel", () => {
    expect(hashFor({ page: "feed", filter: "all", channel: "teamlab", agent: "A1" })).toBe("#/?channel=teamlab&agent=A1");
    expect(hashFor({ page: "feed", filter: "all", channel: "default", agent: "A1" })).toBe("#/?agent=A1");
  });

  it("renders the member row as a link to this Agent's conversations in the current channel", async () => {
    const row = await renderRail();
    expect(row.tagName).toBe("A");
    expect(row.getAttribute("href")).toBe("#/?channel=teamlab&agent=A1");
    expect(parseRoute(row.getAttribute("href")!)).toMatchObject({ page: "feed", channel: "teamlab", agent: "A1" });
  });

  it("#564 opens the channel the agent works in, whatever channel is open", async () => {
    const row = await renderRail(barista({ name: "dev", agentId: "A1", channels: ["ops", "default"] }));
    expect(row.getAttribute("href")).toBe("#/?channel=ops&agent=A1");
  });

  it("opens the row's menu from its ⋯ button without the row's click closing it", async () => {
    const row = await renderRail();
    const more = within(row).getByRole("button", { name: `${t.agentActions}: ${agentLabel(dev, [])}` });
    expect(more.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(more);
    // The menu trigger must not be swallowed by the row's navigation.
    expect(more.getAttribute("aria-expanded")).toBe("true");
    expect(within(row).getByRole("button", { name: t.rename })).toBeTruthy();
    // Not a nested <a> (invalid HTML): a button that navigates to the row's own route.
    expect(within(row).queryByRole("link", { name: t.showConversations })).toBeNull();
    fireEvent.click(within(row).getByRole("button", { name: t.showConversations }));
    expect(location.hash).toBe("#/?channel=teamlab&agent=A1");
    expect(more.getAttribute("aria-expanded")).toBe("false");
  });
});
