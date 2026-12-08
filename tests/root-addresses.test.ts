import { describe, expect, it } from "vitest";
import { DISCOVERY_MAX_TRIES, DISCOVERY_MIN_MS, RootAddresses } from "../packages/daemon/src/services/root-addresses.ts";

/** Round 92 (#319 v9 S6a, spec §4.4 invariants ①②, review I5/I6). */
function book(saved: Record<string, unknown> = {}) {
  const kv = new Map<string, unknown>(Object.entries(saved));
  const writes: string[] = [];
  const r = new RootAddresses({ kv: { get: <T>(k: string) => kv.get(k) as T | undefined, set: (k, v) => { writes.push(k); kv.set(k, v); } } });
  r.load();
  return { r, kv, writes };
}

describe("RootAddresses (#319 v9 S6a)", () => {
  it("orders candidates configured → last → learned, deduplicated", () => {
    const { r } = book({ lastRoot: "b:1", rootAddresses: ["c:1", "a:1"] });
    expect(r.candidates("a:1")).toEqual(["a:1", "b:1", "c:1"]);
    expect(r.candidates(undefined)).toEqual(["b:1", "c:1", "a:1"]);
  });

  it("remembers only host:port, newest first, at most 8, and writes kv only on change", () => {
    const { r, writes } = book();
    r.remember(["bad", "x:1", "x:1"]);
    r.remember(["x:1"]);
    expect(writes).toEqual(["rootAddresses"]);
    r.remember(Array.from({ length: 12 }, (_, i) => `h${i}:1`));
    expect(r.candidates(undefined)).toHaveLength(8);
    expect(r.candidates(undefined)[0]).toBe("h0:1");
  });

  it("rotates on failure, asks for rediscovery every max(2, 2n) failures, and connected/reset start over", () => {
    const { r, kv } = book();
    const list = ["a:1", "b:1"];
    expect(r.pick(list, "z:1")).toBe("a:1");
    expect([1, 2, 3, 4].map(() => r.failed(list.length))).toEqual([false, false, false, true]);
    r.failed(list.length);
    expect(r.pick(list, "z:1")).toBe("b:1");
    r.connected("b:1");
    expect(r.pick(list, "z:1")).toBe("a:1");
    expect(kv.get("lastRoot")).toBe("b:1");
    r.failed(2);
    r.resetRotation();
    expect(r.pick(list, "z:1")).toBe("a:1");
    expect(r.pick([], "z:1")).toBe("z:1");
  });

  it("spends a discovery try only past the rate limit, and stops at the cap", () => {
    const { r } = book();
    let now = 1_000_000;
    expect(r.mayDiscover(now)).toBe(true);
    expect(r.mayDiscover(now + 1)).toBe(false);
    let granted = 1;
    for (let i = 0; i < 20; i++) { now += 10 * DISCOVERY_MIN_MS; if (r.mayDiscover(now)) granted++; }
    expect(granted).toBe(DISCOVERY_MAX_TRIES);
    r.connected("a:1");
    expect(r.mayDiscover(now + 10 * DISCOVERY_MIN_MS)).toBe(true);
  });
});
