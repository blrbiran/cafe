import { describe, expect, it } from "vitest";
import { TeamSpec } from "@cafe/protocol";
import { closeNames } from "../packages/daemon/src/suggest.ts";
import { FAST, barista, customer, identity, startDaemon, useCleanup } from "./helpers.ts";

// r48: `cafe ask --to revewer` failed with "duty revewer" and nothing else; the asker (and the team's
// monitor, in a live run) had to work out the typo by hand. The tool parameters already say "did you
// mean"; a recipient should too.
const cleanup = useCleanup();

describe("closeNames", () => {
  it("suggests names within a small edit distance, closest first", () => {
    expect(closeNames("revewer", ["orchestrator", "developer", "reviewer", "monitor"])).toEqual(["reviewer"]);
    expect(closeNames("devv", ["dev", "rev", "orch"])).toEqual(["dev"]);
    expect(closeNames("Reviewer", ["reviewer"])).toEqual(["reviewer"]);
  });
  it("suggests nothing for an unrelated or very short name", () => {
    expect(closeNames("designer", ["orchestrator", "developer", "reviewer", "monitor"])).toEqual([]);
    expect(closeNames("x", ["a", "b"])).toEqual([]);
  });
});

describe("a misspelled recipient names the likely one (r48)", () => {
  it("says which duty or name was probably meant", async () => {
    const d = await startDaemon("suggest", { mode: "root", timing: { ...FAST, graceMs: 60 } });
    cleanup.push(d.stop);
    d.daemon.publishRoster(d.home, TeamSpec.parse({ name: "shop", channel: "shop", members: [
      { name: "orch", duty: "orchestrator", channels: ["shop"] },
      { name: "dev", duty: "developer", channels: ["shop"] },
      { name: "rev", duty: "reviewer", channels: ["shop"] },
    ] }));
    for (const [name, duty] of [["orch", "orchestrator"], ["dev", "developer"], ["rev", "reviewer"]] as const) {
      const b = await barista(d.addr, identity(name, { team: "shop", teamChannel: "shop", member: name, duty, channels: ["shop"] }));
      cleanup.push(() => b.client.close());
    }
    const solo = await barista(d.addr, identity("billing"));
    cleanup.push(() => solo.client.close());
    const c = await customer(d.addr);
    cleanup.push(() => c.close());

    const typoDuty = await c.ask({ body: "x", to: "revewer", channel: "shop" });
    expect(typoDuty.decision.failure).toBe("unknown_duty");
    expect(typoDuty.decision.reason).toBe("no member or duty named revewer in team shop (did you mean reviewer?)");

    const typoAgent = await c.ask({ body: "x", to: "biling" });
    expect(typoAgent.decision.failure).toBe("unknown_team");
    expect(typoAgent.decision.reason).toMatch(/nobody named biling is on the network.*did you mean billing\?/);

    const unrelated = await c.ask({ body: "x", to: "designer", channel: "shop" });
    expect(unrelated.decision.failure).toBe("unknown_duty");
    expect(unrelated.decision.reason).toBe("no member or duty named designer in team shop");
  });
});

// Round 166 review: on a child whose Root is down, a near-miss of a local agent's name is a typo,
// not "the Root is unreachable"; an unrelated name is the Root's to explain.
describe("a misspelled name on a child whose Root is down", () => {
  it("names the likely local agent before blaming the Root", async () => {
    const d = await startDaemon("lonely-suggest", { config: { root: "127.0.0.1:1" } });
    cleanup.push(d.stop);
    const solo = await barista(d.addr, identity("billing"));
    cleanup.push(() => solo.client.close());
    const c = await customer(d.addr);
    cleanup.push(() => c.close());
    const typo = await c.ask({ body: "x", to: "biling" });
    expect(typo.decision).toMatchObject({ failure: "unknown_team", reason: expect.stringMatching(/nobody named biling is on the network.*did you mean billing\?/) });
    expect(typo.decision.hubOffline).toBeUndefined();
    const elsewhere = await c.ask({ body: "x", to: "project-agent" });
    expect(elsewhere.decision).toMatchObject({ failure: "unknown_team", hubOffline: true });
  });
});
