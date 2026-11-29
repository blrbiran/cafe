import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { TeamSpec } from "@cafe/protocol";
import { startDaemon } from "./helpers.ts";

// #195/#189: once a rosterOwner was pinned to a directory, `team remove` never cleared it, so
// delete-then-rebuild in a new directory was refused forever, and the error pointed at the old
// (possibly deleted) directory without naming `cafe team relocate`.
const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

const roster = (name: string) => [
  `name: ${name}`,
  "description: test roster",
  "team:",
  `  name: ${name}`,
  `  channel: ${name}`,
  "  members:",
  "    - name: orch",
  "      duty: orchestrator",
  "      mode: headless",
  "      dir: .",
  "    - name: dev",
  "      duty: developer",
  "      mode: headless",
  "      dir: worktrees/dev",
  "",
].join("\n");

describe("roster owner is released on remove (#195)", () => {
  it("lets the same dir publish again after the team was removed", async () => {
    const d = await startDaemon("roster-release", { mode: "root" });
    cleanup.push(d.stop);
    const dir = mkdtempSync(join(tmpdir(), "cafe-roster-"));
    writeFileSync(join(dir, ".cafe"), roster("rel"));
    expect(d.daemon.publishRoster(dir, TeamSpec.parse({ name: "rel", channel: "rel", members: [{ name: "orch", duty: "orchestrator", mode: "headless", dir: "." }] }))).toBeUndefined();
    d.daemon.removeTeam("rel");
    // Publishing again from the same directory must not be refused by a stale pin.
    expect(() => d.daemon.publishRoster(dir, TeamSpec.parse({ name: "rel", channel: "rel", members: [{ name: "orch", duty: "orchestrator", mode: "headless", dir: "." }] }))).not.toThrow();
  });

  it("frees the name so a rebuilt roster can live in a new directory", async () => {
    const d = await startDaemon("roster-move", { mode: "root" });
    cleanup.push(d.stop);
    const a = mkdtempSync(join(tmpdir(), "cafe-roster-old-"));
    const b = mkdtempSync(join(tmpdir(), "cafe-roster-new-"));
    const spec = TeamSpec.parse({ name: "moved", channel: "moved", members: [{ name: "orch", duty: "orchestrator", mode: "headless", dir: "." }] });
    d.daemon.publishRoster(a, spec);
    d.daemon.removeTeam("moved");
    // The old pin would have refused this forever (#195).
    expect(() => d.daemon.publishRoster(b, spec)).not.toThrow();
  });

  it("names cafe team relocate when another directory still owns the roster", async () => {
    const d = await startDaemon("roster-conflict", { mode: "root" });
    cleanup.push(d.stop);
    const a = mkdtempSync(join(tmpdir(), "cafe-roster-a-"));
    const b = mkdtempSync(join(tmpdir(), "cafe-roster-b-"));
    writeFileSync(join(a, ".cafe"), roster("clash"));
    writeFileSync(join(b, ".cafe"), roster("clash"));
    const spec = TeamSpec.parse({ name: "clash", channel: "clash", members: [{ name: "orch", duty: "orchestrator", mode: "headless", dir: "." }] });
    d.daemon.publishRoster(a, spec);
    // Moving a roster is `cafe team relocate`; a different directory publishing the same name is not.
    expect(() => d.daemon.publishRoster(b, spec)).toThrow(/cafe team relocate/);
  });
});