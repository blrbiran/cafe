import { execFile } from "node:child_process";
import { join } from "node:path";
import { expect, it } from "vitest";
import type { ThreadMeta } from "@cafe/protocol";
import { barista, customer, identity, startDaemon, untilClosed, useCleanup, waitFor } from "./helpers.ts";

const cleanup = useCleanup();
const BIN = join(import.meta.dirname, "..", "packages", "cli", "bin", "cafe.js");

async function network(name: string) {
  const d = await startDaemon(name, { mode: "root" });
  cleanup.push(d.stop);
  const get = async <T,>(path: string) => (await fetch(`http://${d.addr}${path}`)).json() as Promise<T>;
  const cafe = (...args: string[]) => new Promise<{ code: number; stdout: string; json: any }>((resolve) => {
    execFile(process.execPath, [BIN, ...args], { env: { ...process.env, CAFE_HOME: d.home, CAFE_DAEMON: d.addr, CAFE_DISCOVERY: "0", CAFE_TOKEN: "t0k" }, timeout: 20_000 }, (error, stdout) => {
      let json: unknown;
      try { json = JSON.parse(stdout); } catch { json = undefined; }
      resolve({ code: error ? Number((error as { code?: unknown }).code) || 1 : 0, stdout, json });
    });
  });
  return { d, get, cafe };
}

it("#554 lists the queued Threads, however many newer ones already run", async () => {
  const { d, get, cafe } = await network("queued-list");
  const forever = new Promise<void>(() => {});
  const waits = await barista(d.addr, identity("waits"), async (h) => { await h.ack(); await forever; });
  const works = await barista(d.addr, identity("works", { concurrency: 9 }), async (h) => { await h.ack(); await h.begin(); await forever; });
  const c = await customer(d.addr);
  cleanup.push(() => c.close(), () => waits.client.close(), () => works.client.close());
  const queued: string[] = [];
  for (let i = 0; i < 2; i++) queued.push((await c.ask({ body: `later ${i}`, to: "waits" })).threadId);
  const running: string[] = [];
  for (let i = 0; i < 3; i++) running.push((await c.ask({ body: `now ${i}`, to: "works" })).threadId);
  const ids = async (query: string) => (await get<ThreadMeta[]>(`/api/threads?${query}`)).map((m) => m.threadId);
  await waitFor(async () => (await ids("status=queued")).sort().join() === [...queued].sort().join());
  // Both older than every running one: a page of the newest working Threads holds neither.
  expect(await ids("status=queued&limit=1")).toEqual([queued[1]]);
  expect(await ids("status=queued&limit=2")).toEqual([...queued].reverse());
  expect(await ids("status=queued&channel=elsewhere")).toEqual([]);
  // The raw state is preserved, but the selector names the visible state.
  expect((await get<ThreadMeta[]>("/api/threads?status=queued")).map((m) => m.status)).toEqual(["working", "working"]);
  await waitFor(async () => (await ids("status=working")).sort().join() === [...running].sort().join());

  expect((await cafe("threads", "--status", "queued", "--json")).json.map((m: ThreadMeta) => m.threadId)).toEqual([...queued].reverse());
  expect((await cafe("threads", "--help")).stdout).toContain('"queued"');
});

