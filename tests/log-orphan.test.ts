import { afterEach, describe, expect, it } from "vitest";
import type { LogMode, ThreadEnvelope } from "@cafe/protocol";
import { LogReceiver, REPAIR_MAX } from "../packages/daemon/src/links/receiver.ts";
import type { Store } from "../packages/daemon/src/store.ts";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import type { OrderHandle } from "@cafe/protocol/client";
import { barista, customer, FAST, identity, startDaemon, tempDir, useCleanup, waitFor } from "./helpers.ts";
import { startEnrolledChild } from "./tls-helpers.ts";
import { openStore } from "./harness/store.ts";
import { commit, created, logApply, logWouldOrphan, memoryLink, replied, sender, threadMeta, wire } from "./harness/log.ts";

/**
 * #319 v16 §4.5 (N38, N46): on `fromRoot` and `fromChildPlain` the receiver's position never passes an
 * orphan — a row of a Thread it does not have. It applies up to the first orphan, fetches the history
 * of up to 8 orphan Threads (`log/prior`, every origin, its own too) and asks for the page again. A
 * repair in progress is marked durably (`thread_repairs`), so a crash after the history's creation
 * committed still holds the next row. A Thread the sender cannot build either goes past, counted.
 */
const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

function open(host: string, root = false, home = tempDir(cleanups, `cafe-log-orphan-${host}-`)): Store {
  const s = openStore(home, { host });
  if (root) s.prepareThreadHosts(true);
  cleanups.push(() => s.close());
  return s;
}

const texts = (s: Store, threadId: string) => s.readEvents(s.threadFile(threadId, 1)).map((e) => (e.event as { text?: string; type: string }).text ?? e.event.type);

interface Wired { r: LogReceiver; recv: ReturnType<LogReceiver["attach"]>; l: ReturnType<typeof memoryLink>; calls: Array<{ method: string; params: any }>; unresolved: () => number }
interface ConnectOptions {
  mode?: LogMode;
  self?: [string, string];
  peer?: [string, string];
  peerKey?: string;
  retryMs?: number;
  receiver?: LogReceiver;
  pastFirstRound?: boolean;
  beforePrior?: (link: Wired["l"], requestNumber: number) => void;
}

/** `from` ships its log to `into` over one in-memory connection (`fromRoot`: from the Root "root" to "c1"). */
function connect(from: Store, into: Store, opts: ConnectOptions = {}): Wired {
  const mode = opts.mode ?? "fromRoot";
  const l = memoryLink();
  const s = sender(from, opts.self ?? ["root", "root"]);
  from.onCommitted = (journal, relevance) => s.onCommitted(journal, relevance);
  const calls: Wired["calls"] = [];
  l.a.handleSync("log/page", (params, _peer, reply) => { calls.push({ method: "log/page", params }); s.handlePage(l.a, params, reply); });
  let priorRequests = 0;
  l.a.handleSync("log/prior", (params, _peer, reply) => {
    calls.push({ method: "log/prior", params });
    opts.beforePrior?.(l, ++priorRequests);
    s.handlePrior(l.a, params, reply);
  });
  let unresolved = 0;
  const r = opts.receiver ?? new LogReceiver({
    store: into, apply: logApply(into), wouldOrphan: logWouldOrphan(into), unresolvedOrphan: () => { unresolved++; },
    classify: () => ({ kind: "retry", reason: "x", poison: false }), retryMs: opts.retryMs ?? 50,
  });
  into.onBegin = r.beginHook;
  l.b.on("log/append", (frame) => r.handleAppend(l.b, frame));
  s.attach(l.a, mode, opts.peer ?? ["c1", "c1"]);
  // A record past its first round from 0 (which asks for this Host's own rows too).
  if (opts.pastFirstRound) r.record(opts.peerKey ?? "root", mode).ownOrigin = false;
  const recv = r.attach(l.b, opts.peerKey ?? "root", mode);
  cleanups.push(() => { r.detach(l.b); l.a.closed(); l.b.closed(); });
  return { r, recv, l, calls, unresolved: () => unresolved };
}

