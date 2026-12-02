import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { Supervisor } from "../packages/daemon/src/supervisor.ts";
import type { TeamSpec } from "@cafe/protocol";
import { waitFor } from "./helpers.ts";

// v4-24 (#282): a working member with a directory of its own runs with its normal tools by default;
// when only its effective access changes, `team sync` restarts it with the new access in the same sync.
const FAKE_PI = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-pi.mjs");
chmodSync(FAKE_PI, 0o755);
const cleanup: Array<() => Promise<void> | void> = [];
const pidfiles: string[] = [];
afterEach(async () => {
  const pids = pidfiles.splice(0).flatMap((f) => (existsSync(f) ? readFileSync(f, "utf8").split("\n").filter(Boolean).map(Number) : []));
  while (cleanup.length) await cleanup.pop()!();
  for (const pid of pids) for (const t of [-pid, pid]) try { process.kill(t, "SIGKILL"); } catch {}
  delete process.env.FAKE_PI_PIDFILE;
});

function setup() {
  const root = mkdtempSync(join(tmpdir(), "cafe-v424-"));
  const home = join(root, "home");
  const roster = join(root, "repo");
  mkdirSync(home);
  for (const d of ["", "worktrees/dev", "worktrees/rev"]) mkdirSync(join(roster, d), { recursive: true });
  writeFileSync(join(roster, ".cafe"), "fixture");
  const pidfile = join(root, "pids.txt");
  pidfiles.push(pidfile);
  process.env.FAKE_PI_PIDFILE = pidfile;
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const sup = new Supervisor({ home, daemonAddr: "127.0.0.1:1", token: "t", piBin: FAKE_PI, extension: "/dev/null", graceMs: 250, trustUnverifiedRuntime: true });
  cleanup.push(() => sup.shutdown());
  return { roster, sup };
}

const m = (name: string, dir: string, over: Partial<TeamSpec["members"][number]> = {}): TeamSpec["members"][number] =>
  ({ name, description: "", tags: [], scope: [], mode: "headless", dir, ...over });
const spec = (members: TeamSpec["members"]): TeamSpec => ({ name: "repo", channel: "dev", members });
const launched = (sup: Supervisor, name: string) =>
  ((sup as unknown as { workers: Array<{ member?: string; spec: { access?: string }; writeScope?: unknown }> }).workers)
    .find((w) => w.member === name);

describe("member default access (v4-24)", () => {
  it("launches a working member with its own directory as a writer, the front door read-only", () => {
    const { roster, sup } = setup();
    const team = spec([m("orch", ".", { duty: "orchestrator" }), m("dev", "worktrees/dev", { duty: "developer" })]);
    sup.commitRosterWriteScopes(roster, team);
    sup.startTeam(roster, team);
    expect(launched(sup, "dev")?.spec.access).toBe("workspace-write");
    expect(launched(sup, "dev")?.writeScope).toBeTruthy();
    expect(launched(sup, "orch")?.spec.access).toBe("read-only");
  });

  it("a one-member start judges the default against the whole roster", () => {
    const { roster, sup } = setup();
    const team = spec([m("a", "worktrees/dev"), m("b", "worktrees/dev")]);
    sup.commitRosterWriteScopes(roster, team);
    sup.startTeam(roster, { ...team, members: [team.members[0]!] }, true, team.members);
    expect(launched(sup, "a")?.spec.access).toBe("read-only");
  });

  it("the teamlab shape (TUI front door at the root, headless members in worktrees) still commits", () => {
    const { roster, sup } = setup();
    const team = spec([m("orch", ".", { duty: "orchestrator", mode: "tui" }), m("dev", "worktrees/dev"), m("rev", "worktrees/rev")]);
    expect(() => sup.commitRosterWriteScopes(roster, team)).not.toThrow();
    sup.startTeam(roster, team);
    expect(launched(sup, "dev")?.spec.access).toBe("read-only");
  });

  // Review r50: an upward change is not a safety stop. A sync that fails its preflight leaves the
  // read-only worker running instead of stopping it and forgetting to start it again.
  it("a failed sync does not stop a read-only worker that would have become a writer", async () => {
    const { roster, sup } = setup();
    const shared = spec([m("dev", "worktrees/dev"), m("pair", "worktrees/dev")]);
    sup.commitRosterWriteScopes(roster, shared);
    sup.startTeam(roster, shared);
    const before = sup.list().find((w) => w.member === "dev")!.pid;
    await expect(sup.syncTeam(roster, spec([m("dev", "worktrees/dev"), m("ghost", "worktrees/missing")]))).rejects.toThrow();
    expect(launched(sup, "dev")?.spec.access).toBe("read-only");
    expect(sup.list().find((w) => w.member === "dev")?.pid).toBe(before);
  });

  it("team sync restarts a member whose access changed, in both directions, in the same sync", async () => {
    const { roster, sup } = setup();
    // dev shares worktrees/dev with a second member: read-only by default.
    const shared = spec([m("dev", "worktrees/dev"), m("pair", "worktrees/dev")]);
    sup.commitRosterWriteScopes(roster, shared);
    sup.startTeam(roster, shared);
    expect(launched(sup, "dev")?.spec.access).toBe("read-only");

    // The other member leaves: dev's directory is its own now. Same declared settings, new access.
    const alone = spec([m("dev", "worktrees/dev")]);
    expect(() => sup.startTeam(roster, alone, true, alone.members)).toThrow(/access changed.*run cafe team sync/);
    const up = await sup.syncTeam(roster, alone);
    expect(up.restarted).toContain("dev");
    await waitFor(() => launched(sup, "dev")?.spec.access === "workspace-write");
    expect(sup.list().find((w) => w.member === "dev")).toBeTruthy();

    // A member joins in the same directory: dev goes back to read-only, again restarted.
    const down = await sup.syncTeam(roster, shared);
    expect(down.restarted).toContain("dev");
    await waitFor(() => launched(sup, "dev")?.spec.access === "read-only");
  });
});
