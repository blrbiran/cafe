import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { TeamSpec } from "@cafe/protocol";
import { CafeClient } from "@cafe/protocol/client";
import { barista, identity, startDaemon, waitFor } from "./helpers.ts";
import { readFileSync, existsSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";

// #208: a member that restarts keeps its roster identity but gets a new agentId. The human's answer
// to its clarification was keyed on the old agentId, so it became a permanent `requester_offline`
// even though the same member (team/channel/name) was back online.
const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

describe("a clarification stays answerable after the asker restarts (#208)", () => {
  it("accepts the answer for the restarted member with the same roster identity", async () => {
    const d = await startDaemon("clarify-restart", { mode: "root" });
    cleanup.push(d.stop);
    const spec = TeamSpec.parse({ name: "lab", channel: "lab", members: [{ name: "dev", duty: "developer", dir: ".", mode: "headless" }] });
    d.daemon.publishRoster(d.home, spec);
    const devId = (restart: boolean) => identity("dev", { team: "lab", teamChannel: "lab", member: "dev", duty: "developer", mode: "headless", cwd: d.home, channels: ["lab"], ...(restart ? { resumeAgentId: undefined } : {}) });

    let first: Awaited<ReturnType<typeof barista>>;
    first = await barista(d.addr, devId(false), async (h) => {
      await h.ack();
      await first.client.ask({ body: "which syntax?", escalate: true, parentOrderId: h.order.orderId, parentThreadId: h.order.threadId });
    });
    // A person asks (owner key → human clarifications allowed), then the member escalates.
    const ownerFile = join(d.home, "order-owner.key");
    if (!existsSync(ownerFile)) writeFileSync(ownerFile, randomBytes(32).toString("hex"), { mode: 0o600 });
    const owner = readFileSync(ownerFile, "utf8").trim();
    const ask = await fetch(`http://${d.addr}/api/orders`, {
      method: "POST", headers: { "content-type": "application/json", "x-cafe-order-owner": owner },
      body: JSON.stringify({ body: "check the parser", to: "dev" }),
    });
    const parent = await ask.json() as { threadId: string; orderId: string };
    const children = async () => (await (await fetch(`http://${d.addr}/api/threads?parent=${parent.threadId}`)).json()) as Array<{ threadId: string; clarification?: { orderId: string }; parentThreadId?: string }>;
    await waitFor(async () => (await children()).some((c) => c.clarification && c.parentThreadId === parent.threadId), 6000);
    const clarification = (await children()).find((c) => c.clarification && c.parentThreadId === parent.threadId)!;

    // The member restarts: same roster identity, a fresh agentId.
    first.client.close();
    await waitFor(() => !d.daemon.registry.all().some((r) => r.agentId === first.rec.agentId), 4000);
    // The successor records what it actually receives, so a 200 from the answer endpoint cannot
    // hide a delivery that was journaled and then dropped (#244 review finding).
    const delivered: string[] = [];
    const second = await barista(d.addr, devId(true), async (h) => { await h.ack(); delivered.push(h.order.body); await h.reply("C syntax"); });
    cleanup.push(() => second.client.close());
    expect(second.rec.agentId).not.toBe(first.rec.agentId);

    const answer = await fetch(`http://${d.addr}/api/threads/${parent.threadId}/clarifications/${clarification.threadId}/answer`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-cafe-order-owner": owner },
      body: JSON.stringify({ clarificationOrderId: clarification.clarification!.orderId, text: "C syntax" }),
    });
    expect(answer.status, await answer.text()).toBe(200);
    await waitFor(() => delivered.includes("C syntax"), 6000);
  });
});

