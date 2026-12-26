// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { agentLabel } from "../packages/web/src/display.ts";
import { dictFor, setLang } from "../packages/web/src/i18n.ts";
import { hashFor, parseRoute } from "../packages/web/src/route.ts";
import { Shell } from "../packages/web/src/Shell.tsx";
import { refreshStore } from "../packages/web/src/store.ts";
import { barista, snapshot, stubApi } from "./web-dom.tsx";

// #259, #569: a sidebar Agent row opens this Agent's conversations (`#/?agent=<name@host>`) in the channel
// it works in, whatever channel is open.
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
    expect(hashFor({ page: "feed", filter: "all", channel: "teamlab", agent: "dev@solo" })).toBe("#/?channel=teamlab&agent=dev@solo");
    expect(hashFor({ page: "feed", filter: "all", channel: "default", agent: "dev@solo" })).toBe("#/?agent=dev@solo");
  });

  it("#569 opens an Agent without a team in default, not in the open team channel", async () => {
    const row = await renderRail(barista({ name: "dev", agentId: "A1", address: "dev#2@solo" }));
    expect(row.tagName).toBe("A");
    expect(row.getAttribute("href")).toBe("#/?agent=dev@solo");
    expect(parseRoute(row.getAttribute("href")!)).toMatchObject({ page: "feed", channel: "default", agent: "dev@solo" });
  });

  it("#564 opens the channel the agent works in, whatever channel is open", async () => {
    const row = await renderRail(barista({ name: "dev", agentId: "A1", channels: ["ops", "default"] }));
    expect(row.getAttribute("href")).toBe("#/?channel=ops&agent=dev@solo");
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
    expect(location.hash).toBe("#/?agent=dev@solo");
    expect(more.getAttribute("aria-expanded")).toBe("false");
  });
});
