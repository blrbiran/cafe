import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { TeamSpec } from "@cafe/protocol";
import { CafeClient } from "@cafe/protocol/client";
import { identity, startDaemon } from "./helpers.ts";

// #183: the roster `dir` bound TUI members but a headless-declared member could be claimed from any
// directory. Refusing that would break legitimate manual starts (a worktree, a copy), so the daemon
// records the mismatch — visible in `cafe agents` / /api/agents — and #165 already stops a second
// live copy of the same member.
const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

describe("headless roster member started outside its directory (#183)", () => {
  it("registers but is marked memberDirMismatch", async () => {
    const d = await startDaemon("headless-dir", { mode: "root" });
    cleanup.push(d.stop);
    const devDir = join(d.home, "worktrees/dev");
    mkdirSync(devDir, { recursive: true });
    d.daemon.publishRoster(d.home, TeamSpec.parse({
      name: "lab", channel: "lab",
      members: [{ name: "orch", duty: "orchestrator", dir: ".", mode: "headless" }, { name: "dev", duty: "developer", dir: "worktrees/dev", mode: "headless" }],
    }));
    const asDev = identity("dev", { team: "lab", teamChannel: "lab", member: "dev", duty: "developer", mode: "headless", cwd: d.home, channels: ["lab"] });
    const wrong = new CafeClient({ daemon: d.addr });
    cleanup.push(() => wrong.close());
    await expect(wrong.connect(asDev)).resolves.toMatchObject({ member: "dev", memberDirMismatch: true });

    const right = new CafeClient({ daemon: d.addr });
    cleanup.push(() => right.close());
    await right.connect({ ...asDev, cwd: devDir }).catch(() => {});
  });
});