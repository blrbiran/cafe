import { afterEach, describe, expect, it } from "vitest";
import { LogReceiver } from "../packages/daemon/src/links/receiver.ts";
import type { Store } from "../packages/daemon/src/store.ts";
import { tempDir, waitFor } from "./helpers.ts";
import { openStore } from "./harness/store.ts";
import { commit, created, memoryLink, replied, sender, storeApply } from "./harness/log.ts";

/**
 * #319 v16 §4.7 (N7, N15): a receiver's changed position is not a transaction of its own. It rides the
 * next outermost BEGIN (≥ 2 s after its last write, or 16 pages), its `dirty` mark clears only when
 * that transaction commits, and stale `log_id` rows of the same `(peer, mode)` go with the write. With
 * no transaction to ride it is written on its own after 16 pages or a quiet spell; when nothing
 * changed, nothing is written.
 */
const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

function open(host: string, root = false): Store {
  const s = openStore(tempDir(cleanups, `cafe-log-persist-${host}-`), { host });
  if (root) s.prepareThreadHosts(true);
  cleanups.push(() => s.close());
  return s;
}

function link(from: Store, into: Store, extra: { idleWriteMs?: number; now?: () => number } = {}) {
  const l = memoryLink();
  const s = sender(from, ["root", "root"]);
  from.onCommitted = (journal, relevance) => s.onCommitted(journal, relevance);
  l.a.handleSync("log/page", (params, _peer, reply) => s.handlePage(l.a, params, reply));
  const r = new LogReceiver({ store: into, apply: storeApply(into), classify: () => ({ kind: "retry", reason: "x", poison: false }), ...extra });
  into.onBegin = r.beginHook;
  l.b.on("log/append", (frame) => r.handleAppend(l.b, frame));
  s.attach(l.a, "fromRoot", ["c1", "c1"]);
  const recv = r.attach(l.b, "root", "fromRoot");
  cleanups.push(() => { r.stop(); l.a.closed(); l.b.closed(); });
  return { r, recv, s, l };
}

const onDisk = (s: Store) => s.logReceived.all().map((row) => ({ logId: row.logId, pos: row.pos }));

