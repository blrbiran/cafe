import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { CafeClient } from "@cafe/protocol/client";
import { managedAgentResumeStore } from "@cafe/protocol/cafe-file";
import { FAST, customer, startDaemon, waitFor } from "./helpers.ts";

/**
 * #257 rev.2: `ack()` is a delivery receipt, not a claim. A durable-queue row stays recoverable
 * (ackedOnly) until the consumer calls `markDispatched()` at hand-off; after a client restart the
 * daemon redelivers the un-dispatched Order, and does not redeliver a dispatched one.
 */
it("redelivers an acked-but-not-dispatched Order after a restart, not a dispatched one", async () => {
  const d = await startDaemon("intake-recovery", { mode: "root", timing: { ...FAST, ackTimeoutMs: 8000 } });
  const home = mkdtempSync(join(tmpdir(), "cafe-intake-"));
  const storeFile = join(home, "agent-identities", "worker.json");
  const identity = { name: "worker", role: "barista" as const, mode: "headless" as const, cwd: process.cwd(), description: "", tags: [], scope: [], concurrency: 1 };
  const clients: CafeClient[] = [];
  const first: Array<string> = [];
  const second: Array<{ orderId: string; dispatched: boolean }> = [];
  try {
    const c = await customer(d.addr);
    clients.push(c);
    // First client: ack on delivery, never mark dispatched (simulates an Order lost to injection).
    const a = new CafeClient({ daemon: d.addr, resumeStore: managedAgentResumeStore(storeFile) });
    clients.push(a);
    a.onOrder((h) => {
      first.push(h.order.orderId);
      void h.ack().catch(() => {});
    });
    await a.connect(identity);
    const order = await c.ask({ body: "run the intake fixture", to: "worker" });
    await waitFor(() => first.includes(order.orderId), 5000);
    // The row is acked-only (dispatched was never marked), so it stays recoverable.
    a.close();
    await waitFor(() => (d.daemon.registry.all().find((r) => r.name === "worker")?.status ?? "offline") === "offline", 5000);

    // Second client on the same queue file: the daemon redelivers the acked-only Order.
    const b = new CafeClient({ daemon: d.addr, resumeStore: managedAgentResumeStore(storeFile) });
    clients.push(b);
    b.onOrder((h) => {
      second.push({ orderId: h.order.orderId, dispatched: true });
      void h.ack().then(() => {
        h.markDispatched?.();
        return h.reply("recovered", true);
      }).catch(() => {});
    });
    await b.connect(identity);
    await waitFor(() => second.some((s) => s.orderId === order.orderId), 8000);
    expect(second.filter((s) => s.orderId === order.orderId)).toHaveLength(1);
    b.close();
    await waitFor(() => (d.daemon.registry.all().find((r) => r.name === "worker")?.status ?? "offline") === "offline", 5000);

    // #257: a dispatched-and-answered Order must NOT be redelivered on a later restart. A fresh
    // Order that the second client dispatches (marks) and replies to is the negative control.
    const third: string[] = [];
    const e = new CafeClient({ daemon: d.addr, resumeStore: managedAgentResumeStore(storeFile) });
    clients.push(e);
    e.onOrder((h) => {
      third.push(h.order.orderId);
      void h.ack().then(() => { h.markDispatched?.(); return h.reply("done", true); }).catch(() => {});
    });
    await e.connect(identity);
    await waitFor(() => (d.daemon.registry.all().find((r) => r.name === "worker")?.status ?? "offline") !== "offline", 5000);
    const answered = await c.ask({ body: "already dispatched", to: "worker" });
    await waitFor(() => third.includes(answered.orderId), 8000);
    e.close();
    await waitFor(() => (d.daemon.registry.all().find((r) => r.name === "worker")?.status ?? "offline") === "offline", 5000);
    const fourth: string[] = [];
    const f = new CafeClient({ daemon: d.addr, resumeStore: managedAgentResumeStore(storeFile) });
    clients.push(f);
    f.onOrder((h) => { fourth.push(h.order.orderId); void h.ack().catch(() => {}); });
    await f.connect(identity);
    await new Promise((r) => setTimeout(r, 1000));
    expect(fourth).not.toContain(answered.orderId);
  } finally {
    for (const c of clients) c.close();
    await d.stop();
    rmSync(home, { recursive: true, force: true });
  }
}, 25_000);