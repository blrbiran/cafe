import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";

// #74: the tab icon was an inline ☕ emoji data-URI. It renders as a blurred colour glyph at 16 px,
// differs between light and dark tab bars, and does not match the sidebar's line-drawn cafe cup.
// The icon is now a real SVG asset the browser can scale crisply.
const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
const html = readFileSync(join(repo, "packages/web/index.html"), "utf8");

describe("web tab icon (#74)", () => {
  it("points at an SVG asset instead of an emoji data-URI", () => {
    const link = /<link[^>]+rel="icon"[^>]*>/.exec(html)?.[0] ?? "";
    expect(link).toContain('href="/icon.svg"');
    expect(link).not.toContain("data:image/svg+xml");
    expect(link).not.toContain("☕");
    expect(html).not.toContain("☕");
  });

  it("ships the icon asset with a vector cup", () => {
    const icon = join(repo, "packages/web/public/icon.svg");
    expect(existsSync(icon)).toBe(true);
    const svg = readFileSync(icon, "utf8");
    expect(svg).toContain("<svg");
    // No <text> node: an emoji/text glyph is what a 16 px tab bar renders badly.
    expect(svg).not.toContain("<text");
    expect((svg.match(/<path/g) ?? []).length).toBeGreaterThanOrEqual(2);
  });

  // #84: a transparent icon put dark strokes straight onto a dark tab bar. The first shape must be an
  // opaque white plate covering the whole viewBox.
  it("draws on an opaque white plate so it reads on a dark tab bar", () => {
    const svg = readFileSync(join(repo, "packages/web/public/icon.svg"), "utf8");
    const first = /<svg[^>]*>\s*<(\w+)([^>]*)>/.exec(svg);
    expect(first?.[1]).toBe("rect");
    const attrs = first?.[2] ?? "";
    expect(attrs).toMatch(/\bwidth="24"/);
    expect(attrs).toMatch(/\bheight="24"/);
    expect(attrs).toMatch(/fill="(#fff|#ffffff|white)"/i);
    expect(attrs).not.toMatch(/opacity/);
    // #251: the old criterion was "alpha 255 at the four corners at 16 px", which is mathematically
    // incompatible with a rounded plate — so the rounded corners were removed to satisfy it, and the
    // icon became a square. The real requirement (#84) is "dark strokes stay legible on a dark tab
    // bar", which the white plate already provides. A small radius (≈20% of the side) is the
    // platform-consistent look, so a non-zero rx is now expected.
    expect(attrs).toMatch(/\brx="[2-6]"/);
    expect(attrs).toMatch(/\bx="0"/);
    expect(attrs).toMatch(/\by="0"/);
  });

  it("ships the same icon in the build output", () => {
    const dist = join(repo, "packages/web/dist/icon.svg");
    if (!existsSync(dist)) return; // not built in this checkout
    expect(readFileSync(dist, "utf8")).toBe(readFileSync(join(repo, "packages/web/public/icon.svg"), "utf8"));
  });
});
