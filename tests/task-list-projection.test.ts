import { projectTaskStatus, type ThreadMeta } from "@cafe/protocol";
import { Peer } from "@cafe/protocol/peer";
import { afterEach, expect, it, vi } from "vitest";
import { startDaemon } from "./helpers.ts";

const stop: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (stop.length) await stop.pop()!();
});

const from = { id: "cli:owner", address: "cli@list-root", host: "list-root" };
const row = (threadId: string, props: Partial<ThreadMeta> = {}): ThreadMeta => ({
  threadId, orderId: `order-${threadId}`, file: "/not-a-journal", createdAt: 1, from,
  status: "done", kind: "order", targets: [], summary: threadId, summaryTurn: 1, turns: 1, replies: [], declines: [], ...props,
});

it("shares projection reads without conflating current, historical, repeated or missing parents", async () => {
  const { daemon, stop: close } = await startDaemon("list-root", { mode: "root", bind: "127.0.0.1" });
  stop.push(close);
  const parents = Array.from({ length: 65 }, (_, i) => row(`p${i}`, { orderId: i < 2 ? "shared" : `o${i}` }));
  const [first, second] = parents as [ThreadMeta, ThreadMeta, ...ThreadMeta[]];
  const older = row(first.threadId, { orderId: "old", summary: "historical question" });
  const missing = row("not-persisted");
  for (const parent of parents) daemon.store.putThread(parent);
  daemon.store.putThread(row("older-work", { parentThreadId: first.threadId, parentOrderId: older.orderId, status: "working" }));
  daemon.store.putThread(row("second-work", { parentThreadId: second.threadId, parentOrderId: "shared", status: "done" }));
  daemon.store.putThread(row("clarification", { parentThreadId: second.threadId, parentOrderId: "shared", status: "working",
    clarification: { orderId: "clarify", question: "choose" } }));
  const prepare = vi.spyOn(daemon.store["db"], "prepare");
  const input = [older, missing, ...parents, first];
  const result = await daemon.projectTaskMetas(input);
  expect(result.map(({ threadId, orderId }) => [threadId, orderId])).toEqual(input.map(({ threadId, orderId }) => [threadId, orderId]));
  expect(result[0]).toMatchObject({ taskStatus: "working", summary: "historical question" });
  expect(result[0]).not.toHaveProperty("pendingChildren");
  expect(result[1]).not.toHaveProperty("taskStatus");
  expect(result[2]).toMatchObject({ taskStatus: "working", pendingChildren: 1, delegatedChildren: 1 });
  expect(result[3]).toMatchObject({ taskStatus: "done", pendingChildren: 0, delegatedChildren: 1 });
  expect(result.at(-1)).toEqual(result[2]);
  const queries = prepare.mock.calls.filter(([sql]) => /\bFROM threads\b/i.test(sql));
  expect(queries.length).toBeLessThanOrEqual(5);
});

it("keeps each parent's cutoff and exact same-timestamp selection independently", async () => {
  const { daemon, stop: close } = await startDaemon("list-root", { mode: "root", bind: "127.0.0.1" });
  stop.push(close);
  const big = row("big");
  const small = row("small", { orderId: big.orderId });
  daemon.store.putThread(big);
  daemon.store.putThread(small);
  const db = daemon.store["db"];
  db.exec("BEGIN");
  for (let i = 0; i <= 10_001; i++) {
    daemon.store.putThread(row(`child-${String(i).padStart(5, "0")}`, {
      parentThreadId: big.threadId, parentOrderId: big.orderId, status: i === 0 ? "working" : "done",
    }));
  }
  db.exec("COMMIT");
  daemon.store.putThread(row("small-child", { parentThreadId: small.threadId, parentOrderId: small.orderId, status: "working" }));
  const [a, b] = await daemon.projectTaskMetas([big, small]);
  expect(a).toMatchObject({ taskStatus: "unknown" });
  expect(a).not.toHaveProperty("pendingChildren");
  expect(a).not.toHaveProperty("childrenPartial");
  expect(b).toMatchObject({ taskStatus: "working", pendingChildren: 1 });

  // The legacy exact selector has no tie-breaker. Keep its cutoff membership rather
  // than making the historical view depend on the Thread selector's ID tie-break.
  const legacy = (db.prepare("SELECT meta FROM threads WHERE parent_thread_id = ? AND parent_order_id = ? ORDER BY created_at DESC LIMIT ?")
    .all(big.threadId, big.orderId, 10_001) as { meta: string }[]).map(({ meta }) => JSON.parse(meta) as ThreadMeta);
  expect(legacy).toHaveLength(10_001);
  expect(daemon.store.threads.listByParentOrder(big.threadId, big.orderId).map((r) => r.threadId)).toEqual(legacy.map((r) => r.threadId));
  daemon.store.putThread({ ...big, orderId: "new-current" });
  const [historical] = await daemon.projectTaskMetas([big]);
  expect(historical).toMatchObject({ orderId: big.orderId, taskStatus: projectTaskStatus(big, legacy) });
  expect(historical).not.toHaveProperty("pendingChildren");
  const older = row("oldest-live-child", { parentThreadId: big.threadId, parentOrderId: big.orderId, status: "working", createdAt: 0 });
  daemon.store.putThread(older);
  expect(daemon.store.threads.listByParentOrder(big.threadId, big.orderId).some((child) => child.threadId === older.threadId)).toBe(false);
  expect(daemon.store.threads.childrenForParents([{ threadId: big.threadId, orderId: big.orderId }]).get(big.threadId)?.children.at(-1)?.threadId).toBe(older.threadId);
});

