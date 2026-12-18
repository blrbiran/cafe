import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { ThreadEnvelope, ThreadMeta } from "@cafe/protocol";
import { Store } from "../packages/daemon/src/store.ts";
import { barista, customer, identity, startDaemon, untilClosed, useCleanup } from "./helpers.ts";
import { openStore } from "./harness/store.ts";

const cleanup = useCleanup();

async function setup(reply: string) {
  const d = await startDaemon("pc1", { mode: "root" });
  cleanup.push(d.stop);
  const b = await barista(d.addr, identity("widgets"), async (h) => {
    await h.ack();
    await h.reply(reply);
  });
  cleanup.push(() => b.client.close());
  const c = await customer(d.addr);
  cleanup.push(() => c.close());
  const res = await c.ask({ body: "hello" });
  const events = await untilClosed(c, res.threadId, res.orderId);
  return { d, threadId: res.threadId, events };
}

describe("thread detail pagination", () => {
  it("returns the newest page and lets the client walk backwards", async () => {
    const { d, threadId, events } = await setup("ok");
    expect(events.length).toBeGreaterThanOrEqual(3);

    const get = async (q: string) => (await (await fetch(`http://${d.addr}/api/threads/${threadId}${q}`)).json()) as { events: ThreadEnvelope[]; hasMore: boolean };
    const all = await get("");
    expect(all.events.length).toBeGreaterThanOrEqual(3);
    expect(all.hasMore).toBe(false);

    const first = await get("?limit=2");
    expect(first.events).toHaveLength(2);
    expect(first.hasMore).toBe(true);
    expect(first.events.at(-1)!.eventId).toBe(all.events.at(-1)!.eventId);

    const older = await get(`?limit=2&before=${first.events[0]!.eventId}`);
    expect(older.events).toHaveLength(Math.min(2, all.events.length - 2));
    expect(older.events.at(-1)!.eventId).not.toBe(first.events[0]!.eventId);

    const atStart = await get(`?before=${all.events[0]!.eventId}`);
    expect(atStart).toMatchObject({ events: [], hasMore: false });
  });

  it("distinguishes a missing or other Thread's cursor from the end of history", async () => {
    const { d, threadId } = await setup("ok");
    const other = await d.daemon.createOrder({ kind: "order", body: "another conversation" });
    const anotherCursor = d.daemon.thread(other.threadId)!.events[0]!.eventId;
    for (const before of ["missing", anotherCursor, ""]) {
      const res = await fetch(`http://${d.addr}/api/threads/${threadId}?before=${before}`);
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: "bad_request", message: expect.stringContaining("cursor") });
    }
  });
});

describe("linked Thread cursors", () => {
  it("keeps a proven local cursor across a Root miss or a legacy empty Root page", async () => {
    const d = await startDaemon("cursor-follower", { mode: "daemon" });
    cleanup.push(d.stop);
    const order = await d.daemon.createOrder({ kind: "order", body: "local test event" });
    const detail = d.daemon.thread(order.threadId)!;
    const cursor = detail.events.at(-1)!.eventId;
    const page = d.daemon.thread(order.threadId, { before: cursor })!;
    const linked = { ...page, meta: { ...page.meta, parentThreadId: "parent", from: { ...page.meta.from, host: "other" } } };
    vi.spyOn(d.daemon, "rootOnline", "get").mockReturnValue(true);
    vi.spyOn(d.daemon, "thread").mockReturnValue(linked);
    const transport = d.daemon as unknown as { requestRootView(): Promise<unknown> };
    const root = vi.spyOn(transport, "requestRootView");
    for (const response of [{ meta: linked.meta, events: [], hasMore: false, cursorStatus: "missing" }, { meta: linked.meta, events: [], hasMore: false }]) {
      root.mockResolvedValue(response);
      expect(await d.daemon.linkedThreadDetail(order.threadId, { before: cursor })).toBe(linked);
    }
    vi.mocked(d.daemon.thread).mockReturnValue({ ...linked, events: [], cursorStatus: "missing" });
    expect(await d.daemon.linkedThreadDetail(order.threadId, { before: cursor })).toMatchObject({ cursorStatus: "unverified" });
    root.mockResolvedValue({ meta: linked.meta, events: [], hasMore: false, cursorStatus: "found" });
    expect(await d.daemon.linkedThreadDetail(order.threadId, { before: cursor })).toMatchObject({ cursorStatus: "found", events: [] });
  });
});

