import { describe, expect, it, vi } from "vitest";
import type { Reporter, TestModule } from "vitest/node";
import BudgetReporter from "../scripts/vitest-budget-reporter.ts";

function moduleResult(name: string, duration: number, state: "passed" | "failed" | "skipped" = "passed"): TestModule {
  return { relativeModuleId: name, project: { name: "in-process" }, state: () => state, diagnostic: () => ({ duration }) } as TestModule;
}

describe("test timing output (#327)", () => {
  it("reports the slowest passing files in bounded output even on a green run", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const reporter: Reporter = new BudgetReporter();
      for (let i = 1; i <= 8; i++) reporter.onTestModuleEnd?.(moduleResult(`test-${i}.ts`, 100 * i));
      reporter.onTestModuleEnd?.(moduleResult("skipped.ts", 20_000, "skipped"));
      reporter.onTestModuleEnd?.(moduleResult("failed.ts", 30_000, "failed"));
      reporter.onTestRunEnd?.([], [], "passed");
      const summary = log.mock.calls.flat().join("\n");
      expect(summary).toContain("Slowest passing test files");
      expect(summary.match(/test-\d\.ts/g)).toEqual(["test-8.ts", "test-7.ts", "test-6.ts", "test-5.ts", "test-4.ts"]);
      expect(summary).not.toMatch(/skipped\.ts|failed\.ts/);
    } finally {
      log.mockRestore();
    }
  });
});
