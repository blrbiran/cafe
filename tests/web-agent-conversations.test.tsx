// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ThreadMeta } from "@cafe/protocol";
import { App } from "../packages/web/src/App.tsx";
import { dictFor, setLang } from "../packages/web/src/i18n.ts";
import { FeedPage } from "../packages/web/src/pages/Feed.tsx";
import { agentThreads, closeThread, getState, loadOlder, openComposer, openThread, closeComposer, refreshStore, setChannel, syncList } from "../packages/web/src/store.ts";
import { barista, snapshot, stubApi, thread } from "./web-dom.tsx";

// Round 198 (#569): an Agent's list is a list of its own. What the channel list has not loaded comes by
// itself, and paging it leaves the channel list where it was.
const t = dictFor("en");
const by = (name: string, n: number, over: Partial<ThreadMeta> = {}) => thread({
  threadId: `${name}-${n}`, orderId: `o-${name}-${n}`, summary: `${name} question ${n}`, createdAt: n, lastActivityAt: n, channel: "ops",
  targets: [`id-${name}`], replies: [{ agentId: `id-${name}`, address: `${name}#1@solo`, text: "ok", at: n }], ...over,
});
/** A full snapshot, so older pages exist: one of dev's among many of rev's. */
const newest = [by("dev", 9000), ...Array.from({ length: 199 }, (_, i) => by("rev", 8999 - i))];
const boundary = newest.at(-1)!;
const older = { dev: [by("dev", 50), by("dev", 40)], rev: Array.from({ length: 50 }, (_, i) => by("rev", 60 - i)) };

let api: ReturnType<typeof stubApi>;
const pages = () => api.calls.filter((c) => c.url.pathname === "/api/threads").map((c) => Object.fromEntries(c.url.searchParams));
beforeEach(() => {
  setLang("en");
  api = stubApi({
    "/api/snapshot": (url: URL) => snapshot({ threads: url.searchParams.get("channel") === "ops" ? newest : [], agents: [barista({ name: "dev", address: "dev#2@solo", channels: ["ops"] }), barista({ name: "solo" })] }),
    "/api/threads": (url: URL) => (url.searchParams.get("agent") === "dev@solo" ? older.dev : older.rev),
    "/api/channels": [], "/api/teams": [], "/api/inbox": { threads: [], questions: [] },
  });
});
afterEach(async () => {
  cleanup();
  closeComposer();
  syncList("default");
  await act(async () => refreshStore());
  vi.unstubAllGlobals();
  location.hash = "";
});
const show = (agent?: string) => render(<FeedPage filter="all" channel="ops" agent={agent} />);

