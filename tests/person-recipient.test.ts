import { afterEach, describe, expect, it } from "vitest";
import { TeamSpec } from "@cafe/protocol";
import { FAST, barista, customer, identity, startDaemon, waitFor } from "./helpers.ts";

// #275: an Agent reporting "back to the person" with `to: cli` (the default `cafe ask --as`) was
// resolved as a DUTY: it failed with `unknown_duty` ("duty cli"), and when a roster member held a
// duty `cli` the report was delivered silently to that Agent. A person is never a duty.
const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

describe("a person is never resolved as a duty (#275)", () => {
  it("refuses to: <person> with a pointer to the report path, and never picks a same-named duty", async () => {
    const d = await startDaemon("r275", { mode: "root", timing: { ...FAST, graceMs: 60 } });
    cleanup.push(d.stop);
    // A roster where a member's duty is literally `cli` — the collision that misdelivered.
    d.daemon.publishRoster(d.home, TeamSpec.parse({
      name: "t275", channel: "t275",
      members: [{ name: "orch", duty: "orchestrator" }, { name: "dev", duty: "developer" }, { name: "tool", duty: "cli" }],
    }));
    const member = (name: string, duty: string) => identity(name, { team: "t275", teamChannel: "t275", member: name, duty, channels: ["t275"] });
    const dev = await barista(d.addr, member("dev", "developer"));
    cleanup.push(() => dev.client.close());
    const tool = await barista(d.addr, member("tool", "cli"));
    cleanup.push(() => tool.client.close());
    const alice = await customer(d.addr);
    await alice.connect(identity("alice", { role: "customer" }));
    cleanup.push(() => alice.close());
    let orch!: Awaited<ReturnType<typeof barista>>;
    const replies: Array<{ to: string; failure?: string; reason: string; targets: string[] }> = [];
    orch = await barista(d.addr, member("orch", "orchestrator"), async (h) => {
      await h.ack();
      for (const to of ["cli", `cli@${d.daemon.host}`, "web", "alice", "bob", "developer", "no-such-duty"]) {
        const r = await orch.client.ask({ body: "here is the result", to, parentThreadId: h.order.threadId, parentOrderId: h.order.orderId }).catch((e) => ({ decision: { targets: [], reason: String(e), failure: "threw" } }));
        replies.push({ to, failure: r.decision.failure, reason: r.decision.reason, targets: r.decision.targets });
      }
      await h.reply("done");
    });
    cleanup.push(() => orch.client.close());
    await waitFor(() => d.daemon.teams()[0]?.online === 3, 5000);

    // The person asked as "bob" (an `as` label on the HTTP entry) — the asker of the parent task.
    const res = await fetch(`http://${d.addr}/api/orders`, {
      method: "POST", headers: { "content-type": "application/json", "x-cafe-order-owner": "a".repeat(64) },
      body: JSON.stringify({ body: "please do the work", to: "orch", as: "bob" }),
    });
    expect(res.status, await res.clone().text()).toBe(200);
    await waitFor(() => replies.length === 7, 8000);
    const by = Object.fromEntries(replies.map((r) => [r.to, r]));

    for (const to of ["web", "alice", "bob"]) {
      expect(by[to], to).toMatchObject({ failure: "recipient_is_person", targets: [] });
      expect(by[to]!.reason, to).toMatch(/is a person/);
      expect(by[to]!.reason, to).toMatch(/reportThreadId/);
      expect(by[to]!.reason, to).not.toMatch(/duty/);
    }
    // `cli` is both a duty here and a person's name: refused as ambiguous, never delivered silently.
    for (const to of ["cli", `cli@${d.daemon.host}`]) {
      expect(by[to], to).toMatchObject({ failure: "recipient_is_person", targets: [] });
      expect(by[to]!.reason, to).toMatch(/both a duty .*tool#1.* and a person's name/);
      expect(by[to]!.reason, to).toMatch(/reportThreadId/);
    }
    // Real duties and real unknowns are unchanged.
    expect(by.developer).toMatchObject({ targets: [dev.rec.agentId] });
    expect(by["no-such-duty"]?.failure).toBe("unknown_duty");
  });

  // Review: a duty that merely looks like a person label is still reachable when no person asked
  // up the chain — `to: web` with a `web` duty is ambiguous (refused with the fix), but an offline
  // roster member named like a label is "not online", not a person.
  it("keeps roster members and real duties ahead of a person-looking name", async () => {
    const d = await startDaemon("r275b", { mode: "root", timing: { ...FAST, graceMs: 60 } });
    cleanup.push(d.stop);
    d.daemon.publishRoster(d.home, TeamSpec.parse({
      name: "t275b", channel: "t275b",
      members: [{ name: "orch", duty: "orchestrator" }, { name: "web", duty: "frontend" }],
    }));
    const orch = await barista(d.addr, identity("orch", { team: "t275b", teamChannel: "t275b", member: "orch", duty: "orchestrator", channels: ["t275b"] }));
    cleanup.push(() => orch.client.close());
    const r = await orch.client.ask({ body: "build the page", to: "web" });
    expect(r.decision.failure).toBe("no_online_barista");
  });

  // v4-23 (r48 live: orch wrote `to: "r48"` with no parent link and got "no member or duty named r48").
  it("names the Thread a person asked in when to: is their label, and keeps a real duty reachable", async () => {
    const d = await startDaemon("r49p", { mode: "root", timing: { ...FAST, graceMs: 60 } });
    cleanup.push(d.stop);
    d.daemon.publishRoster(d.home, TeamSpec.parse({
      name: "t49", channel: "t49",
      members: [{ name: "orch", duty: "orchestrator" }, { name: "fe", duty: "frontend" }],
    }));
    const member = (name: string, duty: string) => identity(name, { team: "t49", teamChannel: "t49", member: name, duty, channels: ["t49"] });
    const fe = await barista(d.addr, member("fe", "frontend"), async (h) => { await h.ack(); await h.reply("ok"); });
    cleanup.push(() => fe.client.close());
    const orch = await barista(d.addr, member("orch", "orchestrator"), async (h) => { await h.ack(); await h.reply("on it"); });
    cleanup.push(() => orch.client.close());
    await waitFor(() => d.daemon.teams()[0]?.online === 2, 5000);
    const post = (as: string) => fetch(`http://${d.addr}/api/orders`, {
      method: "POST", headers: { "content-type": "application/json", "x-cafe-order-owner": "b".repeat(64) },
      body: JSON.stringify({ body: "please look", to: "orch", as }),
    }).then((r) => r.json());
    const carol = await post("carol");
    // A label someone once used that is also a duty: the duty still wins.
    await post("frontend");
    await waitFor(() => d.daemon.thread(carol.threadId)?.meta.status === "done", 5000);

    const r = await orch.client.ask({ body: "here are your results", to: "carol" });
    expect(r.decision).toMatchObject({ failure: "recipient_is_person", targets: [] });
    expect(r.decision.reason).toContain(`Report back in Thread ${carol.threadId}`);
    expect(r.decision.reason).toContain(`reportOrderId ${carol.orderId}`);
    const duty = await orch.client.ask({ body: "build the page", to: "frontend" });
    expect(duty.decision.targets).toEqual([fe.rec.agentId]);
  });
});
