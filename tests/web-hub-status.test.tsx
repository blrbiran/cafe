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
class BrowserSocket extends EventTarget {
  constructor() {
    super();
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
