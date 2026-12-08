import { describe, expect, it } from "vitest";
import type { Peer } from "@cafe/protocol/peer";
import { LinkTable, type DirectLink } from "../packages/daemon/src/services/link-table.ts";

/** Round 92 (#319 v9 S6b, spec §4.4 invariants ③④, review I1/I2/M4). */
function table() {
  const kv = new Map<string, unknown>();
  const writes: unknown[] = [];
  const t = new LinkTable({ kv: { get: <T>(k: string) => kv.get(k) as T | undefined, set: (k, v) => { writes.push(v); kv.set(k, v); } }, idleMs: () => 1000 });
  return { t, kv, writes };
}
const peer = (host: string, closed = false) => ({ meta: { host }, isClosed: closed }) as unknown as Peer;
const link = (p: Peer, lastUsed = 0) => { const closes = { n: 0 }; return { l: { peer: p, ws: { close: () => { closes.n++; } }, lastUsed } as unknown as DirectLink, closes }; };

describe("LinkTable (#319 v9 S6b)", () => {
  it("a stale socket closing does not evict the link that replaced it (I1)", () => {
    const { t } = table();
    const old = peer("h"), fresh = peer("h");
    t.set("h", link(old).l);
    t.set("h", link(fresh).l);
    t.deleteIf("h", old);
    expect(t.get("h")?.peer).toBe(fresh);
    t.touch(old);
    expect(t.get("h")?.lastUsed).toBe(0);
    t.touch(fresh);
    expect(t.get("h")!.lastUsed).toBeGreaterThan(0);
    t.deleteIf("h", fresh);
    expect(t.get("h")).toBeUndefined();
  });

  it("drop removes a peer from every Thread and deletes emptied keys; sweep closes only idle links", () => {
    const { t } = table();
    const a = peer("a"), b = peer("b");
    t.join("t1", a); t.join("t1", b); t.join("t2", a);
    t.drop(a);
    expect([...t.peersOf("t1")!]).toEqual([b]);
    expect(t.peersOf("t2")).toBeUndefined();
    const idle = link(a, 0), busy = link(b, 5000);
    t.set("a", idle.l); t.set("b", busy.l);
    t.sweep(5500);
    expect(idle.closes.n).toBe(1);
    expect(busy.closes.n).toBe(0);
    expect(t.get("a")).toBeUndefined();
    expect(t.firstOpen()).toBe(b);
  });

  it("writes peerUrls only on change; forgetUrl returns the address and writes once (I2)", () => {
    const { t, writes, kv } = table();
    t.learnUrls([{ host: "me", url: "ws://m:1" }, { host: "x", url: "ws://x:1" }, { host: "y" }], "me");
    t.learnUrls([{ host: "x", url: "ws://x:1" }], "me");
    expect(writes).toHaveLength(1);
    expect(kv.get("peerUrls")).toEqual({ x: "ws://x:1" });
    expect(t.forgetUrl("nobody")).toBeUndefined();
    expect(t.forgetUrl("x")).toBe("ws://x:1");
    expect(writes).toHaveLength(2);
    expect(t.hasUrl("x")).toBe(false);
  });

  it("shares one dial per Host and clears it when the dial settles (M4)", async () => {
    const { t } = table();
    let resolve!: (p: Peer) => void;
    const tracked = t.track("h", new Promise<Peer>((r) => { resolve = r; }));
    expect(t.pending("h")).toBe(tracked);
    resolve(peer("h"));
    await tracked;
    expect(t.pending("h")).toBeUndefined();
  });

  it("dropHost closes the link whichever it is", () => {
    const { t } = table();
    const x = link(peer("h"));
    t.set("h", x.l);
    t.dropHost("h");
    t.dropHost("h");
    expect(x.closes.n).toBe(1);
    expect(t.get("h")).toBeUndefined();
  });
});
