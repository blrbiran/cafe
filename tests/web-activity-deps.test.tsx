// @vitest-environment happy-dom
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { dictFor, setLang } from "../packages/web/src/i18n.ts";
import { AgentsPage } from "../packages/web/src/pages/Agents.tsx";
import { TeamsPage } from "../packages/web/src/pages/Teams.tsx";
import { refreshStore } from "../packages/web/src/store.ts";
import { snapshot, stubApi, thread } from "./web-dom.tsx";

// #141: Teams and Agents listed "any thread activity" in their useEffect dependencies, so ten
// unrelated Threads triggered 26 /api/teams and 25 /api/routing/hints calls. Teams reloads its
// directory on roster revisions now, not mere agent traffic. Routing hints still use the registry.
const t = dictFor("en");

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** A daemon whose Threads keep moving; `registryVersion` moves only when the test says so. */
function daemon() {
  const state = { registryVersion: 1, tick: 0 };
  const api = stubApi({
    "/api/snapshot": () => snapshot({
      registryVersion: state.registryVersion,
      threads: Array.from({ length: 10 }, (_, i) => thread({ threadId: `t${i}`, status: "working", turns: 1 + state.tick, lastActivityAt: 100 + state.tick })),
    }),
    "/api/channels": [],
    "/api/teams": [],
    "/api/routing/hints": { learn: true, hints: {} },
  });
  /** Ten Threads move (a new snapshot with different Thread records, same registry). */
  const threadsMove = async () => {
    for (let i = 0; i < 10; i++) {
      state.tick++;
      await act(async () => refreshStore());
    }
  };
  const registryChanges = async () => {
    state.registryVersion++;
    await act(async () => refreshStore());
  };
  return { api, threadsMove, registryChanges };
}

describe("no refetch on unrelated Thread activity (#141)", () => {
  it("does not refetch teams when a Thread moves or an agent changes presence", async () => {
    setLang("en");
    const { api, threadsMove, registryChanges } = daemon();
    await act(async () => refreshStore());
    render(<TeamsPage />);
    await screen.findByText(t.noTeams);
    // The store's own snapshot refresh asks for /api/teams once per snapshot; the rest is the page.
    const byPage = () => api.count("/api/teams") - api.count("/api/snapshot");
    expect(byPage()).toBe(1);

    await threadsMove();
    expect(byPage()).toBe(1);

    await registryChanges();
    expect(byPage()).toBe(1);
  });

  it("does not refetch routing hints when any Thread moves", async () => {
    setLang("en");
    const { api, threadsMove, registryChanges } = daemon();
    await act(async () => refreshStore());
    render(<AgentsPage />);
    await waitFor(() => expect(api.count("/api/routing/hints")).toBe(1));

    await threadsMove();
    expect(api.count("/api/routing/hints")).toBe(1);

    await registryChanges();
    await waitFor(() => expect(api.count("/api/routing/hints")).toBe(2));
  });
});
