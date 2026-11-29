import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { keepAlive } from "@cafe/protocol/client";
import { FAST, barista, customer, identity, startDaemon, waitFor } from "./helpers.ts";

// #207: `/api/agents` and the Teams roster must agree about what an agent is currently running.
const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

describe("current-thread projection is shared (#207)", () => {
  it("reports the same currentThread from /api/agents and /api/teams while an Order runs", async () => {
    const d = await startDaemon("current-thread", { mode: "root", timing: FAST });
    cleanup.push(d.stop);
    mkdirSync(join(d.home, "member"), { recursive: true });
    const { TeamSpec } = await import("@cafe/protocol");
    d.daemon.publishRoster(d.home, TeamSpec.parse({
      name: "lab", channel: "lab",
      members: [{ name: "dev", duty: "developer", dir: "member", mode: "headless" }],
    }));
    let release!: () => void;
    const hold = new Promise<void>((resolve) => { release = resolve; });
    const dev = await barista(d.addr, identity("dev", { team: "lab", teamChannel: "lab", member: "dev", duty: "developer", mode: "headless", cwd: join(d.home, "member"), channels: ["lab"] }), async (h) => {
      const stop = keepAlive(h, FAST.heartbeatIntervalMs);
      await h.ack();
      await hold;
      await h.reply("done");
      stop();
    });
    cleanup.push(() => dev.client.close());
    const c = await customer(d.addr);
    cleanup.push(() => c.close());

    const pending = c.ask({ body: "work", to: "dev", channel: "lab" });
    await waitFor(async () => ((await (await fetch(`http://${d.addr}/api/agents`)).json()) as Array<{ agentId: string; currentThread?: string }>).some((a) => a.agentId === dev.rec.agentId && !!a.currentThread), 6000);
    const res = { threadId: d.daemon.registry.get(dev.rec.agentId)!.activeThreadId! };
    await waitFor(() => d.daemon.registry.get(dev.rec.agentId)?.activeThreadId === res.threadId, 4000);
    const agents = await (await fetch(`http://${d.addr}/api/agents`)).json() as Array<{ agentId: string; currentThread?: string }>;
    const teams = await (await fetch(`http://${d.addr}/api/teams`)).json() as Array<{ roster: Array<{ name: string; currentThread?: string }> }>;
    expect(agents.find((a) => a.agentId === dev.rec.agentId)?.currentThread).toBe(res.threadId);
    expect(teams[0]?.roster.find((m) => m.name === "dev")?.currentThread).toBe(res.threadId);
    release();
    await pending;
  });
});