import { afterEach, describe, expect, it } from "vitest";
import { capture, normalize, scenarios } from "../scripts/capture-journal-answers.ts";

/**
 * Round 85 (#319 Phase 1): the frozen answer table is the control arm for the single-authority
 * rework. The old "run both implementations" tables stop being a control once both arms are the same
 * code; instead every read's answer for a set of adversarial journals was captured from the current
 * implementation (`scripts/capture-journal-answers.ts`) and is compared here.
 *
 * After the rework this test must pass **without editing the fixture**. A diff is a behaviour change
 * in the new SQL implementations, not a stale expectation.
 */
const fixture = await import("./fixtures/journal-answers.json", { with: { type: "json" } });
const expected = fixture.default as Record<string, Record<string, unknown>>;

describe("frozen journal answers", () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

  it.each(scenarios().map((s) => [s.name, s] as const))("%s", (_name, scenario) => {
    const got = normalize(capture(scenario));
    for (const [method, want] of Object.entries(expected[scenario.name]!)) {
      const label = `${scenario.name}.${method}`;
      expect(JSON.stringify(got[method]), label).toEqual(JSON.stringify(want));
    }
    // A new read method must be added to the capture script, or it has no control arm.
    expect(Object.keys(got).sort()).toEqual(Object.keys(expected[scenario.name]!).sort());
  });

  it("the fixture covers every scenario the script defines", () => {
    expect(Object.keys(expected).sort()).toEqual(scenarios().map((s) => s.name).sort());
  });
});