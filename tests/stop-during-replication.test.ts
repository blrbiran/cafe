import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { startDaemon, useCleanup } from "./helpers.ts";

/**
 * Round 91 (#319 v8): a daemon stopped while replication work is in flight must not touch the closed
 * Store. Protocol 4's hazard was the pull loop's awaits; #319 v16 (protocol 5) has no pull, but a
 * link's paging and its position writes still run around `stop()` — a page answered or applied after
 * the Store closed, a position flush timer, a retry. This drives it end to end: a Root and a child
 * whose links are paging, `stop()` called meanwhile, repeated to hit the window.
 *
 * It asserts on `unhandledRejection` (and nothing thrown into the void), which is what the suites
 * printed when the shape regressed. Honest scope: whether `stop()` lands inside the window depends on
 * machine timing; what this buys is a cheap guard against the shape regressing.
 */

const cleanups = useCleanup();

describe("stopping a daemon mid-replication (#319 v8)", () => {
  it("never throws an unhandled rejection across repeated stop-during-flush", async () => {
    const uncaught: unknown[] = [];
    const onRejection = (err: unknown) => uncaught.push(err);
    process.on("unhandledRejection", onRejection);
    try {
      for (let round = 0; round < 6; round++) {
        const home = mkdtempSync(join(tmpdir(), "cafe-stop-repl-"));
        const root = await startDaemon("root", { mode: "root", home });
        cleanups.push(() => rmSync(home, { recursive: true, force: true }));
        const child = await startDaemon("child", { home: mkdtempSync(join(tmpdir(), "cafe-stop-repl-child-")), config: { root: root.addr } });
        cleanups.push(child.stop);
        // Stop the Root while the links may still be paging, then stop the child.
        await new Promise((r) => setTimeout(r, 300));
        await root.stop();
        await child.stop();
      }
      // A second of settling, so a rejection queued after the last stop is still observed.
      await new Promise((r) => setTimeout(r, 1000));
      expect(uncaught.map(String)).toEqual([]);
    } finally {
      process.off("unhandledRejection", onRejection);
    }
  }, 60_000);
});
