import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { ThreadEnvelope } from "@cafe/protocol";
import { FAST, barista, customer, identity, startDaemon, tempDir, untilClosed, useCleanup, waitFor } from "./helpers.ts";
import { enrollTestChild } from "./tls-helpers.ts";
import { LogReceiver } from "../packages/daemon/src/links/receiver.ts";
import { openStore } from "./harness/store.ts";
import { commit, created, memoryLink, replied, sender, storeApply } from "./harness/log.ts";

/**
 * #319 v16 §4.6, N8 (rewritten for protocol 5): a log position moves only past an event that came to
 * an outcome (stored, staged, consumed, rejected). An event whose apply fails retryably holds the
 * position before it; the link pages from there after the retry delay and the event lands — the
 * Order closes on every Host. Only the "other" class is skipped, after five failures in a row by
 * eventId; storage failures never are. (Protocol 4's lost-push recovery — the position exchange and
 * the Root's hints — is gone with the pull path: a frame is lost only with its connection, and a new
 * connection pages from the position.)
 */
const cleanup = useCleanup();
const timing = { ...FAST, linkConnectTimeoutMs: 300, linkIdleMs: 60_000 };

type Recording = { recordEvent(env: ThreadEnvelope, opts?: { received?: boolean }): unknown };
/** The first received event of `type` on this daemon fails once, retryably (an unclassified error). */
function failOnce(daemon: unknown, type: string): { failed: () => boolean } {
  const d = daemon as Recording;
  const original = d.recordEvent.bind(d);
  let done = false;
  vi.spyOn(d, "recordEvent").mockImplementation((env, opts) => {
    if (!done && opts?.received && env?.event?.type === type) {
      done = true;
      throw new Error(`injected failure applying ${type}`);
    }
    return original(env, opts);
  });
  return { failed: () => done };
}

async function plaintextNetwork(t: typeof timing = timing) {
  const root = await startDaemon("root", { mode: "root", timing: t });
  cleanup.push(root.stop);
  const a = await startDaemon("pc1", { config: { root: root.addr }, timing: t });
  cleanup.push(a.stop);
  const b = await startDaemon("pc2", { config: { root: root.addr }, timing: t });
  cleanup.push(b.stop);
  await waitFor(() => a.daemon.rootOnline && b.daemon.rootOnline);
  const worker = await barista(b.addr, identity("worker"));
  cleanup.push(() => worker.client.close());
  await waitFor(() => a.daemon.registry.all().some((r) => r.name === "worker"));
  return { root, a, b };
}

