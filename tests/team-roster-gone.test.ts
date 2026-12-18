import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { rosterDrift } from "../packages/daemon/src/team-drift.ts";
import { teamRosterChecks } from "../packages/cli/src/doctor.ts";
import { rosterDriftBlock } from "../packages/cli/src/team-roster.ts";

/** #411: a running team whose roster directory was deleted is cleared with team remove, not synced. */
const spec = { name: "probelab", channel: "probelab", members: [{ name: "a" }, { name: "b" }] } as never;

it("points a team whose roster directory is gone at team remove, and a missing file still at sync", () => {
  const gone = join(tmpdir(), `cafe-r411-gone-${process.pid}`);
  const drift = rosterDrift(gone, spec);
  expect(drift).toMatchObject({ state: "missing", dirGone: true });
  const [check] = teamRosterChecks([{ rosterDir: gone, team: "probelab", file: drift, wanted: ["a"] }]);
  expect(check).toMatchObject({ level: "warn", next: expect.stringContaining("cafe team remove probelab") });
  expect(check!.next).not.toContain("team sync");
  expect(check!.detail).not.toContain("running team");
  expect(rosterDriftBlock(gone, drift, "probelab").join("\n")).toMatch(/no longer exists[\s\S]*cafe team remove probelab/);

  const dir = mkdtempSync(join(tmpdir(), "cafe-r411-file-"));
  try {
    const missing = rosterDrift(dir, spec);
    expect(missing.dirGone).toBeUndefined();
    const [fileCheck] = teamRosterChecks([{ rosterDir: dir, team: "probelab", file: missing, wanted: ["a"] }]);
    expect(fileCheck!.next).toContain(`cafe team sync --dir ${dir}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
