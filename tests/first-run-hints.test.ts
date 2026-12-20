import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { orderDeliveryFailure, START_AGENT_NEXT } from "@cafe/protocol";
import { startDaemon, useCleanup } from "./helpers.ts";

const BIN = resolve(import.meta.dirname, "../packages/cli/bin/cafe.js");
const cleanup = useCleanup();

/** Round 160 new-user walkthrough: a first run with no agent must say what to do next. */
describe("first-run hints", () => {
  it("a failed delivery says what happened once and, where there is one, the next step", () => {
    const none = orderDeliveryFailure({ threadId: "T", orderId: "O", decision: { targets: [], reason: "no eligible baristas", failure: "no_online_barista" } })!;
    expect(none.message).toBe("Not delivered: no eligible baristas (Thread T, Order O)");
    expect(none.next).toContain("cafe agents");
    expect(none.next).toContain(START_AGENT_NEXT);
    const noOwner = orderDeliveryFailure({ threadId: "T", orderId: "O", decision: { targets: [], reason: "nobody", noOwner: true } })!;
    expect(noOwner.code).toBe("no_owner");
    expect(noOwner.next).toContain("--to <address>");
    expect(orderDeliveryFailure({ threadId: "T", orderId: "O", decision: { targets: [], reason: "x", failure: "ambiguous_team" } })!.next).toBeUndefined();
    // Walkthrough P3-3: a follow-up nobody can take, or one several could, says how to name someone.
    expect(orderDeliveryFailure({ threadId: "T", orderId: "O", decision: { targets: [], reason: "x", failure: "responders_offline", router: "followup" } })!.next)
      .toBe("`cafe agents` lists who is online; ask one of them in this conversation with `cafe ask --thread T --to <name> \"<question>\"`");
    expect(orderDeliveryFailure({ threadId: "T", orderId: "O", decision: { targets: [], reason: "x", failure: "ambiguous_address", router: "followup" } })!.next).toContain("cafe ask --thread T --to <name>");
    expect(orderDeliveryFailure({ threadId: "T", orderId: "O", decision: { targets: [], reason: "x", failure: "ambiguous_address", router: "explicit" } })!.next).toBe("ask again with --to set to one of the full addresses above");
  });

  it("cafe agents and cafe ask on an empty network point at starting an agent", async () => {
    const d = await startDaemon("first-run");
    cleanup.push(() => d.stop());
    const home = mkdtempSync(join(tmpdir(), "cafe-first-run-"));
    cleanup.push(() => rmSync(home, { recursive: true, force: true }));
    writeFileSync(join(home, "config.yml"), `port: ${d.server.port}\nhost: cli\ntoken: t0k\n`);
    // Async: the daemon runs in this process, so a blocking spawn would starve it.
    let cwd = home;
    const cafe = (...args: string[]) => new Promise<{ status: number | null; stdout: string; stderr: string }>((done) => {
      const p = spawn(process.execPath, [BIN, ...args], { cwd, env: { ...process.env, CAFE_HOME: home, CAFE_DAEMON: d.addr, CAFE_TOKEN: "t0k" } });
      let stdout = "";
      let stderr = "";
      p.stdout.on("data", (c) => (stdout += c));
      p.stderr.on("data", (c) => (stderr += c));
      p.on("close", (status) => done({ status, stdout, stderr }));
    });
    const agents = await cafe("agents");
    expect(agents.status, agents.stderr).toBe(0);
    expect(agents.stdout).toBe(`no agents yet\nnext: ${START_AGENT_NEXT}\n`);
    // Round 165 walkthrough: right after a start the agents this daemon runs are still coming up.
    const real = d.daemon.supervisor;
    d.daemon.supervisor = { list: () => [{ dir: "/repos/shop", member: undefined, state: "running" }] } as never;
    const starting = await cafe("agents");
    expect(starting.stdout).toBe("no agent is online yet: shop is running but not registered yet\nnext: run cafe agents again in a few seconds (cafe barista list shows how they are doing)\n");
    d.daemon.supervisor = { list: () => [{ dir: "/repos/shop", state: "failed", lastError: "x" }] } as never;
    expect((await cafe("agents")).stdout).toContain("no agents: the agent this daemon runs failed to start\nnext: cafe barista list");
    d.daemon.supervisor = real;
    const ask = await cafe("ask", "where do the tests live?");
    expect(ask.status).toBe(1);
    // Walkthrough P3-1: a person reads the sentence; the machine code is only in --json.
    expect(ask.stderr).toMatch(/^cafe: Not delivered: .+\(Thread \w+, Order \w+\)\nnext: see who is online with `cafe agents`; to start one/m);
    expect(ask.stderr).not.toContain("no_online_barista");
    expect(ask.stderr).not.toContain("Not delivered (");
    // Round 166 walkthrough: a name asked while nobody is online is not "unknown target" (a typo).
    const stopped = await cafe("ask", "--to", "project-agent", "hi");
    expect(stopped.stderr).toContain("cafe: Not delivered: no agent is online, so nobody can take project-agent");
    // A directory that already has its agent's .cafe is told to start that agent, not to create one.
    const repo = mkdtempSync(join(tmpdir(), "cafe-first-run-repo-"));
    cleanup.push(() => rmSync(repo, { recursive: true, force: true }));
    writeFileSync(join(repo, ".cafe"), "name: project-agent\ndescription: answers\nrole: barista\n");
    cwd = repo;
    expect((await cafe("agents")).stdout).toBe("no agents yet\nnext: start project-agent, this directory's agent: cafe barista start --agent codex (or --agent claude, pi, omp)\n");
    // #458: `cafe ask` gives the same step (text and --json), never the `cafe init --yes` that fails here.
    const here = await cafe("ask", "--to", "project-agent", "hi");
    expect(here.stderr).toContain("next: start project-agent, this directory's agent: cafe barista start --agent codex");
    expect(here.stderr).not.toContain("cafe init");
    const json = JSON.parse((await cafe("ask", "--json", "--to", "project-agent", "hi")).stdout) as { error: string; next: string };
    expect(json).toMatchObject({ error: "no_online_barista", next: "start project-agent, this directory's agent: cafe barista start --agent codex (or --agent claude, pi, omp)" });
    // A team roster's directory starts the team; an asker's directory is not told to init itself.
    writeFileSync(join(repo, ".cafe"), "name: lab\nrole: barista\nteam:\n  channel: lab\n  members:\n    - name: dev\n      duty: orchestrator\n      dir: .\n");
    expect((await cafe("agents")).stdout).toBe("no agents yet\nnext: start the team: cafe team start\n");
    expect((await cafe("ask", "--to", "dev", "hi")).stderr).toContain("next: start the team: cafe team start");
    writeFileSync(join(repo, ".cafe"), "name: me\nrole: customer\n");
    expect((await cafe("agents")).stdout).toContain("next: this directory asks as me; agents run in their own project directories");
    cwd = home;
    // Round 164 review: a Home with no Root is never told the Root is the problem.
    const elsewhere = await cafe("ask", "--to", "helper#1@workstation", "hi");
    expect(elsewhere.stderr).toContain(START_AGENT_NEXT);
    expect(elsewhere.stderr).not.toContain("reached through the Root");
  });
});

