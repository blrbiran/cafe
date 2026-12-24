// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { dictFor, setLang } from "../packages/web/src/i18n.ts";
import { TeamsPage } from "../packages/web/src/pages/Teams.tsx";
import { refreshStore } from "../packages/web/src/store.ts";
import { snapshot, stubApi } from "./web-dom.tsx";

/** #551: a team is stopped and started from its drawer, also while a member is open in a terminal. */
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  location.hash = "";
});

const member = (name: string, mode: "tui" | "headless", run?: string) => ({ name, mode, dir: ".", status: "idle", ...(run ? { run } : {}) });
const team = (host: string, run: string) => ({
  host, team: "lab", channel: "lab", roster: [member("orch", "tui"), member("dev", "headless", run)], online: 2, total: 2, openThreads: 0,
});

it.each(["en", "zh"] as const)("stops and starts this machine's team, and shows why it could not (%s)", async (lang) => {
  setLang(lang);
  const t = dictFor(lang);
  let run = "running";
  let refuse = false;
  const api = stubApi({
    "/api/snapshot": snapshot({ host: "here" }),
    "/api/channels": [],
    "/api/teams": () => [team("here", run)],
    "/api/team-stop": () => { run = "stopped"; return { stopped: 1, members: ["dev"], stillOnline: ["orch"] }; },
    "/api/leftovers": () => ({ leftover: run === "stopped" ? [{ member: "dev", pid: 4242, command: "node preview.js", startedAt: 0 }] : [] }),
    "/api/team-start": () => {
      if (refuse) return new Response(JSON.stringify({ error: "team_sync_required", message: "dev held after a safety stop" }), { status: 409 });
      run = "running";
      return [];
    },
  });
  await act(async () => refreshStore());
  location.hash = "#/teams?host=here&team=lab&channel=lab";
  await act(async () => { render(<TeamsPage />); });

  await act(async () => { fireEvent.click(await screen.findByRole("button", { name: t.teamStop })); });
  const call = api.calls.find((c) => c.url.pathname === "/api/team-stop");
  expect(call?.method).toBe("POST");
  // #553: what the stopped member started keeps running; say so for as long as it does.
  expect((await screen.findByRole("status")).textContent).toMatch(/4242.*node preview\.js.*dev/);
  refuse = true;
  await act(async () => { fireEvent.click(await screen.findByRole("button", { name: t.teamStart })); });
  expect((await screen.findByRole("alert")).textContent).toContain("dev held after a safety stop");
  expect(screen.getByRole("status").textContent).toContain("4242");
  // Closing the drawer does not lose it.
  await act(async () => { location.hash = "#/teams"; window.dispatchEvent(new HashChangeEvent("hashchange")); });
  expect(screen.queryByRole("status")).toBeNull();
  await act(async () => { location.hash = "#/teams?host=here&team=lab&channel=lab"; window.dispatchEvent(new HashChangeEvent("hashchange")); });
  expect((await screen.findByRole("status")).textContent).toContain("4242");
  refuse = false;
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: t.teamStart })); });
  expect(await screen.findByRole("button", { name: t.teamStop })).toBeTruthy();
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.queryByRole("status")).toBeNull();
});

it("a failed check is not a failed stop", async () => {
  setLang("en");
  const t = dictFor("en");
  let run = "running";
  stubApi({
    "/api/snapshot": snapshot({ host: "here" }), "/api/channels": [], "/api/teams": () => [team("here", run)],
    "/api/team-stop": () => { run = "stopped"; return { stopped: 1 }; },
    "/api/leftovers": () => new Response(JSON.stringify({ error: "unavailable", message: "the process table could not be read" }), { status: 503 }),
  });
  await act(async () => refreshStore());
  location.hash = "#/teams?host=here&team=lab&channel=lab";
  await act(async () => { render(<TeamsPage />); });
  expect(screen.queryByRole("status")).toBeNull();
  await act(async () => { fireEvent.click(await screen.findByRole("button", { name: t.teamStop })); });
  expect((await screen.findByRole("status")).textContent).toBe(t.teamLeftoverUnknown);
  expect(screen.queryByRole("alert")).toBeNull();
});

it("offers neither for another machine's team", async () => {
  setLang("en");
  const t = dictFor("en");
  stubApi({ "/api/snapshot": snapshot({ host: "here" }), "/api/channels": [], "/api/teams": [team("there", "running")] });
  await act(async () => refreshStore());
  location.hash = "#/teams?host=there&team=lab&channel=lab";
  await act(async () => { render(<TeamsPage />); });
  expect(await screen.findByText(t.teamRemoveRemote)).toBeTruthy();
  expect(screen.queryByRole("button", { name: t.teamStop })).toBeNull();
});
