import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ThreadEnvelope } from "@cafe/protocol";
import type { OrderHandle } from "@cafe/protocol/client";
import { Peer } from "@cafe/protocol/peer";
import { LogReceiver } from "../packages/daemon/src/links/receiver.ts";
import type { Store } from "../packages/daemon/src/store.ts";
import { barista, customer, FAST, identity, startDaemon, tempDir, untilClosed, useCleanup, waitFor } from "./helpers.ts";
import { startEnrolledChild } from "./tls-helpers.ts";
import { openStore } from "./harness/store.ts";
import { commit, created, memoryLink, page, replied, sender, storeApply } from "./harness/log.ts";

/**
 * #319 v16 §4.3–§4.6: a log frame leaves only after its COMMIT, behind the group's other frames (N4);
 * a page and the frames after it apply in wire order (N10); and the log alone carries every stored
 * event between a Root and a child — plaintext and TLS, live and after the child was away.
 */
const cleanup = useCleanup();
const stores: Array<() => void> = [];
afterEach(() => { while (stores.length) stores.pop()!(); });

const ids = (d: { store: Store; thread(id: string): { meta: { file: string } } | undefined }, threadId: string) => {
  const meta = d.thread(threadId)?.meta;
  return meta ? d.store.readEvents(meta.file).map((e: ThreadEnvelope) => e.eventId).sort() : [];
};

describe("frames after COMMIT (#319 v16 N4)", () => {
  it("a log frame leaves after its group's COMMIT, behind the frames the group held and the pending batch", async () => {
    const store = openStore(tempDir(stores, "cafe-log-n4-"), { host: "root" });
    store.prepareThreadHosts(true);
    stores.push(() => store.close());
    const sent: string[] = [];
    const peer = new Peer({ send: (data) => { sent.push(data); }, close: () => {} });
    let outbox: Array<() => void> = [];
    peer.gate = { held: () => store.inGroup, defer: (send) => { outbox.push(send); } };
    store.onGroupCommitted = () => { const held = outbox; outbox = []; for (const send of held) send(); };
    const s = sender(store, ["root", "root"]);
    store.onCommitted = (journal, relevance) => s.onCommitted(journal, relevance);
    s.attach(peer, "fromRoot", ["c1", "c1"]);
    commit(store, created("T", "c1"));
    page(s, peer, { mode: "fromRoot", after: 0 });
    store.group(() => store.appendEvent(store.threadFile("T", 1), replied("T", "root")));
    peer.notify("before", {});
    peer.notifyBatched("thread/events", `{"n":1}`);
    expect(sent).toEqual([]);
    await Promise.resolve();
    expect(sent.map((f) => JSON.parse(f).method)).toEqual(["before", "thread/events", "log/append"]);
  });
});

