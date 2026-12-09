import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import type { Store } from "../packages/daemon/src/store.ts";
import { N_POS } from "../packages/daemon/src/links/sender.ts";
import { tempDir } from "./helpers.ts";
import { openStore } from "./harness/store.ts";
import { commit, created, page, positions, replied, sender, wire } from "./harness/log.ts";

/**
 * #319 v16 §4.4, N39: a page is one scan statement read under a time budget (injected clock: one row
 * costs 1/128 ms, so a 5 ms page scans exactly 640 rows), returns at most 500 entries, and moves the
 * position to the last rowid scanned even with no entries; `fromRoot` relevance is `since` alone,
 * probed once per Thread per page, without touching the commit path's cache; rows from before
 * Round 86 (no `origin_host`) are shipped under `COALESCE(origin_host, event_host_id, host)`.
 */
const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

function rootStore(): { store: Store; home: string } {
  const home = tempDir(cleanups, "cafe-log-paging-");
  const store = openStore(home, { host: "root" });
  store.prepareThreadHosts(true);
  cleanups.push(() => store.close());
  return { store, home };
}

/**
 * A clock that advances 1/128 ms per read (exact in binary, unlike 5 µs): with a read per row, a 5 ms
 * page is exactly 640 rows on any machine.
 */
const ROWS_PER_PAGE = 640;
function rowClock() {
  let t = 0;
  return { now: () => (t += 1 / 128), clockEvery: 1 };
}

/** Write `count` rows in Threads no child takes part in, `per` rows per commit. */
function unrelated(store: Store, count: number, per = 500): void {
  for (let i = 0; i < count; i += per) {
    const envs = [];
    for (let j = i; j < Math.min(count, i + per); j++) envs.push(j % 50 === 0 ? created(`u${j}`, "root") : replied(`u${j - (j % 50)}`, "root"));
    commit(store, ...envs);
  }
}

