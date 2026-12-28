// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { AgentRecord } from "@cafe/protocol";
import { groupAgents } from "../packages/web/src/agents.ts";
import { dictFor, setLang } from "../packages/web/src/i18n.ts";
import { whoAddress, whoName } from "../packages/web/src/outcome.ts";
import { ConversationPage } from "../packages/web/src/pages/Conversation.tsx";
import { TeamsPage } from "../packages/web/src/pages/Teams.tsx";
import { openThread, refreshStore, useStore } from "../packages/web/src/store.ts";
import { snapshot, stubApi, thread } from "./web-dom.tsx";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); location.hash = ""; });

it("makes same-duty members distinct even when their friendly display names collide", () => {
  const agents = Object.fromEntries(["dev", "dev2"].map((member) => [member, { name: member, member, displayName: "Developer", duty: "developer", team: "Lab", address: `${member}#1@local` }])) as Record<string, AgentRecord>;
  expect([whoName("dev", agents), whoName("dev2", agents)]).toEqual(["dev", "dev2"]);
  expect(whoAddress("dev2", agents)).toBe("dev2 · developer · Lab");
  const shared = { a: { ...agents.dev2!, host: "local", address: "dev2#1@local", teamChannel: "lab" }, b: { ...agents.dev2!, host: "other", address: "dev2#1@other", teamChannel: "lab" } };
  expect(whoAddress("a", shared)).not.toBe(whoAddress("b", shared));
});

it("uses distinguishable status pills for children without adding a second copy of the status", async () => {
  setLang("en");
  const parent = thread({ threadId: "parent", orderId: "p1" });
  const child = (id: string) => thread({ threadId: id, orderId: `o-${id}`, parentThreadId: "parent", parentOrderId: "p1", summary: id });
  stubApi({ "/api/threads/parent": { meta: parent, events: [] }, "/api/threads": { children: [
    { ...child("building"), status: "working" },
    { ...child("tested"), status: "done", replies: [{ agentId: "d", text: "verified", at: 20 }] },
    { ...child("result later"), status: "done", resultPending: true, replies: [{ agentId: "d", text: "started", at: 20 }] },
    { ...child("broken"), status: "failed" },
  ], partial: false } });
  await act(() => openThread("parent"));
  render(<ConversationPage threadId="parent" />);
  const card = (await screen.findByRole("button", { name: /Linked tasks \(4\)/ })).closest("section")!;
  expect([...card.querySelectorAll("a")].map((a) => a.textContent)).toEqual(["result later", "broken", "building", "tested"]);
  expect([...card.querySelectorAll(".pill")].map((p) => p.getAttribute("data-tone"))).toEqual(["warn", "danger", "info", "ok"]);
});

it("shares explicit stop and restart state with navigation", async () => {
  setLang("en");
  const t = dictFor("en");
  let run = "running";
  const roster = (host: string, state?: string) => ({ host, team: "lab", channel: "lab", online: 0, total: 2, openThreads: 0, roster: [
    { mode: "headless", run: "terminal", name: "orch", dir: "." }, { mode: "headless", name: "dev", dir: "dev", ...(state ? { run: state } : {}) },
  ] });
  stubApi({ "/api/snapshot": snapshot({ host: "here" }), "/api/teams": () => [roster("here", run), roster("there")], "/api/channels": [],
    "/api/team-stop": () => { run = "stopped"; return { stopped: 1 }; },
    "/api/team-start": () => { run = "running"; return []; },
    "/api/leftovers": { leftover: [] },
  });
  const Rail = () => <output aria-label="Stopped rosters">{groupAgents([], useStore((s) => s.teams)).flatMap((g) => g.kind === "team" && g.backgroundStopped ? [g.host] : []).join(",")}</output>;
  await act(() => refreshStore());
  location.hash = "#/teams?host=here&team=lab&channel=lab";
  await act(async () => { render(<><TeamsPage /><Rail /></>); });
  expect(screen.getByRole("status", { name: "Stopped rosters" }).textContent).toBe("");
  await act(async () => { fireEvent.click(await screen.findByRole("button", { name: t.teamStop })); });
  expect(screen.getByRole("status", { name: "Stopped rosters" }).textContent).toBe("here");
  await act(async () => { fireEvent.click(await screen.findByRole("button", { name: t.teamStart })); });
  expect(screen.getByRole("status", { name: "Stopped rosters" }).textContent).toBe("");
});
