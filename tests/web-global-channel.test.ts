import { describe, expect, it } from "vitest";
import { channelOfRoute, hashFor, parseRoute, withChannel } from "../packages/web/src/route.ts";

// #119: the channel is a workspace-wide context, not a Feed-only chip. It survives a page change
// and a refresh (URL), and any page can be linked at a channel.
describe("global channel (#119)", () => {
  it("keeps the channel across a page change in the URL prefix", () => {
    expect(withChannel({ page: "agents" }, "teamlab")).toBe("#/channel/teamlab/agents");
    expect(withChannel({ page: "teams" }, "teamlab")).toBe("#/channel/teamlab/teams");
    // The default channel needs no prefix.
    expect(withChannel({ page: "agents" }, "default")).toBe("#/agents");
  });

  it("reads the channel back from a prefix route", () => {
    expect(channelOfRoute("#/channel/teamlab/agents")).toBe("teamlab");
    expect(channelOfRoute("#/feed/channel/shop")).toBe("shop");
    expect(channelOfRoute("#/threads/abc?channel=ops")).toBe("ops");
    expect(channelOfRoute("#/agents")).toBe("default");
  });

  it("still parses the page behind the prefix", () => {
    expect(parseRoute("#/channel/teamlab/agents").page).toBe("agents");
    expect(parseRoute("#/channel/teamlab/network").page).toBe("network");
  });

  it("keeps feed and thread routes carrying the channel in their own query", () => {
    expect(hashFor({ page: "feed", filter: "all", channel: "shop" })).toContain("channel=shop");
  });
});