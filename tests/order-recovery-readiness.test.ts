import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Daemon, runDaemon, Supervisor, type ServerHandle } from "@cafe/daemon";
import { CafeClient } from "@cafe/protocol/client";
import { afterEach, expect, it, vi } from "vitest";
import WebSocket from "ws";
import * as transport from "../packages/daemon/src/server.ts";
import { identity, startDaemon } from "./helpers.ts";

function latch<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function startupWindow() {
  const port = latch<number>();
  const resume = latch<void>();
  const original = Supervisor.prototype.restore;
  vi.spyOn(Supervisor.prototype, "restore").mockImplementationOnce(async function (this: Supervisor, ...args) {
    await resume.promise;
    return original.apply(this, args);
  });
  return {
    port: port.promise,
    resume: () => resume.resolve(),
    log: (message: string) => {
      const match = /^listening on :(\d+) /.exec(message);
      if (match) port.resolve(Number(match[1]));
    },
  };
}

afterEach(() => vi.restoreAllMocks());

it("refuses real HTTP and registered WS Orders during startup without consuming identity or keys", async () => {
  const home = mkdtempSync(join(tmpdir(), "cafe-order-recovery-"));
  const window = startupWindow();
  const start = startDaemon("recovery-root", { home, mode: "root", bind: "127.0.0.1", noSupervisor: false, log: window.log });
  let ws: CafeClient | undefined;
  try {
    const addr = `127.0.0.1:${await window.port}`;
    const getHealth = async () => (await fetch(`http://${addr}/api/health`, { signal: AbortSignal.timeout(3000) })).json();
    const owner = "a".repeat(64);
    const create = () => fetch(`http://${addr}/api/orders`, {
      method: "POST", signal: AbortSignal.timeout(3000),
      headers: { "content-type": "application/json", "x-cafe-order-owner": owner },
      body: JSON.stringify({ body: "local HTTP probe", idempotencyKey: "http-probe" }),
    });
    ws = new CafeClient({ daemon: addr });
    expect(await ws.connect(identity("recovery-asker", { role: "customer" }))).toBeDefined();
    const request = { body: "local WS probe", idempotencyKey: "ws-probe" };
    const refused = await create();
    expect(refused.status).toBe(503);
    expect(await refused.json()).toMatchObject({ error: "not_ready" });
    await expect(ws.ask(request)).rejects.toMatchObject({ code: "not_ready" });
    expect(await getHealth()).toMatchObject({ ok: true, orderRecovery: "recovering", metrics: { threads: 0 } });
    const db = new DatabaseSync(join(home, "cafe.db"), { readOnly: true });
    try {
      expect(db.prepare("SELECT principal_id FROM caller_principals WHERE kind = 'human' AND credential_digest = ?")
        .get(createHash("sha256").update(owner).digest("hex"))).toBeUndefined();
      expect(db.prepare("SELECT COUNT(*) AS n FROM caller_principals WHERE kind = 'human'").get()).toEqual({ n: 0 });
    } finally { db.close(); }

    window.resume();
    const running = await start;
    expect(await getHealth()).toMatchObject({ orderRecovery: "complete" });
    const accepted = await create();
    expect(accepted.status).toBe(200);
    const http = await accepted.json();
    expect(await (await create()).json()).toMatchObject({ orderId: http.orderId, threadId: http.threadId });
    const acceptedWs = await ws.ask(request);
    expect(acceptedWs.orderId).not.toBe(http.orderId);
    await running.daemon.drain(0);
    expect(await ws.ask(request)).toEqual(acceptedWs);
    await expect(ws.ask({ body: "fresh while draining" })).rejects.toMatchObject({ code: "daemon_draining" });
    expect((await getHealth()).metrics.threads).toBe(2);
  } finally {
    window.resume();
    await ws?.close();
    await (await start).stop();
    rmSync(home, { recursive: true, force: true });
  }
});

