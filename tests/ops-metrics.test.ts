import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DISK_SAMPLE_MS, LatencyHistogram, OpsMetrics } from "../packages/daemon/src/ops-metrics.ts";
import { useCleanup } from "./helpers.ts";
import { startDaemon } from "./helpers.ts";

const cleanup = useCleanup();

describe("#319 v18 §3.A: latency histogram", () => {
  it("reports bucketed percentiles and a mean without keeping samples", () => {
    const h = new LatencyHistogram([1, 2, 4, 8]);
    for (const ms of [0.5, 0.75, 1.5, 3, 5, 100]) h.observe(ms);
    const s = h.snapshot();
    expect(s.count).toBe(6);
    // p50 falls in the ≤2 bucket, p95/p99 in the top bucket (anything above 8 reports the max).
    expect(s.p50).toBe(2);
    expect(s.p95).toBe(100);
    expect(s.p99).toBe(100);
    expect(s.max).toBe(100);
    expect(s.mean).toBeCloseTo((0.5 + 0.75 + 1.5 + 3 + 5 + 100) / 6, 2);
  });

  it("never reports a quantile above the observed maximum (#379)", () => {
    // One sample inside the first bucket used to report the bucket edge (0.25 ms) as p99.
    const h = new LatencyHistogram();
    h.observe(0.027);
    expect(h.snapshot()).toMatchObject({ p50: 0.027, p95: 0.027, p99: 0.027, max: 0.027 });
    // Property: 0 ≤ p50 ≤ p95 ≤ p99 ≤ max for every shape, including every sample in one bucket.
    for (const values of [[0.01], [0.01, 0.02], [1, 1, 1, 1], [0.4, 0.4, 0.4, 0.4], [0.001, 1000], [5, 5, 5, 5000], [1.5, 3.2, 0.4, 9.9]]) {
      const x = new LatencyHistogram();
      for (const v of values) x.observe(v);
      const s = x.snapshot();
      expect(s.p50, JSON.stringify(values)).toBeLessThanOrEqual(s.p95);
      expect(s.p95, JSON.stringify(values)).toBeLessThanOrEqual(s.p99);
      expect(s.p99, JSON.stringify(values)).toBeLessThanOrEqual(s.max);
      expect(s.p50, JSON.stringify(values)).toBeGreaterThanOrEqual(0);
    }
  });

  it("ignores non-finite and negative observations", () => {
    const h = new LatencyHistogram();
    h.observe(Number.NaN);
    h.observe(Infinity);
    h.observe(-1);
    expect(h.count).toBe(0);
    expect(h.snapshot()).toEqual({ count: 0, p50: 0, p95: 0, p99: 0, max: 0, mean: 0 });
  });
});

describe("#319 v18 §3.A: ops snapshot", () => {
  it("keeps memory, a cached disk sample and bounded HTTP keys", () => {
    const home = mkdtempSync(join(tmpdir(), "cafe-ops-"));
    cleanup.push(() => rmSync(home, { recursive: true, force: true }));
    writeFileSync(join(home, "cafe.db"), "x".repeat(1000));
    const ops = new OpsMetrics(home);
    const first = ops.diskSample();
    expect(first.dbBytes).toBe(1000);
    expect(first.walBytes).toBe(0);
    expect(first.freeBytes).toBeGreaterThan(0);
    // The sample is cached: another file written right now is not seen until the interval passes.
    writeFileSync(join(home, "cafe.db-wal"), "y".repeat(100));
    expect(ops.diskSample()).toBe(first);
    expect(ops.diskSample(first.at + DISK_SAMPLE_MS).walBytes).toBe(100);

    for (let i = 0; i < 100; i++) ops.observeHttp(`GET /api/route${i}`, 1, i % 10 === 0);
    ops.observeCommit(2);
    const snap = ops.snapshot();
    expect(Object.keys(snap.http).length).toBeLessThanOrEqual(64);
    expect(snap.http.other!.errors).toBeGreaterThan(0);
    expect(snap.commit.count).toBe(1);
    expect(snap.memory.rssBytes).toBeGreaterThan(0);
  });
});

describe("#319 v18 §3.A: the daemon exposes the numbers", () => {
  it("reports commit latency, memory, disk and backlog on both routes", async () => {
    const d = await startDaemon("pc1", { mode: "root" });
    cleanup.push(d.stop);
    const health = (await (await fetch(`http://${d.addr}/api/health`)).json()) as any;
    // The cheap half: no HTTP histogram over every request on a 100 ms liveness poll.
    expect(health.ops.commit.count).toBeGreaterThanOrEqual(0);
    expect(health.ops.memory.rssBytes).toBeGreaterThan(0);
    expect(health.ops.disk.totalBytes).toBeGreaterThan(0);
    expect(health.ops.backlog.count).toBe(0);
    expect(health.ops).not.toHaveProperty("http");

    const metrics = (await (await fetch(`http://${d.addr}/api/metrics`)).json()) as any;
    expect(metrics.ops.commit).toHaveProperty("p99");
    // The request is sampled after its own response, so a sample is visible from the next one on.
    expect(metrics.ops.http["GET /api/health"].count).toBeGreaterThanOrEqual(1);
    const again = (await (await fetch(`http://${d.addr}/api/metrics`)).json()) as any;
    expect(again.ops.http["GET /api/metrics"].count).toBeGreaterThanOrEqual(1);
    expect(metrics.ops.backlog).toEqual({ count: 0 });
    expect(metrics.ops.relayBacklog).toEqual({ count: 0 });
    expect(health.ops).not.toHaveProperty("relayBacklog");

    const item = { threadId: "thread", orderId: "order", agentId: "agent", assignmentId: "assignment", targetHostId: "target", orderCreatedEventId: "creation", assignmentEventId: "assigned", ownerHostId: "owner" };
    d.daemon.store.pendingRelays.stage(item, undefined, 1000);
    d.daemon.store.pendingRelays.stage({ ...item, assignmentId: "other" }, undefined, 2000);
    const staged = (await (await fetch(`http://${d.addr}/api/metrics`)).json()) as any;
    expect(staged.ops.relayBacklog).toEqual({ count: 2, oldestStagedAt: 1000 });
    d.daemon.store.pendingRelays.remove(item.assignmentId);
    d.daemon.store.pendingRelays.remove("other");
    const replayed = (await (await fetch(`http://${d.addr}/api/metrics`)).json()) as any;
    expect(replayed.ops.relayBacklog).toEqual({ count: 0 });
  });
});