it("selects the exact displayed status after linked work projection, with stable feed and child pages", async () => {
  const { d, get, cafe } = await network("visible-status");
  const row = (threadId: string, more: Partial<ThreadMeta> = {}): ThreadMeta => ({
    threadId, orderId: `order-${threadId}`, file: join(d.home, "fixture"), createdAt: 100,
    from: { host: "visible-status", id: "cli:one", address: "one@visible-status" }, kind: "order", status: "done",
    summary: threadId, channel: "example", summaryTurn: 1, turns: 1, targets: [], replies: [], declines: [], ...more,
  });
  for (const meta of [
    row("z-completed", { parentThreadId: "outer", parentOrderId: "order-outer" }),
    row("y-needs-report", { resultPending: true }),
    row("x-working-child", { parentThreadId: "b-parent", parentOrderId: "order-b-parent", status: "working" }),
    row("b-parent", { parentThreadId: "outer", parentOrderId: "order-outer" }),
    row("outer", { channel: "holding" }),
  ]) d.daemon.store.putThread(meta);
  const list = (query: string) => get<ThreadMeta[]>(`/api/threads?channel=example&${query}`);
  expect((await list("status=working&limit=1")).map((r) => r.threadId)).toEqual(["x-working-child"]);
  expect((await list("status=working&limit=1&before=100&beforeId=x-working-child")).map((r) => r.threadId)).toEqual(["b-parent"]);
  expect((await list("status=done")).map((r) => r.threadId)).toEqual(["z-completed"]);
  expect((await list("status=awaiting_report")).map((r) => r.threadId)).toEqual(["y-needs-report"]);
  const cli = await cafe("threads", "--channel", "example", "--status", "working", "--json");
  expect(cli.code).toBe(0);
  expect(cli.json).toMatchObject([
    { threadId: "x-working-child", status: "working", shownStatus: "working" },
    { threadId: "b-parent", status: "done", shownStatus: "working" },
  ]);
  const child = (query: string) => get<ThreadMeta[] | { children: ThreadMeta[]; hasMore: boolean; nextCursor?: string }>(`/api/threads?parent=outer&status=working&${query}`);
  expect(await child("view=1&limit=1")).toMatchObject({ children: [], hasMore: true, nextCursor: "z-completed" });
  expect(await child("view=1&limit=1&beforeId=z-completed")).toMatchObject({ children: [{ threadId: "b-parent", taskStatus: "working" }], hasMore: false });
  const legacy = await child("limit=1&beforeId=z-completed");
  expect(legacy).toMatchObject([{ threadId: "b-parent", status: "done" }]);
  expect((legacy as ThreadMeta[])[0]).not.toHaveProperty("taskStatus");
});

it("#567 finds a Thread by its own ID or an Order's, before the ones that mention it", async () => {
  const { d, get, cafe } = await network("find-id");
  const b = await barista(d.addr, identity("dev"));
  const c = await customer(d.addr);
  cleanup.push(() => c.close(), () => b.client.close());
  const ask = async (body: string) => {
    const r = await c.ask({ body, to: "dev" });
    await untilClosed(c, r.threadId, r.orderId);
    return r;
  };
  const target = await ask("the parser");
  const mention = await ask(`look at ${target.threadId}`);
  const search = async (q: string, more = "") => (await get<{ meta: ThreadMeta; hits: unknown[] }[]>(`/api/search?q=${encodeURIComponent(q)}${more}`)).map((r) => r.meta.threadId);
  expect(await search(target.threadId)).toEqual([target.threadId, mention.threadId]);
  expect(await search(target.threadId.toLowerCase())).toEqual([target.threadId, mention.threadId]);
  expect(await search(target.threadId, "&limit=1")).toEqual([target.threadId]);
  expect(await search(target.orderId)).toEqual([target.threadId]);
  expect(await search(target.threadId, "&channel=elsewhere")).toEqual([]);
  expect(await search("01ARZ3NDEKTSV4RRFFQ69G5FAV")).toEqual([]);
  expect(await search("the parser")).toEqual([target.threadId]);
  expect((await cafe("search", target.orderId, "--json")).json[0].meta.threadId).toBe(target.threadId);
});

it("#563 every refused value names the next step", async () => {
  const { d, cafe } = await network("next-step");
  const b = await barista(d.addr, identity("dev"));
  const c = await customer(d.addr);
  cleanup.push(() => c.close(), () => b.client.close());
  const done = await c.ask({ body: "done", to: "dev" });
  await untilClosed(c, done.threadId, done.orderId);
  const refused = await Promise.all([
    ["tail", "--type", "bogus"], ["tail", "--host", "bogus"], ["threads", "--status", "bogus"], ["host", "address", "next-step", "http://x"],
    ["team", "revoke-path", "bogus"], ["ask", "--thread", done.threadId, "--replace", "again", "--async"], ["ask", "--collect", "bogus", "hi", "--async"],
    ["barista", "start", "--agent", "bogus"],
  ].map(async (args) => ({ args, ...(await cafe(...args, "--json")) })));
  for (const r of refused) expect(r, r.args.join(" ")).toMatchObject({ code: 1, json: { error: expect.any(String), next: expect.stringMatching(/cafe /) } });
});

it("#557 cafe agents says which team a member belongs to", async () => {
  const { d, cafe } = await network("agents-team");
  const team = await barista(d.addr, identity("dev", { team: "lab", member: "dev", teamChannel: "lab", channels: ["lab"], description: "builds" } as never));
  const alone = await barista(d.addr, identity("solo", { description: "answers" }));
  cleanup.push(() => team.client.close(), () => alone.client.close());
  const { stdout } = await cafe("agents");
  expect(stdout).toMatch(/dev\S*\s+\(lab\) builds/);
  expect(stdout).toMatch(/solo\S*\s+answers/);
});
