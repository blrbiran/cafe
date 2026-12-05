import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ThreadEnvelope, ThreadMeta } from "@cafe/protocol";
import { afterEach, expect, it, vi } from "vitest";
import { Store } from "../packages/daemon/src/store.ts";
import { FAST, barista, identity, startDaemon, waitFor } from "./helpers.ts";

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

function scratch(): string {
  const home = mkdtempSync(join(tmpdir(), "cafe-k1b-baseline-"));
  cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

async function boot(home: string) {
  const d = await startDaemon("k1b-baseline", {
    home, mode: "root", bind: "127.0.0.1", config: { discovery: false },
    timing: { ...FAST, ackTimeoutMs: 8000, heartbeatIntervalMs: 15_000, unicastDeadlineMs: 30_000 },
  });
  cleanup.push(d.stop);
  return d;
}

function stored(home: string, threadId: string): ThreadMeta | undefined {
  const db = new DatabaseSync(join(home, "cafe.db"), { readOnly: true });
  try {
    const row = db.prepare("SELECT meta FROM threads WHERE thread_id = ?").get(threadId);
    return row ? JSON.parse(String(row.meta)) as ThreadMeta : undefined;
  } finally {
    db.close();
  }
}

function post(addr: string, body: string, threadId?: string) {
  return fetch(`http://${addr}/api/orders`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-cafe-order-owner": "c".repeat(64) },
    body: JSON.stringify({ to: "worker", body, ...(threadId ? { threadId } : {}) }),
    signal: AbortSignal.timeout(10_000),
  });
}

async function result(addr: string, threadId: string, orderId: string) {
  const r = await fetch(`http://${addr}/api/threads/${threadId}/result?orderId=${orderId}`, { signal: AbortSignal.timeout(10_000) });
  expect(r.status).toBe(200);
  return r.json();
}

it.each(["first", "follow-up"] as const)("legacy restart cannot discover complete %s creation without a current row", async (kind) => {
  const home = scratch();
  const d = await boot(home);
  const store = d.daemon.store;
  const published: ThreadEnvelope[] = [];
  d.daemon.on("thread", (env) => published.push(env));
  const worker = await barista(d.addr, identity("worker"), async (h) => {
    await h.ack();
    await h.reply("a unique prior reply");
  });
  cleanup.push(() => worker.client.close());
  const control = await post(d.addr, "a unique prior question");
  expect(control.ok, await control.clone().text()).toBe(true);
  const original = await control.json() as { threadId: string; orderId: string };
  await waitFor(() => stored(home, original.threadId)?.status === "done", 8_000);
  expect(published.some((e) => e.orderId === original.orderId && e.event.type === "order.created")).toBe(true);
  const prior = stored(home, original.threadId)!;
  expect(prior.followupOutcome).toBeUndefined();
  const oldResult = await result(d.addr, original.threadId, original.orderId);
  expect(oldResult).toMatchObject({ status: "done", replies: [{ text: "a unique prior reply" }] });
  const priorBytes = kind === "follow-up" ? readFileSync(prior.file) : Buffer.alloc(0);
  if (kind === "follow-up") expect(store.getFollowupProgress(original.threadId)?.offset).toBe(priorBytes.length);

  let attempted: { env: ThreadEnvelope; file: string } | undefined;
  let hits = 0;
  const append = store.appendEvent.bind(store);
  const put = store.putThread.bind(store);
  const capture = vi.spyOn(store, "appendEvent").mockImplementation((file, env) => {
    const n = append(file, env);
    if (env.event.type === "order.created" && env.event.order.body === "creation whose row fails 中") attempted = { env, file };
    return n;
  });
  const fail = vi.spyOn(store, "putThread").mockImplementation((meta) => {
    if (meta.orderId === attempted?.env.orderId && process.env.CAFE_K1B_TEST_ALLOW_PROJECTION !== "1") {
      hits++;
      throw new Error("fixture: K1b current-row write");
    }
    return put(meta);
  });
  try {
    const response = await post(d.addr, "creation whose row fails 中", kind === "follow-up" ? original.threadId : undefined);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ message: "fixture: K1b current-row write" });
    expect(hits).toBe(1);
  } finally {
    fail.mockRestore();
    capture.mockRestore();
  }
  expect(attempted).toBeDefined();
  const { env, file } = attempted!;
  expect(env.event).toMatchObject({ type: "order.created", order: { turn: kind === "first" ? 1 : 2 } });
  expect(env.orderId).not.toBe(original.orderId);
  if (kind === "follow-up") expect(env.threadId).toBe(original.threadId);
  else expect(env.threadId).not.toBe(original.threadId);
  expect(published.map((e) => e.eventId)).not.toContain(env.eventId);
  const bytes = Buffer.concat([priorBytes, Buffer.from(`${JSON.stringify(env)}\n`)]);
  const expectedRow = kind === "follow-up" ? prior : undefined;
  expect(readFileSync(file)).toEqual(bytes);
  expect(stored(home, env.threadId)).toEqual(expectedRow);
  await d.stop();
  expect(readFileSync(file)).toEqual(bytes);
  expect(stored(home, env.threadId)).toEqual(expectedRow);

  const reopened = await boot(home);
  expect(readFileSync(file)).toEqual(bytes);
  expect(stored(home, env.threadId)).toEqual(expectedRow);
  expect(reopened.daemon.store.readOrderEvents(file, env.orderId).map((e) => [e.eventId, e.event.type])).toEqual([[env.eventId, "order.created"]]);
  if (kind === "follow-up") {
    // Address is a live registry decoration; the fixture does not reconnect the Barista.
    const { address: _liveAddress, ...recordedReply } = oldResult.replies[0];
    expect(await result(reopened.addr, original.threadId, original.orderId)).toMatchObject({ ...oldResult, replies: [recordedReply] });
    expect(readFileSync(file)).toEqual(bytes);
    expect(stored(home, env.threadId)).toEqual(expectedRow);
  }
}, 30_000);

