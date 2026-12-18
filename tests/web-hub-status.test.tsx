// @vitest-environment happy-dom
import { act, cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { SnapshotView } from "@cafe/protocol/views";
import { setLang } from "../packages/web/src/i18n.ts";
import { NetworkPage } from "../packages/web/src/pages/Network.tsx";
import { Shell } from "../packages/web/src/Shell.tsx";
import { refreshStore, start } from "../packages/web/src/store.ts";
import { snapshot, stubApi } from "./web-dom.tsx";

let respondToInitialize: () => void;
let socket: BrowserSocket | undefined;
class BrowserSocket extends EventTarget {
  constructor() {
    super();
    socket = this;
    queueMicrotask(() => this.dispatchEvent(new Event("open")));
  }
  send(frame: string) {
    const { id } = JSON.parse(frame);
    respondToInitialize = () => this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ id, result: {} }) }));
  }
}

afterEach(() => {
  cleanup();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("distinguishes this machine, an unreachable Hub and unknown status in the sidebar and Network page", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("WebSocket", BrowserSocket);
  setLang("en");
  let role: Partial<SnapshotView> = { isRoot: false, rootOnline: false, rootExpected: false };
  stubApi({ "/api/snapshot": () => snapshot(role), "/api/channels": [], "/api/teams": [] });
  const noop = () => {};
  render(
    <Shell route={{ page: "network" }} detailOpen={false} settingsOpen={false} settingsClosing={false} onOpenSettings={noop} onCloseSettings={noop} onBlankClick={noop} onScrim={noop}>
      <NetworkPage />
    </Shell>,
  );
  const rail = within(screen.getByRole("navigation", { name: "cafe" }));
  const refresh = () => act(async () => respondToInitialize());
  start();
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  await refresh();
  expect(rail.getByText("Live · this machine only")).toBeTruthy();
  expect(screen.queryByText(/the hub is unreachable right now/i)).toBeNull();
  expect(rail.queryByText("Hub")).toBeNull();

  role = { isRoot: false, rootOnline: false, rootExpected: true };
  await act(refreshStore);
  expect(rail.getByText("Live · hub unreachable")).toBeTruthy();
  expect(screen.getByText(/the hub is unreachable right now/i)).toBeTruthy();

  await act(async () => setLang("zh"));
  expect(rail.getByText("实时更新中 · 连不上中心节点")).toBeTruthy();
  role = { isRoot: false, rootOnline: false, rootExpected: false };
  await act(refreshStore);
  expect(rail.getByText("实时更新中 · 仅本机")).toBeTruthy();

  await act(async () => setLang("en"));
  role = { isRoot: false, rootOnline: false };
  await act(refreshStore);
  expect(rail.getByRole("status").textContent).toBe("Live");
  expect(screen.queryByText(/the hub is unreachable right now/i)).toBeNull();

  role = { isRoot: false, rootOnline: true, rootExpected: true };
  await act(refreshStore);
  expect(rail.getByText("Live · hub online")).toBeTruthy();
  expect(rail.queryByText("Hub")).toBeNull();

  role = { isRoot: true, rootOnline: true, rootExpected: false };
  await act(refreshStore);
  expect(rail.getByText("Live · this machine is the hub")).toBeTruthy();
  expect(rail.getByText("Hub")).toBeTruthy();
});

it("#428: a hub that refused this machine reads as refused, with the reason and the step, never as unreachable", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("WebSocket", BrowserSocket);
  setLang("en");
  const refusal = { code: "host_revoked", message: "this machine was removed from the network", next: "on the hub: cafe host invite --replace pc1, then run the command it prints on this machine" };
  let role: Partial<SnapshotView> = { isRoot: false, rootOnline: false, rootExpected: true, rootRefusal: refusal };
  stubApi({ "/api/snapshot": () => snapshot(role), "/api/channels": [], "/api/teams": [] });
  const noop = () => {};
  render(
    <Shell route={{ page: "network" }} detailOpen={false} settingsOpen={false} settingsClosing={false} onOpenSettings={noop} onCloseSettings={noop} onBlankClick={noop} onScrim={noop}>
      <NetworkPage />
    </Shell>,
  );
  const rail = within(screen.getByRole("navigation", { name: "cafe" }));
  start();
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  await act(async () => respondToInitialize());
  expect(rail.getByText("Live · the hub refused this machine")).toBeTruthy();
  expect(screen.getByText("The hub refused this machine")).toBeTruthy();
  expect(screen.getByText(/this machine was removed from the network/)).toBeTruthy();
  expect(screen.getByText(/cafe host invite --replace pc1/)).toBeTruthy();
  expect(screen.queryByText(/the hub is unreachable right now/i)).toBeNull();

  // The daemon pushes the change: cleared on reconnect, set again without a reload.
  const push = (method: string, params: unknown) => act(async () => { socket!.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ method, params }) })); });
  await push("root/refusal", {});
  expect(rail.getByText("Live · hub unreachable")).toBeTruthy();
  expect(screen.queryByText("The hub refused this machine")).toBeNull();
  await push("root/refusal", { refusal });
  expect(rail.getByText("Live · the hub refused this machine")).toBeTruthy();

  await act(async () => setLang("zh"));
  expect(rail.getByText("实时更新中 · 中心节点拒绝了本机")).toBeTruthy();
  expect(screen.getByText("中心节点拒绝了这台机器")).toBeTruthy();
  await act(async () => setLang("en"));

  // Online again: a stale refusal in a snapshot is not shown.
  role = { isRoot: false, rootOnline: true, rootExpected: true, rootRefusal: refusal };
  await act(refreshStore);
  expect(rail.getByText("Live · hub online")).toBeTruthy();
});
