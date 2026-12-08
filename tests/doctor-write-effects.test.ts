import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { PROTOCOL_VERSION } from "@cafe/protocol";
import { FAST, startDaemon, waitFor } from "./helpers.ts";

/**
 * Round 89 (#319 v6 P1.4): `doctor()` reads. It also writes — deliberately:
 *
 *   - `daemons()` refreshes this Host's own record and applies address pins;
 *   - `refusals()` forgets a plaintext refusal nobody repeated and the record it alone created;
 *   - `openCopies()` → `mirrorOf()` drops a set-aside mark once its copy closed.
 *
 * Those writes are the lazy-cleanup contract, not an accident. They must stay where they are when
 * the read-only views move to `src/health.ts`. These assertions are the control arm: they pass on
 * today's implementation, so moving the code either keeps them green or the move changed behaviour.
 */
const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

const TLS = { security: { mode: "tls", tls: { port: 0 } } };
const AGES = { refusedRecentMs: 300, refusedForgetMs: 900 };

function plaintextUplink(addr: string, host: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://${addr}/ws`);
    ws.on("open", () => ws.send(JSON.stringify({ id: 1, method: "initialize", params: { protocolVersion: PROTOCOL_VERSION, token: "t0k", kind: "daemon", host, url: "ws://127.0.0.1:1" } })));
    ws.on("message", () => { ws.close(); resolve(); });
    ws.on("error", reject);
  });
}

const linksCheck = (d: { daemon: { doctor(): { ok: boolean; checks: Array<{ name: string; level: string; detail: string; next?: string }> } } }) =>
  d.daemon.doctor().checks.find((c) => c.name === "tls-links");

describe("doctor() write side effects are deliberate and ordered (#319 v6 P1.4)", () => {
  it("reading twice is idempotent while a refusal is fresh", async () => {
    const d = await startDaemon("a1-fresh", { mode: "root", config: TLS, timing: AGES });
    cleanup.push(d.stop);
    await plaintextUplink(d.addr, "probe1");
    const first = d.daemon.doctor();
    const second = d.daemon.doctor();
    expect(second).toEqual(first);
    // The refusal is still recorded: doctor did not forget something it should keep.
    expect(d.daemon.tlsStatus().refused).toEqual([expect.objectContaining({ host: "probe1", recent: true })]);
    expect(first.checks.find((c) => c.name === "tls-links")?.level).toBe("fail");
  }, 30_000);

  it("forgets exactly the refusal that aged out, and the record it alone created", async () => {
    const d = await startDaemon("a1-aging", { mode: "root", config: TLS, timing: AGES });
    cleanup.push(d.stop);
    await plaintextUplink(d.addr, "old-probe");
    expect(d.daemon.daemons().some((r) => r.host === "old-probe")).toBe(true);
    // A second, younger refusal on a different Host must survive the same cleanup.
    await new Promise((r) => setTimeout(r, AGES.refusedForgetMs - 200));
    await plaintextUplink(d.addr, "young-probe");
    await waitFor(() => (d.daemon.tlsStatus().refused ?? []).find((r) => r.host === "old-probe")?.recent === false, 3000);
    // The young probe is still trying, so the check is a failure — the point here is the old one's
    // age, not the overall level.
    expect(linksCheck(d)?.detail).toContain("old-probe");
    expect((d.daemon.tlsStatus().refused ?? []).find((r) => r.host === "old-probe")?.recent).toBe(false);
    await new Promise((r) => setTimeout(r, 250));
    // The old one is gone; the young one is still there.
    const refused = d.daemon.tlsStatus().refused ?? [];
    expect(refused.some((r) => r.host === "old-probe")).toBe(false);
    expect(refused.some((r) => r.host === "young-probe")).toBe(true);
    expect(d.daemon.daemons().some((r) => r.host === "old-probe")).toBe(false);
    expect(d.daemon.daemons().some((r) => r.host === "young-probe")).toBe(true);
  }, 30_000);

  it("keeps a Host someone else configured when its refusal ages out", async () => {
    // The refusal marks its record `ownRecord` only when the refusal itself created that record.
    // A `knownDaemons` entry is configuration, not a refusal artifact: forgetting the refusal must
    // not delete the configured address. Reaching the branch through the public API needs a record
    // that exists for another reason, so this pins the `ownRecord` rule directly.
    const home = mkdtempSync(join(tmpdir(), "cafe-a1-known-"));
    cleanup.push(() => rmSync(home, { recursive: true, force: true }));
    const d = await startDaemon("a1-known", { mode: "root", home, config: { ...TLS, knownDaemons: { "known-host": "ws://127.0.0.1:1" } }, timing: AGES });
    cleanup.push(d.stop);
    type Refusal = { ownRecord?: boolean };
    const refused = (d.daemon as unknown as { refusedPlaintext: Map<string, Refusal> }).refusedPlaintext;
    refused.set("known-host", { ownRecord: false, host: "known-host", kind: "daemon", at: Date.now() - AGES.refusedForgetMs - 1000 } as Refusal);
    (d.daemon as unknown as { daemonRecords: Map<string, unknown> }).daemonRecords.set("known-host", { host: "known-host", online: false, url: "ws://127.0.0.1:1" });
    d.daemon.doctor();
    expect(d.daemon.tlsStatus().refused).toBeUndefined();
    expect(d.daemon.daemons().some((r) => r.host === "known-host")).toBe(true);
  }, 30_000);

  it("drops a set-aside mark when a read finds its copy closed", async () => {
    const d = await startDaemon("a1-mark", { mode: "root", timing: FAST });
    cleanup.push(d.stop);
    const store = d.daemon.store;
    const now = Date.now();
    // A copy of another Host's Order that closed while set aside. Written straight to the store so
    // the test does not need a second Host to reach the one lazy-cleanup branch.
    store.putThread({
      threadId: "t-set-aside", orderId: "o-closed", kind: "order",
      from: { id: "cli:x", address: "cli@elsewhere", host: "elsewhere" }, orderHost: "elsewhere",
      targets: [], status: "done", summary: "x", summaryTurn: 1, createdAt: now, lastActivityAt: now,
      file: "/nonexistent/t-set-aside.jsonl", turns: 1, replies: [], declines: [],
    } as never);
    store.putThread({
      threadId: "t-other", orderId: "o-other", kind: "order",
      from: { id: "cli:x", address: "cli@elsewhere", host: "elsewhere" }, orderHost: "elsewhere",
      targets: [], status: "working", summary: "x", summaryTurn: 1, createdAt: now, lastActivityAt: now,
      file: "/nonexistent/t-other.jsonl", turns: 1, replies: [], declines: [],
    } as never);
    store.setKv("abandonedMirrors", {
      "t-set-aside": { orderId: "o-closed", owner: "elsewhere", markedAt: now, by: "local" },
      "t-other": { orderId: "o-other", owner: "elsewhere", markedAt: now, by: "local" },
    });
    // Reading the closed copy is the lazy-cleanup path: its own mark goes, the other one stays.
    expect(d.daemon.mirrorOf(store.threads.get("t-set-aside")!)).toBeUndefined();
    const kept = store.getKv<Record<string, { orderId: string }>>("abandonedMirrors") ?? {};
    expect(kept["t-set-aside"]).toBeUndefined();
    expect(kept["t-other"]?.orderId).toBe("o-other");
  }, 30_000);
});
