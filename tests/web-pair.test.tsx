// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { stubApi } from "./web-dom.tsx";

/** Spec 2026-12-19 one person §4.2: a `cafe web` link links this browser only after the person confirms. */
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.resetModules();
});

async function openedWith(hash: string) {
  vi.resetModules();
  history.replaceState(null, "", `/${hash}`);
  const { setLang, dictFor } = await import("../packages/web/src/i18n.ts");
  setLang("en");
  const { PairPrompt } = await import("../packages/web/src/ui/PairPrompt.tsx");
  return { t: dictFor("en"), PairPrompt };
}

it("asks first, sends nothing before the click, then links with this browser's key", async () => {
  const api = stubApi({ "/api/owner/pair": { linked: true }, "/api/inbox": { questions: [], threads: [], hasMore: false }, "/api/owner": { linked: true } });
  const { t, PairPrompt } = await openedWith("#pair=ABCDEF");
  expect(location.hash).toBe("#/");
  render(<PairPrompt />);
  expect(screen.getByRole("dialog")).toBeTruthy();
  expect(api.count("/api/owner/pair")).toBe(0);
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: t.pairAccept })); });
  const call = api.calls.find((c) => c.url.pathname === "/api/owner/pair");
  expect(call?.method).toBe("POST");
  expect(call?.headers.get("x-cafe-order-owner")).toMatch(/^[0-9a-f]{64}$/);
  expect(await screen.findByText(t.pairLinked)).toBeTruthy();
});

it("does nothing when declined, and shows the daemon's refusal when the browser is someone else's", async () => {
  const api = stubApi({ "/api/owner/pair": () => new Response(JSON.stringify({ error: "conflict", message: "this browser is already linked to someone else here" }), { status: 409 }) });
  let opened = await openedWith("#pair=ONE");
  render(<opened.PairPrompt />);
  fireEvent.click(screen.getByRole("button", { name: opened.t.pairDecline }));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(api.count("/api/owner/pair")).toBe(0);
  cleanup();
  opened = await openedWith("#token=t0k&pair=TWO");
  render(<opened.PairPrompt />);
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: opened.t.pairAccept })); });
  expect(await screen.findByText(/already linked to someone else/)).toBeTruthy();
});