describe("receiver (#319 v16 §4.4, §4.6, N10)", () => {
  it("a final page and the frames queued right behind it apply in wire order, none lost or twice", async () => {
    const root = openStore(tempDir(stores, "cafe-log-n10-root-"), { host: "root" });
    root.prepareThreadHosts(true);
    const child = openStore(tempDir(stores, "cafe-log-n10-child-"), { host: "c1" });
    stores.push(() => root.close(), () => child.close());
    commit(root, created("T", "c1"), replied("T", "root"));
    const link = memoryLink();
    const s = sender(root, ["root", "root"]);
    root.onCommitted = (journal, relevance) => s.onCommitted(journal, relevance);
    link.a.handleSync("log/page", (params, _peer, reply) => s.handlePage(link.a, params, reply));
    const r = new LogReceiver({ store: child, apply: storeApply(child), classify: () => ({ kind: "retry", reason: "x", poison: false }) });
    stores.push(() => r.stop());
    link.b.on("log/append", (frame) => r.handleAppend(link.b, frame));
    s.attach(link.a, "fromRoot", ["c1", "c1"]);
    link.hold();
    const recv = r.attach(link.b, "root", "fromRoot");
    // The sender answers (held on the wire) and is live: the next commits' frames queue behind it.
    await waitFor(() => s.link(link.a)?.state === "live");
    commit(root, replied("T", "root", "2"));
    commit(root, replied("T", "root", "3"));
    expect(recv.state).toBe("paging");
    // A frame reaching a paging link is dropped, not buffered.
    r.handleAppend(link.b, link.toB().at(-1).params);
    expect(child.readEvents(child.threadFile("T", 1))).toHaveLength(0);
    link.release();
    // c1's own creation comes too: a first round from 0 asks for this Host's own rows.
    await waitFor(() => recv.state === "live" && child.readEvents(child.threadFile("T", 1)).length === 4);
    expect(child.readEvents(child.threadFile("T", 1)).map((e) => (e.event as { text?: string }).text)).toEqual([undefined, "a", "2", "3"]);
    expect(recv.record.pos).toBe(s.link(link.a)!.sentUpTo);
  });

  it("discards an outstanding history reply when the live cursor has to page again", async () => {
    const root = openStore(tempDir(stores, "cafe-closed-prior-root-"), { host: "root" });
    const child = openStore(tempDir(stores, "cafe-closed-prior-child-"), { host: "c1" });
    stores.push(() => root.close(), () => child.close());
    root.prepareThreadHosts(true);
    commit(root, created("T", "c1"), replied("T", "root"));
    const link = memoryLink();
    link.b.bindHostIdentity({ hostId: "root-id", keyFingerprint: "fixture" });
    const s = sender(root, ["root", "root-id"]);
    s.attach(link.a, "fromRoot", ["c1", "c1"]);
    link.a.handleSync("log/page", (params, _peer, reply) => s.handlePage(link.a, params, reply));
    link.a.handleSync("log/prior", (params, _peer, reply) => s.handlePrior(link.a, params, reply));
    const receiver = new LogReceiver({ store: child, apply: storeApply(child), classify: () => ({ kind: "retry", reason: "x", poison: false }) });
    stores.push(() => receiver.stop(), () => link.b.close());
    const inbound = receiver.attach(link.b, "root-id", "fromRoot");
    await waitFor(() => inbound.state === "live");
    const pos = inbound.record.pos;
    link.hold();
    const prior = receiver.readClosedHistory(link.b, "T");
    await waitFor(() => link.toB().length === 2);
    receiver.handleAppend(link.b, { catchup: true });
    expect(inbound.state).toBe("paging");
    // The newer regular page reaches the wire without waiting for the prior reply.
    await waitFor(() => link.toB().length === 3, 500);
    link.release();

    expect(await prior).toBeUndefined();
    await waitFor(() => inbound.state === "live");
    expect(inbound.record.pos).toBe(pos);
  });

  it("a retryable failure stops at the entry before it and pages from there later; a held event is skipped without apply", async () => {
    const root = openStore(tempDir(stores, "cafe-log-retry-root-"), { host: "root" });
    root.prepareThreadHosts(true);
    const child = openStore(tempDir(stores, "cafe-log-retry-child-"), { host: "c1" });
    stores.push(() => root.close(), () => child.close());
    const first = replied("T", "root", "1");
    commit(root, created("T", "c1"), first, replied("T", "root", "2"), replied("T", "root", "3"));
    storeApply(child)(first);
    const link = memoryLink();
    const s = sender(root, ["root", "root"]);
    link.a.handleSync("log/page", (params, _peer, reply) => s.handlePage(link.a, params, reply));
    let fail = 1;
    const applied: string[] = [];
    const apply = storeApply(child);
    const r = new LogReceiver({
      store: child, retryMs: 100,
      apply: (env) => {
        applied.push((env.event as { text: string }).text);
        if ((env.event as { text: string }).text === "3" && fail-- > 0) throw new Error("busy");
        return apply(env);
      },
      classify: () => ({ kind: "retry", reason: "storage", poison: false }),
    });
    stores.push(() => r.stop());
    s.attach(link.a, "fromRoot", ["c1", "c1"]);
    const recv = r.attach(link.b, "root", "fromRoot");
    await waitFor(() => recv.state === "live", 3000);
    // c1's own creation first (a first round from 0 asks for own rows too).
    expect(applied).toEqual([undefined, "2", "3", "3"]);
    expect(child.readEvents(child.threadFile("T", 1))).toHaveLength(4);
  });
});

/** A Root and a child that ship stored events only by the log. */
async function pair(tls: boolean) {
  const timing = { ...FAST, linkConnectTimeoutMs: 2000 };
  if (!tls) {
    const root = await startDaemon("lroot", { mode: "root", timing });
    cleanup.push(root.stop);
    const child = await startDaemon("lchild", { timing, config: { root: root.addr } });
    cleanup.push(child.stop);
    return { root, child };
  }
  const temp = tempDir(cleanup, "cafe-log-tls-");
  const root = await startDaemon("lroot", { mode: "root", timing, home: mkdtempSync(join(temp, "root-")), config: { security: { mode: "tls", tls: { port: 0 } } } });
  cleanup.push(root.stop);
  const child = await startEnrolledChild(root, "lchild", { timing, home: mkdtempSync(join(temp, "child-")) });
  cleanup.push(child.stop);
  return { root, child };
}