it("releases the bound port, open socket and real lock after recovery throws", async () => {
  const home = mkdtempSync(join(tmpdir(), "cafe-recovery-failure-"));
  const window = startupWindow();
  const original = transport.startServer;
  let server: ServerHandle | undefined;
  let daemon: Daemon | undefined;
  // Retain handles only so the failing (pre-fix) version also cleans up its fixture.
  vi.spyOn(transport, "startServer").mockImplementationOnce(async (d, opts) => {
    daemon = d;
    return server = await original(d, opts);
  });
  const shutdown = vi.spyOn(Supervisor.prototype, "shutdown").mockRejectedValueOnce(new Error("fixture supervisor stop failed"));
  const clearTimer = vi.spyOn(globalThis, "clearTimeout");
  const deferred: Array<ReturnType<typeof setTimeout>> = [];
  const recoverFailure = vi.spyOn(Daemon.prototype, "recover").mockImplementationOnce(function (this: Daemon) {
    for (const threadId of ["a", "b"]) {
      const meta = {
        threadId, orderId: threadId, file: "/no-fixture-journal", createdAt: 1, from: { id: "cli:test", address: "cli@test", host: "test" },
        status: "working" as const, kind: "order" as const, targets: [], turns: 1, summary: threadId, summaryTurn: 1, replies: [], declines: [],
      };
      this["metas"].set(threadId, meta);
      this["scheduleMeta"](meta);
      deferred.push(this["metaFlush"].get(threadId)!);
    }
    vi.spyOn(this.store, "putThread").mockImplementation(() => { throw new Error("fixture metadata write failed"); });
    throw new Error("fixture recovery failed");
  });
  const start = startDaemon("recovery-failure", { home, mode: "root", bind: "127.0.0.1", noSupervisor: false, noLock: false, log: window.log });
  const failed = expect(start).rejects.toThrow("fixture recovery failed");
  let socket: WebSocket | undefined;
  let restarted: Awaited<ReturnType<typeof startDaemon>> | undefined;
  try {
    const port = await window.port;
    socket = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    await once(socket, "open");
    const closed = once(socket, "close", { signal: AbortSignal.timeout(3000) });
    void closed.catch(() => {});
    window.resume();
    await failed;
    expect(recoverFailure).toHaveBeenCalledTimes(1);
    expect(shutdown).toHaveBeenCalledTimes(1);
    expect(deferred).toHaveLength(2);
    for (const timer of deferred) expect(clearTimer).toHaveBeenCalledWith(timer);
    expect(() => daemon!.store.countThreads()).toThrow(/not open|closed/i);
    restarted = await startDaemon("recovery-failure", { home, mode: "root", bind: "127.0.0.1", noLock: false, port });
    await closed;
    expect(restarted.server.port).toBe(port);
  } finally {
    window.resume();
    await failed.catch(() => {});
    socket?.terminate();
    if (restarted) await restarted.stop();
    else {
      vi.mocked(daemon?.store.putThread)?.mockRestore?.();
      for (const timer of deferred) clearTimeout(timer);
      try { daemon?.stop(); } catch { /* may already have closed */ }
      await server?.close();
    }
    rmSync(home, { recursive: true, force: true });
  }
});

it("does not release a replacement daemon's lock when stopping its predecessor again", async () => {
  const home = mkdtempSync(join(tmpdir(), "cafe-repeated-stop-"));
  const opts = { home, mode: "root" as const, bind: "127.0.0.1", port: 0, noSupervisor: true, log: () => {} };
  writeFileSync(join(home, "config.yml"), "host: repeat-stop\ndiscovery: false\nsecurity:\n  mode: plaintext\n");
  let next: Awaited<ReturnType<typeof runDaemon>> | undefined;
  try {
    const first = await runDaemon(opts);
    await first.stop();
    next = await runDaemon(opts);
    await first.stop();
    expect(existsSync(join(home, "daemon.lock"))).toBe(true);
  } finally {
    await next?.stop();
    rmSync(home, { recursive: true, force: true });
  }
});
