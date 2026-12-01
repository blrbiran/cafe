import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { TeamSpec } from "@cafe/protocol";
import { readCafeFile } from "@cafe/protocol/cafe-file";
import { rosterFileMatches } from "../packages/daemon/src/team-paths.ts";

// r48: after `cafe daemon stop/start`, headless team members were never restarted. The restore check
// compared the saved roster with the file using JSON.stringify, which depends on key order: a `.cafe`
// that names the team at the top level gets `team.name` appended last when parsed, while the saved
// spec (TeamSpec.parse) has it first — so every restart reported "roster changed since the last sync".
const root = mkdtempSync(join(tmpdir(), "cafe-roster-restore-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("roster restore check (r48)", () => {
  it("treats a saved spec that differs only in key order as unchanged", () => {
    writeFileSync(join(root, ".cafe"), [
      "name: lab",
      "team:",
      "  channel: lab",
      "  members:",
      "    - { name: orch, duty: orchestrator, mode: headless, dir: . }",
      "    - { name: dev, duty: developer, mode: headless, dir: dev, access: write }",
      "",
    ].join("\n"));
    const saved = TeamSpec.parse(readCafeFile(join(root, ".cafe")).team);
    expect(JSON.stringify(saved)).not.toBe(JSON.stringify(readCafeFile(join(root, ".cafe")).team));
    expect(rosterFileMatches(root, saved)).toBe(true);
  });

  it("still sees a real change", () => {
    const saved = TeamSpec.parse(readCafeFile(join(root, ".cafe")).team);
    writeFileSync(join(root, ".cafe"), [
      "name: lab",
      "team:",
      "  channel: lab",
      "  members:",
      "    - { name: orch, duty: orchestrator, mode: headless, dir: . }",
      "    - { name: dev, duty: developer, mode: headless, dir: dev }",
      "",
    ].join("\n"));
    expect(rosterFileMatches(root, saved)).toBe(false);
  });
});
