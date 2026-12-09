// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RuntimeConfig } from "../packages/web/src/api.ts";
import { dictFor, setLang } from "../packages/web/src/i18n.ts";
import { SETTINGS_GROUPS, SETTINGS_SECTIONS, settingsLayout } from "../packages/web/src/settingsSections.ts";
import { refreshStore } from "../packages/web/src/store.ts";
import { SettingsDrawer } from "../packages/web/src/ui/SettingsDrawer.tsx";
import { snapshot, stubApi } from "./web-dom.tsx";

// #310: the Settings contents and the sections were two hand-written lists — two sections had no
// entry and the order differed from reading order. Both now come from SETTINGS_SECTIONS, grouped by
// task, with read-only status set apart from editable settings.
const t = dictFor("en");
const ALL_IDS = SETTINGS_SECTIONS.map((s) => s.id);

const config = (pending: RuntimeConfig["pending"]): RuntimeConfig => ({ mode: "root", host: "solo", port: 4777, router: {}, pending });

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Every optional section has something to show unless `sparse`: then join, health and pending have nothing. */
async function renderDrawer({ sparse = false } = {}) {
  setLang("en");
  stubApi({
    "/api/snapshot": snapshot(),
    "/api/channels": [],
    "/api/teams": [],
    "/api/health": { ok: true, host: "solo", isRoot: true, router: "rules" },
    "/api/router/models": { models: [] },
    "/api/baristas": [],
    "/api/settings": sparse ? { tokenSet: true, tokenHint: "ab…cd" } : { tokenSet: true, token: "secret-token", join: { address: "10.0.0.1:4777" } },
    "/api/host/join-command": { commands: [] },
    "/api/config": config(sparse ? [] : [{ key: "advertise", file: "10.0.0.1", running: null, mode: "restart-required" }]),
    "/api/doctor": sparse ? { ok: true, checks: [] } : { ok: true, checks: [{ name: "disk", level: "ok", detail: "fine" }] },
    "/api/update": { current: "1.0.0" },
    "/api/tls": { ca: null, fingerprint256: null },
  });
  await act(async () => refreshStore());
  render(<SettingsDrawer onClose={() => {}} />);
  const drawer = screen.getByRole("complementary", { name: t.settingsTitle });
  const sectionIds = () => [...drawer.querySelectorAll("section")].map((s) => s.id);
  const expected = sparse ? ALL_IDS.filter((id) => !["settings-join", "settings-health", "settings-pending"].includes(id)) : ALL_IDS;
  await waitFor(() => expect(sectionIds()).toEqual(expected));
  return { drawer, sectionIds, contents: within(drawer).getByRole("navigation", { name: t.settingsContents }) };
}

describe("Settings sections (#310)", () => {
  it("renders every <section id> from the one list, nowhere else", async () => {
    // Every id the list names has a body, in list order, and no <section> exists without an entry
    // (the encrypted-access body does not add its own).
    const { drawer, contents } = await renderDrawer();
    for (const s of SETTINGS_SECTIONS) {
      const section = drawer.querySelector(`section#${s.id}`)!;
      expect(within(section as HTMLElement).getByRole("heading", { level: 3 }).textContent, s.id).toBe(t[s.label]);
    }
    // The contents are built from the same layout as the sections: one entry per section, same
    // order, and each entry scrolls to its own section.
    const entries = within(contents).getAllByRole("button");
    expect(entries.map((b) => b.textContent)).toEqual(SETTINGS_SECTIONS.map((s) => t[s.label]));
    const scrolled: string[] = [];
    vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(function (this: HTMLElement) {
      scrolled.push(this.id);
    });
    for (const entry of entries) fireEvent.click(entry);
    expect(scrolled).toEqual(ALL_IDS);
  });

  it("lists update, pending (when shown) and encrypted access, grouped in reading order", async () => {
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

    // On screen: the groups appear as headings in SETTINGS_GROUPS order, and a section with nothing
    // to show (no join hint, no checks, nothing pending) has neither a body nor a contents entry.
    const { drawer, contents } = await renderDrawer({ sparse: true });
    expect(within(drawer).getAllByRole("heading", { level: 2 }).map((h) => h.textContent)).toEqual(SETTINGS_GROUPS.map((g) => t[g.label]));
    const shown = SETTINGS_SECTIONS.filter((s) => !["settings-join", "settings-health", "settings-pending"].includes(s.id));
    expect(within(contents).getAllByRole("button").map((b) => b.textContent)).toEqual(shown.map((s) => t[s.label]));
  });

  it("marks the status group read only and names everything in zh and en", async () => {
    expect(SETTINGS_GROUPS.filter((g) => g.readOnly).map((g) => g.id)).toEqual(["status"]);
    for (const lang of ["zh", "en"] as const) {
      const d = dictFor(lang);
      for (const x of [...SETTINGS_GROUPS, ...SETTINGS_SECTIONS]) expect(typeof d[x.label], `${lang} ${x.label}`).toBe("string");
      expect(d.settingsReadOnly).toBeTruthy();
    }
    expect(dictFor("zh").settingsGroupStatus).toBe("状态与维护");

    const { drawer } = await renderDrawer();
    const marks = within(drawer).getAllByText(t.settingsReadOnly);
    expect(marks).toHaveLength(1);
    expect(marks[0]!.closest('[role="group"]')).toBe(within(drawer).getByRole("group", { name: t.settingsGroupStatus }));
  });

  it("is wider on wide screens and keeps long commands on one copyable line", async () => {
    const { drawer } = await renderDrawer();
    expect(drawer.className).toContain("w-[min(560px,100vw)]");
    expect(drawer.className).toContain("min-[1280px]:w-[min(760px,100vw)]");
    const command = within(drawer).getByText("cafe update apply --file <tgz>");
    expect(command.tagName).toBe("CODE");
    expect(command.className).toMatch(/\boverflow-x-auto\b/);
    expect(command.className).toMatch(/\bwhitespace-nowrap\b/);
    expect(within(command.parentElement!).getByRole("button", { name: t.copyCommand })).toBeTruthy();
    // #246: one Close; #249: token copy stays.
    expect(within(drawer).getAllByRole("button", { name: t.settingsClose })).toHaveLength(1);
    expect(within(drawer).getByRole("button", { name: t.settingsCopyToken })).toBeTruthy();
  });
});
