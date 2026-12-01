import { describe, expect, it } from "vitest";
import { renderTeamPlaybook } from "@cafe/protocol";

const roster = [
  { name: "orch", duty: "orchestrator", online: true, frontDoor: true },
  { name: "dev", duty: "developer", online: true },
  { name: "mon", duty: "monitor", online: true, observer: true },
];
const play = (self: (typeof roster)[number] & { access?: "read-only" | "write" }) =>
  renderTeamPlaybook({ team: "lab", channel: "lab", self, orchestrator: "orch", roster });

// #127: a member generalized one failed sample into a wrong root cause, with nothing to check it by.
// #128 (owner decision 2026-12-01): an observer may record what it found in the issue ledger itself —
// but only when its roster entry grants write access; a read-only observer still reports to the front door.
describe("playbook boundaries (#127, #128)", () => {
  it("asks a member to back a cause with the command and its raw output", () => {
    const text = play(roster[1]!);
    expect(text).toMatch(/command you ran and its raw output/);
    expect(text).toMatch(/one sample is not a pattern/i);
  });

  it("lets a write-access observer record findings in the ledger, and keeps a read-only one reporting", () => {
    const writer = play({ ...roster[2]!, access: "write" });
    expect(writer).toMatch(/issue ledger/);
    expect(writer).toMatch(/do not edit code/i);
    const reader = play(roster[2]!);
    expect(reader).not.toMatch(/issue ledger/);
    expect(reader).toMatch(/Report an anomaly to the orchestrator/);
  });
});
