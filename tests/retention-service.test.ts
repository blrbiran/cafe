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
  const calls = { needing: 0, pruned: [] as number[] };
  let stopped = false;
  const d: RetentionDeps = {
    store: {
      search: {
        searchIndex: () => ({ hits: [], short: true }),
        threadsNeedingIndex: (limit) => { calls.needing++; return Array.from({ length: limit }, (_, i) => ({ threadId: `t${i}`, file: "/x" }) as ThreadMeta); },
        indexEvent: () => {},
        markSearchBackfilled: () => {},
      },
      threads: { all: () => [] },
      readEvents: () => [],
      backfillParticipants: () => ({ completed: true, scanned: 0 }),
    },
    meta: () => undefined,
    addressOf: (id) => id,
    retentionDays: () => undefined,
    prune: (days) => { calls.pruned.push(days); },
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
});
