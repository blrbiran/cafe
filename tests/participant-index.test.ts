import { afterEach, describe, expect, it } from "vitest";
import { threadAgents, type Order, type ThreadMeta } from "@cafe/protocol";
import { barista, customer, identity, startDaemon, tempDir, waitFor } from "./helpers.ts";
import { applyThreadState, newThreadMeta } from "../packages/daemon/src/domain/thread-state.ts";
import { envelope, order as anOrder } from "./fixtures/envelopes.ts";
import { openStore } from "./harness/store.ts";

// #255, #569: an Agent's conversations are found by its name, which outlives a session, and include
// everything it was given, answered or not, in any turn.
const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

const meta = (id: string, over: Partial<ThreadMeta> = {}): ThreadMeta => ({
  threadId: id, orderId: `${id}-order`, kind: "order", from: { id: "cli:1", address: "codex@solo", host: "solo" },
  targets: [], status: "done", summary: id, createdAt: 1000, file: `/s/${id}.jsonl`, turns: 1, replies: [], declines: [], ...over,
} as unknown as ThreadMeta);
const state = (name: string, state: string) => ({ targetStates: [{ agentId: `id-${name}`, state, address: `${name}#1@solo` }] }) as Partial<ThreadMeta>;
const fresh = () => {
  const store = openStore(tempDir(cleanup, "cafe-participant-"));
  cleanup.push(() => store.close());
  return store;
};
type S = ReturnType<typeof openStore>;
const of = (store: S, agent: string, more = {}) => store.threads.list(200, { agent, ...more }).map((t) => t.threadId).sort();
const raw = (store: S) => (store as unknown as { db: import("node:sqlite").DatabaseSync }).db;