describe("Web: why nobody got it", () => {
  it("an undelivered question says how to start an agent, never 'broadcast as requested'", async () => {
    const { whyText } = await import("../packages/web/src/outcome.ts");
    const { dictFor } = await import("../packages/web/src/i18n.ts");
    for (const lang of ["zh", "en"] as const) {
      const t = dictFor(lang);
      const empty = { router: "rules", mode: "broadcast", reason: "no eligible baristas", targets: [], failure: "no_online_barista" };
      expect(whyText(t, empty)).toBe(t.whyNoAgent);
      expect(whyText(t, empty)).toContain("cafe barista start");
      expect(whyText(t, { ...empty, failure: "ambiguous_team" })).toBeUndefined();
      expect(whyText(t, { router: "rules", mode: "broadcast", targets: ["a"] })).toBe(t.askEveryone);
    }
  });
});

// Round 164 two-machine walkthrough: with the Root down, a child said "no agents yet" and told the person
// to start an agent here, though the agent they asked for lives on another machine.
describe("a child whose Root is unreachable", () => {
  it("says the Root is the problem in cafe agents, cafe ask and the Web", async () => {
    const d = await startDaemon("lonely-child", { config: { root: "127.0.0.1:1" } });
    cleanup.push(() => d.stop());
    const home = mkdtempSync(join(tmpdir(), "cafe-lonely-"));
    cleanup.push(() => rmSync(home, { recursive: true, force: true }));
    writeFileSync(join(home, "config.yml"), `port: ${d.server.port}\nhost: cli\ntoken: t0k\n`);
    const cafe = (...args: string[]) => new Promise<{ status: number | null; stdout: string; stderr: string }>((done) => {
      // Run outside any .cafe: the next step depends on the directory (#458).
      const p = spawn(process.execPath, [BIN, ...args], { cwd: home, env: { ...process.env, CAFE_HOME: home, CAFE_DAEMON: d.addr, CAFE_TOKEN: "t0k" } });
      let stdout = "";
      let stderr = "";
      p.stdout.on("data", (c) => (stdout += c));
      p.stderr.on("data", (c) => (stderr += c));
      p.on("close", (status) => done({ status, stdout, stderr }));
    });
    const agents = await cafe("agents");
    expect(agents.status, agents.stderr).toBe(0);
    expect(agents.stdout).toMatch(/^agents on other machines are not listed: the Root is unreachable: 127\.0\.0\.1:1 \(offline[^\n]*\)\nnext: cafe root test\n$/);
    expect(agents.stdout).not.toContain("no agents yet");

    const ask = await cafe("ask", "--to", "project-agent#1@workstation", "where do the tests live?");
    expect(ask.status).toBe(1);
    expect(ask.stderr).toContain("workstation is reached through the Root, which this machine cannot reach now");
    expect(ask.stderr).toMatch(/next: `cafe root test` says why the Root is unreachable/);
    expect(ask.stderr).not.toContain("cafe barista start");

    // Round 166: a short name may be an agent on another machine; with the Root down that is the cause.
    const short = await cafe("ask", "--to", "project-agent", "where do the tests live?");
    expect(short.stderr).toContain("no agent named project-agent on this machine, and the agents on other machines are known through the Root, which this machine cannot reach now");
    expect(short.stderr).toMatch(/next: `cafe root test` says why the Root is unreachable/);

    // A local name is still "nobody online here", with the start-an-agent advice.
    const local = await cafe("ask", "--to", "helper#1@lonely-child", "hi");
    expect(local.stderr).toContain(START_AGENT_NEXT);

    const { whyText } = await import("../packages/web/src/outcome.ts");
    const { dictFor } = await import("../packages/web/src/i18n.ts");
    for (const lang of ["zh", "en"] as const) {
      const t = dictFor(lang);
      expect(whyText(t, { router: "explicit", targets: [], failure: "no_online_barista", hubOffline: true })).toBe(t.whyHubOffline);
    }
  });
});