async function connectDuringRepair(from: Store, into: Store, pieces: number, opts: ConnectOptions = {}): Promise<Wired> {
  const paused = await new Promise<Wired>((resolve) => {
    const w = connect(from, into, {
      ...opts,
      beforePrior(link, requestNumber) {
        // The next request crosses the in-memory transport after the previous piece commits.
        // Hold its reply before the sender can deliver it and advance the repair again.
        if (requestNumber === pieces + 1) {
          link.hold();
          resolve(w);
        }
      },
    });
  });
  // A later Store.close() must not be what commits the paused repair's history and mark.
  expect(into.inTransaction).toBe(false);
  return paused;
}

const priors = (w: Wired) => w.calls.filter((c) => c.method === "log/prior");
const at = (env: ThreadEnvelope, time: number) => ({ ...env, at: time }) as ThreadEnvelope;
const historyPieces = (s: Store) => texts(s, "T").map((t) => t.split(":")[0]);

/**
 * T on the Root: c1's creation and reply, the Root's replies; the child held it all (its position past
 * it), then pruned it — with a tombstone, or with none (expired, or deleted before v5).
 */
async function prunedOnChild(root: Store, child: Store, opts: { tombstone: boolean }): Promise<Wired> {
  commit(root, at(created("T", "c1"), 1), at(replied("T", "root", "r1"), 2), at(replied("T", "c1", "mine"), 3), at(replied("T", "root", "r2"), 4));
  child.putThread(threadMeta(child, "T", "c1"));
  for (const e of root.readEvents(root.threadFile("T", 1))) child.appendEvent(child.threadFile("T", 1), e);
  const w = connect(root, child);
  await waitFor(() => w.recv.state === "live");
  child.deleteThreads([child.threads.get("T")!]);
  if (!opts.tombstone) child.pruneTombstones(Date.now() + 60_000);
  return w;
}

