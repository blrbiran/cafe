import { describe, expect, it } from "vitest";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { barista, customer, identity, startDaemon, untilClosed, waitFor, useCleanup } from "./helpers.ts";
import { rootChild } from "./harness/pair.ts";

// #121: an agent that answered a Thread could not follow up on it — `eligible()` excludes
// `order.from.id` unconditionally, so the responder's own follow-up became
// `responders_offline` with the false message "nobody who answered … is online".
const cleanup = useCleanup();

describe("an answering agent may follow up on its own thread (#121)", () => {
  it.each(["idle", "offline"] as const)("routes the connected responder's follow-up back to itself (status: %s)", async (status) => {
    const d = await startDaemon("self-followup", { mode: "root" });
    cleanup.push(d.stop);
    const a = await barista(d.addr, identity("a"));
    cleanup.push(() => a.client.close());
    const c = await customer(d.addr);
    cleanup.push(() => c.close());

    const first = await c.ask({ body: "first question", to: "a" });
    expect(first.decision.targets).toEqual([a.rec.agentId]);
    await untilClosed(c, first.threadId, first.orderId);
    await a.client.setStatus(status);
    expect(d.daemon.registry.get(a.rec.agentId)?.status).toBe(status);

    const follow = await a.client.ask({ body: "progress: halfway", threadId: first.threadId });
    expect(follow.decision).toMatchObject({ router: "followup", targets: [a.rec.agentId] });
    await untilClosed(a.client, follow.threadId, follow.orderId);
    expect(d.daemon.thread(follow.threadId)?.meta.replies).toMatchObject([{ agentId: a.rec.agentId, text: "a says: progress: halfway" }]);
  });

  it.each([
    { observer: false, self: false },
    { observer: true, self: false },
    { observer: false, self: true },
  ])("excludes an answering member removed from the roster (observer: $observer, self: $self)", async ({ observer, self }) => {
    const d = await startDaemon("self-followup-roster", { mode: "root" });
    cleanup.push(d.stop);
    mkdirSync(join(d.home, "worktrees/rev"), { recursive: true });
    const { TeamSpec } = await import("@cafe/protocol");
    const spec = TeamSpec.parse({
      name: "lab", channel: "lab",
      members: [
        { name: "dev", duty: "developer", observer, dir: "worktrees/rev", mode: "headless" },
        { name: "qa", duty: "tester", dir: "worktrees/rev", mode: "headless" },
      ],
    });
    d.daemon.publishRoster(d.home, spec);
    const dev = await barista(d.addr, identity("dev", { team: "lab", teamChannel: "lab", member: "dev", duty: "developer", observer, mode: "headless", cwd: join(d.home, "worktrees/rev"), channels: ["lab"] }));
    cleanup.push(() => dev.client.close());
    const c = await customer(d.addr);
    cleanup.push(() => c.close());
    const first = await c.ask({ body: "q", to: "dev", channel: "lab" });
    await untilClosed(c, first.threadId, first.orderId);
    expect(d.daemon.thread(first.threadId)?.meta.replies).toMatchObject([{ agentId: dev.rec.agentId }]);
    d.daemon.publishRoster(d.home, TeamSpec.parse({ ...spec, members: spec.members.filter((m) => m.name !== "dev") }));
    expect(d.daemon.registry.get(dev.rec.agentId)).toBeDefined();
    const follow = await (self ? dev.client : c).ask({ body: "again", threadId: first.threadId });
    expect(follow.decision).toMatchObject({ router: "followup", targets: [], failure: "responders_offline" });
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

it("falls back to a live prior target after the answering Host disconnects", async () => {
  const { root, child, close } = await rootChild();
  cleanup.push(close);
  const remote = await barista(child.addr, identity("remote"));
  cleanup.push(() => remote.client.close());
  await waitFor(() => root.daemon.registry.get(remote.rec.agentId)?.status === "idle");
  const local = await barista(root.addr, identity("local"), async (h) => {
    await h.ack();
    if (h.order.turn === 1) await h.decline("needs the remote specialist");
    else await h.reply("local fallback answer");
  });
  cleanup.push(() => local.client.close());
  const c = await customer(root.addr);
  cleanup.push(() => c.close());

  const first = await c.ask({ body: "initial question", broadcast: true, collect: "all" });
  expect(new Set(first.decision.targets)).toEqual(new Set([local.rec.agentId, remote.rec.agentId]));
  await untilClosed(c, first.threadId, first.orderId);
  expect(root.daemon.thread(first.threadId)?.meta.replies).toMatchObject([{ agentId: remote.rec.agentId }]);

  await child.stop();
  await waitFor(() => root.daemon.registry.get(remote.rec.agentId)?.status === "offline");
  const follow = await c.ask({ body: "clarify the result", threadId: first.threadId });
  expect(follow.decision).toMatchObject({ router: "followup", targets: [local.rec.agentId] });
  await untilClosed(c, follow.threadId, follow.orderId);
  expect(root.daemon.thread(follow.threadId)?.meta.replies).toMatchObject([{ agentId: local.rec.agentId, text: "local fallback answer" }]);
});

describe("follow-ups to observers (#398)", () => {
  it("delivers an implicit follow-up to the observer who answered the previous turn", async () => {
    const d = await startDaemon("observer-followup", { mode: "root" });
    cleanup.push(d.stop);
    const mon = await barista(d.addr, identity("mon", { observer: true }));
    cleanup.push(() => mon.client.close());
    const c = await customer(d.addr);
    cleanup.push(() => c.close());

    const first = await c.ask({ body: "review this", to: "mon" });
    expect(first.decision).toMatchObject({ router: "explicit", targets: [mon.rec.agentId] });
    await untilClosed(c, first.threadId, first.orderId);
    expect(d.daemon.thread(first.threadId)?.meta.replies).toMatchObject([{ agentId: mon.rec.agentId, text: "mon says: review this" }]);

    const follow = await c.ask({ body: "clarify your finding", threadId: first.threadId });
    expect(follow.threadId).toBe(first.threadId);
    expect(follow.decision).toMatchObject({ router: "followup", targets: [mon.rec.agentId] });
    await untilClosed(c, follow.threadId, follow.orderId);
    expect(d.daemon.thread(follow.threadId)?.meta.replies).toMatchObject([{ agentId: mon.rec.agentId, text: "mon says: clarify your finding" }]);

    await mon.client.setStatus("offline");
    expect(d.daemon.registry.get(mon.rec.agentId)?.status).toBe("offline");
    const offline = await c.ask({ body: "are you still there?", threadId: first.threadId });
    expect(offline.decision).toMatchObject({ router: "followup", targets: [], failure: "responders_offline" });
  });

  it.each(["interim reply", "operator override"] as const)("excludes the observer after an %s", async (reply) => {
    const d = await startDaemon("observer-followup-no-final", { mode: "root" });
    cleanup.push(d.stop);
    const mon = await barista(d.addr, identity("mon", { observer: true }), async (h) => {
      await h.ack();
      if (reply === "interim reply") await h.reply("still reviewing", false);
    });
    cleanup.push(() => mon.client.close());
    const c = await customer(d.addr);
    cleanup.push(() => c.close());

    const first = await c.ask({ body: "review this", to: "mon" });
    if (reply === "operator override") {
      d.daemon.replyAs(first.threadId, { orderId: first.orderId, agent: "mon", text: "closed by operator" });
      await untilClosed(c, first.threadId, first.orderId);
      expect(d.daemon.thread(first.threadId)?.meta.replies).toMatchObject([{ agentId: mon.rec.agentId, source: "operator" }]);
    } else {
      await waitFor(() => d.daemon.thread(first.threadId)?.events.some(({ event }) =>
        event.type === "order.replied" && event.agentId === mon.rec.agentId && !event.final) === true);
      await c.cancel(first.threadId, first.orderId);
      await untilClosed(c, first.threadId, first.orderId);
      expect(d.daemon.thread(first.threadId)?.meta.replies).toEqual([]);
    }

    const follow = await mon.client.ask({ body: "continue", threadId: first.threadId });
    expect(follow.decision).toMatchObject({ router: "followup", targets: [], failure: "responders_offline" });
  });
});