it.each([true, false])("legacy restart consumes a creation with terminal LF=%s", async (lf) => {
  const home = scratch();
  const d = await boot(home);
  const worker = await barista(d.addr, identity("worker"), async (h) => h.ack());
  cleanup.push(() => worker.client.close());
  const request = await post(d.addr, "held Order for tail proof 中");
  expect(request.ok, await request.clone().text()).toBe(true);
  const { threadId, orderId } = await request.json() as { threadId: string; orderId: string };
  await waitFor(() => stored(home, threadId)?.status === "working", 8_000);
  const { file } = stored(home, threadId)!;
  const envs = d.daemon.store.readOrderEvents(file, orderId);
  expect(envs.map((e) => e.event.type)).toContain("order.routed");
  expect(envs.map((e) => e.event.type)).not.toContain("order.closed");
  const created = envs.find((e) => e.event.type === "order.created")!;
  expect(created).toBeDefined();
  await d.stop();
  expect(stored(home, threadId)).toMatchObject({ orderId, status: "working" });
  const bytes = Buffer.from(`${JSON.stringify(created)}${lf ? "\n" : ""}`);
  writeFileSync(file, bytes);

  // Use a real Store without running Daemon startup, so the two assertions observe the same bytes.
  const store = new Store(home);
  try {
    const page = store.readEventsFromOffset(file, 0);
    expect(page.offset).toBe(lf ? bytes.length : 0);
    expect(page.events.map((e) => e.eventId)).toEqual(lf ? [created.eventId] : []);
    expect(store.readOrderEvents(file, orderId).map((e) => e.eventId)).toEqual([created.eventId]);
  } finally {
    store.close();
  }

  const reopened = await boot(home);
  const after = readFileSync(file);
  expect(after.subarray(0, bytes.length)).toEqual(bytes);
  if (!lf) expect(after[bytes.length]).toBe(10);
  expect(reopened.daemon.store.readOrderEvents(file, orderId).map(({ event }) => event)).toEqual([
    created.event,
    { type: "order.failed", reason: "daemon restarted before routing finished" },
    { type: "order.closed", status: "failed" },
  ]);
  expect(stored(home, threadId)).toMatchObject({ orderId, status: "failed" });
}, 30_000);
