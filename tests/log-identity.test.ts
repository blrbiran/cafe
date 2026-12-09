import { copyFileSync, existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { LogMode } from "@cafe/protocol";
import { LogReceiver } from "../packages/daemon/src/links/receiver.ts";
import { Store } from "../packages/daemon/src/store.ts";
import { tempDir, waitFor } from "./helpers.ts";
import { openStore } from "./harness/store.ts";
import { commit, created, memoryLink, page, replied, sender, storeApply, threadMeta, wire } from "./harness/log.ts";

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
    // A first round from 0 asks for c1's own rows too: its creation arrives with the Root's 20.
    await waitFor(() => one.recv.state === "live" && held(child, "T").length === 21);
    const old = one.recv.record.pos;
    r.detach(one.link.b);
    // The Root's database is replaced: a new log id, and rowids from its first epoch's base again.
    const second = store("root", true);
    commit(second, created("U", "c1"), replied("U", "root", "below the old position"));
    const times: number[] = [];
    const two = connect(second, r, "fromRoot", { onPage: () => times.push(Date.now()) });
    await waitFor(() => held(child, "U").length === 2, 5000);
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
    // The reset's round from 0 asks for c1's own rows too (its creation).
    await waitFor(() => recv.state === "live" && held(child, "T").length === 2);
    expect(recv.record.epoch).toEqual(root.logIdentity().epoch);
    expect(recv.record.gen).toBe(1);
    expect(recv.record.ownOrigin).toBe(false);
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
    // The stale answer (gen 0) is dropped; the next request (gen 1, after 0) brings the rows, c1's own too.
    await waitFor(() => held(child, "T").length === 2 && recv.state === "live");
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
    expect(child.logReceived.all()).toEqual([{ peer: "root", logId: "L", mode: "fromRoot", epochN: null, epochRun: null, pos: 0, priorCursor: null, ownOrigin: true }]);
  });
});

