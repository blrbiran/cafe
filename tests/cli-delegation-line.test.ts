import { describe, expect, it } from "vitest";
import { delegationLine } from "../packages/cli/src/delegation.ts";

// #176: `cafe thread` must say whether a front-door Order delegated or the front door finished it
// alone — the Web already showed it, the CLI did not.
describe("cafe thread delegation line (#176)", () => {
  it("says what the front door did", () => {
    expect(delegationLine({ delegationTarget: "delegated", delegatedChildren: 2 })).toBe("front door: delegated 2 sub-tasks (cafe thread <id> --children)");
    expect(delegationLine({ delegationTarget: "delegated", delegatedChildren: 1 })).toBe("front door: delegated 1 sub-task (cafe thread <id> --children)");
    expect(delegationLine({ delegationTarget: "self", delegatedChildren: 0 })).toBe("front door: finished it alone (no sub-tasks)");
    expect(delegationLine({ delegationTarget: "self", delegatedChildren: 0, status: "done" })).toBe("front door: finished it alone (no sub-tasks)");
  });
  // r57 (live #289 check): a front door still working showed "finished it alone".
  it("does not say finished while the Order is still open", () => {
    expect(delegationLine({ delegationTarget: "self", delegatedChildren: 0, status: "working" })).toBe("front door: no sub-tasks so far");
  });
  // Round 192: a failed or cancelled Order was not finished by anyone.
  it("does not say finished for an Order that failed or was cancelled", () => {
    for (const status of ["failed", "cancelled"] as const) expect(delegationLine({ delegationTarget: "self", delegatedChildren: 0, status })).toBeUndefined();
  });
  it("counts sub-tasks on any other Thread and stays quiet when there are none", () => {
    expect(delegationLine({ delegatedChildren: 3 })).toBe("sub-tasks: 3 (cafe thread <id> --children)");
    expect(delegationLine({ delegatedChildren: 0 })).toBeUndefined();
    expect(delegationLine({})).toBeUndefined();
  });
});
