import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { stringify } from "yaml";
import { runDaemon } from "@cafe/daemon";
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
    // #265: record the Order only once it was dispatched AND answered; closing the client between
    // the delivery and the hand-off would leave an acked-only row, which is correctly redelivered.
    e.onOrder((h) => {
      void h.ack().then(() => { h.markDispatched?.(); return h.reply("done", true); })
        .then(() => { third.push(h.order.orderId); }).catch(() => {});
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
/**
 * #257 criterion 4: the client dies after acking (before hand-off) AND the daemon restarts. The
 * acked-only row survives both; the restarted client gets the Order again and can finish it, and
 * the Thread is never failed in between (an acked durable target is governed by its lease).
 */
it("finishes an acked-only Order after the client dies and the daemon restarts", async () => {
  const home = mkdtempSync(join(tmpdir(), "cafe-intake-restart-"));
  const agentHome = mkdtempSync(join(tmpdir(), "cafe-intake-agent-"));
  writeFileSync(join(home, "config.yml"), stringify({ host: "solo", token: "t", port: 0, mode: "root", advertise: "127.0.0.1", security: { mode: "plaintext" } }));
  const opts = { home, timing: { ...FAST, ackTimeoutMs: 8000 }, log: () => {}, noLock: true, noSupervisor: true, webDist: join(home, "none") };
  const storeFile = join(agentHome, "agent-identities", "worker.json");
  const identity = { name: "worker", role: "barista" as const, mode: "headless" as const, cwd: process.cwd(), description: "", tags: [], scope: [], concurrency: 1 };
  let d = await runDaemon(opts);
  const addr = `127.0.0.1:${d.server.port}`;
  const clients: CafeClient[] = [];
  try {
    const a = new CafeClient({ daemon: addr, resumeStore: managedAgentResumeStore(storeFile) });
    clients.push(a);
    const firstSeen: string[] = [];
    a.onOrder((h) => { firstSeen.push(h.order.orderId); void h.ack().catch(() => {}); });
    const rec = await a.connect(identity);
    const res = await fetch(`http://${addr}/api/orders`, { method: "POST", headers: { "x-cafe-order-owner": "a".repeat(64) }, body: JSON.stringify({ body: "survive both", to: "worker" }) }).then((r) => r.json());
    await waitFor(() => firstSeen.includes(res.orderId), 5000);
    await waitFor(() => d.daemon.thread(res.threadId)?.meta.status === "working", 5000);
    a.close();

    await d.stop();
    d = await runDaemon({ ...opts, port: Number(addr.split(":")[1]) });
    expect(d.daemon.thread(res.threadId)?.meta.status).toBe("working");

    const b = new CafeClient({ daemon: addr, resumeStore: managedAgentResumeStore(storeFile) });
    clients.push(b);
    b.onOrder((h) => {
      void h.ack().then(() => { h.markDispatched?.(); return h.reply("finished after both restarts", true); }).catch(() => {});
    });
    const again = await b.connect(identity);
    expect(again?.agentId).toBe(rec?.agentId);
    await waitFor(() => d.daemon.thread(res.threadId)?.meta.status === "done", 8000);
    expect(d.daemon.thread(res.threadId)!.meta.replies.at(-1)).toMatchObject({ text: "finished after both restarts" });
  } finally {
    for (const c of clients) c.close();
    await d.stop();
    rmSync(home, { recursive: true, force: true });
    rmSync(agentHome, { recursive: true, force: true });
  }
}, 30_000);
