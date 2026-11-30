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

  // #243: switching the channel from the sidebar on the Feed or a Thread used to return the old
  // hash, so the selector, the URL and the data could disagree.
  it("points feed and thread routes at the newly chosen channel", () => {
    expect(withChannel({ page: "feed", filter: "all", channel: "teamlab" }, "shop")).toBe("#/?channel=shop");
    expect(withChannel({ page: "feed", filter: "active", channel: "teamlab" }, "shop")).toBe("#/?filter=active&channel=shop");
    expect(withChannel({ page: "feed", filter: "all", channel: "shop" }, "default")).toBe("#/");
    const thread = withChannel({ page: "thread", threadId: "t1", from: "active", channel: "teamlab" }, "shop");
    expect(parseRoute(thread)).toEqual({ page: "thread", threadId: "t1", from: "active", channel: "shop" });
    expect(withChannel({ page: "thread", threadId: "t1", channel: "shop" }, "default")).toBe("#/threads/t1");
  });
});