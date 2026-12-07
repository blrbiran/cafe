import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FAST } from "./helpers.ts";
import { startDaemon } from "./helpers.ts";

/**
 * Round 91 (#319 v8): a daemon stopped while a replication flush is in flight must not touch the
 * closed Store.
 *
 * The bug was reproducible only under concurrency: the replication/direct-link/e2e suites failed
 * with an unhandled `database is not open` in roughly two of three runs before the fix, while every
 * `it()` stayed green. This drives it end to end: a Root with a lagging child pull, `stop()` called
 * during it, repeated enough times to hit the window.
 *
 * It asserts on `unhandledRejection`, which is what the suite printed; a throw inside the flush is
 * swallowed by the flush's own catch, so an assertion on the returned promise would not see it.
 *
 * Honest scope: this does NOT reproduce the race every run. Without the guard it still passed here,
 * because whether `stop()` lands inside the await depends on machine timing; the reliable evidence
 * for the fix was the loop (`replication-cursor` + `direct-links` + `e2e`, 4 of 6 runs failed
 * before, 13 consecutive runs clean after). What this test does buy is a cheap, deterministic guard
 * against the *shape* regressing: a stop during a live replication flush must stay silent.
 */

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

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
        // Stop the Root while its 2 s replication retry may be in flight, then stop the child.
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
