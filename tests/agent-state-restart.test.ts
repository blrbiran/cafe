import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify } from "yaml";
import { expect, it } from "vitest";
import { runDaemon } from "@cafe/daemon";
import { CafeClient } from "@cafe/protocol/client";
import { managedAgentResumeStore } from "@cafe/protocol/cafe-file";
import { FAST, waitFor } from "./helpers.ts";

/**
 * #293 (r76): after a daemon restart the Thread still said "acked" but the Agent was idle with no
 * current Thread: `recover()` re-tracked the Order, while the re-registered Agent record started
 * empty and the session never re-sent "busy". Both projections must agree again after the restart.
 */
it("an Agent that still holds an acked Order is busy with it after the daemon restarts", async () => {
  const home = mkdtempSync(join(tmpdir(), "cafe-state-restart-"));
  const agentHome = mkdtempSync(join(tmpdir(), "cafe-state-agent-"));
  writeFileSync(join(home, "config.yml"), stringify({ host: "solo", token: "t", port: 0, mode: "root", advertise: "127.0.0.1", security: { mode: "plaintext" } }));
  const opts = { home, timing: { ...FAST, ackTimeoutMs: 8000 }, log: () => {}, noLock: true, noSupervisor: true, webDist: join(home, "none") };
  const identity = { name: "worker", role: "barista" as const, mode: "tui" as const, cwd: process.cwd(), description: "", tags: [], scope: [], concurrency: 1 };
  let d = await runDaemon(opts);
  const addr = `127.0.0.1:${d.server.port}`;
  const a = new CafeClient({ daemon: addr, reconnect: true, resumeStore: managedAgentResumeStore(join(agentHome, "agent-identities", "worker.json")) });
  try {
    // The session takes the Order and stays on it (e.g. stuck in a dialog): acked, dispatched, busy.
    a.onOrder((h) => { void h.ack().then(() => { h.markDispatched?.(); return a.setStatus("busy"); }).catch(() => {}); });
    const rec = await a.connect(identity);
    const res = await fetch(`http://${addr}/api/orders`, { method: "POST", headers: { "x-cafe-order-owner": "a".repeat(64) }, body: JSON.stringify({ body: "hold this", to: "worker" }) }).then((r) => r.json()) as { threadId: string; orderId: string };
    const agent = () => d.daemon.registry.all().find((r) => r.agentId === rec!.agentId);
    await waitFor(() => agent()?.status === "busy" && agent()?.activeOrderId === res.orderId, 5000);

    await d.stop();
    d = await runDaemon({ ...opts, port: Number(addr.split(":")[1]) });
    expect(d.daemon.thread(res.threadId)?.meta.status).toBe("working");
    // The same process reconnects: both projections name the Order again.
    await waitFor(() => agent()?.status === "busy", 10_000);
    expect(agent()?.activeOrderId).toBe(res.orderId);
    expect(agent()?.activeOrders?.map((o) => o.orderId)).toEqual([res.orderId]);
  } finally {
    a.close();
    await d.stop();
    rmSync(home, { recursive: true, force: true });
    rmSync(agentHome, { recursive: true, force: true });
  }
}, 30_000);