async function ownerHeader(home: string): Promise<Record<string, string>> {
  const { readFileSync, existsSync } = await import("node:fs");
  const file = join(home, "order-owner.key");
  return existsSync(file) ? { "x-cafe-order-owner": readFileSync(file, "utf8").trim() } : {};
}
describe("a clarification is answerable without protected assignment evidence (#244)", () => {
  it("accepts the answer for a legacy journal whose delivery predates protected identity", async () => {
    // The observed case (#244): the clarification was written on 2026-11-27, before
    // `order.delivered { protectedIdentity: true }` existed (added 2026-11-28). Requiring ONLY
    // protected evidence made that clarification permanently unanswerable. The plain delivery to
    // the same asker still resolves, so the answer goes through.
    const d = await startDaemon("clarify-noproof", { config: { mode: "root", security: { mode: "tls", tls: { port: 0 } } } });
    cleanup.push(d.stop);
    const spec = TeamSpec.parse({ name: "lab", channel: "lab", members: [{ name: "dev", duty: "developer", dir: ".", mode: "headless" }] });
    d.daemon.publishRoster(d.home, spec);
    let member!: Awaited<ReturnType<typeof barista>>;
    member = await barista(d.addr, identity("dev", { team: "lab", teamChannel: "lab", member: "dev", duty: "developer", cwd: d.home, channels: ["lab"] }), async (h) => {
      await h.ack();
      await member.client.ask({ body: "which syntax?", escalate: true, parentOrderId: h.order.orderId, parentThreadId: h.order.threadId });
    });
    cleanup.push(() => member.client.close());

    const ownerFile = join(d.home, "order-owner.key");
    if (!existsSync(ownerFile)) writeFileSync(ownerFile, randomBytes(32).toString("hex"), { mode: 0o600 });
    const owner = readFileSync(ownerFile, "utf8").trim();
    const ask = await fetch(`http://${d.addr}/api/orders`, {
      method: "POST", headers: { "content-type": "application/json", "x-cafe-order-owner": owner },
      body: JSON.stringify({ body: "check the parser", to: "dev" }),
    });
    const parent = await ask.json() as { threadId: string; orderId: string };
    type Child = { threadId: string; clarification?: { orderId: string; state?: string }; turns: number };
    const children = async () => (await (await fetch(`http://${d.addr}/api/threads?parent=${parent.threadId}`)).json()) as Child[];
    await waitFor(async () => (await children()).some((c) => c.clarification), 6000);
    const clarification = (await children()).find((c) => c.clarification)!;
    expect(clarification.clarification!.state).toBe("awaiting");
    // The observed case: rewrite the parent Thread the way a 2026-11-27 journal looks — the
    // delivery exists but predates `protectedIdentity`.
    const detail = (await (await fetch(`http://${d.addr}/api/threads/${parent.threadId}`)).json()) as { meta: { file: string } };
    const raw = readFileSync(detail.meta.file, "utf8");
    const legacy = raw.replaceAll(',"protectedIdentity":true', "");
    expect(legacy).not.toBe(readFileSync(detail.meta.file, "utf8"));
    writeFileSync(detail.meta.file, legacy);
    // The observed case: the parent Order is already closed by the time the person answers.
    await waitFor(async () => {
      const t = (await (await fetch(`http://${d.addr}/api/threads/${parent.threadId}`)).json()) as { meta: { status: string } };
      return t.meta.status === "done" || t.meta.status === "failed";
    }, 8000);

    const answer = await fetch(`http://${d.addr}/api/threads/${parent.threadId}/clarifications/${clarification.threadId}/answer`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-cafe-order-owner": owner },
      body: JSON.stringify({ clarificationOrderId: clarification.clarification!.orderId, text: "C syntax" }),
    });
    expect(answer.status, await answer.clone().text()).toBe(200);
  });

  it("reports an expired clarification and explains how to retry when the asker is gone", async () => {
    const d = await startDaemon("clarify-expired", { config: { mode: "root", security: { mode: "tls", tls: { port: 0 } } } });
    cleanup.push(d.stop);
    const spec = TeamSpec.parse({ name: "lab", channel: "lab", members: [{ name: "dev", duty: "developer", dir: ".", mode: "headless" }] });
    d.daemon.publishRoster(d.home, spec);
    let member!: Awaited<ReturnType<typeof barista>>;
    member = await barista(d.addr, identity("dev", { team: "lab", teamChannel: "lab", member: "dev", duty: "developer", cwd: d.home, channels: ["lab"] }), async (h) => {
      await h.ack();
      await member.client.ask({ body: "which syntax?", escalate: true, parentOrderId: h.order.orderId, parentThreadId: h.order.threadId });
    });
    const ownerFile = join(d.home, "order-owner.key");
    if (!existsSync(ownerFile)) writeFileSync(ownerFile, randomBytes(32).toString("hex"), { mode: 0o600 });
    const owner = readFileSync(ownerFile, "utf8").trim();
    const ask = await fetch(`http://${d.addr}/api/orders`, {
      method: "POST", headers: { "content-type": "application/json", "x-cafe-order-owner": owner },
      body: JSON.stringify({ body: "check the parser", to: "dev" }),
    });
    const parent = await ask.json() as { threadId: string };
    type Child = { threadId: string; clarification?: { orderId: string; state?: string } };
    const children = async () => (await (await fetch(`http://${d.addr}/api/threads?parent=${parent.threadId}`)).json()) as Child[];
    await waitFor(async () => (await children()).some((c) => c.clarification), 6000);
    const clarification = (await children()).find((c) => c.clarification)!;

    // The asker disappears; the clarification is no longer answerable, and says so.
    member.client.close();
    await waitFor(async () => (await children()).find((c) => c.clarification)?.clarification?.state === "expired", 6000);
    const answer = await fetch(`http://${d.addr}/api/threads/${parent.threadId}/clarifications/${clarification.threadId}/answer`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-cafe-order-owner": owner },
      body: JSON.stringify({ clarificationOrderId: clarification.clarification!.orderId, text: "C syntax" }),
    });
    expect(answer.status).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(await answer.json())).toContain("offline");
  });

  // #244: the list view and `cafe answer` used two different tests. A clarification from a journal
  // written before `order.delivered` carried an assignmentId is answerable to the first (the asker
  // is online) but was rejected by the second (`clarification_expired`), and the Web kept counting
  // it as "in progress" forever. Both must use one predicate: when the asker is online, the answer
  // is accepted and actually delivered.
  it("agrees with the list: an online asker's legacy clarification is answerable, not expired (#244)", async () => {
    const d = await startDaemon("clarify-agree", { config: { mode: "root", security: { mode: "tls", tls: { port: 0 } } } });
    cleanup.push(d.stop);
    const spec = TeamSpec.parse({ name: "lab", channel: "lab", members: [{ name: "dev", duty: "developer", dir: ".", mode: "headless" }] });
    d.daemon.publishRoster(d.home, spec);
    const delivered: string[] = [];
    let member!: Awaited<ReturnType<typeof barista>>;
    member = await barista(d.addr, identity("dev", { team: "lab", teamChannel: "lab", member: "dev", duty: "developer", cwd: d.home, channels: ["lab"] }), async (h) => {
      if (h.order.clarificationRecipient) { delivered.push(h.order.body); await h.ack(); await h.reply("answer accepted"); return; }
      await h.ack();
      await member.client.ask({ body: "which syntax?", escalate: true, parentOrderId: h.order.orderId, parentThreadId: h.order.threadId });
    });
    cleanup.push(() => member.client.close());
    const ownerFile = join(d.home, "order-owner.key");
    if (!existsSync(ownerFile)) writeFileSync(ownerFile, randomBytes(32).toString("hex"), { mode: 0o600 });
    const owner = readFileSync(ownerFile, "utf8").trim();
    const ask = await fetch(`http://${d.addr}/api/orders`, {
      method: "POST", headers: { "content-type": "application/json", "x-cafe-order-owner": owner },
      body: JSON.stringify({ body: "check the parser", to: "dev" }),
    });
    const parent = await ask.json() as { threadId: string; orderId: string };
    type Child = { threadId: string; clarification?: { orderId: string; state?: string }; turns: number };
    const children = async () => (await (await fetch(`http://${d.addr}/api/threads?parent=${parent.threadId}`)).json()) as Child[];
    await waitFor(async () => (await children()).some((c) => c.clarification), 6000);
    const clarification = (await children()).find((c) => c.clarification)!;
    // Rewrite the parent journal the way a pre-2026-11-28 journal looks: no assignmentId, no
    // protectedIdentity on the delivery to the asker.
    const detail = (await (await fetch(`http://${d.addr}/api/threads/${parent.threadId}`)).json()) as { meta: { file: string } };
    const raw = readFileSync(detail.meta.file, "utf8");
    // Strip the fields line by line (a plain string replace can leave a trailing comma and break JSON).
    const legacy = raw.split("\n").map((line) => {
      if (!line.trim()) return line;
      try {
        const row = JSON.parse(line) as { event?: { assignmentId?: string; protectedIdentity?: boolean } };
        if (row.event) { delete row.event.assignmentId; delete row.event.protectedIdentity; }
        return JSON.stringify(row);
      } catch { return line; }
    }).join("\n");
    writeFileSync(detail.meta.file, legacy);
    await waitFor(async () => (await children()).find((c) => c.clarification)?.clarification?.state === "awaiting", 4000);

    const answer = await fetch(`http://${d.addr}/api/threads/${parent.threadId}/clarifications/${clarification.threadId}/answer`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-cafe-order-owner": owner },
      body: JSON.stringify({ clarificationOrderId: clarification.clarification!.orderId, text: "C syntax" }),
    });
    expect(answer.status, await answer.clone().text()).toBe(200);
    await waitFor(() => delivered.includes("C syntax"), 6000);
  }, 30_000);
});

