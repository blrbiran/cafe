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
    const second = await barista(d.addr, devId(true), async (h) => { await h.ack(); await h.reply("C syntax"); });
    cleanup.push(() => second.client.close());
    expect(second.rec.agentId).not.toBe(first.rec.agentId);

    const answer = await fetch(`http://${d.addr}/api/threads/${parent.threadId}/clarifications/${clarification.threadId}/answer`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-cafe-order-owner": owner },
      body: JSON.stringify({ clarificationOrderId: clarification.clarification!.orderId, text: "C syntax" }),
    });
    expect(answer.status, await answer.text()).toBe(200);
  });
});

async function ownerHeader(home: string): Promise<Record<string, string>> {
  const { readFileSync, existsSync } = await import("node:fs");
  const file = join(home, "order-owner.key");
  return existsSync(file) ? { "x-cafe-order-owner": readFileSync(file, "utf8").trim() } : {};
}