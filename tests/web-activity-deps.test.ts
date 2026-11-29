import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

// #141: Teams and Agents listed "any thread activity" in their useEffect dependencies, so ten
// unrelated Threads triggered 26 /api/teams and 25 /api/routing/hints calls. A roster or a hint
// list does not change because some conversation moved; a registry change does.
const teams = readFileSync(resolve(import.meta.dirname, "../packages/web/src/pages/Teams.tsx"), "utf8");
const agents = readFileSync(resolve(import.meta.dirname, "../packages/web/src/pages/Agents.tsx"), "utf8");

function deps(source: string, call: string): string {
  const at = source.indexOf(call);
  expect(at, call).toBeGreaterThanOrEqual(0);
  const end = source.indexOf("]);", at);
  return source.slice(at, end);
}

describe("no refetch on unrelated Thread activity (#141)", () => {
  it("does not refetch teams when any Thread moves", () => {
    expect(deps(teams, "api\n      .teams()")).not.toContain("activity");
  });

  it("does not refetch routing hints when any Thread moves", () => {
    expect(deps(agents, ".routingHints()")).not.toContain("activity");
  });
});