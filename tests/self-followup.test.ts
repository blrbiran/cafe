import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { barista, customer, identity, startDaemon, waitFor } from "./helpers.ts";

// #121: an agent that answered a Thread could not follow up on it — `eligible()` excludes
// `order.from.id` unconditionally, so the responder's own follow-up became
// `responders_offline` with the false message "nobody who answered … is online".
const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

describe("an answering agent may follow up on its own thread (#121)", () => {
  it("routes the responder's follow-up back to itself", async () => {
    const d = await startDaemon("self-followup", { mode: "root" });
    cleanup.push(d.stop);
    const a = await barista(d.addr, identity("a"));
    cleanup.push(() => a.client.close());
    const c = await customer(d.addr);
    cleanup.push(() => c.close());

    const first = await c.ask({ body: "first question", to: "a" });
    expect(first.decision.targets).toEqual([a.rec.agentId]);
    await waitFor(() => d.daemon.thread(first.threadId)?.meta.status === "done", 4000);

    // The answering agent asks its own follow-up in the same Thread (a progress note back to the
    // requester), with no explicit target: it must not be `responders_offline`.
    const follow = await a.client.ask({ body: "progress: halfway", threadId: first.threadId });
    expect(follow.decision.failure).toBeUndefined();
    expect(follow.decision.targets.length).toBeGreaterThan(0);
  });

  // Review finding: the relaxation must not dispatch a follow-up to a member removed from the
  // authoritative roster (v4-13) or to an observer, just because it is still running.
  it("does not route a follow-up to a removed roster member or an observer", async () => {
    const d = await startDaemon("self-followup-roster", { mode: "root" });
    cleanup.push(d.stop);
    mkdirSync(join(d.home, "worktrees/rev"), { recursive: true });
    const { TeamSpec } = await import("@cafe/protocol");
    const spec = TeamSpec.parse({
      name: "lab", channel: "lab",
      members: [{ name: "dev", duty: "developer", dir: "worktrees/rev", mode: "headless" }, { name: "mon", duty: "monitor", observer: true, dir: "worktrees/rev", mode: "headless" }],
    });
    d.daemon.publishRoster(d.home, spec);
    const dev = await barista(d.addr, identity("dev", { team: "lab", teamChannel: "lab", member: "dev", duty: "developer", mode: "headless", cwd: join(d.home, "worktrees/rev"), channels: ["lab"] }));
    cleanup.push(() => dev.client.close());
    const c = await customer(d.addr);
    cleanup.push(() => c.close());
    const first = await c.ask({ body: "q", to: "dev", channel: "lab" });
    await waitFor(() => d.daemon.thread(first.threadId)?.meta.status === "done", 4000);
    // Remove dev from the authoritative roster while its process still runs.
    d.daemon.publishRoster(d.home, TeamSpec.parse({ ...spec, members: spec.members.filter((m) => m.name !== "dev") }));
    const follow = await c.ask({ body: "again", threadId: first.threadId });
    expect(follow.decision.targets).not.toContain(dev.rec.agentId);
  });

  it("keeps a genuinely offline responder failing", async () => {
    const d = await startDaemon("offline-responder", { mode: "root" });
    cleanup.push(d.stop);
    const a = await barista(d.addr, identity("a"));
    const c = await customer(d.addr);
    cleanup.push(() => c.close());
    const first = await c.ask({ body: "question", to: "a" });
    await waitFor(() => d.daemon.thread(first.threadId)?.meta.status === "done", 4000);
    a.client.close();
    await waitFor(() => !d.daemon.registry.all().some((r) => r.agentId === a.rec.agentId), 4000);
    // The responder is gone; a follow-up with no target still fails honestly.
    const follow = await c.ask({ body: "again", threadId: first.threadId });
    expect(follow.decision.failure).toBe("responders_offline");
  });
});