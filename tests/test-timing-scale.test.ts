import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { scaledWaitFor, WAIT_TIMEOUT_MS } from "./helpers.ts";

// #235: CAFE_TEST_TIME_SCALE enlarged the FAST daemon timers but not the test-side waits, so under
// load a "wait 3 s" assertion still failed while the daemon was correctly slow. The waits and the
// per-test timeout must scale with the same knob.
describe("test timers scale with the machine (#235)", () => {
  it("scales the default waitFor timeout", () => {
    expect(WAIT_TIMEOUT_MS).toBeGreaterThanOrEqual(3000);
  });

  it("waits longer (not shorter) when the scale is above 1", async () => {
    // #265: assert the lower bound only — a never-true predicate gives up no sooner than base ×
    // scale. (The old "true on the third poll within 40 ms" was itself a race on a loaded machine.)
    const start = Date.now();
    await expect(scaledWaitFor(() => false, 40, 2)).rejects.toThrow(/timed out after 80 ms/);
    expect(Date.now() - start).toBeGreaterThanOrEqual(80);
  });

  it("raises the vitest per-test timeout with the scale instead of a fixed 20 s", () => {
    const config = readFileSync(resolve(import.meta.dirname, "../vitest.config.ts"), "utf8");
    expect(config).toMatch(/testTimeout:\s*Math\.round\(/);
  });
});