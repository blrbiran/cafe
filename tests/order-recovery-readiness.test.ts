import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Daemon, runDaemon, Supervisor, type ServerHandle } from "@cafe/daemon";
import { Methods } from "@cafe/protocol";
import { managedAgentResumeStore } from "@cafe/protocol/cafe-file";
import { CafeClient, type OrderHandle } from "@cafe/protocol/client";
import { Peer } from "@cafe/protocol/peer";
import { afterEach, expect, it, vi } from "vitest";
import WebSocket from "ws";
import * as transport from "../packages/daemon/src/server.ts";
import { barista, customer, identity, startDaemon, waitFor } from "./helpers.ts";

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

function observeRecipientReceipt() {
  // Observe the real SDK RPC result, without changing the response or the SDK's retry.
  const receipt = latch<unknown>();
  const request = Peer.prototype.request;
  const spy = vi.spyOn(Peer.prototype, "request").mockImplementation(function <R>(this: Peer, method: string, params?: unknown, timeoutMs?: number) {
    const result = request.call(this, method, params, timeoutMs) as Promise<R>;
    if (method === Methods.orderReceive) void result.then(receipt.resolve, receipt.resolve);
    return result;
  });
  return { result: receipt.promise, stop: () => spy.mockRestore() };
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

const SCALE = Math.max(1, Number(process.env.CAFE_TEST_TIME_SCALE) || 1);
const budget = (ms: number) => Math.round(ms * SCALE);
const receiptAt = (home: string, assignmentId: string) => {
  const db = new DatabaseSync(join(home, "cafe.db"), { readOnly: true });
  try {
    return db.prepare("SELECT accepted_at FROM recipient_assignment_receipts WHERE assignment_id = ?").get(assignmentId) as { accepted_at: number } | undefined;
  } finally { db.close(); }
};

it("keeps a durable receipt queued until the listening daemon finishes recovery", async () => {
  const home = mkdtempSync(join(tmpdir(), "cafe-receipt-startup-"));
  const workerFile = join(home, "agent-identities", "worker.json");
  const worker = identity("worker", { cwd: home });
  const opts = { home, mode: "root" as const, bind: "127.0.0.1",
    timing: { ackTimeoutMs: budget(8000), heartbeatIntervalMs: budget(3000) } };
  const first = await startDaemon("receipt-startup", opts);
  const original = new CafeClient({ daemon: first.addr, resumeStore: managedAgentResumeStore(workerFile) });
  const customer = new CafeClient({ daemon: first.addr });
  let restarted: ReturnType<typeof startDaemon> | undefined;
  let window: ReturnType<typeof startupWindow> | undefined;
  let resumed: CafeClient | undefined;
  try {
    const acked = latch<Promise<void>>();
    original.onOrder((handle) => acked.resolve(handle.ack()));
    const registered = await original.connect(worker);
    await customer.connect();
    const { threadId, orderId } = await customer.ask({ body: "hold through startup", to: "worker", deadlineMs: budget(60_000) });
    await acked.promise;
    const queue = managedAgentResumeStore(workerFile)!.queue!;
    const queuedList = queue.list();
    expect(queuedList).toHaveLength(1);
    const queued = queuedList[0]!;
    expect(queued.order).toMatchObject({ threadId, orderId });
    expect(queue.isClaimed(queued.assignmentId)).toBe(false);
    const acceptedBefore = receiptAt(home, queued.assignmentId);
    expect(acceptedBefore).toBeDefined();
    original.close();
    customer.close();
    const port = first.server.port;
    await first.stop();

    window = startupWindow();
    restarted = startDaemon("receipt-startup", { ...opts, noSupervisor: false, port, log: window.log });
    expect(await window.port).toBe(port);

    const receipt = observeRecipientReceipt();
    const finished = latch<Promise<void>>();
    const executions: string[] = [];
    resumed = new CafeClient({ daemon: first.addr, resumeStore: managedAgentResumeStore(workerFile) });
    resumed.onOrder((handle) => {
      executions.push(handle.order.orderId);
      handle.markDispatched?.();
      finished.resolve(handle.reply("finished after startup", true));
    });
    expect((await resumed.connect(worker))?.agentId).toBe(registered?.agentId);
    expect(await receipt.result).toMatchObject({ code: "assignment_pending" });
    receipt.stop();
    expect(managedAgentResumeStore(workerFile)!.queue!.list().map(({ assignmentId }) => assignmentId)).toEqual([queued.assignmentId]);
    expect(receiptAt(home, queued.assignmentId)).toEqual(acceptedBefore);
    expect(executions).toEqual([]);
    const exact = { orderId, threadId, assignmentId: queued.assignmentId };
    expect(await resumed["peer"]!.request(Methods.orderReceive, { ...exact, orderId: "wrong-order" })).toEqual({ active: false });

    window.resume();
    const running = await restarted;
    await finished.promise;
    const meta = running.daemon.store.threads.get(threadId)!;
    const events = running.daemon.store.readOrderEvents(meta.file, orderId);
    expect(executions).toEqual([orderId]);
    expect(events.filter(({ event }) => event.type === "order.delivered")).toHaveLength(1);
    expect(events.filter(({ event }) => event.type === "order.replied").map(({ event }) => event)).toEqual([
      expect.objectContaining({ text: "finished after startup", final: true }),
    ]);
    expect(await resumed["peer"]!.request(Methods.orderReceive, exact)).toEqual({ active: false });
  } finally {
    window?.resume();
    resumed?.close();
    original.close();
    customer.close();
    if (restarted) await (await restarted).stop().catch(() => {});
    await first.stop();
    rmSync(home, { recursive: true, force: true });
  }
}, budget(60_000));

it("does not delay a durable receipt owned by another Host during local recovery", async () => {
  const rootHome = mkdtempSync(join(tmpdir(), "cafe-remote-owner-root-"));
  const childHome = mkdtempSync(join(tmpdir(), "cafe-remote-owner-child-"));
  const timing = { ackTimeoutMs: budget(8000), heartbeatIntervalMs: budget(3000), linkConnectTimeoutMs: 300, linkIdleMs: 60_000 };
  const rootOpts = { home: rootHome, mode: "root" as const, bind: "127.0.0.1", timing };
  const first = await startDaemon("remote-owner-root", rootOpts);
  const clients: CafeClient[] = [];
  let child: Awaited<ReturnType<typeof startDaemon>> | undefined;
  let restarted: ReturnType<typeof startDaemon> | undefined;
  let window: ReturnType<typeof startupWindow> | undefined;
  try {
    child = await startDaemon("remote-owner-child", { config: { root: first.addr }, timing });
    await waitFor(() => child!.daemon.rootOnline);
    const workerFile = join(rootHome, "agent-identities", "root-worker.json");
    const receipt = new CafeClient({ daemon: first.addr, resumeStore: managedAgentResumeStore(workerFile) });
    clients.push(receipt);
    const identityForWorker = identity("remote-owner-worker", { cwd: rootHome });
    const firstAck = latch<Promise<void>>();
    receipt.onOrder((handle) => firstAck.resolve(handle.ack()));
    const agent = (await receipt.connect(identityForWorker))!;
    await waitFor(() => !!child!.daemon.registry.get(agent.agentId));
    const asker = await customer(child!.addr);
    clients.push(asker);
    // The Order is owned by the child, so its authority is the child's live tracking.
    const order = await asker.ask({ body: "owned elsewhere", to: agent.address, deadlineMs: budget(60_000) });
    await firstAck.promise;
    const queue = managedAgentResumeStore(workerFile)!.queue!;
    const queuedList = queue.list();
    expect(queuedList).toHaveLength(1);
    const queued = queuedList[0]!;
    expect(queued.order).toMatchObject({ orderId: order.orderId, threadId: order.threadId });

    receipt.close();
    clients.splice(clients.indexOf(receipt), 1);
    const port = first.server.port;
    await first.stop();
    window = startupWindow();
    restarted = startDaemon("remote-owner-root", { ...rootOpts, port, noSupervisor: false, log: window.log });
    expect(await window.port).toBe(port);
    await waitFor(() => child!.daemon.rootOnline);
    const resumed = new CafeClient({ daemon: `127.0.0.1:${port}`, resumeStore: managedAgentResumeStore(workerFile) });
    clients.push(resumed);
    const started = latch<Promise<void>>();
    resumed.onOrder((handle) => {
      handle.markDispatched?.();
      started.resolve(handle.reply("answered while the Root recovers", true));
    });
    await resumed.connect(identityForWorker);
    // The child remains the authority while the Root is recovering: the receipt must be usable
    // immediately, not parked behind the Root's own startup work.
    await Promise.race([
      started.promise,
      new Promise((_, reject) => setTimeout(() => reject(new Error("receipt was parked behind the Root's recovery")), budget(8000)).unref?.()),
    ]);

    window.resume();
    const root = await restarted;
    window = undefined;
    await waitFor(() => root.daemon.thread(order.threadId)?.meta.status === "done", budget(10_000));
    const thread = root.daemon.thread(order.threadId)!;
    expect(thread.meta.replies.map(({ text }) => text)).toEqual(["answered while the Root recovers"]);
    expect(thread.events.filter(({ event }) => event.type === "order.replied")).toHaveLength(1);
  } finally {
    window?.resume();
    for (const client of clients) client.close();
    if (restarted) await (await restarted).stop().catch(() => {});
    if (child) await child.stop();
    await first.stop();
    rmSync(rootHome, { recursive: true, force: true });
    rmSync(childHome, { recursive: true, force: true });
  }
}, budget(60_000));

it("defers status for a recovering owner but forwards another Host's status", async () => {
  const home = mkdtempSync(join(tmpdir(), "cafe-owner-startup-"));
  const timing = { ackTimeoutMs: 8000, heartbeatIntervalMs: 3000, reconnectMinMs: 30, reconnectMaxMs: 100 };
  const opts = { home, mode: "root" as const, bind: "127.0.0.1", timing };
  const first = await startDaemon("owner-startup", opts);
  const cleanups: Array<() => void | Promise<void>> = [];
  const held = latch<void>();
  let window: ReturnType<typeof startupWindow> | undefined;
  let restarted: ReturnType<typeof startDaemon> | undefined;
  try {
    const child = await startDaemon("owner-child", { config: { root: first.addr }, timing });
    cleanups.push(child.stop);
    await waitFor(() => child.daemon.rootOnline);
    const localWorker = await barista(child.addr, identity("worker"), async (handle) => {
      await handle.ack();
      await held.promise;
    });
    cleanups.push(() => localWorker.client.close());

    const workerFile = join(child.home, "agent-identities", "remote-receipt.json");
    const durableWorker = new CafeClient({ daemon: child.addr, resumeStore: managedAgentResumeStore(workerFile) });
    cleanups.push(() => durableWorker.close());
    const durableIdentity = identity("durable-worker", { cwd: child.home });
    const firstAck = latch<Promise<void>>();
    durableWorker.onOrder((handle) => firstAck.resolve(handle.ack()));
    const durableRecord = (await durableWorker.connect(durableIdentity))!;
    await waitFor(() => !!first.daemon.registry.get(durableRecord.agentId));
    const rootCustomer = await customer(first.addr);
    const childCustomer = await customer(child.addr);
    cleanups.push(() => rootCustomer.close(), () => childCustomer.close());
    const local = await rootCustomer.ask({ body: "issued by the Root", to: durableRecord.address, deadlineMs: 20_000 });
    await firstAck.promise;
    const remote = await childCustomer.ask({ body: "issued by a child", to: localWorker.rec.address, deadlineMs: 20_000 });
    await waitFor(() => first.daemon.store.threads.get(local.threadId)?.status === "working" &&
      child.daemon.store.threads.get(remote.threadId)?.status === "working" &&
      !!first.daemon.store.threads.get(remote.threadId));
    const assignmentFor = (owner: Daemon, ids: { threadId: string; orderId: string }) => {
      const event = owner.thread(ids.threadId)?.events.find(({ event }) => event.type === "order.assigned")?.event;
      if (event?.type !== "order.assigned") throw new Error("fixture assignment is missing");
      return { threadId: ids.threadId, orderId: ids.orderId, assignmentId: event.assignment.assignmentId };
    };
    const localStatus = assignmentFor(first.daemon, local);
    const remoteStatus = assignmentFor(child.daemon, remote);
    const port = first.server.port;
    await first.stop();
    await waitFor(() => !child.daemon.rootOnline);
    window = startupWindow();
    restarted = startDaemon("owner-startup", { ...opts, noSupervisor: false, port, log: window.log });
    expect(await window.port).toBe(port);
    await waitFor(() => child.daemon.rootOnline);
    const uplink = child.daemon["uplink"]!;
    const status = (params: unknown) => uplink.request(Methods.assignmentStatus, params, 3000);

    expect(await status(remoteStatus)).toEqual({ active: true });
    await expect(status(localStatus)).rejects.toMatchObject({ code: "assignment_pending" });
    expect(await status({ ...localStatus, assignmentId: null })).toEqual({ active: false });

    const other = await startDaemon("other-recipient", { config: { root: first.addr }, timing });
    cleanups.push(other.stop);
    await waitFor(() => other.daemon.rootOnline);
    const otherWorker = await barista(other.addr, identity("other-worker"), async (handle) => {
      await handle.ack();
      await held.promise;
    });
    cleanups.push(() => otherWorker.client.close());
    await waitFor(() => !!child.daemon.registry.get(otherWorker.rec.agentId));
    const relayed = await childCustomer.ask({ body: "first relay through the recovering Root", to: otherWorker.rec.address, deadlineMs: 20_000 });
    await waitFor(() => child.daemon.store.threads.get(relayed.threadId)?.status === "working");

    durableWorker.close();
    const receipt = observeRecipientReceipt();
    const finished = latch<OrderHandle>();
    const executions: string[] = [];
    const resumed = new CafeClient({ daemon: child.addr, resumeStore: managedAgentResumeStore(workerFile) });
    cleanups.push(() => resumed.close());
    resumed.onOrder((handle) => {
      executions.push(handle.order.orderId);
      handle.markDispatched?.();
      finished.resolve(handle);
    });
    expect((await resumed.connect(durableIdentity))?.agentId).toBe(durableRecord.agentId);
    expect(await receipt.result).toMatchObject({ code: "assignment_pending" });
    receipt.stop();
    expect(managedAgentResumeStore(workerFile)!.queue!.list().map(({ assignmentId }) => assignmentId)).toEqual([localStatus.assignmentId]);
    expect(executions).toEqual([]);

    window.resume();
    const root = await restarted;
    expect(await status(localStatus)).toEqual({ active: true });
    expect(await status({ ...localStatus, assignmentId: "wrong-assignment" })).toEqual({ active: false });
    const forged = { ...localStatus, targetHostId: "owner-child" };
    expect(await other.daemon["uplink"]!.request(Methods.assignmentStatus, forged)).toEqual({ active: false });
    await (await finished.promise).reply("finished after owner recovery", true);
    await waitFor(() => root.daemon.store.threads.get(local.threadId)?.status === "done");
    expect(executions).toEqual([local.orderId]);
    expect(root.daemon.thread(local.threadId)?.meta.replies.map(({ text }) => text)).toEqual(["finished after owner recovery"]);
    expect(await status(localStatus)).toEqual({ active: false });
  } finally {
    held.resolve();
    window?.resume();
    for (const cleanup of cleanups.reverse()) await cleanup();
    if (restarted) await (await restarted).stop();
    await first.stop();
    rmSync(home, { recursive: true, force: true });
  }
}, 20_000);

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
  const start = startDaemon("recovery-failure", { home, mode: "root", bind: "127.0.0.1", noSupervisor: false, log: window.log });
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
    expect(() => daemon!.store.threads.count()).toThrow(/not open|closed/i);
    restarted = await startDaemon("recovery-failure", { home, mode: "root", bind: "127.0.0.1", port });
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
    const contender = new DatabaseSync(join(home, "daemon-lease.db"));
    try {
      expect(() => contender.exec("BEGIN IMMEDIATE")).toThrow(/database is locked/i);
    } finally {
      contender.close();
    }
  } finally {
    await next?.stop();
    rmSync(home, { recursive: true, force: true });
  }
});
