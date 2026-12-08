import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keepAlive } from "@cafe/protocol/client";
import type { ThreadMeta } from "@cafe/protocol";
import { FAST, barista, customer, identity, startDaemon, waitFor } from "./helpers.ts";

// v4-20 (#154 step 2): a Host holds a copy of another Host's open Order. When the owner is gone for
// good, the copy used to read "in progress" forever and nothing could end it here.
const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

const STALE = 400;

async function rootWithChildCopy(rootHome?: string) {
  const root = await startDaemon("mroot", { mode: "root", timing: { ...FAST, mirrorStaleMs: STALE }, ...(rootHome ? { home: rootHome } : {}) });
  cleanup.push(root.stop);
  const childHome = mkdtempSync(join(tmpdir(), "cafe-mchild-"));
  cleanup.push(() => rmSync(childHome, { recursive: true, force: true }));
  const child = await startDaemon("mchild", { home: childHome, config: { root: root.addr } });
  cleanup.push(child.stop);
  await waitFor(() => child.daemon.rootOnline);
  const beats: Array<() => void> = [];
  cleanup.push(() => beats.forEach((s) => s()));
  const b = await barista(child.addr, identity("slow"), async (h) => {
    await h.ack();
    beats.push(keepAlive(h, 100));
  });
  cleanup.push(() => b.client.close());
  await waitFor(() => root.daemon.registry.get(b.rec.agentId) !== undefined);
  const c = await customer(child.addr);
  cleanup.push(() => c.close());
  const ask = async (body: string) => {
    const res = await c.ask({ body, to: "slow" });
    await waitFor(() => root.daemon.store.threads.get(res.threadId)?.status === "working");
    return res;
  };
  /** The owner goes away: the child stops (its Barista with it). */
  const ownerGone = async () => {
    beats.forEach((s) => s());
    b.client.close();
    c.close();
    await child.stop();
    await waitFor(() => !root.daemon.daemons().find((d) => d.host === "mchild")?.online);
  };
  return { root, child, childHome, ask, ownerGone };
}

async function http(addr: string, path: string, init: RequestInit = {}) {
  const res = await fetch(`http://${addr}${path}`, { ...init, headers: { "content-type": "application/json", authorization: "Bearer t0k", ...(init.headers ?? {}) } });
  return { status: res.status, body: await res.json() as Record<string, unknown> & ThreadMeta[] };
}

const metaOf = async (addr: string, threadId: string) => ((await http(addr, `/api/threads/${threadId}`)).body as unknown as { meta: ThreadMeta }).meta;

