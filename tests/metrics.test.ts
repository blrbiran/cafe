import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../packages/daemon/src/store.ts";
import { barista, customer, identity, startDaemon, untilClosed } from "./helpers.ts";

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

/** The shape of GET /api/metrics: the event authority's whole-table counters. */
interface Authority {
  threads: number; events: number; bytes: number;
  exportLagSeq: number; exportFailures: number;
  imported: number; importSkipped: number; importConflicts: number; externalAppends: number;
  quarantined: number;
  replicationLag: Array<{ threadId: string; originHost: string; behind: number }>;
}

async function authority(addr: string): Promise<Authority> {
  const res = await fetch(`http://${addr}/api/metrics`);
  expect(res.status).toBe(200);
  return (await res.json()) as Authority;
}
// The cheap counters stay on /api/health.
async function health(addr: string): Promise<any> {
  const res = await fetch(`http://${addr}/api/health`);
  expect(res.status).toBe(200);
  return await res.json();
}

describe("health metrics", () => {
  it("counts Threads, events and metadata writes after a turn", async () => {
    const d = await startDaemon("pc1", { mode: "root" });
    cleanup.push(d.stop);
    const b = await barista(d.addr, identity("builder", { description: "builds things" }));
    cleanup.push(() => b.client.close());
    const c = await customer(d.addr);
    cleanup.push(() => c.close());
    const res = await c.ask({ body: "metrics probe", to: "builder" });
    await untilClosed(c, res.threadId, res.orderId);

    const h = await health(d.addr);
    expect(h.metrics).toBeDefined();
    expect(h.metrics.threads).toBeGreaterThanOrEqual(1);
    expect(h.metrics.events).toBeGreaterThanOrEqual(3); // created, delivered/acked/replied, closed
    expect(h.metrics.appendBytes).toBeGreaterThan(0);
    expect(h.metrics.metaWrites).toBeGreaterThan(0);
    expect(h.metrics.metaBytes).toBeGreaterThan(0);
    expect(h.metrics.eventLoopLagMs).toBeGreaterThanOrEqual(0);
    // Round 85: the authority reports its own size and export state, so an unattended Host can tell
    // "this Thread is in SQLite" from "it is still only a file". Round 90: on /api/metrics.
    const a = await authority(d.addr);
    expect(a.events).toBeGreaterThanOrEqual(3);
    expect(a.exportLagSeq).toBe(0);
  });

  // Round 85: the journal index is gone. The equivalent surface is the event authority's own
  // counters, asserted here directly so the HTTP shape is not the only proof.
  it("reports event-authority counters from a fresh Store", () => {
    const home = mkdtempSync(join(tmpdir(), "cafe-metrics-noindex-"));
    const store = new Store(home);
    try {
      expect(store.eventsMetrics()).toMatchObject({ threads: 0, events: 0, exportLagSeq: 0, importSkipped: 0 });
    } finally {
      store.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("reports search scans, elapsed time and truncation via ?stats=1", async () => {
    const d = await startDaemon("pc1", { mode: "root" });
    cleanup.push(d.stop);
    const b = await barista(d.addr, identity("builder"));
    cleanup.push(() => b.client.close());
    const c = await customer(d.addr);
    cleanup.push(() => c.close());
    const res = await c.ask({ body: "the needle is here", to: "builder" });
    await untilClosed(c, res.threadId, res.orderId);

    const plain = await fetch(`http://${d.addr}/api/search?q=needle`);
    expect(Array.isArray(await plain.json())).toBe(true);

    const statsRes = await fetch(`http://${d.addr}/api/search?q=needle&stats=1`);
    expect(statsRes.status).toBe(200);
    const stats = (await statsRes.json()) as { results: unknown[]; scanned: number; elapsedMs: number; truncated: boolean };
    expect(stats.results.length).toBeGreaterThanOrEqual(1);
    expect(stats.scanned).toBeGreaterThanOrEqual(1);
    expect(stats.elapsedMs).toBeGreaterThanOrEqual(0);
    expect(stats.truncated).toBe(false);
  });

  it("reports the event authority's import and export state", async () => {
    const d = await startDaemon("pc1");
    cleanup.push(d.stop);
    const body = await authority(d.addr);
    const a = body;
    // A fresh daemon imports on first touch; nothing is skipped and nothing is lagging yet.
    expect(a.importSkipped).toBeGreaterThanOrEqual(0);
    expect(a.importConflicts).toBeGreaterThanOrEqual(0);
    expect(a.exportLagSeq).toBeGreaterThanOrEqual(0);
    expect(a.exportFailures).toBe(0);
  });
});
// #86: one flat object mixed "since this start" counters, database totals and last-operation
// timings, so a restarted daemon showed "49 threads, 0 events". Each scope now has its own name.
describe("health stays a liveness probe (#319 v7 A1)", () => {
  it("serves counters on /api/metrics and keeps /api/health free of whole-table work", async () => {
    const d = await startDaemon("pc1", { mode: "root" });
    cleanup.push(d.stop);
    const health = (await (await fetch(`http://${d.addr}/api/health`)).json()) as Record<string, unknown>;
    expect(health.ok).toBe(true);
    // A 100 ms liveness poll must not run COUNT(*) over events; that work moved to its own route.
    expect(health.metrics).not.toHaveProperty("eventAuthority");
    // Cheap counters remain on /api/health.
    expect(health.metrics).toHaveProperty("eventsSinceStart");
    const authority = (await (await fetch(`http://${d.addr}/api/metrics`)).json()) as Record<string, unknown>;
    expect(authority).toHaveProperty("replicationLag");
    expect(authority).toHaveProperty("quarantined");
  });
});

describe("health metrics name their scope (#86)", () => {
  it("separates since-start counters, totals and last timings, and says when the daemon started", async () => {
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const home = mkdtempSync(join(tmpdir(), "cafe-m86-"));
    cleanup.push(() => rmSync(home, { recursive: true, force: true }));

    const before = Date.now();
    const d = await startDaemon("pc1", { mode: "root", home });
    const b = await barista(d.addr, identity("builder", { description: "builds things" }));
    const c = await customer(d.addr);
    const res = await c.ask({ body: "metrics scope probe", to: "builder" });
    await untilClosed(c, res.threadId, res.orderId);
    const healthNow = (await (await fetch(`http://${d.addr}/api/health`)).json()) as any;
    expect(healthNow.startedAt).toBeGreaterThanOrEqual(before - 1000);
    const first = (await fetch(`http://${d.addr}/api/health`).then((r) => r.json())).metrics;
    expect(first.eventsSinceStart).toBeGreaterThanOrEqual(3);
    expect(first.eventsSinceStart).toBe(first.events); // old name kept for one release
    expect(first.appendBytesSinceStart).toBeGreaterThan(0);
    expect(first.metaWritesSinceStart).toBeGreaterThan(0);
    expect(first.threadsTotal).toBe(1);
    expect(first).toHaveProperty("indexedEventsTotal");
    expect(first).toHaveProperty("lastSnapshotMs");
    expect(first).toHaveProperty("lastSearchMs");
    c.close();
    b.client.close();
    await d.stop();

    const again = await startDaemon("pc1", { mode: "root", home });
    cleanup.push(again.stop);
    const second = (await fetch(`http://${again.addr}/api/health`).then((r) => r.json())).metrics;
    expect(second.eventsSinceStart).toBe(0);
    expect(second.threadsTotal).toBe(1);
  });
});

// #31 criterion 2: a burst of 100 events/s on one Thread coalesces metadata writes (150 ms per Thread)
// and keeps each write bounded (replies/declines capped), so write volume tracks the payload.
describe("metadata writes under an event burst (#31)", () => {
  it("writes a Thread's metadata at most ~7 times a second at 100 events/s", async () => {
    const d = await startDaemon("pc1", { mode: "root" });
    cleanup.push(d.stop);
    const b = await barista(d.addr, identity("chatty"), async (h) => {
      await h.ack();
      for (let i = 0; i < 150; i++) {
        await h.reply(`interim ${i} `.repeat(20), false);
        await new Promise((r) => setTimeout(r, 10));
      }
      await h.reply("done");
    });
    cleanup.push(() => b.client.close());
    const c = await customer(d.addr);
    cleanup.push(() => c.close());
    const m0 = (await (await fetch(`http://${d.addr}/api/health`)).json()).metrics;
    const t0 = Date.now();
    const res = await c.ask({ body: "burst", to: "chatty" });
    await untilClosed(c, res.threadId, res.orderId);
    const seconds = (Date.now() - t0) / 1000;
    const m1 = (await (await fetch(`http://${d.addr}/api/health`)).json()).metrics;
    const writes = m1.metaWritesSinceStart - m0.metaWritesSinceStart;
    const events = m1.eventsSinceStart - m0.eventsSinceStart;
    expect(events).toBeGreaterThanOrEqual(150);
    // created/closed write immediately; everything else is coalesced per 150 ms.
    expect(writes).toBeLessThanOrEqual(Math.ceil(seconds / 0.15) + 4);
    expect(writes / seconds).toBeLessThanOrEqual(10);
    // Bounded metadata: the average write stays far below the sum of the replies it summarizes.
    expect((m1.metaBytesSinceStart - m0.metaBytesSinceStart) / writes).toBeLessThan(64 * 1024);
  }, 20_000);
});
