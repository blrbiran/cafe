import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// #308: with 20+ channels the Hide confirmation rendered after the whole list, out of view, so Hide
// looked broken. It now opens under the row that asked for it, scrolls into view, and only one is open.
const src = readFileSync(join(import.meta.dirname, "..", "packages", "web", "src", "ui", "ChannelManager.tsx"), "utf8");

describe("channel Hide confirmation (#308)", () => {
  it("renders inside the row, not after the list", () => {
    const row = src.slice(src.indexOf("const row = (c: ChannelInfo)"), src.indexOf("const box ="));
    expect(row).toContain('role="alertdialog"');
    expect(row).toContain("confirm?.name === c.name");
    // Nothing after the list renders a confirmation.
    expect(src.slice(src.indexOf("const box ="))).not.toContain("alertdialog");
  });
  it("is a single state, brought into view, and marks the row being confirmed", () => {
    expect(src.match(/useState<ChannelInfo>\(\)/g)).toHaveLength(1);
    expect(src).toContain('scrollIntoView({ block: "nearest" })');
    expect(src).toMatch(/confirming \? "bg-accent-subtle"/);
  });
  it("keeps default and team channels unhideable", () => {
    expect(src).toContain('c.name === "default" ? t.channelCannotHideDefault : c.teams.length ? t.channelCannotHideTeam');
    expect(src).toContain('if (hidden && c.name === current) chooseChannel("default")');
  });
});
