import { expect, it } from "vitest";
import { settledStatus } from "../packages/daemon/src/domain/settlement.ts";

it.each([
  ["notice", [], false, undefined],
  ["notice", ["done"], false, "done"],
  ["notice", ["failed"], false, "done"],
  ["order", [], false, "failed"],
  ["order", ["failed", "done"], false, "failed"],
  ["order", ["failed", "done"], true, "done"],
  ["order", ["done", "pending"], true, undefined],
  ["order", ["done", "acked"], true, undefined],
] as const)("settles %s with target states %j and final reply %j as %j", (kind, states, replied, expected) => {
  expect(settledStatus(kind, new Map(states.map((state, i) => [String(i), state])), replied)).toBe(expected);
});
