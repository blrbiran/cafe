import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { dictFor } from "../packages/web/src/i18n.ts";
import { SETTINGS_GROUPS, SETTINGS_SECTIONS, settingsLayout } from "../packages/web/src/settingsSections.ts";

// #310: the Settings contents and the sections were two hand-written lists — two sections had no
// entry and the order differed from reading order. Both now come from SETTINGS_SECTIONS, grouped by
// task, with read-only status set apart from editable settings.
const web = join(import.meta.dirname, "..", "packages", "web", "src");
const drawer = readFileSync(join(web, "ui", "SettingsDrawer.tsx"), "utf8");
const security = readFileSync(join(web, "ui", "Security.tsx"), "utf8");

describe("Settings sections (#310)", () => {
  it("renders every <section id> from the one list, nowhere else", () => {
    // The only <section> in the drawer is the generic one that takes its id from the list.
    expect(drawer.match(/<section\b/g)).toHaveLength(1);
    expect(drawer).toContain("<section key={s.id} id={s.id}");
    expect(security).not.toMatch(/^\s*<section\b/m);
    // The contents are built from the same layout as the sections.
    const nav = drawer.slice(drawer.indexOf("<nav"), drawer.indexOf("</nav>"));
    expect(nav).toContain("layout.map");
    expect(nav).not.toMatch(/"settings-/);
    // Every id the list names has a body; no body exists without an entry.
    const keys = [...drawer.matchAll(/^ {4}"((?:settings-|encrypted-)[a-z-]+)":/gm)].map((m) => m[1]).sort();
    expect(keys).toEqual(SETTINGS_SECTIONS.map((s) => s.id).sort());
  });

  it("lists update, pending (when shown) and encrypted access, grouped in reading order", () => {
    const ids = SETTINGS_SECTIONS.map((s) => s.id);
    for (const id of ["settings-update", "settings-pending", "encrypted-access", "settings-join", "settings-health"]) expect(ids).toContain(id);
    expect(new Set(ids).size).toBe(ids.length);
    // Sections of one group are contiguous and groups come in SETTINGS_GROUPS order.
    const groupOrder = SETTINGS_SECTIONS.map((s) => SETTINGS_GROUPS.findIndex((g) => g.id === s.group));
    expect(groupOrder).toEqual([...groupOrder].sort((a, b) => a - b));
    // A section that is not shown is left out of the contents; an empty group disappears.
    const all = settingsLayout(() => true);
    expect(all.flatMap((g) => g.sections.map((s) => s.id))).toEqual(ids);
    const noPending = settingsLayout((id) => id !== "settings-pending" && id !== "settings-routing");
    expect(noPending.flatMap((g) => g.sections.map((s) => s.id))).not.toContain("settings-pending");
    expect(noPending.map((g) => g.id)).not.toContain("routing");
  });

  it("marks the status group read only and names everything in zh and en", () => {
    expect(SETTINGS_GROUPS.filter((g) => g.readOnly).map((g) => g.id)).toEqual(["status"]);
    for (const lang of ["zh", "en"] as const) {
      const t = dictFor(lang);
      for (const x of [...SETTINGS_GROUPS, ...SETTINGS_SECTIONS]) expect(typeof t[x.label], `${lang} ${x.label}`).toBe("string");
      expect(t.settingsReadOnly).toBeTruthy();
    }
    expect(dictFor("zh").settingsGroupStatus).toBe("状态与维护");
  });

  it("is wider on wide screens and keeps long commands on one copyable line", () => {
    expect(drawer).toContain("w-[min(560px,100vw)] min-[1280px]:w-[min(760px,100vw)]");
    expect(drawer).toContain('"cafe update apply --file <tgz>"');
    expect(drawer).toMatch(/overflow-x-auto whitespace-nowrap/);
    // #246: one Close; #249: token copy stays.
    expect(drawer.match(/t\.settingsClose/g)).toHaveLength(1);
    expect(drawer).toContain("t.settingsCopyToken");
  });
});
