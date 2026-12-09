import { afterEach, describe, expect, it } from "vitest";
import type { LogMode } from "@cafe/protocol";
import { LogReceiver } from "../packages/daemon/src/links/receiver.ts";
import { Store } from "../packages/daemon/src/store.ts";
import { tempDir, waitFor } from "./helpers.ts";
import { openStore } from "./harness/store.ts";
import { commit, created, memoryLink, page, replied, sender, storeApply, wire } from "./harness/log.ts";

/**
 * #319 v16 §4.4, N23 and N44: every page and frame names the sender's log (`id`, current epoch or
 * none). Whether a receiver's position is a prefix of it is the sender's call (`log_epochs[n].run`);
 * otherwise it answers `mismatch`, and the receiver starts from 0 — after the retry delay, never in a
 * hot loop — instead of dropping the new log's rows at or below its old position. `after = 0` is
 * always compatible. A response to a request made before the position moved back is dropped (`gen`).
 */
const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

function store(host: string, root = false): Store {
  const s = openStore(tempDir(cleanups, `cafe-log-id-${host}-`), { host });
  if (root) s.prepareThreadHosts(true);
  cleanups.push(() => s.close());
  return s;
}

/** A sender Store wired to a receiver over an in-memory link (`fromRoot`: the receiver is child "c1"). */
function connect(from: Store, receiver: LogReceiver, mode: LogMode = "fromRoot", extra: { onPage?: (p: any) => void } = {}) {
  const link = memoryLink();
  const s = sender(from, ["root", "root"]);
  from.onCommitted = (journal, relevance) => s.onCommitted(journal, relevance);
  link.a.handleSync("log/page", (params, _peer, reply) => {
    extra.onPage?.(params);
    s.handlePage(link.a, params, reply);
  });
  link.b.on("log/append", (frame) => receiver.handleAppend(link.b, frame));
  s.attach(link.a, mode, ["c1", "c1"]);
  const recv = receiver.attach(link.b, "root", mode);
  cleanups.push(() => { receiver.detach(link.b); link.a.closed(); link.b.closed(); });
  return { link, s, recv };
}

function receiverFor(into: Store, retryMs = 2000): LogReceiver {
  const r = new LogReceiver({ store: into, apply: storeApply(into), classify: () => ({ kind: "retry", reason: "test", poison: false }), retryMs });
  cleanups.push(() => r.stop());
  return r;
}

const held = (s: Store, threadId: string) => s.readEvents(s.threadFile(threadId, 1)).map((e) => e.eventId);