describe("copies of another Host's open Order (v4-20)", () => {
  it("waits on the owner only after the threshold, and leaves the in-progress list", async () => {
    const { root, ask, ownerGone } = await rootWithChildCopy();
    const res = await ask("long job");
    expect((await metaOf(root.addr, res.threadId)).mirror).toBeUndefined();
    await ownerGone();
    // Seen at the disconnect: not waiting yet.
    expect((await metaOf(root.addr, res.threadId)).mirror).toBeUndefined();
    await waitFor(async () => (await metaOf(root.addr, res.threadId)).mirror?.state === "waiting");
    const m = (await metaOf(root.addr, res.threadId)).mirror!;
    expect(m.owner).toBe("mchild");
    const working = (await http(root.addr, "/api/threads?status=working")).body;
    expect(working.some((t) => t.threadId === res.threadId)).toBe(false);
    const doctor = root.daemon.doctor().checks.find((c) => c.name === "mirrors");
    expect(doctor?.level).toBe("warn");
    expect(doctor?.next).toContain("--owned-by mchild --abandon-copies");
  });

  it("sets a waiting copy aside locally, refuses everything else, and deletes it on request", async () => {
    const { root, ask, ownerGone } = await rootWithChildCopy();
    const res = await ask("long job");
    // Owner online → refused.
    let r = await http(root.addr, `/api/threads/${res.threadId}/abandon-copy`, { method: "POST", body: "{}" });
    expect(r.body.error).toBe("host_online");
    await ownerGone();
    r = await http(root.addr, `/api/threads/${res.threadId}/abandon-copy`, { method: "POST", body: "{}" });
    expect(r.body.error).toBe("not_waiting");
    await waitFor(async () => (await metaOf(root.addr, res.threadId)).mirror?.state === "waiting");
    r = await http(root.addr, `/api/threads/${res.threadId}/abandon-copy`, { method: "POST", body: "{}" });
    expect(r.status).toBe(200);
    expect(r.body.owner).toBe("mchild");
    const meta = await metaOf(root.addr, res.threadId);
    expect(meta.mirror?.state).toBe("set_aside");
    // Never a fabricated terminal event: the copy is still the owner's open Order.
    expect(meta.status).toBe("working");
    const events = (await http(root.addr, `/api/threads/${res.threadId}?limit=200`)).body as unknown as { events: Array<{ event: { type: string } }> };
    expect(events.events.some((e) => e.event.type === "order.closed" || e.event.type === "order.cancelled")).toBe(false);
    // A follow-up stays refused (one open Order per Thread).
    const c2 = await customer(root.addr);
    cleanup.push(() => c2.close());
    await expect(c2.ask({ body: "and now?", threadId: res.threadId })).rejects.toMatchObject({ code: "thread_busy" });
    // Delete it; the mark goes with it.
    r = await http(root.addr, `/api/threads/${res.threadId}`, { method: "DELETE" });
    expect(r.status).toBe(200);
    expect(root.daemon.store.threads.get(res.threadId)).toBeUndefined();
    expect(root.daemon.store.getKv<Record<string, unknown>>("abandonedMirrors")?.[res.threadId]).toBeUndefined();
  });

  it("bulk form is a dry run unless yes", async () => {
    const { root, ask, ownerGone } = await rootWithChildCopy();
    const a = await ask("one");
    const b = await ask("two");
    await ownerGone();
    await waitFor(async () => (await metaOf(root.addr, b.threadId)).mirror?.state === "waiting");
    let r = await http(root.addr, "/api/mirrors/abandon", { method: "POST", body: JSON.stringify({ host: "mchild" }) });
    expect(r.body.applied).toBe(false);
    expect([...(r.body.threads as unknown as string[])].sort()).toEqual([a.threadId, b.threadId].sort());
    expect((await metaOf(root.addr, a.threadId)).mirror?.state).toBe("waiting");
    r = await http(root.addr, "/api/mirrors/abandon", { method: "POST", body: JSON.stringify({ host: "mchild", yes: true }) });
    expect(r.body.applied).toBe(true);
    expect((await metaOf(root.addr, a.threadId)).mirror?.state).toBe("set_aside");
  });

  it("does not count a set-aside copy as skipped work after a restart, and a fresh start waits again", async () => {
    const rootHome = mkdtempSync(join(tmpdir(), "cafe-mroot-"));
    cleanup.push(() => rmSync(rootHome, { recursive: true, force: true }));
    const { root, ask, ownerGone } = await rootWithChildCopy(rootHome);
    const kept = await ask("kept");
    const aside = await ask("aside");
    await ownerGone();
    await waitFor(async () => (await metaOf(root.addr, aside.threadId)).mirror?.state === "waiting");
    root.daemon.abandonCopy(aside.threadId);
    await root.stop();
    const again = await startDaemon("mroot", { mode: "root", home: rootHome, timing: { ...FAST, mirrorStaleMs: STALE } });
    cleanup.push(again.stop);
    expect(again.daemon.recoverySkippedMirrors).toBe(1);
    expect((await metaOf(again.addr, aside.threadId)).mirror?.state).toBe("set_aside");
    // hostSeen survived the restart: the kept copy still waits (no new grace for a Host seen before).
    expect((await metaOf(again.addr, kept.threadId)).mirror?.state).toBe("waiting");
  });

  it("comes back to the owner's real state when the owner is online again", async () => {
    const { root, child, childHome, ask, ownerGone } = await rootWithChildCopy();
    const res = await ask("long job");
    await ownerGone();
    await waitFor(async () => (await metaOf(root.addr, res.threadId)).mirror?.state === "waiting");
    root.daemon.abandonCopy(res.threadId);
    const back = await startDaemon("mchild", { home: childHome, config: { root: root.addr } });
    cleanup.push(back.stop);
    await waitFor(() => root.daemon.daemons().find((d) => d.host === "mchild")?.online === true);
    expect((await metaOf(root.addr, res.threadId)).mirror).toBeUndefined();
    void child;
  });

  it("a child without its Root cannot tell, and learns a Customer-only Host from the Root's list", async () => {
    const root = await startDaemon("croot", { mode: "root" });
    cleanup.push(root.stop);
    const child = await startDaemon("cchild", { config: { root: root.addr } });
    cleanup.push(child.stop);
    await waitFor(() => child.daemon.rootOnline);
    const learn = (child.daemon as unknown as { learnPeers: (l: Array<{ host: string; url: string; online?: boolean }>) => void }).learnPeers.bind(child.daemon);
    learn([{ host: "laptop", url: "", online: true }]);
    expect(child.daemon.ownerState("laptop")).toBe("online");
    learn([{ host: "laptop", url: "", online: false }]);
    expect(child.daemon.ownerState("laptop")).toBe("offline");
    await root.stop();
    await waitFor(() => !child.daemon.rootOnline);
    expect(child.daemon.ownerState("laptop")).toBe("unknown");
  });

  it("records the current Order's owner, not the first asker", async () => {
    const d = await startDaemon("orderhost", { mode: "root" });
    cleanup.push(d.stop);
    d.daemon.store.putThread({
      threadId: "T1", orderId: "O2", kind: "order",
      from: { id: "cli:x", address: "cli@first", host: "first" }, orderHost: "second",
      targets: [], status: "working", summary: "x", summaryTurn: 1, createdAt: Date.now(), lastActivityAt: Date.now(),
      file: "/nonexistent/T1.jsonl", turns: 2, replies: [], declines: [],
    } as never);
    const meta = d.daemon.store.threads.get("T1")!;
    expect(d.daemon.mirrorOf(meta)).toBeUndefined();
    await new Promise((r) => setTimeout(r, 50));
    const forced = { ...meta };
    // Not this Host's Order in either field; the owner named is the latest Order's Host.
    (d.daemon as unknown as { timing: { mirrorStaleMs: number } }).timing.mirrorStaleMs = 1;
    expect(d.daemon.mirrorOf(forced)?.owner).toBe("second");
  });
});
