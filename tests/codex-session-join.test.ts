import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { readProcessStart } from "../packages/daemon/src/proc/processStart.ts";
import { readState, startDaemon, tempDir, useCleanup, waitFor } from "./helpers.ts";

// Round 162 (spec 2026-12-19 codex session join §3.3): a Codex TUI session's hook tells the daemon it
// started or ended; the daemon decides whether it joins, as which identity, and when it leaves.
const FAKE = join(dirname(fileURLToPath(import.meta.url)), "fixtures/fake-codex-tui.mjs");
const cleanup = useCleanup();

async function setup() {
  const tmp = realpathSync(tempDir(cleanup, "cafe-codex-join-"));
  const repo = join(tmp, "repo");
  const state = join(tmp, "state");
  mkdirSync(join(repo, "src"), { recursive: true });
  mkdirSync(state);
  writeFileSync(join(repo, ".cafe"), "name: joiner\nrole: barista\ndescription: answers in the person's Codex session\n");
  writeFileSync(join(state, "threads.json"), JSON.stringify([{ id: "t1", cwd: join(repo, "src") }, { id: "t2", cwd: repo }]));
  process.env.CAFE_CODEX_BIN = FAKE;
  process.env.FAKE_CODEX_STATE = state;
  cleanup.push(() => {
    delete process.env.CAFE_CODEX_BIN;
    delete process.env.FAKE_CODEX_STATE;
  });
  const root = await startDaemon("root", { mode: "root", noSupervisor: false });
  cleanup.push(root.stop);
  let clock = 1000;
  // A live Codex process to watch: this test process stands in for it.
  const parent = { pid: process.pid, lstart: (await readProcessStart(process.pid))! };
  const post = async (body: Record<string, unknown>) => {
    const res = await fetch(`http://${root.addr}/api/codex-session`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ at: clock++, ...(body.event === "start" ? { parent } : {}), ...body }) });
    return { status: res.status, body: await res.json() };
  };
  const workers = () => root.daemon.supervisor!.list();
  return { tmp, repo, root, post, workers, parent };
}

