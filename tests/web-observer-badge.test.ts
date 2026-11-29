import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { dictFor } from "../packages/web/src/i18n.ts";

// #122: Teams used a colour emoji 👁 as the observer marker, next to single-colour line icons,
// in two different layouts. It is now one SVG badge with a real label and an accessible name.
const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
const teams = readFileSync(join(repo, "packages/web/src/pages/Teams.tsx"), "utf8");

describe("observer badge (#122)", () => {
  it("no longer puts an emoji eye in the roster", () => {
    expect(teams).not.toContain("👁");
  });

  it("uses one shared badge component in both places", () => {
    const uses = teams.match(/<ObserverBadge/g) ?? [];
    expect(uses.length).toBe(2);
    expect(teams).toContain('from "../ui/bits.tsx"');
  });

  it("the badge is a currentColor line icon with an accessible label", () => {
    const bits = readFileSync(join(repo, "packages/web/src/ui/bits.tsx"), "utf8");
    const start = bits.indexOf("export function ObserverBadge");
    expect(start).toBeGreaterThanOrEqual(0);
    const source = bits.slice(start, start + 1200);
    expect(source).toContain("stroke=\"currentColor\"");
    expect(source).toContain("aria-label");
    expect(source).toContain("t.observer");
  });

  it("has the observer label in both languages", () => {
    expect(dictFor("zh").observer).toBe("观察者");
    expect(dictFor("en").observer).toBe("observer");
  });
});