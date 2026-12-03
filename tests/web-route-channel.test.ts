import { describe, expect, it } from "vitest";
import { channelOfRoute, hashFor, parseRoute, withChannel } from "../packages/web/src/route.ts";

describe("web route channels (v4-11)", () => {
  it("parses the channel from the feed URL and defaults to default", () => {
    expect(parseRoute("#/?channel=team&filter=active")).toEqual({ page: "feed", filter: "active", channel: "team" });
    expect(parseRoute("#/")).toEqual({ page: "feed", filter: "all", channel: "default" });
    expect(parseRoute("#/?channel=not%20valid")).toMatchObject({ page: "feed", channel: "default" });
  });

  it("parses the #167 path-form channel deep link and keeps hashFor round-tripping", () => {
    // A pasted/shareable `#/feed/channel/<name>` selects that channel (was silently falling back to default).
    expect(parseRoute("#/feed/channel/teamlab")).toEqual({ page: "feed", filter: "all", channel: "teamlab" });
    expect(parseRoute("#/feed/channel/teamlab?filter=active")).toEqual({ page: "feed", filter: "active", channel: "teamlab" });
    expect(parseRoute("#/feed/channel/not%20valid")).toEqual({ page: "feed", filter: "all", channel: "default" });
    // The canonical hash stays the query form; both point at the same view.
    expect(parseRoute(hashFor({ page: "feed", filter: "all", channel: "teamlab" }))).toEqual(parseRoute("#/feed/channel/teamlab"));
  });

  it("keeps the channel through hashFor and thread links", () => {
    expect(hashFor({ page: "feed", filter: "all", channel: "team" })).toBe("#/?channel=team");
    expect(hashFor({ page: "feed", filter: "active", channel: "default" })).toBe("#/?filter=active");
    const back = parseRoute(hashFor({ page: "thread", threadId: "t1", from: "active", channel: "team" }));
    expect(back).toEqual({ page: "thread", threadId: "t1", from: "active", channel: "team" });
  });

  it("has a teams page", () => {
    expect(parseRoute("#/teams")).toEqual({ page: "teams" });
    expect(hashFor({ page: "teams" })).toBe("#/teams");
  });

  // #309: "Open in Teams" from the Agents page opens that team's drawer; the URL says which team, so
  // refresh/back/forward and a shared link restore it. Plain #/teams opens no drawer.
  it("carries the selected team in the teams URL, also behind a channel prefix", () => {
    const team = { host: "mac-mini", team: "teamlab", channel: "teamlab" };
    expect(hashFor({ page: "teams", team })).toBe("#/teams?host=mac-mini&team=teamlab&channel=teamlab");
    expect(parseRoute("#/teams?host=mac-mini&team=teamlab&channel=teamlab")).toEqual({ page: "teams", team });
    expect(withChannel({ page: "teams", team }, "ops")).toBe("#/channel/ops/teams?host=mac-mini&team=teamlab&channel=teamlab");
    expect(parseRoute("#/channel/ops/teams?host=mac-mini&team=teamlab&channel=teamlab")).toEqual({ page: "teams", team });
    expect(withChannel({ page: "teams", team }, "default")).toBe("#/teams?host=mac-mini&team=teamlab&channel=teamlab");
    // The selected team's channel is not the workspace channel.
    expect(channelOfRoute("#/teams?host=mac-mini&team=teamlab&channel=teamlab")).toBe("default");
    expect(channelOfRoute("#/channel/ops/teams?host=mac-mini&team=teamlab&channel=teamlab")).toBe("ops");
    // Incomplete or malformed selection means the plain list.
    expect(parseRoute("#/teams?team=teamlab")).toEqual({ page: "teams" });
    expect(parseRoute("#/teams?host=h&team=t&channel=not%20valid")).toEqual({ page: "teams" });
    expect(parseRoute("#/channel/ops/teams")).toEqual({ page: "teams" });
    expect(withChannel({ page: "teams" }, "ops")).toBe("#/channel/ops/teams");
    // Names with spaces or slashes round-trip.
    const odd = { host: "my host", team: "a/b", channel: "c" };
    expect(parseRoute(hashFor({ page: "teams", team: odd }))).toEqual({ page: "teams", team: odd });
  });
});