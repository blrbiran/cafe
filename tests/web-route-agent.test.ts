import { describe, expect, it } from "vitest";
import { hashFor, parseRoute } from "../packages/web/src/route.ts";

// #255: a participant dimension (agent) and a canonical landing URL, alongside the existing
// filter × channel route.
describe("participant route (#255)", () => {
  const shapes = [
    "#/",
    "#/?filter=active",
    "#/?filter=active&channel=teamlab",
    "#/?channel=teamlab&agent=dev@mac.local",
    "#/?filter=expired&agent=dev@mac.local",
    "#/threads/01THREAD?filter=answered&channel=ops",
    "#/threads/01THREAD?channel=ops&agent=dev@mac",
    "#/agents",
    "#/teams",
  ];

  it.each(shapes)("round-trips %s", (hash) => {
    expect(hashFor(parseRoute(hash))).toBe(hash);
  });

  // Legacy prefix shapes are accepted on input (old links, the #119 sidebar) but canonicalised by
  // hashFor, so only the shapes hashFor itself emits must round-trip exactly.
  it("canonicalises a legacy channel prefix into the Feed query", () => {
    expect(parseRoute("#/feed/channel/shop?agent=dev@mac")).toMatchObject({ page: "feed", channel: "shop", agent: "dev@mac" });
    expect(parseRoute("#/channel/teamlab/agents")).toMatchObject({ page: "agents" });
  });

  it("reads an agent from the query and ignores a malformed one", () => {
    const r = parseRoute("#/?agent=dev@mac.local&channel=ops");
    expect(r).toMatchObject({ page: "feed", agent: "dev@mac.local", channel: "ops" });
    expect(parseRoute("#/?agent=not a valid id")).not.toHaveProperty("agent");
    expect(parseRoute("#/?agent=01SESSIONID")).not.toHaveProperty("agent");
    // One session's Address names the Agent, whatever session it has now.
    expect(parseRoute("#/?agent=dev%232%40mac")).toMatchObject({ agent: "dev@mac" });
  });

  it("keeps the channel when a participant view is deep-linked", () => {
    expect(parseRoute("#/?channel=teamlab&agent=dev@mac.local")).toMatchObject({ channel: "teamlab", agent: "dev@mac.local" });
  });

  it("gives the empty hash a canonical Feed route", () => {
    expect(parseRoute("")).toMatchObject({ page: "feed", filter: "all", channel: "default" });
    expect(hashFor(parseRoute(""))).toBe("#/");
  });
});