describe("orphans hold the position; their history is fetched first (#319 v16 §4.5, N38)", () => {
  for (const tombstone of [true, false]) {
    // Deliberate (left to the user as a decision, step-3 review): a row newer than this Host's tombstone
    // triggers the repair, and the repair's history bypasses the tombstone, so the whole pre-deletion
    // Thread comes back (§4.5, §11 rev.8 M-9).
    it(`a pruned Thread's new reply brings its whole history back first, the child's own rows too (tombstone: ${tombstone})`, async () => {
      const root = open("root", true);
      const child = open("c1");
      const w = await prunedOnChild(root, child, { tombstone });
      expect(priors(w)).toHaveLength(0);
      commit(root, at(replied("T", "root", "new"), Date.now() + 1000));
      await waitFor(() => texts(child, "T").includes("new") && w.recv.state === "live");
      expect(texts(child, "T")).toEqual(["order.created", "r1", "mine", "r2", "new"]);
      expect(priors(w).length).toBeGreaterThanOrEqual(1);
      expect(priors(w)[0]!.params.threadId).toBe("T");
      expect(child.repairMarked("T")).toBe(false);
      expect(child.threadRepairs.count()).toBe(0);
    });
  }

  it("after a reset of the position, a repaired Thread also gets back this Host's own rows that lie after its first orphan", async () => {
    const root = open("root", true);
    const child = open("c1");
    const w = await prunedOnChild(root, child, { tombstone: false });
    // The position goes back to 0 (a mismatch, say); the link connects again.
    w.r.detach(w.l.b);
    w.r.reset(w.recv.record, w.recv.record.logId, w.recv.record.epoch);
    const again = connect(root, child, { receiver: w.r });
    await waitFor(() => again.recv.state === "live" && texts(child, "T").includes("r2"), 5000);
    // r1 is the first orphan: the repair brings the creation (below it); "mine", c1's own row after it,
    // comes with the round from 0, which asks for own rows too.
    expect(texts(child, "T")).toEqual(["order.created", "r1", "mine", "r2"]);
    expect(again.recv.record.ownOrigin).toBe(false);
  });

  it("rows the tombstone refuses are not orphans: a bootstrap from 0 passes them without asking for history", async () => {
    const root = open("root", true);
    const child = open("c1");
    commit(root, at(created("T", "c1"), 1), at(replied("T", "root", "r1"), 2), at(replied("T", "root", "r2"), 3));
    child.putThread(threadMeta(child, "T", "c1"));
    child.appendEvent(child.threadFile("T", 1), at(created("T", "c1"), 1));
    child.deleteThreads([child.threads.get("T")!]);
    const w = connect(root, child);
    await waitFor(() => w.recv.state === "live");
    expect(priors(w)).toHaveLength(0);
    expect(child.threads.exists("T")).toBe(false);
  });

  it("a new Thread asks for no history", async () => {
    const root = open("root", true);
    const child = open("c1");
    const w = connect(root, child);
    await waitFor(() => w.recv.state === "live");
    commit(root, created("N", "root"), replied("N", "c1", "join"), replied("N", "root"));
    commit(root, replied("N", "root", "two"));
    await waitFor(() => texts(child, "N").length === 3);
    expect(priors(w)).toHaveLength(0);
  });

  it("the Root as receiver (plaintext child) fetches its own pruned creation from the child", async () => {
    const child = open("c1");
    const root = open("root", true);
    commit(child, at(created("T", "root"), 1), at(replied("T", "c1", "a"), 2));
    root.putThread(threadMeta(root, "T", "root"));
    root.appendEvent(root.threadFile("T", 1), at(created("T", "root"), 1));
    root.deleteThreads([root.threads.get("T")!]);
    const w = connect(child, root, { mode: "fromChildPlain", self: ["c1", "c1"], peer: ["root", "root"], peerKey: "c1" });
    await waitFor(() => w.recv.state === "live");
    commit(child, at(replied("T", "c1", "later"), Date.now() + 1000));
    await waitFor(() => texts(root, "T").includes("later"));
    expect(texts(root, "T")).toEqual(["order.created", "a", "later"]);
  });

  it("twenty orphan Threads in one page are repaired in rounds of at most eight", async () => {
    const root = open("root", true);
    const child = open("c1");
    const w0 = connect(root, child);
    await waitFor(() => w0.recv.state === "live");
    w0.r.stop();
    // Twenty Threads the child does not have; then one row each it receives as orphans.
    const ids = Array.from({ length: 20 }, (_, i) => `O${i}`);
    for (const id of ids) commit(root, at(created(id, "root"), 1), at(replied(id, "root", "old"), 2));
    commit(root, ...ids.map((id) => at(replied(id, "c1", "joins"), 3)));
    for (const id of ids) child.appendEvent(child.threadFile(id, 1), at(replied(id, "c1", "joins"), 3));
    // c1's own rows are not entries; one more Root row per Thread is.
    commit(root, ...ids.map((id) => at(replied(id, "root", "news"), 4)));
    const w = connect(root, child, { receiver: undefined });
    await waitFor(() => w.recv.state === "live" && ids.every((id) => texts(child, id).includes("news")), 10_000);
    // Between two page requests at most eight history requests.
    let run = 0;
    for (const c of w.calls) {
      run = c.method === "log/prior" ? run + 1 : 0;
      expect(run).toBeLessThanOrEqual(8);
    }
  });

  it("a Thread its sender cannot build either goes past, counted, and is not asked for again on that connection", async () => {
    const root = open("root", true);
    const child = open("c1");
    const w = connect(root, child);
    await waitFor(() => w.recv.state === "live");
    // The Root holds replies of X but no creation (its own copy is incomplete); c1 takes part in X.
    commit(root, replied("X", "c1", "join"));
    commit(root, replied("X", "root", "one"));
    await waitFor(() => w.unresolved() === 1 && w.recv.state === "live");
    const asked = priors(w).length;
    commit(root, replied("X", "root", "two"));
    await waitFor(() => w.unresolved() === 2);
    expect(priors(w)).toHaveLength(asked);
    expect(child.threads.exists("X")).toBe(false);
  });

  it("a sender hands an unrelated peer nothing of a Thread, and says so", () => {
    const root = open("root", true);
    commit(root, created("T", "c2"), replied("T", "root"));
    const s = sender(root, ["root", "root"]);
    const { peer } = wire();
    s.attach(peer, "fromRoot", ["c1", "c1"]);
    let out: any;
    const reply = ((r: unknown) => { out = r; }) as any;
    reply.raw = (j: string) => { out = JSON.parse(j); };
    reply.error = (code: string) => { out = { error: code }; };
    s.handlePrior(peer, { mode: "fromRoot", gen: 0, id: root.logIdentity().id, threadId: "T", before: 10 ** 12 }, reply);
    expect(out).toEqual({ gen: 0, threadId: "T", entries: [], done: true, none: true });
    s.handlePrior(peer, { mode: "fromRoot", gen: 0, id: "another", threadId: "T", before: 10 ** 12 }, reply);
    expect(out.mismatch).toBe(true);
  });
});

