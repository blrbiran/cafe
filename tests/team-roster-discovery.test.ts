import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { discoverTeamRoster, teamRosterNotFound } from "../packages/cli/src/team-roster.ts";

// #283: walking up for a roster met ~/.cafe — Cafe's own data directory — and reported it as an
// "invalid .cafe … is a directory" for the person to repair. A directory is never a roster.
describe("team roster discovery (#283)", () => {
  it("skips a directory named .cafe without listing it as a broken roster", () => {
    const home = mkdtempSync(join(tmpdir(), "cafe-r283-"));
    mkdirSync(join(home, ".cafe")); // the data home shape
    const repo = join(home, "repo");
    mkdirSync(repo);
    writeFileSync(join(repo, ".cafe"), "name: repo\n");
    const found = discoverTeamRoster(repo);
    expect(found.team).toBeUndefined();
    expect(found.skipped).toEqual([`${join(repo, ".cafe")}: no team block`]);
    expect(found.skipped.join("\n")).not.toMatch(/is a directory/);
  });

  it("with only a data directory above, says there is no roster (nothing to repair)", () => {
    const home = mkdtempSync(join(tmpdir(), "cafe-r283-"));
    mkdirSync(join(home, ".cafe"));
    const found = discoverTeamRoster(home);
    expect(found.skipped).toEqual([]);
    expect(teamRosterNotFound(home, found.skipped).message).toMatch(/^no team roster in this directory/);
  });

  it("still reports a .cafe file that does not parse", () => {
    const home = mkdtempSync(join(tmpdir(), "cafe-r283-"));
    mkdirSync(join(home, ".cafe"));
    const repo = join(home, "repo");
    mkdirSync(repo);
    writeFileSync(join(repo, ".cafe"), "name: [unclosed\n");
    const found = discoverTeamRoster(repo);
    expect(found.skipped).toHaveLength(1);
    expect(found.skipped[0]).toContain(join(repo, ".cafe"));
  });

  it("finds a roster above a directory-shaped .cafe", () => {
    const root = mkdtempSync(join(tmpdir(), "cafe-r283-"));
    writeFileSync(join(root, ".cafe"), [
      "name: t",
      "team:",
      "  members:",
      "    - { name: orch, duty: orchestrator, mode: tui, dir: . }",
    ].join("\n"));
    const sub = join(root, "sub");
    mkdirSync(join(sub, ".cafe"), { recursive: true });
    const found = discoverTeamRoster(sub);
    expect(found.rosterDir).toBe(root);
    expect(found.skipped).toEqual([]);
  });
});