describe("an event that fails to apply holds the position until it lands (#319 v16 §4.6, N8)", () => {
  it("child → Root: the Root gets the owner's close after its first apply failed", async () => {
    const { root, a } = await plaintextNetwork();
    const failing = failOnce(root.daemon, "order.closed");
    const c = await customer(a.addr);
    cleanup.push(() => c.close());
    const res = await c.ask({ body: "fail the close once", to: "worker" });
    await untilClosed(c, res.threadId, res.orderId);
    await waitFor(() => failing.failed(), 5000);
    await waitFor(() => root.daemon.thread(res.threadId)?.meta.status === "done", 8000);
    expect(root.daemon.replicationHealth().stalled.pc1).toBeGreaterThan(0);
  }, 30_000);

  it("Root → child: the target Host gets the close the Root relayed after its first apply failed", async () => {
    const { a, b } = await plaintextNetwork();
    const failing = failOnce(b.daemon, "order.closed");
    const c = await customer(a.addr);
    cleanup.push(() => c.close());
    const res = await c.ask({ body: "fail the relay once", to: "worker" });
    await untilClosed(c, res.threadId, res.orderId);
    await waitFor(() => failing.failed(), 5000);
    await waitFor(() => b.daemon.thread(res.threadId)?.meta.status === "done", 8000);
  }, 30_000);

  it("closes the Order when the owner's first apply of the answer failed and the retried page brought it", async () => {
    const { a } = await plaintextNetwork({ ...timing, ackTimeoutMs: 10_000, heartbeatIntervalMs: 3_000 });
    const failing = failOnce(a.daemon, "order.replied");
    const c = await customer(a.addr);
    cleanup.push(() => c.close());
    const res = await c.ask({ body: "answer on the retry", to: "worker" });
    await untilClosed(c, res.threadId, res.orderId, 10_000);
    expect(failing.failed()).toBe(true);
    expect(a.daemon.thread(res.threadId)?.meta.status).toBe("done");
  }, 30_000);

  it("only the other class is skipped as poison, after five failures in a row; a storage failure holds the link", async () => {
    const run = async (kind: "other" | "storage") => {
      const root = openStore(tempDir(cleanup, "cafe-n8-root-"), { host: "root" });
      root.prepareThreadHosts(true);
      const child = openStore(tempDir(cleanup, "cafe-n8-child-"), { host: "c1" });
      cleanup.push(() => root.close(), () => child.close());
      commit(root, created("T", "c1"), replied("T", "root", "bad"), replied("T", "root", "after"));
      const apply = storeApply(child);
      let attempts = 0;
      const skipped: string[] = [];
      const link = memoryLink();
      const s = sender(root, ["root", "root"]);
      link.a.handleSync("log/page", (params, _p, reply) => s.handlePage(link.a, params, reply));
      const r = new LogReceiver({
        store: child, retryMs: 10, skipped: (code) => skipped.push(code),
        apply: (env) => {
          if ((env.event as { text?: string }).text === "bad") { attempts++; throw new Error("bad event"); }
          return apply(env);
        },
        classify: () => (kind === "other" ? { kind: "retry", reason: "error", poison: true } : { kind: "retry", reason: "storage", poison: false }),
      });
      cleanup.push(() => { r.stop(); link.a.closed(); });
      s.attach(link.a, "fromRoot", ["c1", "c1"]);
      const recv = r.attach(link.b, "root", "fromRoot");
      return { recv, attempts: () => attempts, skipped, child };
    };
    const other = await run("other");
    await waitFor(() => other.recv.state === "live");
    expect(other.attempts()).toBe(5);
    expect(other.skipped).toEqual(["poison"]);
    expect(other.child.readEvents(other.child.threadFile("T", 1)).map((e) => (e.event as { text?: string }).text)).toEqual([undefined, "after"]);
    const storage = await run("storage");
    await waitFor(() => storage.attempts() >= 8);
    expect(storage.recv.state).toBe("paging");
    expect(storage.skipped).toEqual([]);
  }, 30_000);
});

describe("TLS: a child's event that failed to apply on the Root lands on the retry (#319 v16 §4.6)", () => {
  it("recovers without a reconnect", async () => {
    const rootHome = mkdtempSync(join(tmpdir(), "cafe-tls-lost-root-"));
    const childHome = mkdtempSync(join(tmpdir(), "cafe-tls-lost-child-"));
    cleanup.push(() => rmSync(rootHome, { recursive: true, force: true }), () => rmSync(childHome, { recursive: true, force: true }));
    const root = await startDaemon("tlsroot", { home: rootHome, mode: "root", timing, config: { security: { mode: "tls", tls: { port: 0 } } } });
    cleanup.push(root.stop);
    const enrolled = await enrollTestChild(root, root.daemon.hostId, childHome, "tlschild");
    const child = await startDaemon("tlschild", {
      timing: { ...timing, ackTimeoutMs: 10_000 },
      home: childHome,
      config: { root: `127.0.0.1:${root.server.tlsPort}`, security: { mode: "tls", tls: { port: 0, caFingerprint: enrolled.caFingerprint, rootHostId: enrolled.rootHostId } } },
    });
    cleanup.push(child.stop);
    await waitFor(() => child.daemon.rootOnline, 10_000);
    const b = await barista(root.addr, identity("tlsworker"));
    cleanup.push(() => b.client.close());
    const failing = failOnce(root.daemon, "order.closed");
    const c = await customer(child.addr);
    cleanup.push(() => c.close());
    const res = await c.ask({ body: "fail the close over TLS once", to: "tlsworker" });
    await untilClosed(c, res.threadId, res.orderId);
    await waitFor(() => failing.failed(), 5000);
    await waitFor(() => root.daemon.thread(res.threadId)?.meta.status === "done", 8000);
    await waitFor(() => root.daemon.replicationHealth().links.inbound.every((l) => l.state === "live" && !l.stalled), 8000);
  }, 40_000);
});
