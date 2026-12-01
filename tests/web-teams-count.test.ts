import { describe, expect, it } from "vitest";
import { teamsIn } from "../packages/web/src/teams.ts";

describe("teamsIn (#126)", () => {
  it("counts distinct teams among registered agents", () => {
    const agent = (team?: string) => ({ agentId: "x", address: "x@h", host: "h", team } as never);
    expect(teamsIn([agent("shop"), agent("shop"), agent("lab"), agent(undefined)])).toEqual(["lab", "shop"]);
    expect(teamsIn([])).toEqual([]);
  });

  // r48: a team whose members are all offline has no registered agent; the roster still counts it.
  it("counts a roster with no registered member", () => {
    const agent = (team?: string) => ({ agentId: "x", address: "x@h", host: "h", team } as never);
    expect(teamsIn([agent("shop")], [{ team: "lab" }, { team: "shop" }] as never)).toEqual(["lab", "shop"]);
  });
});