describe("log identity (#319 v16 §4.4, N23)", () => {
  it("the sender decides: after 0 always; otherwise same id and the epoch's run in its history", () => {
    const root = store("root", true);
    commit(root, created("T", "c1"), replied("T", "root"));
    const s = sender(root, ["root", "root"]);
    const { peer } = wire();
    s.attach(peer, "fromRoot", ["c1", "c1"]);
    const { id, epoch } = root.logIdentity();
    const pos = page(s, peer, { mode: "fromRoot", after: 0 }).upTo;
    expect(page(s, peer, { mode: "fromRoot", after: 0, id: "another", epoch: { n: 99, run: "x" } }).mismatch).toBeUndefined();
    expect(page(s, peer, { mode: "fromRoot", after: pos, id, epoch }).mismatch).toBeUndefined();
    for (const bad of [{ id: "another", epoch }, { id, epoch: { n: epoch!.n, run: "restored" } }, { id, epoch: { n: epoch!.n + 5, run: epoch!.run } }, { id: undefined, epoch }]) {
      const p = page(s, peer, { mode: "fromRoot", after: pos, ...bad });
      expect(p).toMatchObject({ mismatch: true, after: pos, upTo: pos, entries: [], done: false, id });
    }
    // No epoch recorded: only a position below the first epoch's base is a prefix (rev.7 I1).
    expect(page(s, peer, { mode: "fromRoot", after: 5, id }).mismatch).toBeUndefined();
    expect(page(s, peer, { mode: "fromRoot", after: pos, id }).mismatch).toBe(true);
  });

  it("answers the wrong mode with mode_mismatch and scans nothing", () => {
    const root = store("root", true);
    const s = sender(root, ["root", "root"]);
    const { peer } = wire();
    s.attach(peer, "fromRoot", ["c1", "c1"]);
    expect(page(s, peer, { mode: "fromChildPlain", after: 0, gen: 3 })).toEqual({ gen: 3, error: "mode_mismatch" });
  });

  it("a sender that never opened an epoch answers without one; the receiver keeps none, then follows the first epoch with one page", async () => {
    const home = tempDir(cleanups, "cafe-log-id-noepoch-");
    const root = new Store(home, { migrate: true, host: "root" });
    cleanups.push(() => root.close());
    root.armLog();
    root.prepareThreadHosts(true);
    expect(root.logIdentity().epoch).toBeUndefined();
    const child = store("c1");
    const r = receiverFor(child);
    const pages: any[] = [];
    const { recv } = connect(root, r, "fromRoot", { onPage: (p) => pages.push(p) });
    await waitFor(() => recv.state === "live");
    expect(recv.record.epoch).toBeNull();
    expect(recv.record.logId).toBe(root.logIdentity().id);
    root.ensureLogOpen();
    commit(root, created("T", "c1"), replied("T", "root"));
    // The first frame carries the new epoch: one compatible page, then live again with the row.
    await waitFor(() => held(child, "T").length === 1 && recv.state === "live");
    expect(recv.record.epoch).toEqual(root.logIdentity().epoch);
    expect(pages).toHaveLength(2);
    expect(pages[1]).not.toHaveProperty("epoch");
  });

  it("another database under the same peer: mismatch, back to 0 after the retry delay, and rows at or below the old position arrive", async () => {
    const first = store("root", true);
    commit(first, created("T", "c1"));
    for (let i = 0; i < 20; i++) commit(first, replied("T", "root"));
    const child = store("c1");
    const r = receiverFor(child, 600);
    const one = connect(first, r);
    await waitFor(() => one.recv.state === "live" && held(child, "T").length === 20);
    const old = one.recv.record.pos;
    r.detach(one.link.b);
    // The Root's database is replaced: a new log id, and rowids from its first epoch's base again.
    const second = store("root", true);
    commit(second, created("U", "c1"), replied("U", "root", "below the old position"));
    const times: number[] = [];
    const two = connect(second, r, "fromRoot", { onPage: () => times.push(Date.now()) });
    await waitFor(() => held(child, "U").length === 1, 5000);
    expect(two.recv.record.logId).toBe(second.logIdentity().id);
    expect(two.recv.record.pos).toBeLessThan(old);
    // mismatch, then the retry (≥ the delay later), from 0.
    expect(times.length).toBeGreaterThanOrEqual(2);
    expect(times[1]! - times[0]!).toBeGreaterThanOrEqual(550);
  });

  it("a restored sender (same id, the epoch's run differs) answers mismatch; the receiver resets, keeping no stale row", async () => {
    const root = store("root", true);
    commit(root, created("T", "c1"), replied("T", "root"));
    const child = store("c1");
    const r = receiverFor(child, 50);
    const rec = r.record("root", "fromRoot");
    rec.logId = root.logIdentity().id;
    rec.epoch = { n: root.logIdentity().epoch!.n, run: "a-run-the-restore-lost" };
    rec.pos = 10 * 2 ** 32;
    const { recv } = connect(root, r);
    await waitFor(() => recv.state === "live" && held(child, "T").length === 1);
    expect(recv.record.epoch).toEqual(root.logIdentity().epoch);
    expect(recv.record.gen).toBe(1);
  });
});

describe("generations (#319 v16 §4.4 rev.8 I-4, N44)", () => {
  it("a page answered after the position moved back is dropped; the position stays at 0", async () => {
    const root = store("root", true);
    commit(root, created("T", "c1"), replied("T", "root"));
    const child = store("c1");
    const r = receiverFor(child, 50);
    const rec = r.record("root", "fromRoot");
    rec.logId = root.logIdentity().id;
    rec.epoch = root.logIdentity().epoch!;
    // Hold the sender's answer to the first request (made at this position), then move it back.
    const link = memoryLink();
    const s = sender(root, ["root", "root"]);
    link.a.handleSync("log/page", (params, _peer, reply) => s.handlePage(link.a, params, reply));
    s.attach(link.a, "fromRoot", ["c1", "c1"]);
    link.hold();
    const recv = r.attach(link.b, "root", "fromRoot");
    cleanups.push(() => { r.detach(link.b); link.a.closed(); });
    await waitFor(() => link.toB().length === 1);
    const answered = link.toB()[0];
    expect(answered.result.gen).toBe(0);
    r.reset(rec, rec.logId, rec.epoch);
    link.release();
    // The stale answer (gen 0) is dropped; the next request (gen 1, after 0) brings the rows.
    await waitFor(() => held(child, "T").length === 1 && recv.state === "live");
    expect(link.toB().filter((f) => f.result).map((f) => f.result.gen)).toEqual([0, 1]);
  });

  it("a reset of an offline peer's record is what the next write puts on disk", () => {
    const child = store("c1");
    child.transaction(() => child.logReceived.put({ peer: "root", logId: "L", mode: "fromRoot", epochN: 1, epochRun: "r", pos: 99, priorCursor: null, ownOrigin: false }));
    const r = new LogReceiver({ store: child, apply: storeApply(child), classify: () => ({ kind: "retry", reason: "x", poison: false }) });
    const rec = r.all().find((x) => x.peer === "root")!;
    expect(rec.pos).toBe(99);
    r.reset(rec, "L", null);
    r.stop();
    expect(child.logReceived.all()).toEqual([{ peer: "root", logId: "L", mode: "fromRoot", epochN: null, epochRun: null, pos: 0, priorCursor: null, ownOrigin: false }]);
  });
});
