import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { CafeClient } from "@cafe/protocol/client";
import { TeamLaunchSpec } from "@cafe/protocol";
import { memberLaunchHash, readCafeFile } from "@cafe/protocol/cafe-file";
import { FAST, customer, identity, startDaemon, tempDir, useCleanup, waitFor } from "./helpers.ts";

/**
 * Round 192 (spec 2026-12-25 restart continues, stop ends): what happens to a background member's Orders,
 * conversation and identity when cafe restarts it, and when a person ends it.
 */
const MEMBER = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "durable-member.mjs");
chmodSync(MEMBER, 0o755);
const cleanup = useCleanup();
afterEach(() => { delete process.env.CAFE_PI_BIN; delete process.env.DURABLE_MEMBER_LOG; });

type Line = { pid: number; start?: string[]; agentId?: string; began?: string; interrupted?: string };

async function network(timing = {}) {
  const root = realpathSync(tempDir(cleanup, "cafe-member-restart-"));
  const home = join(root, "home");
  mkdirSync(home);
  const log = join(root, "member.jsonl");
  writeFileSync(log, "");
  // Named `pi`, so cafe gives it a conversation.
  symlinkSync(MEMBER, join(root, "pi"));
  process.env.CAFE_PI_BIN = join(root, "pi");
  process.env.DURABLE_MEMBER_LOG = log;
  const boot = (port = 0) => startDaemon("solo", { home, mode: "root", noSupervisor: false, timing: { ...FAST, heartbeatIntervalMs: 60_000, ...timing }, ...(port ? { port } : {}) });
  let d = await boot();
  cleanup.push(() => d.stop());
  const lines = (): Line[] => readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Line);
  const agents = () => lines().flatMap((l) => l.agentId ? [l.agentId] : []);
  const online = (n: number) => waitFor(() => agents().length >= n, 15_000);
  return {
    root, home, lines, agents, online,
    get d() { return d; },
    began: () => lines().flatMap((l) => l.began ? [l.began] : []),
    conversations: () => lines().flatMap((l) => l.start ? [l.start[l.start.indexOf("--session-dir") + 1]!] : []),
    async restart() { const port = d.server.port; await d.stop(); d = await boot(port); },
    async asker() { const c = await customer(d.addr); cleanup.push(() => c.close()); return c; },
    thread: (id: string) => d.daemon.thread(id)!.meta,
  };
}

function agentDir(root: string, name = "worker") {
  const dir = join(root, name);
  mkdirSync(dir);
  writeFileSync(join(dir, ".cafe"), `name: ${name}\n`);
  return dir;
}

/** One Order the member is on, and one it has received and not started. */
async function busyAndQueued(n: Awaited<ReturnType<typeof network>>, to = "worker") {
  const c = await n.asker();
  const busy = await c.ask({ body: "busy work", to });
  await waitFor(() => n.began().includes("busy work"));
  const queued = await c.ask({ body: "small thing", to });
  await waitFor(() => n.thread(queued.threadId).status === "working");
  return { busy, queued };
}

describe("cafe restarts a background member", () => {
  it("keeps its identity, its conversation and the Order it had not started; the interrupted one fails at once", async () => {
    const n = await network();
    n.d.daemon.supervisor!.start({ dir: agentDir(n.root) });
    await n.online(1);
    const { busy, queued } = await busyAndQueued(n);
    await n.restart();
    await waitFor(() => n.thread(queued.threadId).status === "done", 15_000);
    await waitFor(() => n.thread(busy.threadId).status === "failed");
    // Not the lease: that would be minutes here.
    expect(n.thread(busy.threadId).declines).toMatchObject([{ started: true, reason: expect.stringContaining("may already have changed something") }]);
    expect(n.began()).toEqual(["busy work", "small thing"]);
    expect(n.agents()[1]).toBe(n.agents()[0]);
    expect(n.lines().filter((l) => l.interrupted)).toHaveLength(1);
    const [first, second] = n.conversations();
    expect(second).toBe(first);
    expect(first!.startsWith(join(n.home, "agent-identities"))).toBe(true);
    expect(n.lines().find((l) => l.start)!.start).toEqual(expect.arrayContaining(["--continue"]));
  }, 40_000);

  it("keeps who it is when its access changes, in a conversation of its own", async () => {
    const n = await network();
    const dir = agentDir(n.root);
    const sup = n.d.daemon.supervisor!;
    sup.start({ dir });
    await n.online(1);
    const { queued } = await busyAndQueued(n);
    // What a sync does to a member whose settings changed: end the process, start another.
    const worker = (sup as any).workers[0];
    (sup as any).kill(worker);
    (sup as any).workers = [];
    sup.start({ dir, access: "workspace-write" });
    await waitFor(() => n.thread(queued.threadId).status === "done", 15_000);
    expect(n.agents()[1]).toBe(n.agents()[0]);
    expect(new Set(n.conversations()).size).toBe(2);
  }, 40_000);
});