describe("Feed pagination", () => {
  it.each(["", "&channel=default", "&status=failed"])("includes Threads tied at the page boundary (%s)", async (filter) => {
    const d = await startDaemon("feed-cursor", { mode: "root" });
    cleanup.push(d.stop);
    const createdAt = Date.now();
    for (const threadId of ["older", "tie-a", "tie-b", "tie-c", "tie-d"]) {
      const at = threadId === "older" ? createdAt - 1 : createdAt;
      d.daemon.store.putThread({
        threadId, orderId: `order-${threadId}`, kind: "order", channel: "default", status: "failed",
        from: { id: "customer", address: "customer", host: "feed-cursor" }, targets: [], summary: threadId,
        summaryTurn: 1, createdAt: at, file: d.daemon.store.threadFile(threadId, at), turns: 1, replies: [], declines: [],
      });
    }
    const fetchPage = async (cursor = "") => {
      const response = await fetch(`http://${d.addr}/api/threads?limit=2${filter}${cursor}`);
      expect(response.status).toBe(200);
      return await response.json() as Array<{ threadId: string; createdAt: number }>;
    };
    const first = await fetchPage();
    expect((await fetchPage(`&before=${createdAt}`)).map(({ threadId }) => threadId)).toEqual(["older"]);
    const older = await fetchPage(`&before=${first[1]!.createdAt}&beforeId=${first[1]!.threadId}`);
    expect(older.map(({ threadId }) => threadId)).toEqual(["tie-b", "tie-a"]);
    const last = await fetchPage(`&before=${older[1]!.createdAt}&beforeId=${older[1]!.threadId}`);
    expect([...first, ...older, ...last].map(({ threadId }) => threadId)).toEqual(["tie-d", "tie-c", "tie-b", "tie-a", "older"]);
  });
});

describe("limit validation", () => {
  it("rejects negative, zero and non-numeric page sizes instead of leaking SQLite errors", async () => {
    const { d, threadId } = await setup("ok");
    const code = async (path: string) => (await fetch(`http://${d.addr}${path}`)).status;
    expect(await code("/api/threads?limit=-1")).toBe(400);
    expect(await code("/api/threads?limit=nope")).toBe(400);
    expect(await code("/api/threads?limit=0")).toBe(400);
    expect(await code("/api/threads?limit=1001")).toBe(400);
    expect(await code("/api/threads?status=bogus")).toBe(400);
    expect(await code("/api/threads?before=nope")).toBe(400);
    expect(await code("/api/channels/default/threads?after=9007199254740990.5")).toBe(400);
    expect(await code("/api/threads?beforeId=tie-a")).toBe(400);
    expect(await code("/api/threads?before=1&beforeId=%2Fbad")).toBe(400);
    expect(await code(`/api/threads/${threadId}?limit=-1`)).toBe(400);
    expect(await code("/api/search?q=hello&limit=nope")).toBe(400);
    expect(await code("/api/search?q=hello&limit=-1")).toBe(400);
    const zero = (await (await fetch(`http://${d.addr}/api/search?q=hello&limit=0`)).json()) as unknown[];
    expect(zero).toEqual([]);
  });
});

describe("thread stream", () => {
  it("returns 404 when the selected Order does not belong to the Thread", async () => {
    const d = await startDaemon("stream-order", { mode: "root" });
    cleanup.push(d.stop);
    const order = await d.daemon.createOrder({ kind: "order", body: "One question" });
    const res = await fetch(`http://${d.addr}/api/threads/${order.threadId}/stream?orderId=unknown`, { signal: AbortSignal.timeout(1000) });
    expect(res.status).toBe(404);
  });

  it("returns 404 for an unknown Thread instead of an SSE stream that never closes", async () => {
    const d = await startDaemon("pc1", { mode: "root" });
    cleanup.push(d.stop);
    const res = await fetch(`http://${d.addr}/api/threads/nosuch/stream`);
    expect(res.status).toBe(404);
    expect(((await res.json()) as { error: string }).error).toBe("not_found");
  });

  it("#419: says which Thread is missing, and whether it was deleted here, on every Thread route and the CLI", async () => {
    const d = await startDaemon("pc1-missing", { mode: "root" });
    cleanup.push(d.stop);
    const body = async (path: string) => { const res = await fetch(`http://${d.addr}${path}`); return { status: res.status, ...(await res.json() as { error: string; message?: string }) }; };
    for (const path of ["/api/threads/nosuch", "/api/threads/nosuch/result?orderId=x", "/api/threads/nosuch/stream"]) {
      expect(await body(path), path).toMatchObject({ status: 404, error: "not_found", message: expect.stringContaining("no Thread nosuch here") });
    }
    const order = await d.daemon.createOrder({ kind: "order", body: "One question" });
    expect((await fetch(`http://${d.addr}/api/threads/${order.threadId}`, { method: "DELETE" })).status).toBe(200);
    expect(await body(`/api/threads/${order.threadId}`)).toMatchObject({ status: 404, message: expect.stringContaining(`Thread ${order.threadId} was deleted here`) });
    expect(await body("/api/no-such-route")).toMatchObject({ status: 404, message: expect.stringContaining("no such API route") });
    const run = (...args: string[]) => promisify(execFile)(process.execPath, [join(import.meta.dirname, "..", "packages", "cli", "bin", "cafe.js"), ...args], {
      env: { ...process.env, CAFE_DAEMON: `http://${d.addr}`, CAFE_TOKEN: "t0k", CAFE_DISCOVERY: "0" }, timeout: 15_000,
    }).then(() => ({ code: 0, stderr: "", stdout: "" }), (e: { code?: number; stderr?: string; stdout?: string }) => ({ code: e.code, stderr: String(e.stderr), stdout: String(e.stdout) }));
    const text = await run("thread", "nosuch");
    expect(text.code).toBe(1);
    expect(text.stderr).toContain("no Thread nosuch here");
    const json = await run("--json", "thread", "nosuch");
    expect(JSON.parse(json.stdout || json.stderr)).toMatchObject({ error: "not_found", message: expect.stringContaining("no Thread nosuch") });
  });
});

