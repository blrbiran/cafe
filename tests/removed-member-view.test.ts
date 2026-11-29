import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { TeamSpec } from "@cafe/protocol";
import { CafeClient } from "@cafe/protocol/client";
import { identity, startDaemon } from "./helpers.ts";

// #140: a member removed from an authoritative roster can no longer be a delivery target, but
// /api/agents still listed it as a normal idle agent — a person had no way to see it was excluded.
const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

describe("a removed roster member is marked, not silent (#140)", () => {
  it("carries inRoster (false when removed) in the agents view", async () => {
    const d = await startDaemon("removed-mark", { mode: "root" });
    cleanup.push(d.stop);
    mkdirSync(join(d.home, "worktrees/dev"), { recursive: true });
    const spec = TeamSpec.parse({
      name: "lab", channel: "lab",
      members: [{ name: "orch", duty: "orchestrator", dir: ".", mode: "headless" }, { name: "dev", duty: "developer", dir: "worktrees/dev", mode: "headless" }],
    });
    d.daemon.publishRoster(d.home, spec);
    const dev = new CafeClient({ daemon: d.addr });
    cleanup.push(() => dev.close());
    await dev.connect(identity("dev", { team: "lab", teamChannel: "lab", member: "dev", duty: "developer", channels: ["lab"] }));

    const view = async (): Promise<Array<{ member?: string; inRoster?: boolean }>> =>
      await (await fetch(`http://${d.addr}/api/agents`)).json() as never;
    expect((await view()).find((a) => a.member === "dev")?.inRoster).toBe(true);

    d.daemon.publishRoster(d.home, TeamSpec.parse({ ...spec, members: [spec.members[0]!] }));
    expect((await view()).find((a) => a.member === "dev")?.inRoster).toBe(false);
  });
});