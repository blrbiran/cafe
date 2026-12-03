import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { TeamSpec, renderTeamPlaybook } from "@cafe/protocol";
import { barista, identity, startDaemon } from "./helpers.ts";

// v4-24 (#282): the playbook only asks a member for what it can do. A read-only headless member has
// no shell (read, grep, find, ls and the cafe tools), so it is never told to run a command.
const roster = [
  { name: "orch", duty: "orchestrator", online: true, frontDoor: true, access: "read-only" as const },
  { name: "dev", duty: "developer", online: true, access: "write" as const },
  { name: "rev", duty: "reviewer", online: true, access: "read-only" as const },
  { name: "mon", duty: "monitor", online: true, observer: true, access: "read-only" as const },
];
const play = (name: string, over: Record<string, unknown> = {}) =>
  renderTeamPlaybook({ team: "lab", channel: "lab", self: { ...roster.find((m) => m.name === name)!, ...over }, orchestrator: "orch", roster });
const COMMANDS = /git checkout|git worktree|run its tests yourself|cafe channel threads|`cafe team status`|paste the command/;

describe("playbook by access (v4-24)", () => {
  it("a read-only member is told what it cannot do, and never asked to run a command", () => {
    const text = play("rev");
    expect(text).not.toMatch(COMMANDS);
    expect(text).toMatch(/You are read-only here: you can read files but cannot run commands/);
    expect(text).toMatch(/quote what you read \(file and line\)/);
  });

  it("a writing member keeps the r48 test and review lines", () => {
    const text = play("dev");
    expect(text).toMatch(/run its tests yourself/);
    expect(text).toMatch(/paste the command and the last lines of its raw output/);
    expect(text).toMatch(/command you ran and its raw output/);
    // #285: the tested tree must be the committed tree, or the reply says it was not.
    expect(text).toMatch(/run them on the tree you committed/);
    expect(text).toMatch(/not verified on a clean tree/);
  });

  it("r55 (#285): a writer may make a temporary clean checkout and is told to remove it; a reviewer avoids a dirty directory", () => {
    const text = play("dev");
    expect(text).toMatch(/except a temporary clean checkout for testing \(remove it afterwards with git worktree remove <tmp>\)/);
    expect(text).toMatch(/if git status shows uncommitted changes there, test in a clean checkout/);
    expect(play("rev")).not.toMatch(/git worktree remove/);
  });

  it("r55 (#285): the front door keeps a member's evidence caveat in its report", () => {
    expect(play("orch")).toMatch(/not verified on a clean tree \(or any other caveat about its evidence\), keep that caveat in your report in its words/);
  });

  it("a read-only member is not told to make a clean checkout (#285)", () => {
    expect(play("orch")).not.toMatch(/clean checkout/);
  });

  it("a read-only observer reads its digest instead of running cafe commands; a writer keeps them", () => {
    expect(play("mon")).not.toMatch(COMMANDS);
    expect(play("mon")).toMatch(/the digest is your view of the channel/);
    expect(play("mon", { access: "write" })).toMatch(/cafe channel threads lab --full/);
  });

  it("the front door sees who cannot run commands and assigns command work elsewhere", () => {
    const text = play("orch");
    expect(text).toMatch(/rev\/reviewer \(read-only\)/);
    expect(text).not.toMatch(/dev\/developer \(read-only\)/);
    expect(text).toMatch(/Assign anything that needs a command .* members marked \(read-only\) cannot/);
    expect(text).not.toMatch(/`cafe team status`/);
  });

  it("a member without access on its entry (a terminal) keeps today's text", () => {
    const text = renderTeamPlaybook({ team: "lab", channel: "lab", self: { name: "t", duty: "developer", online: true }, orchestrator: "orch", roster });
    expect(text).toMatch(/run its tests yourself/);
    expect(text).toMatch(/`cafe team status`/);
  });
});