describe("repair marks (#319 v16 §4.5 rev.9 CRIT-B, N46)", () => {
  const big = "b".repeat(600 * 1024);

  /** T on the Root with a history of three 1 MiB pieces; the child pruned it; then a new Root row. */
  function bigHistory(root: Store, child: Store) {
    commit(root, at(created("T", "c1"), 1));
    for (let i = 1; i <= 5; i++) commit(root, at(replied("T", "root", `${i}:${big}`), 1 + i));
    child.putThread(threadMeta(child, "T", "c1"));
    child.appendEvent(child.threadFile("T", 1), at(created("T", "c1"), 1));
    child.deleteThreads([child.threads.get("T")!]);
    commit(root, at(replied("T", "root", "new"), Date.now() + 1000));
  }

  it("a crash after the first piece (with the creation) committed: the Thread exists but is marked; the held row waits and the repair completes", async () => {
    const root = open("root", true);
    const home = tempDir(cleanups, "cafe-log-orphan-crash-");
    let child = open("c1", false, home);
    bigHistory(root, child);
    let w = await connectDuringRepair(root, child, 1);
    expect(historyPieces(child)).toEqual(["order.created", "1"]);
    expect(child.repairMarked("T")).toBe(true);
    w.r.detach(w.l.b);
    w.l.a.close();
    // "Crash": nothing more is written; the Store is opened again.
    child.close();
    child = open("c1", false, home);
    expect(child.repairMarked("T")).toBe(true);
    w = connect(root, child);
    await waitFor(() => texts(child, "T").includes("new") && w.recv.state === "live", 10_000);
    expect(texts(child, "T").map((t) => t.split(":")[0])).toEqual(["order.created", "1", "2", "3", "4", "5", "new"]);
    expect(child.threadRepairs.count()).toBe(0);
  });

  it("a link whose sender has none of the Thread drops only its own mark: another link's repair under way keeps its mark and completes (step-3 review M1)", async () => {
    const root = open("root", true);
    const child = open("c1");
    bigHistory(root, child);
    const a = await connectDuringRepair(root, child, 1);
    expect(historyPieces(child)).toEqual(["order.created", "1"]);
    expect(child.repairMarks()).toEqual([{ threadId: "T", peer: "root", mode: "fromRoot" }]);
    // B (another peer) sends a row of T and has none of T's history.
    const b = memoryLink();
    b.a.handleSync("log/page", (params, _p, reply) => reply({ gen: params.gen, id: "LB", after: params.after, upTo: Math.max(params.after, 1), entries: params.after < 1 ? [{ pos: 1, originHost: "c2", originSeq: null, env: at(replied("T", "c2", "from b"), Date.now() + 2000) }] : [], done: true }));
    b.a.handleSync("log/prior", (params, _p, reply) => reply({ gen: params.gen, threadId: params.threadId, entries: [], done: true, none: true }));
    cleanups.push(() => { a.r.detach(b.b); b.a.closed(); });
    const viaB = a.r.attach(b.b, "b", "fromRoot");
    await waitFor(() => viaB.state === "live" && texts(child, "T").includes("from b"), 5000);
    expect(child.repairMarks()).toEqual([{ threadId: "T", peer: "root", mode: "fromRoot" }]);
    a.l.release();
    await waitFor(() => texts(child, "T").includes("new") && a.recv.state === "live", 10_000);
    expect(texts(child, "T").filter((t) => t !== "from b").map((t) => t.split(":")[0])).toEqual(["order.created", "1", "2", "3", "4", "5", "new"]);
    expect(child.threadRepairs.count()).toBe(0);
  });

  it("an orphan still there right after its Thread's repair finished goes past as unresolved, not repaired again (step-3 review L2)", async () => {
    const child = open("c1");
    const l = memoryLink();
    l.a.handleSync("log/page", (params, _p, reply) => reply({ gen: params.gen, id: "L", after: params.after, upTo: Math.max(params.after, 1), entries: params.after < 1 ? [{ pos: 1, originHost: "root", originSeq: null, env: replied("T", "root") }] : [], done: true }));
    const asked: string[] = [];
    l.a.handleSync("log/prior", (params, _p, reply) => { asked.push(params.threadId); reply({ gen: params.gen, threadId: params.threadId, entries: [], done: true, none: true }); });
    let unresolved = 0;
    // An apply that keeps calling T's row an orphan (what a repair cannot fix).
    const r = new LogReceiver({
      store: child, apply: () => ({ kind: "orphan" }), wouldOrphan: () => true, unresolvedOrphan: () => { unresolved++; },
      classify: () => ({ kind: "retry", reason: "x", poison: false }), retryMs: 50,
    });
    cleanups.push(() => { r.stop(); l.a.closed(); });
    const recv = r.attach(l.b, "root", "fromRoot");
    await waitFor(() => recv.state === "live", 5000);
    expect(asked).toEqual(["T"]);
    expect(unresolved).toBe(1);
    expect(recv.record.pos).toBe(1);
  });

  it("a disconnect after the second piece: the reconnect goes on with the repair before any page", async () => {
    const root = open("root", true);
    const child = open("c1");
    bigHistory(root, child);
    const w = await connectDuringRepair(root, child, 2);
    expect(historyPieces(child)).toEqual(["order.created", "1", "2"]);
    expect(child.repairMarked("T")).toBe(true);
    w.r.detach(w.l.b);
    w.l.a.close();
    const again = connect(root, child, { receiver: w.r });
    await waitFor(() => texts(child, "T").includes("new") && again.recv.state === "live", 10_000);
    expect(again.calls[0]!.method).toBe("log/prior");
    expect(child.threadRepairs.count()).toBe(0);
  });

  it("deleting the Thread drops its marks; a finished repair on any link drops every mark of the Thread", () => {
    const child = open("c1");
    child.putThread(threadMeta(child, "T", "c1"));
    child.appendEvent(child.threadFile("T", 1), created("T", "c1"));
    child.transaction(() => { child.markRepair("T", "root", "fromRoot"); child.markRepair("T", "old-root", "fromRoot"); });
    expect(child.repairMarks()).toHaveLength(2);
    child.transaction(() => child.finishRepair("T"));
    expect(child.repairMarked("T")).toBe(false);
    child.transaction(() => child.markRepair("T", "root", "fromRoot"));
    child.deleteThreads([child.threads.get("T")!]);
    expect(child.repairMarked("T")).toBe(false);
    expect(child.threadRepairs.count()).toBe(0);
  });

  it("a role swap moves a peer's marks to the new mode; marks expire on the staging horizon", () => {
    const child = open("c1");
    child.transaction(() => child.markRepair("T", "peer", "fromRoot", Date.now() + 60_000));
    const r = new LogReceiver({ store: child, apply: logApply(child), classify: () => ({ kind: "retry", reason: "x", poison: false }) });
    cleanups.push(() => r.stop());
    const { peer } = wire();
    r.attach(peer, "peer", "fromChildPlain");
    r.detach(peer);
    expect(child.repairMarks()).toEqual([{ threadId: "T", peer: "peer", mode: "fromChildPlain" }]);
    child.transaction(() => child.markRepair("U", "peer", "fromRoot", 1_000));
    expect(child.expireRepairs(Date.now() - 1)).toBe(1);
    expect(child.repairMarks().map((m) => m.threadId)).toEqual(["T"]);
  });

  it("an empty answer below position 1 without `none` keeps the mark", async () => {
    const child = open("c1");
    child.transaction(() => child.markRepair("T", "root", "fromRoot"));
    // A peer that answers every history request with an empty done, never `none`.
    const l = memoryLink();
    l.a.handleSync("log/page", (params, _p, reply) => reply({ gen: params.gen, id: "L", after: params.after, upTo: params.after + 1, entries: [{ pos: 1, originHost: "root", originSeq: null, env: replied("T", "root") }], done: true }));
    l.a.handleSync("log/prior", (params, _p, reply) => reply({ gen: params.gen, threadId: params.threadId, entries: [], done: true }));
    const r = new LogReceiver({ store: child, apply: logApply(child), wouldOrphan: logWouldOrphan(child), classify: () => ({ kind: "retry", reason: "x", poison: false }), retryMs: 50 });
    cleanups.push(() => { r.stop(); l.a.closed(); });
    const recv = r.attach(l.b, "root", "fromRoot");
    await waitFor(() => recv.unresolved.has("T"));
    expect(child.repairMarked("T")).toBe(true);
  });

  it("a mark left by a cut repair survives the peer's new log id: from 0, T's next row repairs it from the new log", async () => {
    const child = open("c1");
    // After a crash mid-repair: T exists with its creation only, marked, the position under another log.
    child.putThread(threadMeta(child, "T", "c1"));
    child.appendEvent(child.threadFile("T", 1), at(created("T", "c1"), 1));
    child.transaction(() => {
      child.markRepair("T", "root", "fromRoot");
      child.logReceived.put({ peer: "root", logId: "the-old-log", mode: "fromRoot", epochN: 1, epochRun: "r", pos: 2 ** 32 + 50, priorCursor: null, ownOrigin: false });
    });
    const root = open("root", true);
    commit(root, at(created("T", "c1"), 1), at(replied("T", "root", "r1"), 2), at(replied("T", "c2", "r2"), 3), at(replied("T", "root", "r3"), 4));
    const w = connect(root, child);
    await waitFor(() => w.recv.state === "live" && texts(child, "T").length === 4, 5000);
    expect(texts(child, "T")).toEqual(["order.created", "r1", "r2", "r3"]);
    expect(w.recv.record.logId).toBe(root.logIdentity().id);
    expect(priors(w).length).toBeGreaterThan(0);
    expect(child.repairMarked("T")).toBe(false);
  });

  it("a history over 4 MiB is fetched over two rounds, the page asked again in between", async () => {
    const root = open("root", true);
    const child = open("c1");
    commit(root, at(created("T", "c1"), 1));
    for (let i = 1; i <= 8; i++) commit(root, at(replied("T", "root", `${i}:${big}`), 1 + i));
    // The child held T (its position past it), then pruned it.
    child.putThread(threadMeta(child, "T", "c1"));
    for (const e of root.readEvents(root.threadFile("T", 1))) child.appendEvent(child.threadFile("T", 1), e);
    const w = connect(root, child);
    await waitFor(() => w.recv.state === "live");
    child.deleteThreads([child.threads.get("T")!]);
    commit(root, at(replied("T", "root", "new"), Date.now() + 1000));
    await waitFor(() => texts(child, "T").includes("new") && w.recv.state === "live", 10_000);
    expect(texts(child, "T")).toHaveLength(10);
    // prior… page prior… page: the round stopped at the budget and the next one went on from its cursor.
    const methods = w.calls.map((c) => c.method);
    const firstPrior = methods.indexOf("log/prior");
    const secondRound = methods.indexOf("log/prior", methods.indexOf("log/page", firstPrior));
    expect(secondRound).toBeGreaterThan(firstPrior);
    expect(w.calls[secondRound]!.params.cursor).toBeDefined();
  });

  it("a repair that does not finish shows on the inbound link (`repairing`)", async () => {
    const child = open("c1");
    const l = memoryLink();
    l.a.handleSync("log/page", (params, _p, reply) => reply({ gen: params.gen, id: "L", after: params.after, upTo: params.after + 1, entries: [{ pos: 1, originHost: "root", originSeq: null, env: replied("T", "root") }], done: true }));
    // The history request is never answered.
    l.a.handleSync("log/prior", () => {});
    let clock = 1_000;
    const r = new LogReceiver({ store: child, apply: logApply(child), wouldOrphan: logWouldOrphan(child), classify: () => ({ kind: "retry", reason: "x", poison: false }), now: () => clock });
    cleanups.push(() => { r.stop(); l.a.closed(); });
    r.attach(l.b, "root", "fromRoot");
    await waitFor(() => r.health()[0]?.repairing !== undefined);
    clock += 61_000;
    expect(r.health()[0]).toMatchObject({ state: "paging", stalled: true, repairing: { threads: 1, sinceMs: 61_000 } });
  });

  it(`no new repair starts past ${REPAIR_MAX} marks; the orphan keeps the position`, async () => {
    const root = open("root", true);
    const child = open("c1");
    child.transaction(() => { for (let i = 0; i < REPAIR_MAX; i++) child.markRepair(`M${i}`, "x", "fromRoot"); });
    // c1's own creation, which it no longer has: the Root's row after it is an orphan.
    commit(root, created("T", "c1"), replied("T", "root", "after"));
    const w = connect(root, child, { pastFirstRound: true });
    await new Promise((r) => setTimeout(r, 300));
    expect(priors(w)).toHaveLength(0);
    expect(w.recv.state).toBe("paging");
    expect(child.threads.exists("T")).toBe(false);
  });
});