// #294: cancelling the parent made its clarification permanently unanswerable, yet every view kept
// offering `cafe answer`. The list must say so (one predicate with the answer path), and a late
// reply on the cancelled Order is recorded but marked as arriving after the cancel.
describe("a cancelled parent withdraws its clarification (#294)", () => {
  it("reports expired/parent_cancelled, refuses the answer, and marks a late reply", async () => {
    const { afterCancelEventIds } = await import("@cafe/protocol");
    const d = await startDaemon("clarify-cancel", { mode: "root" });
    cleanup.push(d.stop);
    const spec = TeamSpec.parse({ name: "lab", channel: "lab", members: [{ name: "dev", duty: "developer", dir: ".", mode: "headless" }] });
    d.daemon.publishRoster(d.home, spec);
    let member!: Awaited<ReturnType<typeof barista>>;
    let held: { reply(text: string): Promise<void> } | undefined;
    member = await barista(d.addr, identity("dev", { team: "lab", teamChannel: "lab", member: "dev", duty: "developer", mode: "headless", cwd: d.home, channels: ["lab"] }), async (h) => {
      await h.ack();
      held = h;
      await member.client.ask({ body: "Cover the old syntax too?", escalate: true, parentOrderId: h.order.orderId, parentThreadId: h.order.threadId });
    });
    cleanup.push(() => member.client.close());
    const ownerFile = join(d.home, "order-owner.key");
    if (!existsSync(ownerFile)) writeFileSync(ownerFile, randomBytes(32).toString("hex"), { mode: 0o600 });
    const owner = readFileSync(ownerFile, "utf8").trim();
    const parent = await (await fetch(`http://${d.addr}/api/orders`, {
      method: "POST", headers: { "content-type": "application/json", "x-cafe-order-owner": owner },
      body: JSON.stringify({ body: "verify the parser", to: "dev" }),
    })).json() as { threadId: string; orderId: string };
    type Child = { threadId: string; clarification?: { orderId: string; state?: string; expiredReason?: string } };
    const children = async () => (await (await fetch(`http://${d.addr}/api/threads?parent=${parent.threadId}`)).json()) as Child[];
    await waitFor(async () => (await children()).some((c) => c.clarification?.state === "awaiting"), 6000);
    const clarification = (await children()).find((c) => c.clarification)!;

    const cancel = await fetch(`http://${d.addr}/api/threads/${parent.threadId}/orders/${parent.orderId}/cancel`, { method: "POST", headers: { "x-cafe-order-owner": owner } });
    expect(cancel.status, await cancel.clone().text()).toBe(200);
    // The asker is still online: only the cancelled parent makes it unanswerable.
    await waitFor(async () => (await children()).find((c) => c.clarification)?.clarification?.state === "expired", 6000);
    expect((await children()).find((c) => c.clarification)!.clarification!.expiredReason).toBe("parent_cancelled");
    const answer = await fetch(`http://${d.addr}/api/threads/${parent.threadId}/clarifications/${clarification.threadId}/answer`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-cafe-order-owner": owner },
      body: JSON.stringify({ clarificationOrderId: clarification.clarification!.orderId, text: "yes" }),
    });
    expect(answer.status).toBe(409);

    // The member finishes anyway: its reply is kept, and every view can tell it came too late.
    await held!.reply("parser verified");
    type Detail = { meta: { status: string }; events: Array<{ eventId: string; orderId: string; event: { type: string; text?: string } }> };
    const detail = async () => (await (await fetch(`http://${d.addr}/api/threads/${parent.threadId}`)).json()) as Detail;
    await waitFor(async () => (await detail()).events.some((e) => e.event.type === "order.replied" && e.event.text === "parser verified"), 6000);
    const t = await detail();
    expect(t.meta.status).toBe("cancelled");
    const late = afterCancelEventIds(t.events as never);
    const reply = t.events.find((e) => e.event.type === "order.replied" && e.event.text === "parser verified")!;
    expect(late.has(reply.eventId)).toBe(true);
  });
});