describe("registration playbook carries the member's access (v4-24)", () => {
  const cleanup: Array<() => Promise<void> | void> = [];
  afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });

  it("a write observer gets the ledger line at registration; a working member with its own directory can run commands", async () => {
    const d = await startDaemon("pb24", { mode: "root" });
    cleanup.push(d.stop);
    for (const dir of ["dev", "ledger"]) mkdirSync(join(d.home, dir), { recursive: true });
    d.daemon.publishRoster(d.home, TeamSpec.parse({
      name: "shop", channel: "shop",
      members: [
        { name: "orch", duty: "orchestrator", channels: ["shop"] },
        { name: "dev", duty: "developer", dir: "dev", channels: ["shop"] },
        { name: "mon", duty: "monitor", observer: true, dir: "ledger", access: "write", channels: ["shop"] },
      ],
    }));
    const enter = async (name: string, duty: string) => {
      const b = await barista(d.addr, identity(name, { team: "shop", teamChannel: "shop", member: name, duty, channels: ["shop"] }));
      cleanup.push(() => b.client.close());
      return b.client.teamContext!;
    };
    const mon = await enter("mon", "monitor");
    expect(mon.playbook).toMatch(/issue ledger/);
    const dev = await enter("dev", "developer");
    expect(dev.playbook).toMatch(/run its tests yourself/);
    expect(dev.roster.find((m) => m.name === "dev")?.access).toBe("write");
    expect(dev.roster.find((m) => m.name === "orch")?.access).toBe("read-only");
  });

  // #296: the playbook said "the ledger named in your description" but the description never reached
  // the member. Registration now quotes it with the roster directory its relative paths start at.
  it("an observer sees its own roster description and the roster directory at registration (#296)", async () => {
    const d = await startDaemon("pb296", { mode: "root" });
    cleanup.push(d.stop);
    mkdirSync(join(d.home, "notes"), { recursive: true });
    d.daemon.publishRoster(d.home, TeamSpec.parse({
      name: "lab", channel: "lab",
      members: [
        { name: "orch", duty: "orchestrator", channels: ["lab"] },
        { name: "mon", duty: "monitor", observer: true, dir: "notes", access: "write", channels: ["lab"], description: "Records confirmed anomalies in notes/ledger.md" },
        { name: "mon2", duty: "monitor", observer: true, dir: "notes", access: "write", channels: ["lab"] },
      ],
    }));
    const enter = async (name: string) => {
      const b = await barista(d.addr, identity(name, { team: "lab", teamChannel: "lab", member: name, duty: "monitor", channels: ["lab"] }));
      cleanup.push(() => b.client.close());
      return b.client.teamContext!;
    };
    const mon = await enter("mon");
    expect(mon.self.description).toBe("Records confirmed anomalies in notes/ledger.md");
    expect(mon.self.rosterDir).toBeTruthy();
    expect(mon.playbook).toContain("Your roster description: Records confirmed anomalies in notes/ledger.md");
    expect(mon.playbook).toContain(`starts at the roster directory ${mon.self.rosterDir}.`);
    expect(mon.playbook).toMatch(/ledger named in your roster description above/);
    // Without a description the playbook says where to ask instead of pointing at nothing.
    const mon2 = await enter("mon2");
    expect(mon2.self.description).toBeUndefined();
    expect(mon2.playbook).not.toMatch(/named in your (roster )?description/);
    expect(mon2.playbook).toMatch(/no description naming an issue ledger: ask the orchestrator with to: "orch"/);
  });

  // v4-28 (#297): a member ends its run with the whole answer; the orchestrator's wording is unchanged.
  it("tells a member to end its run with the complete answer (v4-28)", () => {
    expect(play("dev")).toContain("End your run with the complete answer, including the evidence");
    expect(play("rev")).toContain("End your run with the complete answer");
    expect(play("orch")).not.toContain("End your run with the complete answer");
    // claude/codex reply with cafe_reply themselves; ending the turn is not their reply.
    expect(renderTeamPlaybook({ team: "lab", channel: "lab", self: roster[1]!, orchestrator: "orch", roster, runtime: "claude" })).not.toContain("End your run with the complete answer");
  });
});

// #304: "I'll reply later" closed an Order as done and the result never arrived.
describe("a member never answers with a promise (#304)", () => {
  it("waits within the run or says there is no result, and reports a late one (pi/omp)", () => {
    for (const name of ["dev", "rev"]) {
      const text = play(name);
      expect(text).toMatch(/Never end your turn with a promise to reply later.*wait for it within this run, or say plainly that this run has no result yet/);
      expect(text).toContain("cafe_reply({ reportThreadId, reportOrderId, text })");
    }
    // claude/codex members have no report tool, so only the first half is theirs.
    const claude = renderTeamPlaybook({ team: "lab", channel: "lab", self: roster[1]!, orchestrator: "orch", roster, runtime: "claude" });
    expect(claude).toMatch(/Never end your turn with a promise to reply later/);
    expect(claude).not.toContain("reportThreadId");
    expect(play("orch")).not.toContain("promise to reply later");
  });
});
