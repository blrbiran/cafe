import { expect, it } from "vitest";
import { clock } from "../packages/cli/src/clock.ts";

/** #413: today stays short; another day carries its date, so a list spanning days never reads as today. */
it("labels today, yesterday and another year distinctly", () => {
  const now = new Date(2026, 11, 18, 11, 42, 52).getTime();
  expect(clock(new Date(2026, 11, 18, 11, 38, 33).getTime(), now)).toBe("11:38:33");
  expect(clock(new Date(2026, 11, 16, 15, 32, 11).getTime(), now)).toBe("Dec 16 15:32");
  expect(clock(new Date(2025, 0, 2, 9, 5, 0).getTime(), now)).toBe("2025-01-02 09:05");
});