it("bounds a single parent seek without changing the window's selected rows", async () => {
  const { daemon, stop: close } = await startDaemon("list-root", { mode: "root", bind: "127.0.0.1" });
  stop.push(close);
  for (const id of ["b", "c", "a"]) daemon.store.putThread(row(id, { parentThreadId: "p", parentOrderId: "o" }));
  const parent = { threadId: "p" };
  const empty = { threadId: "empty" };
  const prepare = vi.spyOn(daemon.store["db"], "prepare");
  for (const { cap, ids, partial } of [
    { cap: 2, ids: ["c", "b"], partial: true },
    { cap: undefined, ids: ["c", "b", "a"], partial: false },
    { cap: 0, ids: [], partial: true },
    { cap: -1, ids: [], partial: true },
    { cap: 1.5, ids: ["c"], partial: false },
  ]) {
    const reference = daemon.store.threads.childrenForParents([parent, empty], { cap }).get("p");
    prepare.mockClear();
    const actual = daemon.store.threads.childrenForParents([parent, parent], { cap }).get("p");
    expect(actual).toEqual(reference);
    expect(actual?.children.map(({ threadId }) => threadId)).toEqual(ids);
    expect(actual?.partial).toBe(partial);
    const queries = prepare.mock.calls.filter(([sql]) => /\bFROM threads\b/i.test(sql));
    expect(queries).toHaveLength(1);
    if (cap === undefined || (Number.isSafeInteger(cap) && cap >= 0)) {
      expect(queries[0]![0]).toMatch(/LIMIT \?/i);
      expect(queries[0]![0]).not.toMatch(/ROW_NUMBER/i);
    }
  }
});

it("chooses the local Order scope after the Root response but preserves the requested view", async () => {
  const child = await startDaemon("list-root", { mode: "daemon", config: { discovery: false }, bind: "127.0.0.1" });
  stop.push(child.stop);
  const { daemon } = child;
  const peer = new Peer({ send() {}, close() {} });
  daemon["uplink"] = peer;
  let release!: (rows: unknown[]) => void;
  const response = new Promise<unknown[]>((resolve) => { release = resolve; });
  const request = vi.spyOn(peer, "request").mockReturnValue(response);
  const first = row("parent", { summary: "original" });
  daemon.store.putThread(first);
  const later = row("parent", { orderId: "later", summary: "new" });
  daemon.store.putThread(row("new-work", { parentThreadId: later.threadId, parentOrderId: later.orderId, status: "working" }));
  const projection = daemon.projectTaskMetas([first]);
  expect(request).toHaveBeenCalledOnce();
  daemon["metas"].set(first.threadId, later);
  release([]);
  const [result] = await projection;
  expect(result).toMatchObject({ orderId: first.orderId, summary: "original" });
  expect(result).not.toHaveProperty("taskStatus");
  expect(result).not.toHaveProperty("pendingChildren");
});

