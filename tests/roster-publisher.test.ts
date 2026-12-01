import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { TeamSpec, describeRosterChange, type TeamRosterUpdate } from "@cafe/protocol";
import { CafeClient } from "@cafe/protocol/client";
import { identity, startDaemon, waitFor } from "./helpers.ts";

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

// #189 criterion 4: a member removed or changed by a roster saw no source. The note now names the
// Host and roster directory that published it.
describe("roster notes name their publisher (#189)", () => {
  it("carries by: {host, dir} and says it in the note", async () => {
    const d = await startDaemon("pub", { mode: "root" });
    cleanup.push(d.stop);
    mkdirSync(join(d.home, "worktrees/dev"), { recursive: true });
    const spec = (extra: Array<{ name: string; duty: string; dir: string; mode: "headless" }> = []) => TeamSpec.parse({
      name: "lab", channel: "lab",
      members: [{ name: "orch", duty: "orchestrator", dir: ".", mode: "headless" }, { name: "dev", duty: "developer", dir: "worktrees/dev", mode: "headless" }, ...extra],
    });
    d.daemon.publishRoster(d.home, spec());
    const dev = new CafeClient({ daemon: d.addr });
    cleanup.push(() => dev.close());
    const notes: TeamRosterUpdate[] = [];
    dev.onRoster((u) => notes.push(u));
    await dev.connect(identity("dev", { team: "lab", teamChannel: "lab", member: "dev", duty: "developer", channels: ["lab"] }));
    d.daemon.publishRoster(d.home, spec([{ name: "rev", duty: "reviewer", dir: ".", mode: "headless" }]));
    await waitFor(() => notes.length > 0);
    expect(notes[0]!.by?.host).toBe("pub");
    expect(notes[0]!.by?.dir).toBe(realpathSync(d.home));
    expect(describeRosterChange(notes[0]!)).toContain(`Published from ${realpathSync(d.home)} on pub`);
  });
});