describe("snapshot summaries", () => {
  it("tolerates old thread metadata without replies/declines arrays", async () => {
    const d = await startDaemon("pc1", { mode: "root" });
    cleanup.push(d.stop);
    expect(() => d.daemon.threadView({ threadId: "t1", replies: undefined, declines: undefined } as never, "list")).not.toThrow();
  });

  it("clips long reply texts so the list payload stays small", async () => {
    const long = "x".repeat(2000);
    const { d, threadId } = await setup(long);
    const snap = (await (await fetch(`http://${d.addr}/api/snapshot`)).json()) as { threads: Array<{ threadId: string; replies: Array<{ text: string }> }> };
    const row = snap.threads.find((t) => t.threadId === threadId)!;
    expect(row.replies).toHaveLength(1);
    expect(row.replies[0]!.text.length).toBeLessThanOrEqual(160);
  });
});
describe("default thread reads stay bounded (#31)", () => {
  it("returns a page, not the whole JSONL, when no limit is given", async () => {
    const d = await startDaemon("pc1");
    cleanup.push(d.stop);
    const now = Date.now();
    const file = d.daemon.store.threadFile("big", now);
    d.daemon.store.ensureLogOpen();
    for (let i = 0; i < 800; i++) {
      d.daemon.store.appendEvent(file, {
        eventId: String(i).padStart(26, "0"),
        threadId: "big",
        orderId: "o1",
        host: "pc1",
        at: now + i,
        // Non-heartbeat events: #153 hides persisted heartbeats from the default page.
        event: { type: "order.replied", agentId: "a", text: `reply ${i}`, final: true },
      } as ThreadEnvelope);
    }
    d.daemon.store.putThread({
      threadId: "big",
      orderId: "o1",
      file,
      status: "working",
      createdAt: now,
      lastActivityAt: now + 799,
      from: { address: "cli@pc1", host: "pc1" },
      replies: [],
      declines: [],
    } as never);
    const body = (await (await fetch(`http://${d.addr}/api/threads/big`)).json()) as { events: ThreadEnvelope[]; hasMore: boolean };
    expect(body.events.length).toBeLessThanOrEqual(200);
    expect(body.hasMore).toBe(true);
    expect(body.events.at(-1)!.eventId).toBe(String(799).padStart(26, "0"));
  });
});