describe("log/page scan budget and relevance (#319 v16 §4.4, N39)", () => {
  it("bootstraps a peer in one Thread of a long log in ceil(rows/640) pages, 0-entry pages moving the position", () => {
    const { store } = rootStore();
    // c1 created T (its own row is never sent back); the Root's two replies are for it.
    commit(store, created("T", "c1"), replied("T", "root"), replied("T", "root"));
    unrelated(store, 10_000);
    const s = sender(store, ["root", "root"], rowClock());
    const { peer } = wire();
    s.attach(peer, "fromRoot", ["c1", "c1"]);
    const probes: string[] = [];
    const since = store.logScan.sinceOf.bind(store.logScan);
    store.logScan.sinceOf = (threadId, keys) => { probes.push(threadId); return since(threadId, keys); };
    let after = 0;
    let pages = 0;
    const got: number[] = [];
    for (;;) {
      probes.length = 0;
      const p = page(s, peer, { mode: "fromRoot", after, id: after ? store.logIdentity().id : undefined, epoch: after ? store.logIdentity().epoch : undefined });
      pages++;
      // At most one `since` probe per distinct Thread of the page.
      expect(new Set(probes).size).toBe(probes.length);
      expect(p.upTo).toBeGreaterThanOrEqual(after);
      got.push(...positions(p));
      after = p.upTo;
      if (p.done) break;
      if (p.after) expect(p.upTo - p.after).toBe(ROWS_PER_PAGE);
    }
    expect(pages).toBe(Math.ceil(10_003 / ROWS_PER_PAGE));
    expect(got).toHaveLength(2);
    expect(s.link(peer)!.state).toBe("live");
    expect(s.link(peer)!.sentUpTo).toBe(after);
  });

  it("stops at 500 entries, the position at the 500th", () => {
    const { store } = rootStore();
    commit(store, created("T", "c1"));
    for (let i = 0; i < 3; i++) commit(store, ...Array.from({ length: 300 }, () => replied("T", "root")));
    // The injected clock stands still: only the entry cap ends the page, on any machine (the real
    // 5 ms budget made this flaky under load).
    const s = sender(store, ["root", "root"], { now: () => 0 });
    const { peer } = wire();
    s.attach(peer, "fromRoot", ["c1", "c1"]);
    const first = page(s, peer, { mode: "fromRoot", after: 0 });
    expect(first.entries).toHaveLength(500);
    expect(first.done).toBe(false);
    expect(first.upTo).toBe(first.entries[499].pos);
    const second = page(s, peer, { mode: "fromRoot", after: first.upTo, id: first.id, epoch: first.epoch });
    expect(second.entries).toHaveLength(400);
    expect(second.done).toBe(true);
  });

  it("leaves the relevance cache as it was", () => {
    const { store } = rootStore();
    commit(store, created("T", "c1"), replied("T", "root"));
    store.threadHosts.invalidateAll();
    const s = sender(store, ["root", "root"]);
    const { peer } = wire();
    s.attach(peer, "fromRoot", ["c1", "c1"]);
    const p = page(s, peer, { mode: "fromRoot", after: 0 });
    expect(positions(p)).toHaveLength(1);
    expect(store.threadHosts.cached("T")).toBeUndefined();
  });

  it("ships rows written before Round 86 (no origin_host) under event_host_id or host", () => {
    const { store, home } = rootStore();
    commit(store, created("T", "c1"), replied("T", "root"), { ...replied("T", "root"), eventHostId: "HOSTID-root" } as never);
    const raw = new DatabaseSync(join(home, "cafe.db"));
    raw.exec("UPDATE events SET origin_host = NULL");
    raw.close();
    const s = sender(store, ["root", "root"]);
    const { peer } = wire();
    s.attach(peer, "fromRoot", ["c1", "c1"]);
    const p = page(s, peer, { mode: "fromRoot", after: 0 });
    expect(p.entries.map((e: { originHost: string }) => e.originHost)).toEqual(["root", "HOSTID-root"]);
  });

  it(`a live peer trailing by more than N_POS (${N_POS}) rowids gets a position-only frame; a reconnect then pages at most twice`, () => {
    const { store } = rootStore();
    commit(store, created("T", "c1"), replied("T", "root"));
    const s = sender(store, ["root", "root"], rowClock());
    store.onCommitted = (journal, relevance) => s.onCommitted(journal, relevance);
    const { peer, frames } = wire();
    s.attach(peer, "fromRoot", ["c1", "c1"]);
    const first = page(s, peer, { mode: "fromRoot", after: 0 });
    expect(first.done).toBe(true);
    let pos = first.upTo;
    // 5000 unrelated rows, one commit each 10 rows.
    unrelated(store, 5000, 10);
    for (const f of frames()) {
      expect(f.method).toBe("log/append");
      expect(f.params.entries).toEqual([]);
      expect(f.params.after).toBe(pos);
      pos = f.params.upTo;
    }
    expect(frames().length).toBeGreaterThanOrEqual(4);
    expect(store.logIdentity().epoch).toBeDefined();
    // The link drops; the receiver pages from its position.
    s.detach(peer);
    const again = wire();
    s.attach(again.peer, "fromRoot", ["c1", "c1"]);
    let after = pos;
    let pages = 0;
    for (;;) {
      const p = page(s, again.peer, { mode: "fromRoot", after, id: first.id, epoch: store.logIdentity().epoch });
      pages++;
      after = p.upTo;
      if (p.done) break;
    }
    expect(pages).toBeLessThanOrEqual(2);
  });

  it("a child's page carries only the relevant rows' JSON (TLS: own hostId; plaintext: not the Root's)", () => {
    const home = tempDir(cleanups, "cafe-log-child-");
    const store = openStore(home, { host: "c1" });
    cleanups.push(() => store.close());
    commit(store, { ...created("T", "c1"), eventHostId: "ID-c1" } as never, created("U", "c1"), replied("T", "root"), replied("T", "c2"));
    const tls = sender(store, ["c1", "ID-c1"]);
    const a = wire();
    tls.attach(a.peer, "fromChildTls", ["root", "ID-root"]);
    // `includeOwnOrigin` is ignored by a TLS child (§4.2).
    expect(page(tls, a.peer, { mode: "fromChildTls", after: 0, includeOwnOrigin: true }).entries.map((e: { originHost: string }) => e.originHost)).toEqual(["ID-c1"]);
    const plain = sender(store, ["c1", "c1"]);
    const b = wire();
    plain.attach(b.peer, "fromChildPlain", ["root", "root"]);
    const p = page(plain, b.peer, { mode: "fromChildPlain", after: 0 });
    expect(p.entries.map((e: { originHost: string }) => e.originHost)).toEqual(["ID-c1", "c1", "c2"]);
    expect(page(plain, b.peer, { mode: "fromChildPlain", after: 0, includeOwnOrigin: true }).entries).toHaveLength(4);
  });
});
