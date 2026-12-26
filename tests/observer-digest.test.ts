import { describe, expect, it } from "vitest";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { stringify } from "yaml";
import { digestThreadLine, type AgentRecord, type ChannelDigest, type ThreadMeta } from "@cafe/protocol";
import { ObserverDigests } from "../packages/daemon/src/services/observer-digest.ts";
import { CafeClient, keepAlive } from "@cafe/protocol/client";
import { runDaemon } from "@cafe/daemon";
import { FAST, barista, customer, identity, startDaemon, untilClosed, waitFor, useCleanup, tempDir } from "./helpers.ts";

const cleanup = useCleanup();

describe("observer digests and channel history (v4-11)", () => {
  it("sends one digest per interval and never delivers an Order to the observer", async () => {
    const d = await startDaemon("ob1", { mode: "root", timing: { ...FAST, graceMs: 60, digestIntervalMs: 120 } });
    cleanup.push(d.stop);
    const digests: ChannelDigest[] = [];
    let observerOrders = 0;
    const watch = await barista(d.addr, identity("watch", { observer: true, channels: ["team"] }), async (h) => {
      observerOrders++;
      await h.reply("should not happen");
    });
    watch.client.onDigest((x) => digests.push(x));
    cleanup.push(() => watch.client.close());
    const worker = await barista(d.addr, identity("worker", { channels: ["team"] }));
    cleanup.push(() => worker.client.close());
    const c = await customer(d.addr);
    cleanup.push(() => c.close());

    const a = await c.ask({ body: "first", to: "worker", channel: "team" });
    const b = await c.ask({ body: "second", to: "worker", channel: "team" });
    await waitFor(() => digests.reduce((n, x) => n + x.threads.length, 0) >= 2, 5000);
    expect(observerOrders).toBe(0);
    expect(digests.every((x) => x.channel === "team")).toBe(true);
    expect(digests.every((x) => x.partial !== true)).toBe(true);
    const ids = digests.flatMap((x) => x.threads.map((t) => t.threadId));
    expect(ids).toContain(a.threadId);
    expect(ids).toContain(b.threadId);
    expect(new Set(digests.map((x) => x.digestId)).size).toBe(digests.length);
  });

  // #261: `last_activity` used to advance on every event, and `order.heartbeat` is an event. A
  // working Order that keeps its lease alive therefore looked "changed" on every interval, so the
  // same Thread entered every digest — the observer got the same card every minute (log grew at
  // 0.35 MB/h on the live monitor) and real changes were buried. Lease events must not move the
  // digest cursor; real content events still must.
  it("does not re-deliver an unchanged working Thread on every digest (#261)", async () => {
    const d = await startDaemon("ob-heartbeat", { mode: "root", timing: { ...FAST, graceMs: 60, digestIntervalMs: 150 } });
    cleanup.push(d.stop);
    const digests: ChannelDigest[] = [];
    const watch = await barista(d.addr, identity("watch3", { observer: true, channels: ["team"] }));
    watch.client.onDigest((x) => digests.push(x));
    cleanup.push(() => watch.client.close());
    // A worker that acks and heartbeats forever but never replies: the Order stays `working`.
    const quiet = new CafeClient({ daemon: d.addr });
    quiet.onOrder((h) => { void h.ack(); keepAlive(h, FAST.heartbeatIntervalMs); });
    await quiet.connect(identity("quiet", { channels: ["team"] }));
    cleanup.push(() => quiet.close());
    const c = await customer(d.addr);
    cleanup.push(() => c.close());

    const a = await c.ask({ body: "slow work", to: "quiet", channel: "team", deadlineMs: 60_000 });
    // created/delivered/acked are content and may straddle a digest boundary on a loaded machine
    // (#265), so the baseline is taken once the ack is in AND a digest carried it; from then on only
    // heartbeats happen, and they must not bring the Thread back.
    const carrying = () => digests.filter((x) => x.threads.some((t) => t.threadId === a.threadId)).length;
    await waitFor(() => d.daemon.thread(a.threadId)?.events.some((e) => e.event.type === "order.acked") ?? false, 8000);
    // Give the digest that covers the ack three intervals to land, then freeze the baseline.
    await waitFor(() => carrying() >= 1, 8000);
    await new Promise((r) => setTimeout(r, 150 * 3));
    const baseline = carrying();
    expect(baseline).toBeGreaterThanOrEqual(1);
    // Cross several digest intervals while the worker keeps heartbeating and never answers.
    await new Promise((r) => setTimeout(r, 150 * 6));
    expect(carrying()).toBe(baseline);

    // A real change (a reply) must still be delivered on a later digest.
    const answered = await barista(d.addr, identity("answerer", { channels: ["team"] }));
    cleanup.push(() => answered.client.close());
    const res = await c.ask({ body: "real", to: "answerer", channel: "team" });
    await waitFor(() => digests.some((x) => x.threads.some((t) => t.threadId === res.threadId)), 8000);
  }, 30_000);

  it("identifies separate child closes without repeating a parent's old answer (#388)", async () => {
    const d = await startDaemon("ob-children", { mode: "root", timing: { ...FAST, digestIntervalMs: 60_000 } });
    cleanup.push(d.stop);
    const digests: ChannelDigest[] = [];
    const observer = await barista(d.addr, identity("watch", { observer: true }));
    observer.client.onDigest((digest) => digests.push(digest));
    cleanup.push(() => observer.client.close());
    const releases = new Map<string, () => void>();
    const children: Array<{ threadId: string; orderId: string }> = [];
    for (const name of ["worker-a", "worker-b"]) {
      const worker = await barista(d.addr, identity(name), async (h) => {
        await h.ack();
        const beat = keepAlive(h, FAST.heartbeatIntervalMs);
        await new Promise<void>((resolve) => releases.set(name, resolve));
        beat();
        await h.reply(`result from ${name}`).catch(() => {});
      });
      cleanup.push(() => { releases.get(name)?.(); worker.client.close(); });
    }
    let lead: Awaited<ReturnType<typeof barista>>;
    lead = await barista(d.addr, identity("lead"), async (h) => {
      await h.ack();
      if (h.order.body === "start child work") {
        for (const name of ["worker-a", "worker-b"]) children.push(await lead.client.ask({
          body: `assigned to ${name}`, to: name, parentThreadId: h.order.threadId, parentOrderId: h.order.orderId,
        }));
        await h.reply("old parent answer");
      } else await h.reply("fresh parent answer");
    });
    cleanup.push(() => lead.client.close());
    const c = await customer(d.addr);
    cleanup.push(() => c.close());
    const parent = await c.ask({ body: "start child work", to: "lead" });
    const initial = (await untilClosed(c, parent.threadId, parent.orderId)).findLast((e) => e.event.type === "order.replied")!;
    const cardOnNextTick = async () => {
      const before = digests.length;
      d.daemon.digests.emit();
      await waitFor(() => digests.length > before);
      return digests.at(-1)!.threads.find((t) => t.threadId === parent.threadId)!;
    };
    expect((await cardOnNextTick()).lastReplyEventId).toBe(initial.eventId);
    await waitFor(() => releases.size === 2);
    for (const [i, name] of ["worker-a", "worker-b"].entries()) {
      const child = children[i]!;
      const then = Date.now();
      await waitFor(() => Date.now() > then);
      releases.get(name)!();
      await waitFor(() => d.daemon.store.threads.get(parent.threadId)?.closedChildren?.includes(child.orderId) === true);
      const card = await cardOnNextTick();
      expect(card).toMatchObject({ lastReplyEventId: initial.eventId, lastReplyIsContext: true, lastChildClosed: { childThreadId: child.threadId, childOrderId: child.orderId, status: "done" } });
      const line = digestThreadLine(card, "read parent");
      expect(line).toContain(`child ${child.threadId}`);
      expect(line).not.toContain("old parent answer");
      expect(line).not.toContain(initial.eventId);
    }

    const resumed = await c.ask({ body: "summarize the children", threadId: parent.threadId });
    await untilClosed(c, resumed.threadId, resumed.orderId);
    const fresh = await cardOnNextTick();
    expect(fresh).toMatchObject({ orderId: resumed.orderId, lastReplyText: "fresh parent answer" });
    expect(fresh).not.toHaveProperty("lastChildClosed");
    expect(digestThreadLine(fresh, "read parent")).toContain("fresh parent answer");
  });

  it.each([true, false])("consumes close evidence only through the parent card watermark (exact child proof: %s)", (proved) => {
    const published: ChannelDigest[] = [];
    const member = { agentId: "watch", status: "idle", observer: true, channels: ["team"], host: "root" } as AgentRecord;
    const meta = { threadId: "parent", orderId: "parent-order", channel: "team", contentActivityAt: 10, closedAt: 10,
      from: { id: "human", address: "cli@root", host: "root" }, targets: [], status: "done", summary: "parent", replies: [], declines: [] } as unknown as ThreadMeta;
    const child = { childThreadId: "child", childOrderId: "child-order", status: "done", eventId: "child-close", at: 30 } as const;
    const kv = new Map<string, unknown>();
    const publisher = new ObserverDigests({
      changedIn: (_channel, after) => meta.contentActivityAt! > after.at ? [meta] : [],
      kv: { get: <T,>(key: string) => kv.get(key) as T | undefined, set: (key, value) => { kv.set(key, value); } },
      registry: () => ({ all: () => [member], get: () => member }),
      role: () => ({ isRoot: true, rootOnline: false, host: "root" }),
      connected: () => true,
      latestReply: () => ({ eventId: "old-reply", reply: { agentId: "worker", text: "old answer", at: 10 } }),
      latestChildClose: () => ({ at: child.at, ...(proved ? { evidence: child } : {}) }),
      takeDialogCancellations: () => [],
      notify: (_agent, digest) => published.push(digest),
      log: () => {},
    });
    publisher.emit();
    expect(published[0]!.threads[0]!.lastChildClosed).toBeUndefined();
    meta.contentActivityAt = 30;
    publisher.emit();
    const card = published[1]!.threads[0]!;
    expect(card.lastChildClosed).toEqual(proved ? child : undefined);
    expect(card.lastReplyEventId).toBe("old-reply");
    expect(card.lastReplyIsContext).toBe(true);
    expect(digestThreadLine(card, "read parent")).not.toContain("old answer");
    publisher.emit();
    expect(published).toHaveLength(2);
  });

  it("covers non-failure overflow on the next interval instead of dropping it (#132)", async () => {
    const d = await startDaemon("ob-cursor", { mode: "root", timing: { ...FAST, graceMs: 60, digestIntervalMs: 60_000 } });
    cleanup.push(d.stop);
    const digests: ChannelDigest[] = [];
    const watch = await barista(d.addr, identity("watch2", { observer: true, channels: ["team"] }));
    watch.client.onDigest((x) => digests.push(x));
    cleanup.push(() => watch.client.close());
    const c = await customer(d.addr);
    cleanup.push(() => c.close());
    // 25 answered Threads (no failures): the first digest shows 20, the cursor advances only past
    // those, and the remaining 5 appear in a later digest rather than being lost.
    const base = Date.now();
    const ids = Array.from({ length: 25 }, (_, i) => `OC${i}`);
    ids.forEach((id, i) => d.daemon.store.putThread({
      threadId: id, orderId: `OO-${id}`, kind: "order",
      from: { id: "cli", address: "cli@root", host: d.daemon.host },
      targets: [], status: "done", summary: `q${i}`, summaryTurn: 1, createdAt: base + i, lastActivityAt: base + i,
      file: `/nonexistent/${id}.jsonl`, turns: 1, replies: [], declines: [], channel: "team",
    } as any));
    d.daemon.digests.emit();
    await waitFor(() => digests.length >= 1, 5000);
    expect(digests[0]!.threads).toHaveLength(20);
    // #132: the omitted ids come with the digest, so the observer can open them directly.
    expect(digests[0]!.omittedThreadIds).toHaveLength(5);
    const visibleIds = new Set(digests[0]!.threads.map((entry) => entry.threadId));
    expect(digests[0]!.omittedThreadIds!.every((id) => !visibleIds.has(id))).toBe(true);
    d.daemon.digests.emit();
    await waitFor(() => digests.length >= 2, 5000);
    const seen = new Set(digests.flatMap((digest) => digest.threads.map((entry) => entry.threadId)));
    expect(ids.every((id) => seen.has(id))).toBe(true);
  });

  // #132 (remaining): the cursor was a bare timestamp with a strict `>`, so Threads tied with the last
  // visible one at the same millisecond were never sent; and a backlog over the 200-row page dropped
  // everything older than that page. Every Thread must reach the observer exactly once.
  for (const [label, count, sameMs] of [["ties at the same millisecond", 30, true], ["a backlog of more than 200 Threads", 230, false]] as const) {
    it(`delivers every Thread once across ${label} (#132)`, async () => {
      const d = await startDaemon(`ob-tie-${count}`, { mode: "root", timing: { ...FAST, graceMs: 60, digestIntervalMs: 60_000 } });
      cleanup.push(d.stop);
      const digests: ChannelDigest[] = [];
      const watch = await barista(d.addr, identity(`watch-tie-${count}`, { observer: true, channels: ["team"] }));
      watch.client.onDigest((x) => digests.push(x));
      cleanup.push(() => watch.client.close());
      const base = Date.now();
      const ids = Array.from({ length: count }, (_, i) => `TIE${String(i).padStart(3, "0")}`);
      ids.forEach((id, i) => d.daemon.store.putThread({
        threadId: id, orderId: `TO-${id}`, kind: "order",
        from: { id: "cli", address: "cli@root", host: d.daemon.host },
        targets: [], status: "done", summary: `q${i}`, summaryTurn: 1,
        createdAt: base, lastActivityAt: sameMs ? base : base + i, contentActivityAt: sameMs ? base : base + i,
        file: `/nonexistent/${id}.jsonl`, turns: 1, replies: [], declines: [], channel: "team",
      } as any));
      const rounds = Math.ceil(count / 20) + 2;
      for (let i = 0; i < rounds; i++) {
        const before = digests.length;
        d.daemon.digests.emit();
        await new Promise((r) => setTimeout(r, 30));
        if (digests.length === before) break;
      }
      await waitFor(() => digests.length >= Math.ceil(count / 20), 5000);
      const delivered = digests.flatMap((digest) => digest.threads.map((entry) => entry.threadId));
      expect(new Set(delivered).size).toBe(count);
      expect(delivered).toHaveLength(count);
    });
  }

  it("includes failed Orders beyond the visible digest cap", async () => {
    const d = await startDaemon("ob-overflow", { mode: "root", timing: { ...FAST, graceMs: 60, digestIntervalMs: 60_000 } });
    cleanup.push(d.stop);
    const digests: ChannelDigest[] = [];
    const watch = await barista(d.addr, identity("watch", { observer: true, channels: ["team"] }));
    watch.client.onDigest((x) => digests.push(x));
    cleanup.push(() => watch.client.close());
    const c = await customer(d.addr);
    cleanup.push(() => c.close());

    const failures = await Promise.all(Array.from({ length: 25 }, (_, i) => c.ask({ body: `failure ${i}`, to: "offline-worker", channel: "team" })));
    d.daemon.digests.emit();
    await waitFor(() => digests.some((digest) => digest.omitted === 5), 5000);
    const digest = digests.find((entry) => entry.omitted === 5)!;
    const visible = digest.threads.map((entry) => entry.orderId);
    const overflow = digest.omittedFailures ?? [];

    expect(digest.threads).toHaveLength(20);
    expect(overflow.map((entry) => entry.orderId)).toHaveLength(5);
    expect(new Set([...visible, ...overflow.map((entry) => entry.orderId)])).toEqual(new Set(failures.map((failure) => failure.orderId)));
  });

  it("serves the channel index and an after-cursor page", async () => {
    const d = await startDaemon("ob2", { mode: "root", timing: { ...FAST, graceMs: 60 } });
    cleanup.push(d.stop);
    const worker = await barista(d.addr, identity("worker", { channels: ["team"] }));
    cleanup.push(() => worker.client.close());
    const c = await customer(d.addr);
    cleanup.push(() => c.close());
    const a = await c.ask({ body: "one", to: "worker", channel: "team" });
    await waitFor(() => d.daemon.store.threads.get(a.threadId) !== undefined, 5000);

    const channels = (await (await fetch(`http://${d.addr}/api/channels`)).json()) as { name: string; threads: number }[];
    expect(channels.find((x) => x.name === "team")?.threads).toBeGreaterThanOrEqual(1);

    const page = (await (await fetch(`http://${d.addr}/api/channels/team/threads?after=0&limit=10`)).json()) as { threads: { threadId: string }[]; exists: boolean };
    expect(page.exists).toBe(true);
    expect(page.threads.map((t) => t.threadId)).toContain(a.threadId);

    const missing = (await (await fetch(`http://${d.addr}/api/channels/nope/threads`)).json()) as { exists: boolean; threads: unknown[] };
    expect(missing).toMatchObject({ exists: false, threads: [] });
  });

  it("does not replay a channel's activity after a restart", async () => {
    const home = tempDir(cleanup, "cafe-digest-restart-");
    writeFileSync(join(home, "config.yml"), stringify({ host: "solo", token: "t", port: 0, mode: "root", advertise: "127.0.0.1", security: { mode: "plaintext" } }));
    const timing = { ...FAST, graceMs: 60, digestIntervalMs: 100 };
    const opts = { home, timing, log: () => {}, noSupervisor: true, webDist: join(home, "none") };
    let d = await runDaemon(opts);
    const addr = `127.0.0.1:${d.server.port}`;

    const first: ChannelDigest[] = [];
    const watch = new CafeClient({ daemon: addr });
    watch.onDigest((x) => first.push(x));
    await watch.connect(identity("watch", { observer: true, channels: ["team"] }));
    const c = await customer(addr);
    await c.ask({ body: "before restart", channel: "team" });
    await waitFor(() => first.length > 0, 5000);
    watch.close();
    c.close();

    const port = d.server.port;
    await d.stop();
    d = await runDaemon({ ...opts, port });
    cleanup.push(() => d.stop());
    const after: ChannelDigest[] = [];
    const watch2 = new CafeClient({ daemon: `127.0.0.1:${d.server.port}` });
    watch2.onDigest((x) => after.push(x));
    await watch2.connect(identity("watch", { observer: true, channels: ["team"] }));
    cleanup.push(() => watch2.close());
    await new Promise((r) => setTimeout(r, 350));
    expect(after).toEqual([]);
  });

  it("marks a child digest partial", async () => {
    const d = await startDaemon("ob3", { mode: "daemon", config: { root: "127.0.0.1:1" }, timing: { ...FAST, graceMs: 60, digestIntervalMs: 120 } });
    cleanup.push(d.stop);
    const digests: ChannelDigest[] = [];
    const watch = await barista(d.addr, identity("watch", { observer: true, channels: ["team"] }));
    watch.client.onDigest((x) => digests.push(x));
    cleanup.push(() => watch.client.close());
    const worker = await barista(d.addr, identity("worker", { channels: ["team"] }));
    cleanup.push(() => worker.client.close());
    const c = await customer(d.addr);
    cleanup.push(() => c.close());
    await c.ask({ body: "local", to: "worker", channel: "team" });
    await waitFor(() => digests.length > 0, 5000);
    expect(digests[0]!.partial).toBe(true);
  });

  it("publishes once from the Root while online and excludes pre-takeover activity from the child digest (#109)", async () => {
    const root = await startDaemon("obR", { mode: "root", timing: { ...FAST, graceMs: 60, digestIntervalMs: 120 } });
    const child = await startDaemon("obC", { config: { root: root.addr }, timing: { ...FAST, graceMs: 60, digestIntervalMs: 120 } });
    cleanup.push(child.stop);
    cleanup.push(root.stop);
    await waitFor(() => child.daemon.rootOnline, 5000);

    const digests: ChannelDigest[] = [];
    const watch = await barista(child.addr, identity("watch", { observer: true, channels: ["team"] }));
    watch.client.onDigest((x) => digests.push(x));
    cleanup.push(() => watch.client.close());
    const worker = await barista(child.addr, identity("worker", { channels: ["team"] }));
    cleanup.push(() => worker.client.close());
    const throughRoot = await customer(root.addr);
    cleanup.push(() => throughRoot.close());

    // The Root publishes the complete view for an observer on a child; the child stays quiet.
    const rootOrder = await throughRoot.ask({ body: "root view", to: "worker", channel: "team" });
    await waitFor(() => digests.some((x) => x.partial !== true && x.threads.some((t) => t.threadId === rootOrder.threadId)), 5000);
    const beforeTakeoverCustomer = await customer(child.addr);
    cleanup.push(() => beforeTakeoverCustomer.close());
    const beforeTakeoverOrder = await beforeTakeoverCustomer.ask({ body: "child activity before takeover", to: "worker", channel: "team" });
    await waitFor(() => digests.some((x) => x.partial !== true && x.threads.some((t) => t.threadId === beforeTakeoverOrder.threadId)), 5000);

    const full = digests.filter((x) => x.partial !== true);
    expect(full.every((x) => String(x.digestId).startsWith("obR:"))).toBe(true);
    expect(full.some((x) => x.threads.some((t) => t.threadId === rootOrder.threadId))).toBe(true);
    expect(full.some((x) => x.threads.some((t) => t.threadId === beforeTakeoverOrder.threadId))).toBe(true);
    expect(digests.some((x) => x.partial === true)).toBe(false);
    // Later content (the worker's own replies) may legitimately produce another Root digest; what
    // must not happen is a second publisher or a re-publication of the same digest (#265: the old
    // "no new digest in 300 ms" count raced the worker's reply on a loaded machine).
    await new Promise((resolve) => setTimeout(resolve, 300));
    const after = digests.filter((x) => x.partial !== true);
    expect(after.every((x) => String(x.digestId).startsWith("obR:"))).toBe(true);
    expect(new Set(after.map((x) => x.digestId)).size).toBe(after.length);
    expect(digests.some((x) => x.partial === true)).toBe(false);

    await root.stop();
    await waitFor(() => !child.daemon.rootOnline, 8000);
    const afterTakeoverCustomer = await customer(child.addr);
    cleanup.push(() => afterTakeoverCustomer.close());
    const afterTakeoverOrder = await afterTakeoverCustomer.ask({ body: "child view after takeover", to: "worker", channel: "team" });
    await waitFor(() => digests.some((x) => x.partial === true && String(x.digestId).startsWith("obC:") && x.threads.some((t) => t.threadId === afterTakeoverOrder.threadId)), 8000);
    const takeover = digests.find((x) => x.partial === true && x.threads.some((t) => t.threadId === afterTakeoverOrder.threadId))!;
    const takeoverThreadIds = takeover.threads.map((t) => t.threadId);
    expect(takeoverThreadIds).toContain(afterTakeoverOrder.threadId);
    expect(takeoverThreadIds).not.toContain(beforeTakeoverOrder.threadId);
    expect(takeoverThreadIds).not.toContain(rootOrder.threadId);
  }, 30_000);
});
describe("channel pull returns the full latest answer (#123)", () => {
  it("lists the whole reply body with --full, not the 160-char preview", async () => {
    const d = await startDaemon("ob-full", { mode: "root" });
    cleanup.push(d.stop);
    const long = `${"x".repeat(250)} END-OF-ANSWER`;
    const b = await barista(d.addr, identity("writer", { channels: ["ops"] }), async (h) => { await h.ack(); await h.reply(long); });
    cleanup.push(() => b.client.close());
    const c = await customer(d.addr);
    cleanup.push(() => c.close());
    await c.ask({ body: "write it", to: "writer", channel: "ops" });
    await waitFor(() => d.daemon.store.threads.list(5, { channel: "ops" }).some((t) => t.replies.length > 0), 6000);

    const rows = d.daemon.channelThreads("ops", { limit: 5 }).threads;
    const [preview] = await d.daemon.projectTaskMetas(rows, "list");
    expect(preview?.replies[0]?.text).not.toContain("END-OF-ANSWER");
    const [full] = await d.daemon.projectTaskMetas(rows, "full");
    expect(full?.repliesFull).toBe(true);
    expect(full?.replies[0]?.text).toBe(long);
  });

  // #123: `cafe channel threads --full` goes over HTTP, where the task projection re-ran the list
  // summary on the full page (160 chars, with repliesFull:true still set), and the meta itself only
  // keeps 600 chars. The full body comes from the journal.
  it("returns the whole latest answer over HTTP, longer than the meta's 600-char copy", async () => {
    const d = await startDaemon("ob-full-http", { mode: "root" });
    cleanup.push(d.stop);
    const long = `${"y".repeat(900)} END-OF-LONG-ANSWER`;
    const b = await barista(d.addr, identity("writer2", { channels: ["ops2"] }), async (h) => { await h.ack(); await h.reply(long); });
    cleanup.push(() => b.client.close());
    const c = await customer(d.addr);
    cleanup.push(() => c.close());
    await c.ask({ body: "write a long one", to: "writer2", channel: "ops2" });
    await waitFor(() => d.daemon.store.threads.list(5, { channel: "ops2" }).some((t) => t.replies.length > 0), 6000);

    const page = await (await fetch(`http://${d.addr}/api/channels/ops2/threads?full=1&limit=5`)).json() as { threads: Array<{ repliesFull?: boolean; repliesTruncated?: boolean; replies: Array<{ text: string }> }> };
    expect(page.threads[0]?.repliesFull).toBe(true);
    expect(page.threads[0]?.repliesTruncated).toBeUndefined();
    expect(page.threads[0]?.replies).toHaveLength(1);
    expect(page.threads[0]?.replies[0]?.text).toBe(long);
    const preview = await (await fetch(`http://${d.addr}/api/channels/ops2/threads?limit=5`)).json() as { threads: Array<{ repliesFull?: boolean; replies: Array<{ text: string }> }> };
    expect(preview.threads[0]?.repliesFull).toBeUndefined();
    expect(preview.threads[0]?.replies[0]?.text.length).toBeLessThanOrEqual(160);
  });
});
