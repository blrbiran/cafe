import { afterEach, describe, expect, it } from "vitest";
import { TeamSpec } from "@cafe/protocol";
import { barista, identity, startDaemon, waitFor } from "./helpers.ts";

// #200: a member declares its tool capabilities at registration (process-frozen), and the daemon
// exposes them on the roster so the playbook and `cafe team status` can say what the member can do.
const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

const member = (name: string, duty: string, extra = {}) =>
  identity(name, { team: "lab", teamChannel: "lab", member: name, duty, channels: ["lab"], ...extra });

describe("team roster exposes declared tool capabilities (#200)", () => {
  it("carries toolFeatures and processStartedAt from registration into /api/teams", async () => {
    const d = await startDaemon("tf1", { mode: "root" });
    cleanup.push(d.stop);
    d.daemon.publishRoster(d.home, TeamSpec.parse({
      name: "lab",
      channel: "lab",
      members: [
        { name: "orch", duty: "orchestrator", channels: ["lab"] },
        { name: "dev", duty: "developer", channels: ["lab"] },
      ],
    }));
    const startedAt = Date.now() - 120_000;
    const orch = await barista(d.addr, member("orch", "orchestrator", { toolFeatures: ["ask", "delegate"], processStartedAt: startedAt }));
    cleanup.push(() => orch.client.close());
    const dev = await barista(d.addr, member("dev", "developer", { toolFeatures: ["ask"], processStartedAt: startedAt }));
    cleanup.push(() => dev.client.close());

    await waitFor(async () => {
      const teams = await (await fetch(`http://${d.addr}/api/teams`)).json() as Array<{ roster: Array<{ name: string; toolFeatures?: string[] }> }>;
      return teams[0]?.roster.filter((m) => m.toolFeatures?.length).length === 2;
    }, 5000);
    const teams = await (await fetch(`http://${d.addr}/api/teams`)).json() as Array<{ roster: Array<{ name: string; toolFeatures?: string[]; processStartedAt?: number }> }>;
    const byName = Object.fromEntries(teams[0]!.roster.map((m) => [m.name, m]));
    expect(byName.orch!.toolFeatures).toEqual(["ask", "delegate"]);
    expect(byName.dev!.toolFeatures).toEqual(["ask"]);
    expect(byName.orch!.processStartedAt).toBe(startedAt);
  }, 20_000);

  it("renders the playbook for a declared-capability member without delegate", async () => {
    const d = await startDaemon("tf2", { mode: "root" });
    cleanup.push(d.stop);
    d.daemon.publishRoster(d.home, TeamSpec.parse({ name: "lab", channel: "lab", members: [{ name: "orch", duty: "orchestrator", channels: ["lab"] }] }));
    const orch = await barista(d.addr, member("orch", "orchestrator", { toolFeatures: ["ask"] }));
    cleanup.push(() => orch.client.close());
    // The team context the member receives is the playbook it actually runs with.
    await waitFor(() => orch.client.teamContext !== undefined, 5000);
    const playbook = orch.client.teamContext!.playbook;
    expect(playbook).not.toContain("delegate: true");
    expect(playbook).toMatch(/no delegate option/);
  }, 20_000);
});
