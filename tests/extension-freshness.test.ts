import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { extensionFreshness } from "../packages/cli/src/extension.ts";

// #222: `cafe extension status` said only installed / not installed. A terminal running an extension
// older than the CLI is the common cause of "my member behaves like the old build", and nothing said
// so. The status now reports the extension file's build time and flags an older copy.
const dir = () => mkdtempSync(join(tmpdir(), "cafe-ext-"));

describe("extension freshness (#222)", () => {
  it("reports the extension mtime and size", () => {
    const d = dir();
    const file = join(d, "index.ts");
    writeFileSync(file, "export {};\n");
    const f = extensionFreshness(file);
    expect(f.size).toBeGreaterThan(0);
    expect(f.mtime).toBeGreaterThan(0);
  });

  it("flags an extension file older than the running CLI", () => {
    const d = dir();
    const file = join(d, "index.ts");
    writeFileSync(file, "export {};\n");
    const f = extensionFreshness(file, { newerThan: Date.now() + 60_000 });
    expect(f.stale).toBe(true);
  });

  it("does not flag a current extension", () => {
    const d = dir();
    const file = join(d, "index.ts");
    writeFileSync(file, "x");
    expect(extensionFreshness(file, { newerThan: 0 }).stale).toBe(false);
  });

  it("reports a missing file instead of throwing", () => {
    const f = extensionFreshness(join(dir(), "gone.ts"));
    expect(f).toMatchObject({ missing: true });
  });
});