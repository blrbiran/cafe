import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CafeClient } from "@cafe/protocol/client";
import { memberLaunchHash, readCafeFile } from "@cafe/protocol/cafe-file";
import { identity, startDaemon } from "./helpers.ts";

// #228: after an upgrade every running TUI went offline with one flat `team_launch_mismatch`
// message that told the person to "open this member's terminal in its committed roster directory".
// When the directory is already correct, that advice cannot work: the real cause is a terminal
// running the previous build. The two cases now have different codes and different next steps.
const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

describe("outdated terminal is its own error (#228)", () => {
  it("says team_terminal_outdated when the directory is right but the build is old", async () => {
    const d = await startDaemon("tui-outdated", { mode: "root" });
    cleanup.push(d.stop);
    const cwd = join(d.home, "member");
    mkdirSync(cwd, { recursive: true });
    writeFileSync(join(d.home, ".cafe"), `name: repo\nteam:\n  channel: repo-dev\n  members:\n    - { name: orch, duty: orchestrator, mode: tui, dir: member }\n`);
    const spec = readCafeFile(join(d.home, ".cafe")).team!;
    d.daemon.publishRoster(d.home, spec);

    const client = new CafeClient({ daemon: d.addr });
    cleanup.push(() => client.close());
    // Correct cwd, but a hash from the previous build (the CLI changed since the process started).
    const stale = identity("orch", { team: "repo", teamChannel: "repo-dev", member: "orch", mode: "tui", cwd, memberLaunchHash: "0".repeat(64) });
    await expect(client.connect(stale)).rejects.toMatchObject({ code: "team_terminal_outdated" });

    // The same terminal after a restart (current hash) registers normally.
    const fresh = identity("orch", { team: "repo", teamChannel: "repo-dev", member: "orch", mode: "tui", cwd, memberLaunchHash: memberLaunchHash(d.home, spec, spec.members[0]!) });
    await expect(client.connect(fresh)).resolves.toMatchObject({ member: "orch" });
  });

  it("keeps the directory-mismatch code for a genuinely wrong directory", async () => {
    const d = await startDaemon("tui-wrong-dir", { mode: "root" });
    cleanup.push(d.stop);
    const right = join(d.home, "member");
    const wrong = join(d.home, "elsewhere");
    mkdirSync(right, { recursive: true });
    mkdirSync(wrong, { recursive: true });
    writeFileSync(join(d.home, ".cafe"), `name: repo\nteam:\n  channel: repo-dev\n  members:\n    - { name: orch, duty: orchestrator, mode: tui, dir: member }\n`);
    const spec = readCafeFile(join(d.home, ".cafe")).team!;
    d.daemon.publishRoster(d.home, spec);
    const client = new CafeClient({ daemon: d.addr });
    cleanup.push(() => client.close());
    const stale = identity("orch", { team: "repo", teamChannel: "repo-dev", member: "orch", mode: "tui", cwd: wrong, memberLaunchHash: "0".repeat(64) });
    await expect(client.connect(stale)).rejects.toMatchObject({ code: "team_launch_mismatch" });
  });
});