describe("child Thread paging (#134)", () => {
  const seedChild = (store: InstanceType<typeof Store>, parent: string, id: string, createdAt: number, status = "done") => {
    store.putThread({
      threadId: id, orderId: `${id}-order`, kind: "order", parentThreadId: parent, parentOrderId: `${parent}-order`,
      from: { id: "lead", address: "lead@solo", host: "solo" }, targets: [], status, summary: id, createdAt,
      file: `/sessions/${id}.jsonl`, turns: 1, replies: [], declines: [],
    } as never);
  };

  it("pages same-millisecond children without skipping any", async () => {
    const home = mkdtempSync(join(tmpdir(), "cafe-child-page-"));
    try {
      const store = openStore(home);
      for (let i = 0; i < 10; i++) seedChild(store, "parent", `child-${i}`, 1000);
      const seen: string[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < 10; page++) {
        const rows = store.threads.listByParent("parent", 3, cursor);
        if (!rows.length) break;
        seen.push(...rows.map((r) => r.threadId));
        cursor = rows[rows.length - 1]!.threadId;
      }
      expect(seen).toHaveLength(10);
      expect(new Set(seen).size).toBe(10);
      store.close();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("reports hasMore and a nextCursor over HTTP, and the next page is reachable", async () => {
    const d = await startDaemon("child-cursor", { mode: "root" });
    try {
      for (let i = 0; i < 5; i++) seedChild(d.daemon.store, "parent-x", `kid-${i}`, 2000);
      const page1 = await (await fetch(`http://${d.addr}/api/threads?parent=parent-x&limit=2&view=1`)).json() as { children: ThreadMeta[]; hasMore: boolean; nextCursor?: string };
      expect(page1.children).toHaveLength(2);
      expect(page1.hasMore).toBe(true);
      expect(page1.nextCursor).toBe(page1.children[1]!.threadId);
      const page2 = await (await fetch(`http://${d.addr}/api/threads?parent=parent-x&limit=2&view=1&beforeId=${page1.nextCursor}`)).json() as { children: ThreadMeta[]; hasMore: boolean };
      expect(page2.children).toHaveLength(2);
      expect(page2.children.map((c) => c.threadId)).not.toEqual(page1.children.map((c) => c.threadId));
    } finally {
      await d.stop();
    }
  });

  it("#414: refuses a cursor that is unknown, another parent's or deleted; the last child still ends the list", async () => {
    const d = await startDaemon("child-cursor-bad", { mode: "root" });
    try {
      for (let i = 0; i < 3; i++) seedChild(d.daemon.store, "parent-y", `y-${i}`, 3000 + i);
      seedChild(d.daemon.store, "parent-z", "z-0", 3000);
      const page = async (cursor: string) => {
        const res = await fetch(`http://${d.addr}/api/threads?parent=parent-y&limit=2&view=1&beforeId=${cursor}`);
        return { status: res.status, body: await res.json() as { children?: ThreadMeta[]; hasMore?: boolean; message?: string } };
      };
      for (const bad of ["not-a-thread", "z-0"]) {
        const res = await page(bad);
        expect(res.status, bad).toBe(400);
        expect(res.body.message).toMatch(/unknown children cursor/);
      }
      d.daemon.store.deleteThreads([d.daemon.store.threads.get("y-1")!], "manual");
      expect(d.daemon.store.threads.childCreatedAt("parent-y", "y-1")).toBeUndefined();
      expect((await page("y-1")).status).toBe(400);
      // The oldest child is a real end, not an error.
      expect((await page("y-0")).body).toMatchObject({ children: [], hasMore: false });
    } finally {
      await d.stop();
    }
  });

  it("#414: the CLI reports a refused children cursor instead of printing an empty page", async () => {
    const d = await startDaemon("child-cursor-cli", { mode: "root" });
    try {
      const parent = await d.daemon.createOrder({ kind: "order", body: "Parent" });
      seedChild(d.daemon.store, parent.threadId, "kid-0", Date.now());
      const run = (...args: string[]) => promisify(execFile)(process.execPath, [join(import.meta.dirname, "..", "packages", "cli", "bin", "cafe.js"), ...args], {
        env: { ...process.env, CAFE_DAEMON: `http://${d.addr}`, CAFE_TOKEN: "t0k", CAFE_DISCOVERY: "0" }, timeout: 15_000,
      }).then((r) => ({ code: 0, stderr: r.stderr, stdout: r.stdout }), (e: { code?: number; stderr?: string; stdout?: string }) => ({ code: e.code, stderr: String(e.stderr), stdout: String(e.stdout) }));
      const text = await run("thread", parent.threadId, "--children", "--children-cursor", "bogus");
      expect(text.code).toBe(1);
      expect(text.stderr).toMatch(/unknown children cursor/);
      const json = await run("--json", "thread", parent.threadId, "--children-cursor", "bogus");
      expect(json.code).toBe(1);
      expect(JSON.parse(json.stdout || json.stderr)).toMatchObject({ error: "bad_request", message: expect.stringMatching(/unknown children cursor/) });
      // A good cursor still pages: the only child is the end.
      const end = await run("--json", "thread", parent.threadId, "--children-cursor", "kid-0");
      expect(end.code).toBe(0);
    } finally {
      await d.stop();
    }
  });
});
