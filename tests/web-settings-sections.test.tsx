// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RuntimeConfig, Snapshot } from "../packages/web/src/api.ts";
import { dictFor, setLang } from "../packages/web/src/i18n.ts";
import { SETTINGS_GROUPS, SETTINGS_SECTIONS, settingsLayout } from "../packages/web/src/settingsSections.ts";
import { refreshStore } from "../packages/web/src/store.ts";
import { SettingsDrawer } from "../packages/web/src/ui/SettingsDrawer.tsx";
import { barista as agent, snapshot, stubApi } from "./web-dom.tsx";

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
async function renderDrawer({ sparse = false, plaintextRoot = false, baristas = [], daemons = [], agents = [], initiallyVisible = true }: {
  sparse?: boolean;
  plaintextRoot?: boolean;
  initiallyVisible?: boolean;
  baristas?: Parameters<typeof stubApi>[0][string];
  daemons?: Snapshot["daemons"];
  agents?: Snapshot["agents"];
} = {}) {
  setLang("en");
  const edits: Array<{ path: string; body: Record<string, unknown> }> = [];
  const saveHost = (url: URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    edits.push({ path: url.pathname, body });
    if (body.displayName === "legacy#name") return new Response(JSON.stringify({ message: "invalid display name" }), { status: 400 });
    return { host: body.host ?? "solo" };
  };
  const api = stubApi({
    "/api/snapshot": snapshot({ daemons, agents }),
    "/api/host": saveHost,
    "/api/hosts/rename": saveHost,
    "/api/channels": [],
    "/api/teams": [],
    "/api/health": { ok: true, host: "solo", isRoot: true, router: "rules" },
    "/api/router/models": { models: [] },
    "/api/baristas": baristas,
    "/api/settings": sparse ? { tokenSet: true, tokenHint: "ab…cd" }
      : plaintextRoot ? { tokenSet: true, token: "secret-token", joinUnavailable: "tls_required" }
      : { tokenSet: true, token: "secret-token", join: { address: "10.0.0.1:4777" } },
    "/api/host/join-command": { commands: [] },
    "/api/config": config(sparse ? [] : [{ key: "advertise", file: "10.0.0.1", running: null, mode: "restart-required" }]),
    "/api/doctor": sparse ? { ok: true, checks: [] } : { ok: true, checks: [{ name: "disk", level: "ok", detail: "fine" }] },
    "/api/update": { current: "1.0.0" },
    "/api/tls": { ca: null, fingerprint256: null },
  });
  let reportVisibility: (visible: boolean) => void = () => {};
  vi.stubGlobal("IntersectionObserver", class {
    constructor(callback: IntersectionObserverCallback) {
      reportVisibility = (isIntersecting) => callback([{ isIntersecting } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
    }
    observe() { reportVisibility(initiallyVisible); }
    disconnect() {}
  });
  await act(async () => refreshStore());
  const mounted = render(<SettingsDrawer onClose={() => {}} />);
  const drawer = screen.getByRole("complementary", { name: t.settingsTitle });
  const sectionIds = () => [...drawer.querySelectorAll("section")].map((s) => s.id);
  const expected = sparse ? ALL_IDS.filter((id) => !["settings-join", "settings-health", "settings-pending"].includes(id)) : ALL_IDS;
  await waitFor(() => expect(sectionIds()).toEqual(expected));
  return { api, edits, drawer, sectionIds, mounted, reportVisibility, contents: within(drawer).getByRole("navigation", { name: t.settingsContents }) };
}

it("explains why a plaintext Root cannot invite without showing a copyable template", async () => {
  const { drawer, api } = await renderDrawer({ plaintextRoot: true });
  const section = within(drawer.querySelector<HTMLElement>("#settings-join")!);
  expect(section.getByText(/enable TLS/i)).toBeTruthy();
  expect(section.queryByRole("button", { name: t.settingsJoinCopy })).toBeNull();
  expect(api.count("/api/host/join-command")).toBe(0);
});

describe("Settings Host aliases (#489)", () => {
  const host = { displayName: "legacy#name", aliases: ["old-alias"], legacyAliases: [], url: "http://host:4777", online: true, lastSeenAt: 1 };

  it("uses the stable host in an Agent address when an alias shadows an unlisted Host", async () => {
    const { drawer } = await renderDrawer({
      daemons: [{ ...host, host: "solo", isRoot: true, displayName: "Team Laptop", aliases: ["remote"] }],
      agents: [agent({ name: "runner" }), agent({ name: "observer", host: "remote", address: "observer@remote" })],
    });
    const scope = within(drawer.querySelector<HTMLElement>("#settings-agents")!);
    expect(scope.getByText("runner@solo")).toBeTruthy();
    expect(scope.getByText("observer@remote")).toBeTruthy();
    expect(scope.queryByText("runner@remote")).toBeNull();
  });

  it.each([["solo", "/api/host", "settings-this-machine"], ["remote", "/api/hosts/rename", "settings-machines"]])(
    "edits aliases on %s without resubmitting the old display name", async (name, path, section) => {
      const { edits, drawer } = await renderDrawer({ daemons: [{ ...host, host: name, isRoot: name === "solo" }] });
      const scope = within(drawer.querySelector<HTMLElement>(`#${section}`)!);
      const add = scope.getByPlaceholderText(t.settingsAliasPh);
      fireEvent.change(add, { target: { value: "new-alias" } });
      fireEvent.click(scope.getByRole("button", { name: t.settingsAddAlias }));
      await within(drawer).findByRole("status");
      fireEvent.click(scope.getByRole("button", { name: `${t.removeAlias} old-alias` }));
      // The first edit's status line is still shown, so wait for the second request itself.
      await waitFor(() => expect(edits).toHaveLength(2));
      const target = name === "remote" ? { host: "remote" } : {};
      expect(edits).toEqual([
        { path, body: { ...target, aliases: ["new-alias"], removeAliases: [] } },
        { path, body: { ...target, aliases: [], removeAliases: ["old-alias"] } },
      ]);
    },
  );
});

describe("Settings Baristas (#486)", () => {
  const worker = { agent: "pi", slot: 1, pid: 1, running: true, state: "running", restarts: 0, log: "/logs/worker.log" };
  const rosterDir = "/teams/red & blue";
  const mon = { ...worker, dir: rosterDir, cwd: "/checkouts/monitor", rosterDir, member: "mon" };
  const dev = { ...worker, dir: rosterDir, cwd: "/checkouts/developer", rosterDir, member: "dev" };
  const otherMon = { ...worker, dir: "/teams/green", cwd: "/checkouts/other", rosterDir: "/teams/green", member: "mon" };
  const plain = { ...worker, dir: "/work/plain space" };
  const workers = [mon, dev, otherMon, plain];

  it("shows the roster and member even when workers share a directory or a name", async () => {
    const consoleError = vi.spyOn(console, "error");
    const { drawer } = await renderDrawer({ baristas: [...workers, { ...otherMon, dir: "/elsewhere/green", rosterDir: "/elsewhere/green" }] });
    await waitFor(() => {
      for (const label of ["red & blue/mon", "red & blue/dev", "green/mon (/teams/green)", "green/mon (/elsewhere/green)", "/work/plain space"]) {
        expect(within(drawer).getByText(label)).toBeTruthy();
      }
    });
    expect(consoleError.mock.calls.flat().join(" ")).not.toMatch(/same key/);
  });

  it("stops the selected roster member and refreshes the remaining list", async () => {
    let listed = workers;
    const { api, drawer } = await renderDrawer({ baristas: (url: URL, init?: RequestInit) => {
      if (init?.method !== "DELETE") return listed;
      if (url.searchParams.get("dir") !== rosterDir || url.searchParams.get("team") !== "1" || url.searchParams.get("member") !== "dev") return { stopped: 0 };
      listed = [mon, otherMon, plain];
      return { stopped: 1 };
    } });
    const stopButtons = () => within(drawer).getAllByRole("button", { name: /^Stop / });
    const startButton = within(drawer).getByRole("button", { name: t.settingsStart });
    fireEvent.change(within(drawer).getByRole("textbox", { name: t.settingsDir }), { target: { value: "/work/new" } });
    const selected = await within(drawer).findByRole("button", { name: "Stop red & blue/dev" });
    expect(startButton).toHaveProperty("disabled", false);
    fireEvent.click(selected);
    expect(startButton).toHaveProperty("disabled", true);
    expect(stopButtons().map((button) => button.getAttribute("aria-busy"))).toEqual(["false", "true", "false", "false"]);
    await waitFor(() => expect(stopButtons()).toHaveLength(3));
    await waitFor(() => expect(startButton).toHaveProperty("disabled", false));
    await waitFor(() => expect(api.count("/api/baristas")).toBe(3));
    const calls = api.calls.filter((call) => call.url.pathname === "/api/baristas");
    expect(calls.map((call) => call.method)).toEqual(["GET", "DELETE", "GET"]);
    expect(Object.fromEntries(calls[1]!.url.searchParams)).toEqual({ dir: rosterDir, team: "1", member: "dev" });
    expect(within(drawer).getByRole("status")).toHaveProperty("textContent", t.settingsBaristaStopRequested);
  });

  it("still confirms a completed stop if reloading the list fails", async () => {
    let stopped = false;
    const { drawer } = await renderDrawer({ baristas: (_url: URL, init?: RequestInit) => {
      if (init?.method === "DELETE") {
        stopped = true;
        return { stopped: 1 };
      }
      return stopped ? new Response(JSON.stringify({ error: "unavailable" }), { status: 503 }) : [plain];
    } });
    fireEvent.click(await within(drawer).findByRole("button", { name: /Stop/ }));
    expect(await within(drawer).findByRole("status")).toHaveProperty("textContent", "Stop requested");
    expect(within(drawer).queryByText(plain.dir)).toBeNull();
  });

  it("can stop an automatically retrying worker without calling it offline", async () => {
    let requested = false;
    const retrying = { ...dev, instanceId: "worker-1", running: false, state: "failed", startup: { phase: "retrying", retryAt: Date.now() + 300_000 } };
    const { drawer } = await renderDrawer({ baristas: (_url: URL, init?: RequestInit) => {
      if (init?.method === "DELETE") { requested = true; return { stopped: 1 }; }
      return requested ? [] : [retrying];
    } });
    const selected = await within(drawer).findByRole("button", { name: "Stop red & blue/dev" });
    expect(within(drawer).getByText(/will retry automatically/i)).toBeTruthy();
    expect(selected).toHaveProperty("disabled", false);
    fireEvent.click(selected);
    await waitFor(() => expect(within(drawer).queryByText("red & blue/dev")).toBeNull());
    expect(requested).toBe(true);
  });

  it("keeps the accepted start when the member list cannot be read", async () => {
    const { drawer, api } = await renderDrawer({ baristas: (_url: URL, init?: RequestInit) => init?.method === "POST"
      ? [plain] : new Response("{}", { status: 503 }) });
    fireEvent.change(within(drawer).getByRole("textbox", { name: t.settingsDir }), { target: { value: plain.dir } });
    fireEvent.click(within(drawer).getByRole("button", { name: t.settingsStart }));
    expect(await within(drawer).findByRole("status")).toHaveProperty("textContent", "Start requested");
    expect(api.calls.some((call) => call.method === "POST" && call.url.pathname === "/api/baristas")).toBe(true);
  });

  it("refreshes when the member section comes into view and ignores an older read after Stop", async () => {
    const active = { ...plain, instanceId: "active-1", startup: { phase: "starting" } };
    let deleted = false;
    let gets = 0;
    let finishOldRead!: (rows: unknown) => void;
    let oldSignal: AbortSignal | null | undefined;
    const { api, drawer, mounted, reportVisibility } = await renderDrawer({ initiallyVisible: false, baristas: (_url: URL, init?: RequestInit) => {
      if (init?.method === "DELETE") { deleted = true; return { stopped: 1 }; }
      if (++gets === 2) {
        oldSignal = init?.signal;
        return new Promise((resolve) => { finishOldRead = resolve; });
      }
      return deleted ? [] : [active];
    } });
    expect(api.count("/api/baristas")).toBe(0);
    act(() => reportVisibility(true));
    const button = await within(drawer).findByRole("button", { name: "Stop /work/plain space" });
    // Re-entering the section fetches immediately, without waiting for the interval.
    act(() => reportVisibility(false));
    act(() => reportVisibility(true));
    await waitFor(() => expect(oldSignal).toBeDefined());
    fireEvent.click(button);
    await waitFor(() => expect(oldSignal?.aborted).toBe(true));
    expect(await within(drawer).findByRole("status")).toHaveProperty("textContent", "Stop requested");
    await act(async () => finishOldRead([active]));
    expect(within(drawer).queryByText(plain.dir)).toBeNull();
    expect(deleted).toBe(true);
    mounted.unmount();
  });

  it("shows automatic recovery without a click and stops refreshing when hidden", async () => {
    let reads = 0;
    const { api, drawer, mounted, reportVisibility } = await renderDrawer({ initiallyVisible: false, baristas: () => [{ ...plain,
      startup: ++reads === 1 ? { phase: "retrying", retryAt: Date.now() + 100 } : { phase: "online", address: "online#1@home" },
    }] });
    vi.useFakeTimers();
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    try {
      await act(async () => reportVisibility(true));
      expect(within(drawer).getByText(/will retry automatically/i)).toBeTruthy();
      await act(async () => { await vi.advanceTimersByTimeAsync(2500); });
      expect(within(drawer).getByText(/pi · connected/i)).toBeTruthy();
      hidden.mockReturnValue(true);
      act(() => document.dispatchEvent(new Event("visibilitychange")));
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
      expect(api.count("/api/baristas")).toBe(2);
      mounted.unmount();
    } finally { vi.useRealTimers(); }
  });

  it("keeps the directory-only stop for plain workers and reports when none stopped", async () => {
    const { api, drawer } = await renderDrawer({ baristas: (_url: URL, init?: RequestInit) => init?.method === "DELETE" ? { stopped: 0 } : [plain] });
    fireEvent.click(await within(drawer).findByRole("button", { name: "Stop /work/plain space" }));
    expect(await within(drawer).findByRole("alert")).toHaveProperty("textContent", expect.stringMatching(/no .* stopped/i));
    expect(within(drawer).queryByRole("status")).toBeNull();
    expect(within(drawer).getByText(plain.dir)).toBeTruthy();
    const request = api.calls.find((call) => call.method === "DELETE");
    expect(Object.fromEntries(request!.url.searchParams)).toEqual({ dir: plain.dir });
  });
});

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
