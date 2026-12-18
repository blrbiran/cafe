// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { setLang } from "../packages/web/src/i18n.ts";
import { NetworkPage } from "../packages/web/src/pages/Network.tsx";
import { refreshStore } from "../packages/web/src/store.ts";
import { snapshot, stubApi } from "./web-dom.tsx";

// Round 155 (user decision): the Network page lists machines removed from a TLS network and invites
// one back with a `--replace` invitation.
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const command = "cafe connect hub.lan:4778 --token t0k --invite abc --ca-fingerprint AA";

it("lists removed machines on the hub and hands back the command that invites one back", async () => {
  setLang("en");
  const api = stubApi({
    "/api/snapshot": snapshot({ isRoot: true }),
    "/api/hosts/removed": [{ host: "old-mac", hostId: "H1" }],
    "/api/host/join-command": (_url: URL, init?: RequestInit) => {
      expect(JSON.parse(String(init?.body))).toEqual({ replaceHost: "old-mac" });
      return { commands: [command], inviteExpiresAt: Date.now() + 1_800_000, inviteHost: "old-mac", needsInvite: false };
    },
  });
  await act(async () => { await refreshStore(); });
  render(<NetworkPage />);
  const section = await screen.findByRole("region", { name: "Removed machines" });
  expect(section.textContent).toContain("old-mac");
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Invite back" })); });
  expect(await screen.findByText(command)).toBeTruthy();
  expect(screen.getByText(/Run this on old-mac/)).toBeTruthy();
  expect(api.count("/api/host/join-command")).toBe(1);
});

it("tells another device the CLI step when it cannot mint the invitation", async () => {
  setLang("zh");
  stubApi({
    "/api/snapshot": snapshot({ isRoot: true }),
    "/api/hosts/removed": [{ host: "old-mac", hostId: "H1" }],
    "/api/host/join-command": new Response(JSON.stringify({ error: "forbidden", message: "join commands are generated on the Root itself" }), { status: 400 }),
  });
  await act(async () => { await refreshStore(); });
  render(<NetworkPage />);
  await screen.findByRole("region", { name: "已移除的机器" });
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "邀请回来" })); });
  expect(await screen.findByText(/cafe host invite --replace old-mac/)).toBeTruthy();
});

it("shows the hub's own answer when the invitation fails on the hub", async () => {
  setLang("en");
  stubApi({
    "/api/snapshot": snapshot({ isRoot: true }),
    "/api/hosts/removed": [{ host: "old-mac", hostId: "H1" }],
    "/api/host/join-command": new Response(JSON.stringify({ error: "host_online", message: "Host 'old-mac' must be offline before re-enrollment" }), { status: 409 }),
  });
  await act(async () => { await refreshStore(); });
  render(<NetworkPage />);
  await screen.findByRole("region", { name: "Removed machines" });
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Invite back" })); });
  expect(await screen.findByText(/must be offline before re-enrollment/)).toBeTruthy();
  expect(screen.queryByText(/Invitations are created on the hub itself/)).toBeNull();
});

it("shows nothing on a hub with no removed machine", async () => {
  setLang("en");
  const api = stubApi({ "/api/snapshot": snapshot({ isRoot: true }), "/api/hosts/removed": [] });
  await act(async () => { await refreshStore(); });
  render(<NetworkPage />);
  await act(async () => {});
  expect(api.count("/api/hosts/removed")).toBe(1);
  expect(screen.queryByRole("region", { name: "Removed machines" })).toBeNull();
});

it("does not ask a child for removed machines", async () => {
  setLang("en");
  const api = stubApi({ "/api/snapshot": snapshot({ isRoot: false }), "/api/hosts/removed": [] });
  await act(async () => { await refreshStore(); });
  render(<NetworkPage />);
  await act(async () => {});
  expect(api.count("/api/hosts/removed")).toBe(0);
});

it("asks a plain-HTTP Root for removed machines once, not on every roster change (spec 2026-12-19 one person §4.5)", async () => {
  setLang("en");
  const d = (host: string, online: boolean) => ({ host, online, url: `http://${host}:4777`, agents: 0, since: 1 });
  let daemons = [d("pc1", true)];
  const api = stubApi({
    "/api/snapshot": () => snapshot({ isRoot: true, daemons: daemons as never }),
    "/api/hosts/removed": () => new Response(JSON.stringify({ error: "tls_required", message: "machines are removed only on a TLS network" }), { status: 403 }),
  });
  await act(async () => { await refreshStore(); });
  render(<NetworkPage />);
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  expect(api.count("/api/hosts/removed")).toBe(1);
  daemons = [d("pc1", false)];
  await act(async () => { await refreshStore(); });
  daemons = [d("pc1", true), d("pc2", true)];
  await act(async () => { await refreshStore(); });
  expect(api.count("/api/hosts/removed")).toBe(1);
  expect(screen.queryByRole("region", { name: "Removed machines" })).toBeNull();
});
