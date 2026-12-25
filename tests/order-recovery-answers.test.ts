import { describe, expect, it } from "vitest";
import fixture from "./fixtures/order-recovery-answers.json" with { type: "json" };
import { capture } from "../scripts/capture-order-recovery-answers.ts";
import { QUEUED_MAX_MS } from "../packages/daemon/src/domain/order-core.ts";

/**
 * Phase 3 (#319) control arm: `tests/fixtures/order-recovery-answers.json` was captured from the
 * pre-rework `recover()` (`scripts/capture-order-recovery-answers.ts`). The OrderCore rework folds
 * the journal through one reducer shared with the live path, so most answers must stay identical.
 *
 * A small number of rows are **intended** changes: the old recovery replay had its own semantics
 * that diverged from live tracking, and the design chooses live semantics (spec §0, §8). They are
 * listed below with the reason. Every other difference is a regression.
 *
 * The flag is flipped by the commit that lands the shared reducer — the fixture itself is never
 * re-recorded. That keeps the before/after diff honest: the rework commit changes exactly the rows
 * below and nothing else.
 *
 * Do not re-record the fixture to make this pass. To accept a new difference, add it here and say
 * why in the commit body.
 */
const APPLY_LIVE_SEMANTICS = true;
const INTENDED_CHANGES: Record<string, Record<string, Record<string, unknown>>> = {
  // Live `track()` ignores a decline from an agent that was never a target (it only moves a
  // pending/acked target); the old recovery loop recorded every decline as done.
  "declined-not-a-target": { "t-decline-stranger:o1": { targets: [["a", "acked"]] } },
  // Live `track()` does not overwrite a target that is already done, and a final reply is not a
  // progress marker (only ack/heartbeat are). The old recovery loop did both.
  "failed-after-replied": { "t-fail-after:o1": { targets: [["a", "done"]], deadlineTimer: false } },
  // A settled Order no longer keeps a deadline timer: the close clears every timer.
  "final-reply-no-close": { "t-final-noclose:o1": { deadlineTimer: false } },
  "collect-all-skip": { "t-collect:o1": { deadlineTimer: false } },
  // A clarification Order only accepts ack/reply from the recorded recipient Host; the old
  // recovery loop applied the ack from another Host.
  "clarification-foreign-ack": { "t-clarify:o1": { targets: [["a", "pending"]], lastProgress: null } },
  // Round 102 (#319, recovery-delivery spec R1/R3): a replacement that was never handed off no longer
  // holds a 30 s polling timer; it waits in the route table and is dispatched when its Agent is back.
  "replaced-undelivered": { "t-replaced:o2": { timers: [] } },
  // Round 170 (#332 review M1): the grace boundary is the first final's journal time plus graceMs, a
  // durable fact; recovery re-arms it, so a restart neither drops nor extends the window.
  "multicast-grace-not-rearmed": { "t-grace:o1": { graceTimer: true } },
};

describe("order recovery answers (Phase 3 control arm)", () => {
  const got = capture();

  it("covers every scenario the script defines", () => {
    expect(Object.keys(got).sort()).toEqual(Object.keys(fixture).sort());
  });

  it.each(Object.keys(fixture).map((name) => [name] as const))("%s", (name) => {
    const expected = structuredClone(fixture[name as keyof typeof fixture]) as {
      tracking: Record<string, Record<string, unknown>>;
      appended: unknown[];
      metaStatus: string | undefined;
    };
    for (const [orderId, patch] of Object.entries((APPLY_LIVE_SEMANTICS ? INTENDED_CHANGES[name] : undefined) ?? {})) {
      const row = expected.tracking[orderId];
      if (!row) throw new Error(`intended change names unknown order ${orderId} in ${name}`);
      Object.assign(row, patch);
    }
    // Round 194: no scenario has an `order.started`, so each Order still waits for its turn: one day, not
    // the six hours for the work.
    for (const row of Object.values(expected.tracking)) if (row.hardDeadlineFromCreated === 6 * 3_600_000) row.hardDeadlineFromCreated = QUEUED_MAX_MS;
    expect(got[name]).toEqual(expected);
  });
});
