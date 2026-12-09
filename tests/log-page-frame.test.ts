import { afterEach, describe, expect, it } from "vitest";
import type { Store } from "../packages/daemon/src/store.ts";
import { tempDir } from "./helpers.ts";
import { openStore } from "./harness/store.ts";
import { commit, created, page, positions, replied, sender, wire } from "./harness/log.ts";

/**
 * #319 v16 §4.2, §4.3, N5 (and N12): frames and pages choose rows with one relevance rule. For one
 * peer and one rowid range, the page's entries contain the frames' — the only extra rows are those a
 * plaintext child's frames skip because they came down from the Root (`via` the uplink), which the
 * Root holds. A Host made relevant inside a commit gets that commit's rows from its `since` on only
 * (earlier rows are history: `prior`, step 3), never a row it wrote itself.
 */
const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

function open(host: string, root: boolean): Store {
  const store = openStore(tempDir(cleanups, `cafe-log-n5-${host}-`), { host });
  if (root) store.prepareThreadHosts(true);
  cleanups.push(() => store.close());
  return store;
}

describe("page ⊇ frame (#319 v16 N5, N12)", () => {
  it("fromRoot: the frames' entries are the page's over the same range; rows before a join in its commit are not entries", () => {
    const store = open("root", true);
    const s = sender(store, ["root", "ID-root"]);
    store.onCommitted = (journal, relevance) => s.onCommitted(journal, relevance);
    const { peer, frames } = wire();
    s.attach(peer, "fromRoot", ["c1", "ID-c1"]);
    const start = page(s, peer, { mode: "fromRoot", after: 0 });
    expect(start.done).toBe(true);
    commit(store, created("T", "c1"));
    commit(store, replied("T", "root"), created("U", "root"), replied("U", "root"));
    // One commit: a Root reply in V, then c1's reply (it makes c1 relevant from its rowid), then one more.
    commit(store, created("V", "root"), replied("V", "root", "before the join"), replied("V", "c1"), replied("V", "root", "after the join"));
    commit(store, replied("T", "c2"));
    const framed = frames().flatMap((f) => positions(f.params));
    // Contiguous frames: each `after` is the previous `upTo`.
    let at = start.upTo;
    for (const f of frames()) {
      expect(f.params.after).toBe(at);
      at = f.params.upTo;
    }
    const full = page(s, wire().peer, { mode: "fromRoot", after: 0 });
    // A second peer object has no link: attach it to read the whole log.
    const reader = wire();
    s.attach(reader.peer, "fromRoot", ["c1", "ID-c1"]);
    const all = page(s, reader.peer, { mode: "fromRoot", after: 0 });
    expect(full).toBeUndefined();
    expect(positions(all)).toEqual(framed);
    const texts = all.entries.map((e: { env: { event: { text?: string; type: string }; host: string } }) => `${e.env.host}:${e.env.event.text ?? e.env.event.type}`);
    // Never c1's own rows (N12); not V's reply written before c1 joined (step 3 sends it as `prior`).
    expect(texts).toEqual(["root:a", "root:after the join", "c2:a"]);
  });

  it("fromChildPlain: frames skip the rows that came down from the Root; the page has them too, nothing else more", () => {
    const store = open("c1", false);
    const s = sender(store, ["c1", "c1"]);
    store.onCommitted = (journal, relevance) => s.onCommitted(journal, relevance);
    const { peer, frames } = wire();
    s.attach(peer, "fromChildPlain", ["root", "root"]);
    expect(page(s, peer, { mode: "fromChildPlain", after: 0 }).done).toBe(true);
    commit(store, created("T", "c1"), replied("T", "root"));
    // c2's reply, received from the Root over the uplink.
    const relayed = replied("T", "c2");
    store.receiving = { eventId: relayed.eventId, via: peer };
    commit(store, relayed, replied("T", "c1"));
    store.receiving = undefined;
    // c3's reply over a direct link: not from the Root, so it is shipped.
    const direct = replied("T", "c3");
    store.receiving = { eventId: direct.eventId, via: {} };
    commit(store, direct);
    store.receiving = undefined;
    const framed = frames().flatMap((f) => f.params.entries.map((e: { originHost: string }) => e.originHost));
    expect(framed).toEqual(["c1", "c1", "c3"]);
    const reader = wire();
    s.attach(reader.peer, "fromChildPlain", ["root", "root"]);
    const all = page(s, reader.peer, { mode: "fromChildPlain", after: 0 }).entries.map((e: { originHost: string }) => e.originHost);
    expect(all).toEqual(["c1", "c2", "c1", "c3"]);
  });

  it("a commit with nothing for the peer sends no frame and leaves its position", () => {
    const store = open("root", true);
    const s = sender(store, ["root", "root"]);
    store.onCommitted = (journal, relevance) => s.onCommitted(journal, relevance);
    const { peer, frames } = wire();
    s.attach(peer, "fromRoot", ["c1", "c1"]);
    // A position in this epoch (from 0, the first commit's rows are a new epoch: a position frame).
    commit(store, created("X", "root"));
    const start = page(s, peer, { mode: "fromRoot", after: 0 });
    commit(store, created("U", "root"), replied("U", "root"));
    expect(frames()).toEqual([]);
    expect(s.link(peer)!.sentUpTo).toBe(start.upTo);
  });

  it("splits a commit past 1 MiB into frames that chain after/upTo, the last one ending at the commit", () => {
    const store = open("root", true);
    const s = sender(store, ["root", "root"]);
    store.onCommitted = (journal, relevance) => s.onCommitted(journal, relevance);
    const { peer, frames } = wire();
    s.attach(peer, "fromRoot", ["c1", "c1"]);
    commit(store, created("T", "c1"));
    page(s, peer, { mode: "fromRoot", after: 0 });
    const big = "x".repeat(400 * 1024);
    commit(store, replied("T", "root", big), replied("T", "root", big), replied("T", "root", big), created("U", "root"));
    const f = frames();
    expect(f).toHaveLength(2);
    expect(f[0].params.entries).toHaveLength(2);
    expect(f[1].params.after).toBe(f[0].params.upTo);
    expect(f[0].params.upTo).toBe(f[0].params.entries[1].pos);
    expect(f[1].params.upTo).toBeGreaterThan(f[1].params.entries[0].pos);
  });

  it("a failed commit hook sends every live link a catchup frame", () => {
    const store = open("root", true);
    const s = sender(store, ["root", "root"]);
    const { peer, frames } = wire();
    s.attach(peer, "fromRoot", ["c1", "c1"]);
    page(s, peer, { mode: "fromRoot", after: 0 });
    store.onCommitted = () => { throw new Error("hook bug"); };
    store.onCommitHookFailed = () => s.hookFailed();
    commit(store, created("T", "c1"));
    expect(frames().map((f) => f.params.catchup)).toEqual([true]);
    expect(s.link(peer)!.state).toBe("catchup");
  });
});