describe("a person ends a background member", () => {
  it("hands back what it had, says what was not started, and starts a new conversation next time", async () => {
    const n = await network();
    const dir = agentDir(n.root);
    const sup = n.d.daemon.supervisor!;
    sup.start({ dir });
    await n.online(1);
    const { busy, queued } = await busyAndQueued(n);
    writeFileSync(join(n.conversations()[0]!, "old.jsonl"), "{}\n");
    sup.stop(dir);
    // Started again at once: it waits until the old one is dealt with.
    sup.start({ dir });
    await waitFor(() => n.thread(queued.threadId).status === "failed" && n.thread(busy.threadId).status === "failed");
    expect(n.thread(queued.threadId).declines).toMatchObject([{ started: false, reason: "the agent was stopped" }]);
    expect(n.thread(busy.threadId).declines).toMatchObject([{ started: true }]);
    await n.online(2);
    expect(n.began()).toEqual(["busy work"]);
    expect(n.agents()[1]).toBe(n.agents()[0]);
    expect(existsSync(join(n.conversations()[1]!, "old.jsonl"))).toBe(false);
    expect(readdirSync(join(n.home, "agent-identities")).filter((f) => f.endsWith(".left"))).toEqual([]);
  }, 40_000);

  it("finishes after a daemon that ended in the middle", async () => {
    const n = await network();
    const dir = agentDir(n.root);
    n.d.daemon.supervisor!.start({ dir });
    await n.online(1);
    const { queued } = await busyAndQueued(n);
    const file = readdirSync(join(n.home, "agent-identities")).find((f) => f.endsWith(".json"))!;
    writeFileSync(join(n.home, "agent-identities", `${file}.left`), JSON.stringify({ reason: "the agent was stopped", forget: true }), { mode: 0o600 });
    await n.restart();
    await waitFor(() => n.thread(queued.threadId).status === "failed", 15_000);
    expect(n.thread(queued.threadId).declines).toMatchObject([{ started: false }]);
    await n.online(2);
    expect(n.began()).toEqual(["busy work"]);
  }, 40_000);

  it("leaves alone an answer the member gave to a question others are still on", async () => {
    const n = await network();
    const sup = n.d.daemon.supervisor!;
    const [a, b] = [agentDir(n.root, "alpha"), agentDir(n.root, "bravo")];
    sup.start({ dir: a });
    sup.start({ dir: b });
    await n.online(2);
    const c = await n.asker();
    await c.ask({ body: "busy bravo", to: "bravo" });
    const both = await c.ask({ body: "who owns this?", broadcast: true, collect: "all" });
    const replied = () => n.d.daemon.thread(both.threadId)!.events.filter(({ event }) => event.type === "order.replied" || event.type === "order.final-accepted").length;
    await waitFor(() => replied() === 1);
    sup.stop(a);
    await waitFor(() => !n.d.daemon.registry.all().some((r) => r.name === "alpha" && r.status !== "offline"));
    await new Promise((r) => setTimeout(r, 500));
    expect(readdirSync(join(n.home, "agent-identities")).filter((f) => f.endsWith(".left"))).toEqual([]);
    expect(n.thread(both.threadId).declines ?? []).toEqual([]);
  }, 40_000);

  it("finds a member dropped by a sync that failed halfway", async () => {
    const n = await network();
    const roster = join(n.root, "repo");
    for (const d of ["", "front", "b"]) mkdirSync(join(roster, d));
    const write = (more: string) => writeFileSync(join(roster, ".cafe"), `name: lab\nteam:\n  channel: lab\n  members:\n    - { name: orch, dir: front, duty: orchestrator, mode: tui }\n${more}`);
    const sync = async () => (await fetch(`http://${n.d.addr}/api/team-sync`, { method: "POST", headers: { authorization: "Bearer t0k", "content-type": "application/json" }, body: JSON.stringify({ rosterDir: roster }) })).status;
    write("    - { name: b, dir: b, duty: developer, access: read-only }\n");
    expect(await sync()).toBe(200);
    await n.online(1);
    const { queued } = await busyAndQueued(n, "b");
    write("");
    const sup = n.d.daemon.supervisor as any;
    const commit = sup.commitRosterWriteScopes;
    sup.commitRosterWriteScopes = () => { sup.commitRosterWriteScopes = commit; throw new Error("disk full"); };
    expect(await sync()).not.toBe(200);
    await waitFor(() => n.thread(queued.threadId).status === "failed");
    expect(await sync()).toBe(200);
  }, 40_000);

  it("team: a stop ends a member's queue, a member dropped from the file too, and a terminal takes over the rest", async () => {
    const n = await network();
    const roster = join(n.root, "repo");
    for (const d of ["", "front", "a", "b", "c"]) mkdirSync(join(roster, d));
    const write = (...names: string[]) => {
      writeFileSync(join(roster, ".cafe"), ["name: lab", "team:", "  channel: lab", "  members:", "    - { name: orch, dir: front, duty: orchestrator, mode: tui }", ...names.map((m) => `    - { name: ${m}, dir: ${m}, duty: developer, access: read-only }`), ""].join("\n"));
      return TeamLaunchSpec.parse(readCafeFile(join(roster, ".cafe")).team);
    };
    const call = async (path: string, body: object) => {
      const r = await fetch(`http://${n.d.addr}${path}`, { method: "POST", headers: { authorization: "Bearer t0k", "content-type": "application/json" }, body: JSON.stringify(body) });
      expect(r.status, await r.clone().text()).toBe(200);
    };
    write("a", "b", "c");
    await call("/api/team-sync", { rosterDir: roster });
    await n.online(3);
    const c = await n.asker();
    const ask = async (member: string) => {
      const busy = await c.ask({ body: `busy ${member}`, to: member });
      await waitFor(() => n.began().includes(`busy ${member}`));
      const queued = await c.ask({ body: `later ${member}`, to: member });
      await waitFor(() => n.thread(queued.threadId).status === "working");
      return { busy, queued };
    };
    const [a, b, cc] = [await ask("a"), await ask("b"), await ask("c")];
    const ended = async (threadId: string, reason: string) => {
      await waitFor(() => n.thread(threadId).status === "failed", 10_000);
      expect(n.thread(threadId).declines).toMatchObject([{ started: false, reason }]);
    };

    await call("/api/team-stop", { rosterDir: roster, members: ["a"] });
    await ended(a.queued.threadId, "the member was stopped");
    expect(n.thread(b.queued.threadId).status).toBe("working");

    write("a", "c");
    await call("/api/team-sync", { rosterDir: roster });
    await ended(b.queued.threadId, "the member was removed from the team");

    const files = readdirSync(join(n.home, "agent-identities"));
    const terminal = new CafeClient({ daemon: n.d.addr });
    cleanup.push(() => terminal.close());
    const spec = n.d.daemon.supervisor!.syncedSpec(roster)!;
    await terminal.connect(identity("c", { memberLaunchHash: memberLaunchHash(roster, spec, spec.members.find((m) => m.name === "c")!), member: "c", team: "lab", teamChannel: "lab", mode: "tui", cwd: join(roster, "c") }));
    await ended(cc.queued.threadId, "the member was taken over at its terminal");
    expect(n.thread(cc.busy.threadId).status).toBe("failed");
    // It comes back when the terminal closes, so its conversation stays.
    expect(readdirSync(join(n.home, "agent-identities")).filter((f) => !f.includes("."))).toHaveLength(1);
    expect(files.filter((f) => !f.includes("."))).toHaveLength(1);
  }, 60_000);
});