describe("an Agent's conversations (#569)", () => {
  it.each(["pending", "acked", "replied", "declined", "failed", "skipped", "unanswered"])("lists one it was given: %s", (s) => {
    const store = fresh();
    store.putThread(meta("t", state("dev", s)));
    expect(of(store, "dev@solo")).toEqual(["t"]);
  });

  it("lists what an Agent asked, but not a person who asks under the same name", () => {
    expect(threadAgents(meta("t"))).toEqual([]);
    expect(threadAgents(meta("t", { from: { id: "01AGENT", address: "orch#2@solo", host: "solo" } }))).toEqual(["orch@solo"]);
  });

  it("lists what an Agent asked from its shell, and keeps it when a person asks the next turn", () => {
    const shell = { origin: "agent", via: { id: "01ORCH", address: "orch#1@solo" } } as Partial<ThreadMeta>;
    expect(threadAgents(meta("t", shell))).toEqual(["orch@solo"]);
    // An address somebody merely wrote down (`--via`) names nobody.
    expect(threadAgents(meta("t", { origin: "agent", via: { address: "orch@solo" } } as Partial<ThreadMeta>))).toEqual([]);
    const created = (turn: number, more: Partial<Order> = {}) => envelope({ type: "order.created", order: anOrder({ orderId: `o${turn}`, threadId: "t", turn, ...more }) }, { eventId: `e${turn}`, threadId: "t", orderId: `o${turn}` });
    const m = newThreadMeta(created(1, shell as Partial<Order>), "/t.jsonl", String);
    const next = (env: ReturnType<typeof created>) => applyThreadState(m, env, () => undefined, String);
    next(created(1, shell as Partial<Order>));
    next(created(2));
    expect(threadAgents(m)).toEqual(["orch@solo"]);
    next(created(3, { origin: "agent", from: { id: "01DEV", address: "dev#1@solo", host: "solo" } }));
    next(created(4));
    expect(threadAgents(m).sort()).toEqual(["dev@solo", "orch@solo"]);
  });

  it("finds it whatever session and instance number it had", () => {
    const store = fresh();
    store.putThread(meta("first", { replies: [{ agentId: "session-1", address: "dev#1@solo", text: "ok", at: 2 }] }));
    store.putThread(meta("second", { replies: [{ agentId: "session-2", address: "dev#2@solo", text: "ok", at: 2 }] }));
    store.putThread(meta("other", { replies: [{ agentId: "x", address: "dev2#1@solo", text: "ok", at: 2 }] }));
    expect(of(store, "dev@solo")).toEqual(["first", "second"]);
  });

  it("narrows by channel and status in the same query", () => {
    const store = fresh();
    store.putThread(meta("a", { channel: "lab", ...state("dev", "replied") }));
    store.putThread(meta("b", { channel: "ops", status: "failed", ...state("dev", "failed") }));
    expect(of(store, "dev@solo", { channel: "lab" })).toEqual(["a"]);
    expect(of(store, "dev@solo", { status: "failed" })).toEqual(["b"]);
  });

  it("turns the IDs of older releases into names on the next start, and only those", () => {
    const store = fresh();
    store.putThread(meta("old", state("dev", "replied")));
    store.putThread(meta("bad", state("dev", "replied")));
    store.putThread(meta("new", state("dev", "replied")));
    // What an older release writes, also after a fallback: the asker's ID and who answered.
    raw(store).exec("DELETE FROM thread_participants WHERE thread_id <> 'new'; INSERT INTO thread_participants VALUES ('old', 'cli:1'), ('old', 'id-dev'), ('bad', 'cli:1'); UPDATE threads SET meta = '{' WHERE thread_id = 'bad'");
    const skipped: string[] = [];
    expect(store.convertParticipants((id) => skipped.push(id), 1)).toBe(1);
    expect(skipped).toEqual(["bad"]);
    expect(raw(store).prepare("SELECT thread_id, agent_id FROM thread_participants ORDER BY thread_id").all().map((r) => Object.values(r))).toEqual([["bad", "cli:1"], ["new", "dev@solo"], ["old", "dev@solo"]]);
    expect(store.convertParticipants(() => {}, 1)).toBe(0);
  });

  it("answers a reopened Agent, one that has not answered yet, and an earlier turn's, over HTTP", async () => {
    const d = await startDaemon("participant-http", { mode: "root" });
    cleanup.push(d.stop);
    const get = async (query: string) => {
      const res = await fetch(`http://${d.addr}/api/threads?${query}`);
      return { status: res.status, ids: res.ok ? (await res.json() as ThreadMeta[]).map((t) => t.threadId) : [] };
    };
    const c = await customer(d.addr);
    cleanup.push(() => c.close());
    const answer = async (h: { ack(): Promise<unknown>; reply(t: string): Promise<unknown> }) => { await h.ack(); await h.reply("ok"); };
    const dev = await barista(d.addr, identity("dev"), answer);
    const dev2 = await barista(d.addr, identity("dev2"), answer);
    cleanup.push(() => dev2.client.close());
    const first = await c.ask({ body: "one", to: dev.rec.address });
    const done = (turns: number) => waitFor(() => { const m = d.daemon.thread(first.threadId)?.meta; return m?.status === "done" && m.turns === turns; }, 5000);
    await done(1);
    // Another Agent takes the next turn: the first keeps the conversation (F).
    await c.ask({ body: "two", to: dev2.rec.address, threadId: first.threadId });
    await done(2);
    await dev.client.close();
    const again = await barista(d.addr, identity("dev"), async () => {});
    cleanup.push(() => again.client.close());
    expect(again.rec.agentId).not.toBe(dev.rec.agentId);
    const waiting = await c.ask({ body: "three", to: again.rec.address });
    const key = `dev@${d.daemon.host}`;
    await waitFor(async () => (await get(`agent=${key}`)).ids.length === 2, 5000);
    expect((await get(`agent=${key}`)).ids).toEqual([waiting.threadId, first.threadId]);
    expect((await get(`agent=${encodeURIComponent(again.rec.address)}`)).ids).toEqual([waiting.threadId, first.threadId]);
    expect((await get(`agent=dev2@${d.daemon.host}`)).ids).toEqual([first.threadId]);
    expect((await get(`agent=${key}&channel=lab`)).ids).toEqual([]);
    expect((await get(`agent=${key}&status=done`)).ids).toEqual([first.threadId]);
    expect((await get(`agent=${dev.rec.agentId}`)).status).toBe(400);
  });
});
