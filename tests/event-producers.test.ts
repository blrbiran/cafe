import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ThreadEvent } from "@cafe/protocol";

// #214: an event type accepted by the protocol but with no producer is an intermediate state that
// gets read as already done. This guards the daemon source: every declared event either has a
// `type: "<name>"` emit somewhere in packages/, or is on the explicit pending list below.
const PENDING = new Set<string>([
  // Reserved / legacy variants kept for wire compatibility but with no live producer yet.
  "order.dispatch-failed",
]);

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) { if (name !== "node_modules" && name !== "dist") out.push(...sourceFiles(p)); }
    else if (name.endsWith(".ts") && !name.endsWith(".test.ts")) out.push(p);
  }
  return out;
}

describe("event producers (#214)", () => {
  it("every declared ThreadEvent variant has a producer or is explicitly pending", () => {
    const root = new URL("..", import.meta.url).pathname;
    const sources = sourceFiles(join(root, "packages")).map((f) => readFileSync(f, "utf8")).join("\n");
    const variants = (ThreadEvent as unknown as { options: Array<{ shape: { type: { value: string } } }> }).options
      .map((o) => o.shape.type.value);
    const missing: string[] = [];
    for (const type of variants) {
      if (PENDING.has(type)) continue;
      // An emit looks like `type: "<name>"` in a ThreadEventBody position.
      if (!sources.includes(`type: "${type}"`)) missing.push(type);
    }
    expect(missing, `events with no producer and not on the pending list: ${missing.join(", ")}`).toEqual([]);
  });
});