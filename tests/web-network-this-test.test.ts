import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// #312: the daemon answers a test of its own Host with online/0ms, and the page rendering the card
// already proves it is up. Only other machines' cards offer "Test connection".
const src = readFileSync(join(import.meta.dirname, "..", "packages", "web", "src", "pages", "Network.tsx"), "utf8");

describe("Network page: no self test (#312)", () => {
  it("renders the test button only when the card is not this machine", () => {
    const at = src.indexOf("onClick={() => test(d.host)}");
    expect(at).toBeGreaterThan(0);
    const before = src.slice(Math.max(0, at - 400), at);
    expect(before).toMatch(/\{!isThis && \(\s*<button[^>]*$/);
  });
});