describe("a Codex session joins cafe by itself", () => {
  it("joins as its .cafe's identity from a subdirectory, once per session, and leaves when it ends", async () => {
    const { repo, root, post, workers } = await setup();
    const r = await post({ event: "start", thread: "t1", dir: join(repo, "src") });
    expect(r.body).toMatchObject({ joined: true, member: "joiner" });
    expect(workers()).toMatchObject([{ dir: repo, agent: "codex", joinedThread: "t1" }]);
    await waitFor(() => root.daemon.registry.all().some((a) => a.name === "joiner" && a.mode === "tui"), 15_000);
    // The same session again (a resume): nothing changes.
    expect((await post({ event: "start", thread: "t1", dir: repo })).body).toMatchObject({ joined: true });
    expect(workers()).toHaveLength(1);
    expect(readState(root.home, "baristas.json")).toMatchObject([{ dir: repo, tui: true, thread: "t1", session: { parent: { pid: process.pid } } }]);
    // Another session's end changes nothing; this session's end removes the member.
    expect((await post({ event: "end", thread: "other", dir: repo })).body).toMatchObject({ joined: false });
    expect(workers()).toHaveLength(1);
    await post({ event: "end", thread: "t1", dir: repo });
    expect(workers()).toEqual([]);
    expect(readState(root.home, "baristas.json")).toEqual([]);
  }, 30_000);

  it("a newer session takes the member over; events that lost a race change nothing", async () => {
    const { repo, post, workers } = await setup();
    await post({ event: "start", thread: "t1", dir: repo });
    await post({ event: "start", thread: "t2", dir: repo });
    expect(workers()).toMatchObject([{ joinedThread: "t2" }]);
    // The old session ending later does not remove the new one's member.
    await post({ event: "end", thread: "t1", dir: repo });
    expect(workers()).toMatchObject([{ joinedThread: "t2" }]);
    // An end that arrives after a later start of the same session (older `at`) is ignored.
    const late = await post({ event: "end", thread: "t2", dir: repo, at: 1 });
    expect(late.body).toMatchObject({ joined: false, reason: "an older event for this session" });
    expect(workers()).toMatchObject([{ joinedThread: "t2" }]);
  }, 30_000);

  it("never takes over a member someone started, even on a subdirectory or a symlinked path", async () => {
    const { tmp, repo, root, post, workers } = await setup();
    const link = join(tmp, "link");
    symlinkSync(repo, link);
    root.daemon.supervisor!.start({ dir: join(link, "src"), agent: "codex", tui: true, thread: "t1" });
    const r = await post({ event: "start", thread: "t2", dir: repo });
    expect(r.body).toMatchObject({ joined: false, reason: expect.stringContaining("someone started") });
    expect(workers()).toHaveLength(1);
    expect(workers()[0]!.joinedThread).toBeUndefined();
    await post({ event: "end", thread: "t1", dir: repo });
    expect(workers()).toHaveLength(1);
  }, 30_000);

  it("a session whose member a person stopped stays out; a new session joins", async () => {
    const { repo, root, post, workers } = await setup();
    await post({ event: "start", thread: "t1", dir: repo });
    // `cafe barista stop` from the session's subdirectory finds the member at the .cafe directory.
    expect(root.daemon.supervisor!.stop(join(repo, "src"))).toBe(1);
    expect((await post({ event: "start", thread: "t1", dir: repo })).body).toMatchObject({ joined: false, reason: expect.stringContaining("cafe barista stop") });
    expect(workers()).toEqual([]);
    expect((await post({ event: "start", thread: "t2", dir: repo })).body).toMatchObject({ joined: true });
  }, 30_000);

  it("only a Barista .cafe joins; a team roster or a customer does not", async () => {
    const { tmp, post, workers } = await setup();
    const none = join(tmp, "none");
    const customer = join(tmp, "customer");
    const team = join(tmp, "team");
    for (const d of [none, customer, team]) mkdirSync(d);
    writeFileSync(join(customer, ".cafe"), "name: asker\nrole: customer\n");
    writeFileSync(join(team, ".cafe"), "name: crew\nteam:\n  name: crew\n  channel: crew\n  members:\n    - name: dev\n      dir: .\n      duty: orchestrator\n");
    expect((await post({ event: "start", thread: "a", dir: none })).body).toMatchObject({ joined: false, reason: expect.stringContaining("no .cafe") });
    expect((await post({ event: "start", thread: "b", dir: customer })).body).toMatchObject({ joined: false, reason: expect.stringContaining("not a barista") });
    expect((await post({ event: "start", thread: "c", dir: team })).body).toMatchObject({ joined: false, reason: expect.stringContaining("team roster") });
    expect(workers()).toEqual([]);
  }, 30_000);

  it("refuses malformed events", async () => {
    const { repo, post } = await setup();
    expect((await post({ event: "start", thread: "bad id!", dir: repo })).status).toBe(400);
    expect((await post({ event: "begin", thread: "t1", dir: repo })).status).toBe(400);
    expect((await post({ event: "start", thread: "t1", dir: "relative" })).status).toBe(400);
    expect((await post({ event: "start", thread: "t1", dir: repo, parent: { pid: "x" } })).status).toBe(400);
  }, 30_000);

  it("a joined member whose Codex process is gone is dropped; a session without one does not join", async () => {
    const { repo, root, post, workers, parent } = await setup();
    expect((await post({ event: "start", thread: "t1", dir: repo, parent: undefined })).body).toMatchObject({ joined: false, reason: expect.stringContaining("Codex process") });
    await post({ event: "start", thread: "t1", dir: repo });
    expect(await root.daemon.supervisor!.checkSessions()).toBe(0);
    expect(workers()).toHaveLength(1);
    // The same pid with another start time is another process: the session's Codex is gone. The new parent
    // is saved at once, so a restart judges the right process.
    const dead = { pid: parent.pid, lstart: "Mon Jan  1 00:00:00 2001" };
    await post({ event: "start", thread: "t1", dir: repo, parent: dead });
    expect(readState(root.home, "baristas.json")).toMatchObject([{ session: { parent: dead } }]);
    expect(await root.daemon.supervisor!.checkSessions()).toBe(1);
    expect(workers()).toEqual([]);
    expect(readState(root.home, "baristas.json")).toEqual([]);
  }, 30_000);

  it("a person's Barista that gave up is not taken over (its spec would be lost)", async () => {
    const { repo, root, post, workers } = await setup();
    const [w] = root.daemon.supervisor!.start({ dir: repo, agent: "codex", tui: true, thread: "t1" });
    const worker = (root.daemon.supervisor as unknown as { workers: Array<{ failed: boolean; spec: { dir: string } }> }).workers.find((x) => x.spec.dir === w!.dir)!;
    worker.failed = true;
    expect((await post({ event: "start", thread: "t2", dir: repo })).body).toMatchObject({ joined: false, reason: expect.stringContaining("someone started") });
    expect(workers()).toMatchObject([{ dir: repo }]);
    expect(workers()[0]!.joinedThread).toBeUndefined();
  }, 30_000);

  it("on restart, a session member whose Codex is gone (or never known) is not restored and leaves the saved list", async () => {
    const { repo, root, post, parent } = await setup();
    await post({ event: "start", thread: "t1", dir: repo });
    const home = root.home;
    const saved = readState(home, "baristas.json");
    const manual = { dir: repo + "/src", agent: "codex", tui: true, thread: "t2" };
    const { writeState } = await import("./helpers.ts");
    await root.daemon.supervisor!.shutdown();
    writeState(home, "baristas.json", [{ ...saved[0], session: { parent: { pid: parent.pid, lstart: "Mon Jan  1 00:00:00 2001" } } }, { ...saved[0], thread: "t3", session: {} }, manual]);
    const result = await root.daemon.supervisor!.restore();
    expect(result.notes.filter((n) => n.includes("ended while cafe was down"))).toHaveLength(2);
    expect(readState(home, "baristas.json")).toEqual([manual]);
  }, 30_000);
});
