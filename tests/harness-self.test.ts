import { afterEach, describe, expect, it } from "vitest";
import { rootChild, restartableRoot, tmpHome } from "./harness/pair.ts";
import { identity, barista } from "./helpers.ts";

/**
 * Round 91 (#319 v8 F1): the shared pair/restart harness does what the hand-rolled copies do.
 *
 * These are not new behaviours — they are the same ones the e2e and replication suites already
 * assert against their own copies of this setup. The test exists so the harness itself cannot rot:
 * if `rootChild` stopped wiring `root`, every suite that migrates to it would start failing for a
 * reason that has nothing to do with what it is testing.
 */

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

describe("the shared test harness (#319 v8 F1)", () => {
  it("tmpHome creates a home that is removed on demand", () => {
    const { home, remove } = tmpHome("cafe-harness-");
    cleanups.push(remove);
    expect(home).toContain("cafe-harness-");
    remove();
  });

  it("rootChild gives a child that has joined the root and can serve an order", async () => {
    const pair = await rootChild();
    cleanups.push(pair.close);
    expect(pair.root.daemon.isRoot).toBe(true);
    expect(pair.child.daemon.isRoot).toBe(false);
    // The child should have learned the root's address through the config.
    await new Promise((r) => setTimeout(r, 300));
    expect(pair.child.daemon.rootOnline).toBe(true);
    const a = await barista(pair.child.addr, identity("worker", { tags: ["invoice"] }));
    cleanups.push(() => a.client.close());
  });

  it("restartableRoot keeps the same home and address across a restart", async () => {
    const root = await restartableRoot();
    cleanups.push(root.close);
    const addr = root.current().addr;
    await root.restart();
    expect(root.current().addr).toBe(addr);
    expect(root.current().home).toBe(root.home);
  });
});
