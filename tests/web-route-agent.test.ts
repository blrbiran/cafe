import { describe, expect, it } from "vitest";
import type { ThreadMeta } from "@cafe/protocol";
import { threadParticipants } from "@cafe/protocol";
import { hashFor, parseRoute } from "../packages/web/src/route.ts";

// #255: a participant dimension (agent) and a canonical landing URL, alongside the existing
// filter × channel route.
describe("participant route (#255)", () => {
  const shapes = [
    "#/",
    "#/?filter=active",
    "#/?filter=active&channel=teamlab",
    "#/?channel=teamlab&agent=01ABCdef",
    "#/?filter=expired&agent=01ABCdef",
    "#/threads/01THREAD?filter=answered&channel=ops",
    "#/agents",
    "#/teams",
  ];

  it.each(shapes)("round-trips %s", (hash) => {
    expect(hashFor(parseRoute(hash))).toBe(hash);
  });

  // Legacy prefix shapes are accepted on input (old links, the #119 sidebar) but canonicalised by
  // hashFor, so only the shapes hashFor itself emits must round-trip exactly.
  it("canonicalises a legacy channel prefix into the Feed query", () => {
    expect(parseRoute("#/feed/channel/shop?agent=01XYZ")).toMatchObject({ page: "feed", channel: "shop", agent: "01XYZ" });
    expect(parseRoute("#/channel/teamlab/agents")).toMatchObject({ page: "agents" });
  });

  it("reads an agent from the query and ignores a malformed one", () => {
    const r = parseRoute("#/?agent=01ABCdef&channel=ops");
    expect(r).toMatchObject({ page: "feed", agent: "01ABCdef", channel: "ops" });
    expect(parseRoute("#/?agent=not a valid id")).not.toHaveProperty("agent");
  });

  it("keeps the channel when a participant view is deep-linked", () => {
    expect(parseRoute("#/?channel=teamlab&agent=01ABCdef")).toMatchObject({ channel: "teamlab", agent: "01ABCdef" });
  });

  it("gives the empty hash a canonical Feed route", () => {
    expect(parseRoute("")).toMatchObject({ page: "feed", filter: "all", channel: "default" });
    expect(hashFor(parseRoute(""))).toBe("#/");
  });
});

describe("threadParticipants (#255)", () => {
  it("unions who asked, who was targeted, who replied and who declined", () => {
    const meta = {
      from: { id: "asker", address: "cli@solo", host: "solo" },
      targets: ["dev", "rev"],
      replies: [{ agentId: "dev", address: "dev@solo", text: "ok", at: 1 }],
      declines: [{ agentId: "rev", address: "rev@solo", reason: "not mine", at: 2 }],
    } as unknown as ThreadMeta;
    expect(threadParticipants(meta).sort()).toEqual(["asker", "dev", "rev"]);
  });

  it("counts a decline-only participant", () => {
    const meta = {
      from: { id: "asker", address: "cli@solo", host: "solo" },
      targets: [],
      replies: [],
      declines: [{ agentId: "dev", address: "dev@solo", reason: "not mine", at: 2 }],
    } as unknown as ThreadMeta;
    expect(threadParticipants(meta)).toContain("dev");
  });
});
