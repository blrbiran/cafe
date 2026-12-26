import { afterEach, describe, expect, it, vi } from "vitest";
import type { ThreadMeta } from "@cafe/protocol";
import { Retention, type RetentionDeps } from "../packages/daemon/src/services/retention.ts";

/**
 * Round 92 (#319 v9 S2, review M1): the search backfill runs in 200-Thread batches 250 ms apart. The
 * chain used to be an untracked `setTimeout`, so a batch queued before `stop()` ran against the
 * closed Store (only a catch hid it). The service owns the timer now.
 */
afterEach(() => { vi.useRealTimers(); });

function deps(over: Partial<RetentionDeps> = {}) {
  const calls = { needing: 0, pruned: [] as number[], expired: [] as Array<number | undefined> };
  let stopped = false;
  const d: RetentionDeps = {
    store: {
      search: {
        searchIndex: () => ({ hits: [], short: true }),
        threadsNeedingIndex: (limit) => { calls.needing++; return Array.from({ length: limit }, (_, i) => ({ threadId: `t${i}`, file: "/x" }) as ThreadMeta); },
        indexEvent: () => {},
        markSearchBackfilled: () => {},
      },
      threads: { all: () => [], exists: () => false },
      threadIdOfOrder: () => undefined,
      readEvents: () => [],
      backfillParticipants: () => ({ completed: true, scanned: 0 }),
    },
    meta: () => undefined,
    addressOf: (id) => id,
    retentionDays: () => undefined,
    prune: (days) => { calls.pruned.push(days); },
    expirePending: (days) => { calls.expired.push(days); },
    stopped: () => stopped,
    log: () => {},
    ...over,
  };
  return { d, calls, stop: () => { stopped = true; } };
}

describe("Retention service timers (#319 v9 S2)", () => {
  it("does not run a queued backfill batch after stop()", () => {
    vi.useFakeTimers();
    const { d, calls, stop } = deps();
    const r = new Retention(d);
    r.backfillSearchIndex();
    expect(calls.needing).toBe(1);
    vi.advanceTimersByTime(250);
    expect(calls.needing).toBe(2);
    stop();
    r.stop();
    vi.advanceTimersByTime(10_000);
    expect(calls.needing).toBe(2);
  });

  it("schedules the daily prune only when retention.days is set, and stop() clears it", () => {
    vi.useFakeTimers();
    const off = deps();
    new Retention(off.d).start();
    vi.advanceTimersByTime(25 * 3600_000);
    expect(off.calls.pruned).toEqual([]);
    const on = deps({ retentionDays: () => 30 });
    const r = new Retention(on.d);
    r.start();
    vi.advanceTimersByTime(60_000);
    expect(on.calls.pruned).toEqual([30]);
    r.stop();
    vi.advanceTimersByTime(48 * 3600_000);
    expect(on.calls.pruned).toEqual([30]);
  });

  it("N31: expires staged events with the daily prune when retention is on, on its own daily timer when it is off", () => {
    vi.useFakeTimers();
    const off = deps();
    const quiet = new Retention(off.d);
    quiet.start();
    vi.advanceTimersByTime(60_000);
    expect(off.calls.expired).toEqual([undefined]);
    vi.advanceTimersByTime(24 * 3600_000);
    expect(off.calls.expired).toEqual([undefined, undefined]);
    expect(off.calls.pruned).toEqual([]);
    quiet.stop();
    vi.advanceTimersByTime(48 * 3600_000);
    expect(off.calls.expired).toHaveLength(2);
    const on = deps({ retentionDays: () => 90 });
    const r = new Retention(on.d);
    r.start();
    vi.advanceTimersByTime(60_000);
    expect(on.calls.pruned).toEqual([90]);
    expect(on.calls.expired).toEqual([90]);
    r.stop();
  });
});