const daemons = useCleanup();

describe("a TLS child receiving from the Root (#319 v16 §4.5 rev.9 CRIT-A, N38)", () => {
  it("after the child pruned T, an Agent's reply in T is an orphan — not staged, not refused — and T is repaired", async () => {
    const timing = { ...FAST, linkConnectTimeoutMs: 2000, ackTimeoutMs: 30_000, heartbeatIntervalMs: 2_000 };
    const temp = tempDir(daemons, "cafe-log-orphan-tls-");
    const root = await startDaemon("oroot", { mode: "root", timing, home: mkdtempSync(join(temp, "root-")), config: { security: { mode: "tls", tls: { port: 0 } } } });
    daemons.push(root.stop);
    const child = await startEnrolledChild(root, "ochild", { timing, home: mkdtempSync(join(temp, "child-")) });
    daemons.push(child.stop);
    await waitFor(() => child.daemon.rootOnline, 10_000);
    let release!: () => void;
    const go = new Promise<void>((r) => { release = r; });
    let handle: OrderHandle | undefined;
    const rw = await barista(root.addr, identity("rw"), async (h) => {
      handle = h;
      await h.ack();
      await go;
      await h.reply("written after the child pruned T");
    });
    daemons.push(() => rw.client.close());
    await waitFor(() => child.daemon.registry.all().some((r) => r.name === "rw"));
    const c = await customer(child.addr);
    daemons.push(() => c.close());
    const res = await c.ask({ body: "question", to: "rw" });
    await waitFor(() => !!handle && child.daemon.thread(res.threadId)?.meta.status === "working", 10_000);
    // The child prunes T while the Order is out (as a sweep of a stale copy would).
    const d = child.daemon as unknown as { metaOf(id: string): unknown; removeThreads(m: unknown[]): number };
    d.removeThreads([d.metaOf(res.threadId)]);
    expect(child.daemon.thread(res.threadId)).toBeUndefined();
    release();
    await waitFor(() => child.daemon.thread(res.threadId)?.meta.replies.some((r) => r.text === "written after the child pruned T") === true, 15_000);
    const types = child.daemon.store.readEvents(child.daemon.thread(res.threadId)!.meta.file).map((e) => e.event.type);
    expect(types[0]).toBe("order.created");
    expect(child.daemon.store.pending.list(res.threadId)).toEqual([]);
    expect(child.daemon.replicationHealth().skipped.bad_identity ?? 0).toBe(0);
  }, 40_000);
});