describe.each([false, true])("log shipping alone between a Root and a child (tls: %s)", (tls) => {
  it("an Order each way converges on both Hosts, and both links go live", async () => {
    const { root, child } = await pair(tls);
    await waitFor(() => child.daemon.rootOnline, 10_000);
    const rw = await barista(root.addr, identity("rw"));
    cleanup.push(() => rw.client.close());
    const cw = await barista(child.addr, identity("cw"));
    cleanup.push(() => cw.client.close());
    await waitFor(() => child.daemon.registry.all().some((r) => r.name === "rw") && root.daemon.registry.all().some((r) => r.name === "cw"));
    const atChild = await customer(child.addr);
    cleanup.push(() => atChild.close());
    const up = await atChild.ask({ body: "to the Root", to: "rw" });
    await untilClosed(atChild, up.threadId, up.orderId, 15_000);
    const atRoot = await customer(root.addr);
    cleanup.push(() => atRoot.close());
    const down = await atRoot.ask({ body: "to the child", to: "cw" });
    await untilClosed(atRoot, down.threadId, down.orderId, 15_000);
    for (const id of [up.threadId, down.threadId]) {
      await waitFor(() => ids(root.daemon as never, id).length > 0 && JSON.stringify(ids(root.daemon as never, id)) === JSON.stringify(ids(child.daemon as never, id)), 10_000);
    }
    for (const d of [root, child]) {
      for (const link of d.daemon.logSender.all()) expect(link.state).toBe("live");
      await waitFor(() => d.daemon.logReceiver.all().every((r) => r.logId !== null && r.pos > 0));
    }
    // N20 (rev.7 I4): the steady state — every outbound link live and 0 behind, every inbound link live,
    // not stalled, not repairing; no repair marks.
    for (const d of [root, child]) {
      const links = d.daemon.replicationHealth().links;
      expect(links.outbound.length).toBeGreaterThan(0);
      for (const out of links.outbound) expect(out).toMatchObject({ state: "live", behind: 0 });
      for (const inbound of links.inbound) {
        expect(inbound).toMatchObject({ state: "live", stalled: false });
        expect(inbound.repairing).toBeUndefined();
      }
      expect(links.repairMarks).toBe(0);
    }
  }, 40_000);
});

describe("catching up after the child was away (#319 v16 §4.4, §4.7)", () => {
  it("a child that stops and starts again pages from its saved position and gets what the Root wrote meanwhile", async () => {
    const timing = { ...FAST, ackTimeoutMs: 30_000, heartbeatIntervalMs: 2_000 };
    const root = await startDaemon("croot", { mode: "root", timing });
    cleanup.push(root.stop);
    const childHome = tempDir(cleanup, "cafe-log-away-");
    let child = await startDaemon("cchild", { home: childHome, timing, config: { root: root.addr } });
    cleanup.push(() => child.stop());
    await waitFor(() => child.daemon.rootOnline);
    let release!: () => void;
    const go = new Promise<void>((r) => { release = r; });
    let handle: OrderHandle | undefined;
    const rw = await barista(root.addr, identity("rw"), async (h) => {
      handle = h;
      await h.ack();
      await go;
      await h.reply("written while the child was away");
    });
    cleanup.push(() => rw.client.close());
    await waitFor(() => child.daemon.registry.all().some((r) => r.name === "rw"));
    const c = await customer(child.addr);
    const res = await c.ask({ body: "answer later", to: "rw" });
    await waitFor(() => !!handle && root.daemon.thread(res.threadId)?.meta.status === "working", 10_000);
    // The Root's rows of the Order so far reached the child (its position moved) before it stops.
    await waitFor(() => (child.daemon.logReceiver.all().find((r) => r.mode === "fromRoot")?.pos ?? 0) > 0, 10_000);
    c.close();
    const stoppedAt = Date.now();
    await child.stop();
    // §4.9 (rev.8 M-5): the Root lists the child's inbound record while it is away — offline, with the
    // time its link was last up, and its position.
    await waitFor(() => root.daemon.replicationHealth().links.inbound.some((l) => l.peer === "cchild" && l.state === "offline"));
    const away = root.daemon.replicationHealth().links.inbound.find((l) => l.peer === "cchild")!;
    expect(away).toMatchObject({ mode: "fromChildPlain", stalled: false });
    expect(away.pos).toBeGreaterThan(0);
    expect(away.lastOnlineAt).toBeGreaterThanOrEqual(stoppedAt - 1000);
    const saved = child.daemon.logReceiver.all().find((r) => r.mode === "fromRoot");
    expect(saved?.pos).toBeGreaterThan(0);
    release();
    await waitFor(() => (root.daemon.thread(res.threadId)?.meta.replies.length ?? 0) > 0, 10_000);
    child = await startDaemon("cchild", { home: childHome, timing, config: { root: root.addr } });
    // The position came back from disk: the first page asks from it, not from 0.
    const first = child.daemon.logReceiver.all().find((r) => r.mode === "fromRoot");
    expect(first?.pos).toBe(saved!.pos);
    await waitFor(() => child.daemon.thread(res.threadId)?.meta.replies.some((r) => r.text === "written while the child was away") === true, 10_000);
  }, 40_000);
});
