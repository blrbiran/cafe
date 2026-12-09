import { afterEach, describe, expect, it } from "vitest";
import type { Peer } from "@cafe/protocol/peer";
import { LogReceiver } from "../packages/daemon/src/links/receiver.ts";
import type { Store } from "../packages/daemon/src/store.ts";
import { tempDir, waitFor } from "./helpers.ts";
import { openStore } from "./harness/store.ts";
import { commit, created, memoryLink, replied, sender, storeApply } from "./harness/log.ts";

/**
 * #319 v16 §4.6, §4.8 (N40): a bootstrap is paging from position 0. Rows the receiver holds already
 * are found by batched `holds` with `IN` lists of 500, 64, 8 or 1 only (four statement texts), and are
 * never applied (so never remembered in `seen`); each link has at most one request in flight.
 */
const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

function open(host: string, root = false): Store {
  const s = openStore(tempDir(cleanups, `cafe-log-boot-${host}-`), { host });
  if (root) s.prepareThreadHosts(true);
  cleanups.push(() => s.close());
  return s;
}

/** Count each request a peer has in flight; the highest count seen. */
function inflight(peer: Peer): () => number {
  let now = 0;
  let max = 0;
  const original = peer.requestSync.bind(peer);
  peer.requestSync = (method, params, callback, timeoutMs) => {
    max = Math.max(max, ++now);
    original(method, params, (error, result) => { now--; callback(error, result); }, timeoutMs);
  };
  return () => max;
}

function link(root: Store, child: Store, r: LogReceiver, peerKey: string) {
  const l = memoryLink();
  const s = sender(root, [peerKey, peerKey]);
  l.a.handleSync("log/page", (params, _peer, reply) => s.handlePage(l.a, params, reply));
  s.attach(l.a, "fromRoot", ["c1", "c1"]);
  const max = inflight(l.b);
  const recv = r.attach(l.b, peerKey, "fromRoot");
  cleanups.push(() => { r.detach(l.b); l.a.closed(); l.b.closed(); });
  return { recv, max };
}

describe("bootstrap from position 0 (#319 v16 §4.8, N40)", () => {
  it("a bootstrap of held rows applies none and reads them with at most four holds statement texts", async () => {
    const root = open("root", true);
    const child = open("c1");
    const envs = [created("T", "c1"), ...Array.from({ length: 1234 }, (_, i) => replied("T", "root", `r${i}`))];
    for (let i = 0; i < envs.length; i += 100) commit(root, ...envs.slice(i, i + 100));
    const apply = storeApply(child);
    for (const env of envs) apply(env);
    const db = (child.logScan as unknown as { db: { prepare(sql: string): unknown } }).db;
    const prepare = db.prepare.bind(db);
    const texts = new Set<string>();
    db.prepare = (sql: string) => {
      if (sql.startsWith("SELECT event_id AS id FROM events WHERE event_id IN")) texts.add(sql);
      return prepare(sql);
    };
    let applied = 0;
    const r = new LogReceiver({ store: child, apply: (env) => { applied++; return apply(env); }, classify: () => ({ kind: "retry", reason: "x", poison: false }) });
    cleanups.push(() => r.stop());
    const { recv, max } = link(root, child, r, "root");
    await waitFor(() => recv.state === "live", 10_000);
    db.prepare = prepare;
    expect(applied).toBe(0);
    expect(texts.size).toBeGreaterThan(0);
    expect(texts.size).toBeLessThanOrEqual(4);
    expect(max()).toBe(1);
  });

  it("two links bootstrapping at once each keep at most one request in flight", async () => {
    const a = open("root-a", true);
    const b = open("root-b", true);
    const child = open("c1");
    for (const s of [a, b]) {
      commit(s, created(`T-${s === a ? "a" : "b"}`, "c1"));
      for (let i = 0; i < 20; i++) commit(s, replied(`T-${s === a ? "a" : "b"}`, "root", `r${i}`));
    }
    const r = new LogReceiver({ store: child, apply: storeApply(child), classify: () => ({ kind: "retry", reason: "x", poison: false }) });
    cleanups.push(() => r.stop());
    const one = link(a, child, r, "root-a");
    const two = link(b, child, r, "root-b");
    await waitFor(() => one.recv.state === "live" && two.recv.state === "live", 10_000);
    expect(one.max()).toBe(1);
    expect(two.max()).toBe(1);
  });
});
