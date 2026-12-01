import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { stringify } from "yaml";
import { CafeClient } from "@cafe/protocol/client";
import { managedAgentResumeStore } from "@cafe/protocol/cafe-file";
import { runDaemon } from "@cafe/daemon";
import { FAST, barista, identity, waitFor } from "./helpers.ts";

/**
 * #187: the text a delegated (non-creator) escalator was shown lived only in an in-process cache
 * (`deliveredParentBodies`). After a daemon restart — or once 2048 later deliveries evicted it — the
 * escalation carried no parentContext and no rootContext: the next hop saw a bare question. A
 * proven delivery (journal evidence) must be enough to recover the parent's text.
 */
it("keeps the parent task on an escalation made after a daemon restart", async () => {
  const home = mkdtempSync(join(tmpdir(), "cafe-esc-restart-"));
  const agentHome = mkdtempSync(join(tmpdir(), "cafe-esc-agent-"));
  writeFileSync(join(home, "config.yml"), stringify({ host: "solo", token: "t", port: 0, mode: "root", advertise: "127.0.0.1", security: { mode: "plaintext" } }));
  const opts = { home, timing: { ...FAST, ackTimeoutMs: 8000, graceMs: 60 }, log: () => {}, noLock: true, noSupervisor: true, webDist: join(home, "none") };
  const storeFile = join(agentHome, "agent-identities", "dev.json");
  const devIdentity = { name: "dev", role: "barista" as const, mode: "headless" as const, cwd: process.cwd(), description: "", tags: [], scope: [], concurrency: 1 };
  let d = await runDaemon(opts);
  const addr = `127.0.0.1:${d.server.port}`;
  const closers: Array<() => void> = [];
  try {
    // dev is handed the task (dispatched, so it is not redelivered) and keeps working on it.
    let task: { orderId: string; threadId: string } | undefined;
    const first = new CafeClient({ daemon: addr, resumeStore: managedAgentResumeStore(storeFile) });
    closers.push(() => first.close());
    first.onOrder((h) => { void h.ack().then(() => { h.markDispatched?.(); task = { orderId: h.order.orderId, threadId: h.order.threadId }; }); });
    const rec = await first.connect(devIdentity);
    const res = await fetch(`http://${addr}/api/orders`, { method: "POST", headers: { "x-cafe-order-owner": "a".repeat(64) }, body: JSON.stringify({ body: "ROOT-TASK: migrate the billing tables", to: "dev" }) }).then((r) => r.json());
    await waitFor(() => task?.orderId === res.orderId, 5000);
    first.close();

    await d.stop();
    d = await runDaemon({ ...opts, port: Number(addr.split(":")[1]) });

    let seen: { parentContext?: string; rootContext?: string } | undefined;
    const helper = await barista(addr, identity("helper"), async (h) => {
      seen = { parentContext: h.order.parentContext, rootContext: h.order.rootContext };
      await h.ack();
      await h.reply("use UTC");
    });
    closers.push(() => helper.client.close());
    const again = new CafeClient({ daemon: addr, resumeStore: managedAgentResumeStore(storeFile) });
    closers.push(() => again.close());
    again.onOrder(() => {});
    expect((await again.connect(devIdentity))?.agentId).toBe(rec?.agentId);
    await again.ask({ body: "UTC or local time?", to: "helper", escalate: true, parentOrderId: task!.orderId, parentThreadId: task!.threadId });
    await waitFor(() => !!seen, 5000);
    expect(seen!.parentContext).toContain("ROOT-TASK");
    expect(seen!.rootContext).toContain("ROOT-TASK");
  } finally {
    for (const close of closers) close();
    await d.stop();
    rmSync(home, { recursive: true, force: true });
    rmSync(agentHome, { recursive: true, force: true });
  }
}, 30_000);