describe("a Root receiving from a plaintext child (#319 v16 §4.5, N38, fromChildPlain)", () => {
  it("after the Root pruned T, the child's reply in T is an orphan; the Root fetches T's history from the child, its own creation too", async () => {
    const timing = { ...FAST, ackTimeoutMs: 30_000, heartbeatIntervalMs: 2_000 };
    const root = await startDaemon("proot", { mode: "root", timing });
    daemons.push(root.stop);
    const child = await startDaemon("pchild", { timing, config: { root: root.addr } });
    daemons.push(child.stop);
    await waitFor(() => child.daemon.rootOnline, 10_000);
    let release!: () => void;
    const go = new Promise<void>((r) => { release = r; });
    let handle: OrderHandle | undefined;
    const cw = await barista(child.addr, identity("cw"), async (h) => {
      handle = h;
      await h.ack();
      await go;
      await h.reply("written after the Root pruned T");
    });
    daemons.push(() => cw.client.close());
    await waitFor(() => root.daemon.registry.all().some((r) => r.name === "cw"));
    const c = await customer(root.addr);
    daemons.push(() => c.close());
    const res = await c.ask({ body: "question", to: "cw" });
    await waitFor(() => !!handle && root.daemon.thread(res.threadId)?.meta.status === "working" && !!child.daemon.thread(res.threadId), 10_000);
    const creation = root.daemon.thread(res.threadId)!.events.find((e) => e.event.type === "order.created")!.eventId;
    // The Root prunes T while the Order is out.
    const d = root.daemon as unknown as { metaOf(id: string): unknown; removeThreads(m: unknown[]): number };
    d.removeThreads([d.metaOf(res.threadId)]);
    expect(root.daemon.thread(res.threadId)).toBeUndefined();
    release();
    await waitFor(() => root.daemon.thread(res.threadId)?.meta.replies.some((r) => r.text === "written after the Root pruned T") === true, 15_000);
    const ids = root.daemon.store.readEvents(root.daemon.thread(res.threadId)!.meta.file).map((e) => e.eventId);
    // The Root's own creation came back from the child, first.
    expect(ids[0]).toBe(creation);
    const inbound = root.daemon.replicationHealth().links.inbound.find((l) => l.mode === "fromChildPlain");
    expect(inbound).toMatchObject({ state: "live", stalled: false });
    expect(root.daemon.store.threadRepairs.count()).toBe(0);
  }, 40_000);
});

