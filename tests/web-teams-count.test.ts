import { describe, expect, it } from "vitest";
import { teamsIn } from "../packages/web/src/teams.ts";

describe("teamsIn (#126)", () => {
  it("counts distinct teams among registered agents", () => {
    const agent = (team?: string) => ({ agentId: "x", address: "x@h", host: "h", team } as never);
    expect(teamsIn([agent("shop"), agent("shop"), agent("lab"), agent(undefined)])).toEqual(["lab", "shop"]);
    expect(teamsIn([])).toEqual([]);
  });
});
