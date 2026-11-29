import { afterEach, describe, expect, it } from "vitest";
import { TeamSpec } from "@cafe/protocol";
import { barista, customer, identity, startDaemon } from "./helpers.ts";

// #196: a team started only from TUIs has no authoritative roster. `to: <team>` used to answer
// `no_orchestrator`, which reads as "this team has no front door" and says nothing about the fix.
// The failure is now its own code and names `cafe team sync`.
const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

describe("loose team addressing (#196)", () => {
  it("reports loose_team, not no_orchestrator, and points at cafe team sync", async () => {
    const d = await startDaemon("loose-team", { mode: "root" });
    cleanup.push(d.stop);
    const orch = await barista(d.addr, identity("orch", { team: "lab", teamChannel: "lab", member: "orch", duty: "orchestrator", channels: ["lab"] }));
    cleanup.push(() => orch.client.close());
    const c = await customer(d.addr);
    cleanup.push(() => c.close());

    const res = await c.ask({ body: "hello team", to: "lab" });
    const view = d.daemon.thread(res.threadId)!;
    const routed = view.events.find((e) => e.event.type === "order.routed")?.event;
    expect(routed).toMatchObject({ type: "order.routed" });
    const decision = (routed as unknown as { decision: { failure?: string; reason: string } }).decision;
    expect(decision.failure).toBe("loose_team");
    expect(decision.reason).toContain("cafe team sync");
  });

  it("still reports no_orchestrator for an authoritative roster without a front door", async () => {
    const d = await startDaemon("no-front-door", { mode: "root" });
    cleanup.push(d.stop);
    d.daemon.publishRoster(d.home, TeamSpec.parse({ name: "lab", channel: "lab", members: [{ name: "dev", duty: "developer", dir: ".", mode: "headless" }] }));
    const c = await customer(d.addr);
    cleanup.push(() => c.close());
    const res = await c.ask({ body: "hello team", to: "lab" });
    const routed = d.daemon.thread(res.threadId)!.events.find((e) => e.event.type === "order.routed")?.event;
    expect((routed as unknown as { decision: { failure?: string } }).decision.failure).toBe("no_orchestrator");
  });
});