describe("a crash in the middle of a repair, then a role swap (#319 v16 §4.5 rev.9 CRIT-B, N46)", () => {
  it("the mark written under the old mode moves to the new one on restart, and the repair completes there", async () => {
    const big = "c".repeat(600 * 1024);
    // P: a plaintext child of c1 (the Root) first; T's history is long (several pieces).
    const p = open("root", true);
    const home = tempDir(cleanups, "cafe-log-orphan-swap-");
    let c1 = open("c1", true, home);
    commit(p, at(created("T", "c1"), 1));
    for (let i = 1; i <= 5; i++) commit(p, at(replied("T", "root", `${i}:${big}`), 1 + i));
    c1.putThread(threadMeta(c1, "T", "c1"));
    c1.appendEvent(c1.threadFile("T", 1), at(created("T", "c1"), 1));
    c1.deleteThreads([c1.threads.get("T")!]);
    commit(p, at(replied("T", "root", "new"), Date.now() + 1000));
    const w = await connectDuringRepair(p, c1, 1, { mode: "fromChildPlain", self: ["root", "root"], peer: ["c1", "c1"], peerKey: "root" });
    expect(historyPieces(c1)).toEqual(["order.created", "1"]);
    expect(c1.repairMarks()).toEqual([{ threadId: "T", peer: "root", mode: "fromChildPlain" }]);
    // Crash mid-repair: the connection drops, nothing more is written, the Store opens again.
    w.r.detach(w.l.b);
    w.l.a.close();
    c1.close();
    c1 = open("c1", false, home);
    expect(c1.repairMarks()).toEqual([{ threadId: "T", peer: "root", mode: "fromChildPlain" }]);
    // Roles swap: P is the Root now and c1 reads it `fromRoot`.
    const again = connect(p, c1, { mode: "fromRoot", self: ["root", "root"], peer: ["c1", "c1"], peerKey: "root" });
    expect(c1.repairMarks()).toEqual([{ threadId: "T", peer: "root", mode: "fromRoot" }]);
    await waitFor(() => texts(c1, "T").includes("new") && again.recv.state === "live", 10_000);
    expect(historyPieces(c1)).toEqual(["order.created", "1", "2", "3", "4", "5", "new"]);
    expect(c1.threadRepairs.count()).toBe(0);
    expect(priors(again).length).toBeGreaterThan(0);
    expect(priors(again).every((c) => c.params.mode === "fromRoot")).toBe(true);
  });
});