describe("log position persistence (#319 v16 §4.7)", () => {
  it("rides the next transaction's BEGIN once 2 s have passed; a rollback keeps it dirty for the next one", async () => {
    const root = open("root", true);
    commit(root, created("T", "c1"), replied("T", "root"));
    const child = open("c1");
    let clock = 1_000_000;
    const { recv } = link(root, child, { now: () => clock, idleWriteMs: 60_000 });
    await waitFor(() => recv.state === "live");
    // The page's first event opened a transaction while the new record (log id known, position 0)
    // was due: that BEGIN carried it. The position after the page waits for a later one.
    expect(onDisk(child)).toEqual([{ logId: root.logIdentity().id, pos: 0 }]);
    expect(recv.record.dirty).toBe(true);
    clock += 2_000;
    // A rolled-back transaction carries it and loses it: still dirty.
    expect(() => child.transaction(() => { throw new Error("rolled back"); })).toThrow("rolled back");
    expect(onDisk(child)[0]!.pos).toBe(0);
    expect(recv.record.dirty).toBe(true);
    // The next transaction carries it; dirty clears after its COMMIT.
    child.transaction(() => child.setKv("unrelated", 1));
    expect(onDisk(child)).toEqual([{ logId: root.logIdentity().id, pos: recv.record.pos }]);
    expect(recv.record.dirty).toBe(false);
    // A later change within 2 s of the write does not ride; after 2 s it does.
    commit(root, replied("T", "root", "more"));
    // c1's own creation came with the first round (from 0, own rows asked for too).
    await waitFor(() => child.readEvents(child.threadFile("T", 1)).length === 3);
    const pos = recv.record.pos;
    child.transaction(() => child.setKv("unrelated", 2));
    expect(onDisk(child)[0]!.pos).toBeLessThan(pos);
    clock += 2_000;
    child.transaction(() => child.setKv("unrelated", 3));
    expect(onDisk(child)[0]!.pos).toBe(pos);
  });

  it("with no transaction to ride, a change is written on its own after the quiet spell; nothing changed, nothing written", async () => {
    const root = open("root", true);
    commit(root, created("T", "c1"));
    const child = open("c1");
    // The child holds T already: the bootstrap writes no event, so no transaction comes.
    storeApply(child)(created("T", "c1"));
    const { recv } = link(root, child, { idleWriteMs: 100 });
    await waitFor(() => recv.state === "live");
    expect(onDisk(child)).toEqual([]);
    await waitFor(() => onDisk(child).length === 1, 2000);
    expect(onDisk(child)[0]!.pos).toBe(recv.record.pos);
    expect(recv.record.dirty).toBe(false);
    let begins = 0;
    const hook = child.onBegin!;
    child.onBegin = () => { begins++; hook(); };
    await new Promise((r) => setTimeout(r, 300));
    expect(begins).toBe(0);
  });

  it("a bootstrap of held rows writes its position at least every 16 pages, without waiting", async () => {
    const root = open("root", true);
    commit(root, created("T", "c1"));
    const envs = Array.from({ length: 40 }, (_, i) => replied("T", "root", `r${i}`));
    for (const env of envs) commit(root, env);
    const child = open("c1");
    storeApply(child)(created("T", "c1"));
    for (const env of envs) storeApply(child)(env);
    // One entry per page: a sender with a clock that runs out after every row.
    const l = memoryLink();
    let t = 0;
    const s = sender(root, ["root", "root"], { now: () => (t += 10), clockEvery: 1 });
    l.a.handleSync("log/page", (params, _peer, reply) => s.handlePage(l.a, params, reply));
    const r = new LogReceiver({ store: child, apply: storeApply(child), classify: () => ({ kind: "retry", reason: "x", poison: false }), idleWriteMs: 60_000 });
    child.onBegin = r.beginHook;
    s.attach(l.a, "fromRoot", ["c1", "c1"]);
    const recv = r.attach(l.b, "root", "fromRoot");
    cleanups.push(() => { r.stop(); l.a.closed(); l.b.closed(); });
    await waitFor(() => recv.state === "live");
    const disk = onDisk(child);
    expect(disk).toHaveLength(1);
    // 41 pages: written after the 16th and the 32nd.
    expect(disk[0]!.pos).toBeGreaterThan(0);
    expect(disk[0]!.pos).toBeLessThan(recv.record.pos);
  });

  it("a write under a new log id deletes the same (peer, mode)'s row of the old one", () => {
    const child = open("c1");
    child.transaction(() => child.logReceived.put({ peer: "root", logId: "OLD", mode: "fromRoot", epochN: null, epochRun: null, pos: 7, priorCursor: null, ownOrigin: false }));
    let clock = 1_000;
    const r = new LogReceiver({ store: child, apply: storeApply(child), classify: () => ({ kind: "retry", reason: "x", poison: false }), now: () => clock });
    child.onBegin = r.beginHook;
    const rec = r.record("root", "fromRoot");
    r.reset(rec, "NEW", null);
    // Read from disk at start counts as written then: not due within 2 s.
    child.transaction(() => child.setKv("unrelated", 1));
    expect(child.logReceived.all().map((x) => [x.logId, x.pos])).toEqual([["OLD", 7]]);
    clock += 2_000;
    child.transaction(() => child.setKv("unrelated", 2));
    expect(child.logReceived.all().map((x) => [x.logId, x.pos])).toEqual([["NEW", 0]]);
    r.stop();
  });
});

describe("inbound links in health (#319 v16 §4.9 rev.8 M-5)", () => {
  it("lists every record, offline ones too, with the time its link was last up in this run", async () => {
    const root = open("root", true);
    commit(root, created("T", "c1"), replied("T", "root"));
    const child = open("c1");
    child.transaction(() => child.logReceived.put({ peer: "gone", logId: "G", mode: "fromRoot", epochN: null, epochRun: null, pos: 7, priorCursor: null, ownOrigin: false }));
    let clock = 5_000;
    const { r, l, recv } = link(root, child, { now: () => clock });
    await waitFor(() => recv.state === "live");
    const byPeer = () => Object.fromEntries(r.health().map((h) => [h.peer, h]));
    // A record from disk whose peer has not connected in this run: offline, no time known here.
    expect(byPeer().gone).toEqual({ peer: "gone", mode: "fromRoot", state: "offline", pos: 7, stalled: false, ownOrigin: false });
    expect(byPeer().root).toMatchObject({ state: "live", stalled: false });
    expect(byPeer().root).not.toHaveProperty("lastOnlineAt");
    clock = 9_000;
    r.detach(l.b);
    expect(byPeer().root).toMatchObject({ state: "offline", lastOnlineAt: 9_000 });
  });
});