describe("an Agent's list", () => {
  it("loads what the channel list has not, by itself, from where that list ends", async () => {
    // The channel and the Agent change together, before the channel's snapshot is there.
    act(() => syncList("ops", "dev@solo"));
    expect(pages()).toEqual([]);
    await waitFor(() => expect(getState().agentList).toMatchObject({ loaded: true, done: true }));
    expect(pages()).toEqual([{ limit: "50", before: String(boundary.createdAt), beforeId: boundary.threadId, channel: "ops", agent: "dev@solo" }]);
    show("dev@solo");
    for (const n of [9000, 50, 40]) expect(screen.getByText(`dev question ${n}`)).toBeTruthy();
    expect(screen.queryByText("rev question 8999")).toBeNull();
  });

  it("leaves the channel list's place alone, so nothing is skipped afterwards", async () => {
    act(() => syncList("ops", "dev@solo"));
    await waitFor(() => expect(getState().agentList?.done).toBe(true));
    act(() => syncList("ops"));
    expect(getState().agentList).toBeUndefined();
    expect(getState().threads).toHaveLength(200);
    await act(async () => loadOlder());
    expect(pages().at(-1)).toEqual({ limit: "50", before: String(boundary.createdAt), beforeId: boundary.threadId, channel: "ops" });
  });

  it("drops a page that arrives for another Agent or channel", async () => {
    setChannel("ops");
    await act(async () => refreshStore());
    act(() => syncList("ops", "dev@solo"));
    act(() => syncList("ops", "rev@solo"));
    await waitFor(() => expect(getState().agentList?.loaded).toBe(true));
    expect(getState().agentList!.rows.every((x) => x.threadId.startsWith("rev"))).toBe(true);
    act(() => syncList("ops", "dev@solo"));
    act(() => syncList("default"));
    await act(async () => refreshStore());
    expect(getState()).toMatchObject({ channel: "default", threads: [], agentList: undefined });
  });

  it("starts paging again after a new snapshot and shows each conversation once", async () => {
    act(() => syncList("ops", "dev@solo"));
    await waitFor(() => expect(getState().agentList?.loaded).toBe(true));
    await act(async () => refreshStore());
    await waitFor(() => expect(getState().agentList?.loaded).toBe(true));
    expect(pages()).toHaveLength(2);
    show("dev@solo");
    expect(screen.getAllByText("dev question 50")).toHaveLength(1);
  });

  it("pages on from its own last row", async () => {
    act(() => syncList("ops", "rev@solo"));
    await waitFor(() => expect(getState().agentList?.loaded).toBe(true));
    expect(getState().agentList).toMatchObject({ done: false, cursor: { threadId: "rev-11" } });
    await act(async () => loadOlder());
    expect(pages().at(-1)).toMatchObject({ before: "11", beforeId: "rev-11", agent: "rev@solo" });
  });

  it("says it is loading, not that there is nothing, until the channel's first page is there", async () => {
    act(() => syncList("ops", "dev@solo"));
    show("dev@solo");
    expect(screen.queryByText(t.emptyFilter)).toBeNull();
    expect(screen.queryByRole("button", { name: t.loadOlder })).toBeNull();
    await act(async () => loadOlder());
    expect(pages().every((p) => p.before)).toBe(true);
    await waitFor(() => expect(screen.getByText("dev question 50")).toBeTruthy());
  });

  it("replaces an outdated copy in the channel list after a reconnect", async () => {
    act(() => syncList("ops", "dev@solo"));
    await waitFor(() => expect(getState().agentList?.loaded).toBe(true));
    // Opening an older conversation while it runs puts its copy in the channel list.
    api = stubApi({
      "/api/snapshot": (url: URL) => snapshot({ threads: url.searchParams.get("channel") === "ops" ? newest : [] }), "/api/threads/dev-50": { meta: by("dev", 50, { status: "working" }), events: [] },
      "/api/threads": () => older.dev, "/api/channels": [], "/api/teams": [], "/api/inbox": { threads: [], questions: [] },
    });
    await act(async () => openThread("dev-50"));
    const status = () => agentThreads("dev@solo", getState().threads, getState().agentList).find((x) => x.threadId === "dev-50")?.status;
    expect(status()).toBe("working");
    act(() => closeThread());
    await act(async () => refreshStore());
    await waitFor(() => expect(status()).toBe("done"));
  });

  it("starts at the new boundary when so much is new that the older pages no longer meet it", async () => {
    setChannel("ops");
    await act(async () => refreshStore());
    await act(async () => loadOlder());
    expect(getState().older).toMatchObject({ loaded: true, cursor: { threadId: "rev-11" } });
    const later = Array.from({ length: 200 }, (_, i) => by("rev", 20_000 - i));
    api = stubApi({ "/api/snapshot": (url: URL) => snapshot({ threads: url.searchParams.get("channel") === "ops" ? later : [] }), "/api/threads": () => [], "/api/channels": [], "/api/teams": [], "/api/inbox": { threads: [], questions: [] } });
    await act(async () => refreshStore());
    expect(getState().older).toMatchObject({ loaded: false, done: false, cursor: { threadId: "rev-19801" } });
  });

  it("asks nothing more of a channel that is loaded whole", async () => {
    act(() => syncList("default", "solo@solo"));
    await act(async () => refreshStore());
    render(<FeedPage filter="all" channel="default" agent="solo@solo" />);
    expect(screen.getByText(t.emptyFilter)).toBeTruthy();
    expect(pages()).toEqual([]);
  });
});

describe("the way there and back", () => {
  it("keeps the Agent when a conversation is opened and closed", async () => {
    location.hash = "#/?channel=ops&agent=dev@solo";
    api = stubApi({
      "/api/snapshot": snapshot({ threads: [by("dev", 9000)], agents: [barista({ name: "dev", address: "dev#2@solo" })] }),
      "/api/threads/dev-9000": { meta: by("dev", 9000), events: [] }, "/api/threads": [], "/api/channels": [], "/api/teams": [], "/api/inbox": { threads: [], questions: [] },
    });
    await act(async () => { setChannel("ops"); await refreshStore(); });
    render(<App />);
    fireEvent.click(await screen.findByText("dev question 9000"));
    await waitFor(() => expect(location.hash).toBe("#/threads/dev-9000?channel=ops&agent=dev@solo"));
    act(() => { fireEvent.keyDown(window, { key: "Escape" }); });
    await waitFor(() => expect(location.hash).toBe("#/?channel=ops&agent=dev@solo"));
  });

  it("sends a question to an Agent where it works and says so", async () => {
    const posted: Array<Record<string, unknown>> = [];
    api = stubApi({
      "/api/snapshot": snapshot({ agents: [barista({ name: "dev", address: "dev#2@solo", channels: ["ops"] })] }), "/api/channels": [], "/api/teams": [],
      "/api/orders": (_: URL, init?: RequestInit) => { posted.push(JSON.parse(String(init!.body))); return { orderId: "o", threadId: "x" }; },
    });
    await act(async () => { setChannel("default"); await refreshStore(); });
    act(() => openComposer("dev#2@solo"));
    const { container } = render(<FeedPage filter="all" channel="default" />);
    expect(screen.getByText("#ops")).toBeTruthy();
    const send = async () => {
      fireEvent.change(container.querySelector("#cafe-q")!, { target: { value: "hello" } });
      await act(async () => { fireEvent.submit(container.querySelector("form")!); });
    };
    await send();
    expect(posted[0]).toMatchObject({ to: "dev#2@solo" });
    expect(posted[0]).not.toHaveProperty("channel");
    expect(location.hash).toBe("#/threads/x?channel=ops");
    act(() => openComposer());
    await send();
    expect(posted[1]).toMatchObject({ channel: "default" });
  });
});