describe("own-origin recovery (#319 v16 §4.4 rev.7 M10, N41)", () => {
  /** A sender over `s` that records each time a request proves lost rows. */
  function watched(s: Store) {
    const reasons: string[] = [];
    const out = sender(s, ["c1", "c1"], { onLostRows: (reason) => reasons.push(reason) });
    const { peer } = wire();
    out.attach(peer, "fromChildPlain", ["root", "root"]);
    return { out, peer, reasons };
  }

  it("arms on another log id (not a retired one), an epoch not in the history, or a position past the epoch's hi — once per proof", () => {
    const c1 = store("c1");
    commit(c1, created("T", "c1"), replied("T", "c1"), replied("T", "c1"));
    const { out, peer, reasons } = watched(c1);
    const { id, epoch } = c1.logIdentity();
    const hi = c1.handedOutHi(epoch!.n)!;
    // Nothing: position 0 (a new peer), a position at the hi.
    page(out, peer, { mode: "fromChildPlain", after: 0, id: "another" });
    page(out, peer, { mode: "fromChildPlain", after: hi, id, epoch });
    expect(reasons).toEqual([]);
    page(out, peer, { mode: "fromChildPlain", after: 5, id: "another" });
    page(out, peer, { mode: "fromChildPlain", after: hi, id, epoch: { n: epoch!.n, run: "restored" } });
    page(out, peer, { mode: "fromChildPlain", after: hi + 3, id, epoch });
    expect(reasons).toEqual(["another log id", "an epoch this log no longer has", "a position past what its epoch handed out"]);
    // The same stale position again (a reconnect before anything new moved it): no second recovery.
    page(out, peer, { mode: "fromChildPlain", after: hi + 3, id, epoch });
    expect(reasons).toHaveLength(3);
    // A log id this Host retired by renumbering is not a loss.
    c1.transaction(() => c1.setKv("retiredLogIds", ["old-id"]));
    page(out, peer, { mode: "fromChildPlain", after: 9, id: "old-id" });
    expect(reasons).toHaveLength(3);
  });

  it("an epoch with no row known proves nothing; a recovery that failed to arm is tried again (step-3 review L3)", () => {
    const c1 = store("c1");
    const { id, epoch } = c1.logIdentity();
    expect(epoch).toBeDefined();
    expect(c1.handedOutHi(epoch!.n)).toBeUndefined();
    const { out, peer, reasons } = watched(c1);
    page(out, peer, { mode: "fromChildPlain", after: epoch!.n * c1.logEpochSize + 5, id, epoch });
    expect(reasons).toEqual([]);
    // The proof is remembered only once its recovery is armed.
    let fail = true;
    const tries: string[] = [];
    const flaky = sender(c1, ["c1", "c1"], { onLostRows: (reason) => { tries.push(reason); if (fail) throw new Error("not now"); } });
    const w = wire();
    flaky.attach(w.peer, "fromChildPlain", ["root", "root"]);
    page(flaky, w.peer, { mode: "fromChildPlain", after: 5, id: "another" });
    fail = false;
    page(flaky, w.peer, { mode: "fromChildPlain", after: 5, id: "another" });
    page(flaky, w.peer, { mode: "fromChildPlain", after: 5, id: "another" });
    expect(tries).toEqual(["another log id", "another log id"]);
  });

  it("deleting the newest rows does not make a peer that read them look like proof of a loss", () => {
    const c1 = store("c1");
    c1.putThread(threadMeta(c1, "T", "c1"));
    commit(c1, created("K", "c1"), created("T", "c1"), replied("T", "c1"));
    const { out, peer, reasons } = watched(c1);
    const { id, epoch } = c1.logIdentity();
    const read = c1.handedOutHi(epoch!.n)!;
    c1.deleteThreads([c1.threads.get("T")!]);
    page(out, peer, { mode: "fromChildPlain", after: read, id, epoch });
    expect(reasons).toEqual([]);
  });

  it("arming resets every incoming record except fromChildTls, offline ones too, once; an answer in flight is dropped", async () => {
    const root = store("root", true);
    commit(root, created("T", "c1"), replied("T", "root"));
    const child = store("c1");
    child.transaction(() => {
      child.logReceived.put({ peer: "offline", logId: "L", mode: "fromRoot", epochN: 1, epochRun: "r", pos: 77, priorCursor: "3:X", ownOrigin: false });
      child.logReceived.put({ peer: "tls-child", logId: "M", mode: "fromChildTls", epochN: 1, epochRun: "r", pos: 88, priorCursor: null, ownOrigin: false });
    });
    const r = receiverFor(child, 50);
    child.onBegin = r.beginHook;
    const link = memoryLink();
    const s = sender(root, ["root", "root"]);
    link.a.handleSync("log/page", (params, _peer, reply) => s.handlePage(link.a, params, reply));
    s.attach(link.a, "fromRoot", ["c1", "c1"]);
    link.hold();
    // A record past its first round (which asks for own rows by itself).
    r.record("root", "fromRoot").ownOrigin = false;
    const recv = r.attach(link.b, "root", "fromRoot");
    cleanups.push(() => { r.detach(link.b); link.a.closed(); });
    await waitFor(() => link.toB().length === 1);
    expect(r.armOwnOrigin()).toBe(2);
    // Idempotent while the recovery runs.
    expect(r.armOwnOrigin()).toBe(0);
    const disk = Object.fromEntries(child.logReceived.all().map((x) => [x.peer, x]));
    expect(disk.offline).toMatchObject({ pos: 0, epochN: null, priorCursor: null, ownOrigin: true });
    expect(disk["tls-child"]).toMatchObject({ pos: 88, ownOrigin: false });
    link.release();
    // The stale answer (gen 0) is dropped; the round asks for this Host's own origin too (c1's
    // creation arrives), then clears the flag with its position.
    await waitFor(() => recv.state === "live" && held(child, "T").length === 2);
    expect(link.toB().filter((f) => f.result).map((f) => f.result.gen)).toEqual([0, 1]);
    expect(recv.record.ownOrigin).toBe(false);
  });

  it("a child that lost its WAL tail after the Root read it gets those rows back from the Root", async () => {
    const home = tempDir(cleanups, "cafe-log-id-tail-");
    let c1 = openStore(home, { host: "c1" });
    const root = store("root", true);
    commit(c1, created("T", "c1"), replied("T", "c1", "kept"));
    const snapshot = tempDir(cleanups, "cafe-log-id-tail-snap-");
    c1.durably(() => {});
    copyFileSync(join(home, "cafe.db"), join(snapshot, "cafe.db"));
    if (existsSync(join(home, "cafe.db-wal"))) copyFileSync(join(home, "cafe.db-wal"), join(snapshot, "cafe.db-wal"));
    commit(c1, replied("T", "c1", "lost"));
    // Up: c1 → Root, both directions over their own in-memory links.
    const rootIn = receiverFor(root, 50);
    root.onBegin = rootIn.beginHook;
    const wireUp = (from: Store) => {
      const l = memoryLink();
      const s = sender(from, ["c1", "c1"], { onLostRows: () => { childIn?.armOwnOrigin(); } });
      from.onCommitted = (journal, relevance) => s.onCommitted(journal, relevance);
      l.a.handleSync("log/page", (params, _p, reply) => s.handlePage(l.a, params, reply));
      l.b.on("log/append", (frame) => rootIn.handleAppend(l.b, frame));
      s.attach(l.a, "fromChildPlain", ["root", "root"]);
      const recv = rootIn.attach(l.b, "c1", "fromChildPlain");
      cleanups.push(() => { rootIn.detach(l.b); l.a.closed(); });
      return recv;
    };
    let childIn: LogReceiver | undefined;
    const up = wireUp(c1);
    await waitFor(() => up.state === "live" && held(root, "T").length === 3);
    // Power loss on c1: "lost" is gone from its log; the Root holds it.
    c1.close();
    for (const f of ["cafe.db", "cafe.db-wal", "cafe.db-shm"]) rmSync(join(home, f), { force: true });
    copyFileSync(join(snapshot, "cafe.db"), join(home, "cafe.db"));
    if (existsSync(join(snapshot, "cafe.db-wal"))) copyFileSync(join(snapshot, "cafe.db-wal"), join(home, "cafe.db-wal"));
    c1 = openStore(home, { host: "c1" });
    cleanups.push(() => c1.close());
    expect(held(c1, "T")).toHaveLength(2);
    childIn = receiverFor(c1, 50);
    c1.onBegin = childIn.beginHook;
    // Down: Root → c1 (fromRoot). Its record starts at 0 here, as one that finished its first round
    // would; arming makes it ask for c1's own rows.
    childIn.record("root", "fromRoot").ownOrigin = false;
    const down = connect(root, childIn);
    await waitFor(() => down.recv.state === "live");
    expect(held(c1, "T")).toHaveLength(2);
    // The Root reconnects up: its position is past what c1's epoch handed out → c1 arms recovery.
    const again = wireUp(c1);
    await waitFor(() => held(c1, "T").length === 3 && again.state === "live" && down.recv.state === "live", 5000);
    expect(down.recv.record.ownOrigin).toBe(false);
  });
});
