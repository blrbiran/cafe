import { describe, expect, it } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtempSync } from "node:fs";
import { discoverRoster } from "../packages/pi-extension/src/roster.ts";

// #202: `/cafe-team` required CAFE_TEAM_DIR even though the extension can find the roster itself.
// It now walks up from the cwd for a `.cafe` with a team block, so a fresh terminal in a member
// directory works without memorising environment variables.
describe("roster discovery for /cafe-team (#202)", () => {
  it("finds the roster by walking up from a member worktree", () => {
    const root = mkdtempSync(join(tmpdir(), "cafe-roster-"));
    writeFileSync(join(root, ".cafe"), "name: repo\nteam:\n  channel: repo-dev\n  members:\n    - { name: orch, duty: orchestrator, dir: . }\n");
    const member = join(root, "worktrees", "dev");
    mkdirSync(member, { recursive: true });
    expect(discoverRoster(member)).toEqual({ dir: root, skipped: [] });
  });

  it("prefers the nearest team roster and skips a broken one", () => {
    const root = mkdtempSync(join(tmpdir(), "cafe-roster-"));
    writeFileSync(join(root, ".cafe"), "name: repo\nteam:\n  channel: repo-dev\n  members:\n    - { name: orch, duty: orchestrator, dir: . }\n");
    const sub = join(root, "a", "b");
    mkdirSync(sub, { recursive: true });
    // A broken .cafe in between must not stop the walk-up.
    writeFileSync(join(root, "a", ".cafe"), "team: [unclosed\n");
    expect(discoverRoster(sub)).toEqual({ dir: root, skipped: [expect.stringContaining(join(root, "a", ".cafe"))] });
  });

  it("returns undefined when no team roster exists above the cwd", () => {
    const empty = mkdtempSync(join(tmpdir(), "cafe-roster-none-"));
    expect(discoverRoster(empty)).toEqual({ skipped: [] });
  });
});