it("lists remote-only active child evidence even without local child rows, at the Root RPC batch limit", async () => {
  const local = await startDaemon("list-root", { mode: "daemon", config: { discovery: false }, bind: "127.0.0.1" });
  stop.push(local.stop);
  local.daemon.config.root = "192.0.2.1:4777";
  const peer = new Peer({ send() {}, close() {} });
  local.daemon["uplink"] = peer;
  const request = vi.spyOn(peer, "request").mockImplementation(async (_method, params) => {
    const parents = (params as { parents: Array<{ threadId: string; orderId: string }> }).parents;
    if (parents.length > 200) throw new Error("the Root refuses oversize lookup batches");
    return parents.map((p) => ({ ...p, taskStatus: "working", childrenPartial: false }));
  });
  local.daemon.store.transaction(() => {
    for (let i = 0; i < 201; i++) local.daemon.store.putThread(row(`remote-${i}`, { createdAt: i + 1 }));
  });
  const res = await fetch(`http://${local.addr}/api/threads?status=working&limit=201`);
  expect(res.status).toBe(200);
  const result = await res.json() as ThreadMeta[];
  expect(result.map((m) => m.threadId)).toEqual(Array.from({ length: 201 }, (_, i) => `remote-${200 - i}`));
  expect(result.every((m) => m.status === "done" && m.taskStatus === "working")).toBe(true);
  expect(request.mock.calls.map(([, p]) => (p as { parents: unknown[] }).parents.length)).toEqual([200, 1]);
});

it("does not wait on the same unavailable Root for every batch of one list request", async () => {
  const local = await startDaemon("list-root", { mode: "daemon", config: { discovery: false }, bind: "127.0.0.1" });
  stop.push(local.stop);
  local.daemon.config.root = "192.0.2.1:4777";
  const peer = new Peer({ send() {}, close() {} });
  local.daemon["uplink"] = peer;
  const request = vi.spyOn(peer, "request").mockRejectedValue(new Error("Root temporarily unavailable"));
  local.daemon.store.transaction(() => {
    for (let i = 0; i < 401; i++) local.daemon.store.putThread(row(`remote-${i}`, { createdAt: i + 1 }));
  });
  const query = async (status: string) => (await (await fetch(`http://${local.addr}/api/threads?status=${status}&limit=1`)).json());
  expect(await query("routing")).toEqual([]);
  expect(request).not.toHaveBeenCalled();
  expect(await query("working")).toEqual([]);
  expect(request).toHaveBeenCalledOnce();
});

it("does not project irrelevant history to find a locally derived working parent", async () => {
  const root = await startDaemon("list-root", { mode: "root", bind: "127.0.0.1" });
  stop.push(root.stop);
  root.daemon.store.transaction(() => {
    root.daemon.store.putThread(row("parent"));
    root.daemon.store.putThread(row("child", { status: "working", parentThreadId: "parent", parentOrderId: "order-parent", createdAt: 2 }));
    for (let i = 0; i < 500; i++) root.daemon.store.putThread(row(`history-${i}`, { createdAt: i + 3 }));
  });
  const project = vi.spyOn(root.daemon, "projectTaskMetas");
  const res = await fetch(`http://${root.addr}/api/threads?status=working`);
  expect(await res.json()).toMatchObject([{ threadId: "child" }, { threadId: "parent", taskStatus: "working" }]);
  expect(project.mock.calls.flatMap(([rows]) => rows.map((m) => m.threadId))).toEqual(["child", "parent"]);
});

// Round 165: a machine that uses no hub holds every child itself. Its finished conversation is
// complete, not "in progress, task status incomplete" (the Web read the old partial flag that way).
it("a standalone daemon's child view is complete, so a finished Thread is not left unknown", async () => {
  const solo = await startDaemon("list-root", { mode: "daemon", config: { discovery: false }, bind: "127.0.0.1" });
  stop.push(solo.stop);
  const { daemon } = solo;
  expect(daemon.expectsRoot()).toBe(false);
  const done = row("solo-done");
  daemon.store.putThread(done);
  await expect(daemon.childView(done.threadId, 200)).resolves.toEqual({ children: [], partial: false });
  const projected = await daemon.projectTaskMeta(done);
  expect(projected.childrenPartial).toBeUndefined();
  // A member whose hub is away still says its view is incomplete.
  daemon.config.root = "10.9.9.9:4777";
  expect(daemon.expectsRoot()).toBe(true);
  await expect(daemon.childView(done.threadId, 200)).resolves.toMatchObject({ partial: true });
});
