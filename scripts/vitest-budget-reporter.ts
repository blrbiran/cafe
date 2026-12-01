import { availableParallelism } from "node:os";
import { relative } from "node:path";
import type { Reporter, TestCase } from "vitest/node";

/**
 * #265: a failed test says how long it ran against its budget and which group ran it, so "logic
 * broke" and "the budget ran out on a loaded machine" are told apart at a glance.
 */
export default class BudgetReporter implements Reporter {
  private readonly failed: string[] = [];

  onTestCaseResult(test: TestCase): void {
    if (test.result().state !== "failed") return;
    const took = Math.round(test.diagnostic()?.duration ?? 0);
    const budget = test.options.timeout;
    const near = budget && took >= budget * 0.9 ? " — at the budget: likely load, not logic" : "";
    this.failed.push(`  [${test.project.name}] ${relative(process.cwd(), test.module.moduleId)} > ${test.fullName}: ${took} ms of ${budget ?? "?"} ms${near}`);
  }

  onTestRunEnd(): void {
    if (!this.failed.length) return;
    console.log(`\nfailed tests against their budget (machine: ${availableParallelism()} cores):\n${this.failed.join("\n")}\n`);
  }
}
