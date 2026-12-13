import { availableParallelism } from "node:os";
import { relative } from "node:path";
import type { Reporter, TestCase, TestModule } from "vitest/node";

/**
 * #265: a failed test says how long it ran against its budget and which group ran it, so "logic
 * broke" and "the budget ran out on a loaded machine" are told apart at a glance.
 */
export default class BudgetReporter implements Reporter {
  private readonly failed: string[] = [];
  private readonly slowest: Array<{ file: string; ms: number }> = [];

  onTestModuleEnd(module: TestModule): void {
    if (module.state() !== "passed") return;
    const ms = module.diagnostic().duration;
    if (!Number.isFinite(ms) || ms <= 0) return;
    this.slowest.push({ file: `[${module.project.name}] ${module.relativeModuleId}`, ms });
    this.slowest.sort((a, b) => b.ms - a.ms || a.file.localeCompare(b.file));
    if (this.slowest.length > 5) this.slowest.pop();
  }

  onTestCaseResult(test: TestCase): void {
    if (test.result().state !== "failed") return;
    const took = Math.round(test.diagnostic()?.duration ?? 0);
    const budget = test.options.timeout;
    const near = budget && took >= budget * 0.9 ? " — at the budget: likely load, not logic" : "";
    this.failed.push(`  [${test.project.name}] ${relative(process.cwd(), test.module.moduleId)} > ${test.fullName}: ${took} ms of ${budget ?? "?"} ms${near}`);
  }

  onTestRunEnd(): void {
    if (this.slowest.length) {
      const lines = this.slowest.map(({ file, ms }) => `  ${Math.round(ms)} ms  ${file}`);
      console.log(`\nSlowest passing test files (module duration):\n${lines.join("\n")}\n`);
    }
    if (this.failed.length) {
      console.log(`\nfailed tests against their budget (machine: ${availableParallelism()} cores):\n${this.failed.join("\n")}\n`);
    }
  }
}
