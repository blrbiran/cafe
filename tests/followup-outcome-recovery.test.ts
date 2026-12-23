import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ThreadMeta } from "@cafe/protocol";
import { nextFollowupOutcome } from "../packages/daemon/src/followup-outcome.ts";
import { closed, created, envelope, order, replied, threadMeta, type EventInput } from "./fixtures/envelopes.ts";
import { barista, customer, identity, startDaemon, waitFor } from "./helpers.ts";
import { openStore } from "./harness/store.ts";

function fixture() {
  const home = mkdtempSync(join(tmpdir(), "cafe-followup-isolated-"));
  return { home, store: openStore(home) };
}
const from = { id: "cli:user", address: "cli@root", host: "root" };
const meta = (threadId: string, file: string): ThreadMeta =>
  threadMeta({ threadId, orderId: `${threadId}-next`, from, status: "failed", summary: "question", summaryTurn: 2, createdAt: 1, file, turns: 2 });

const history = (threadId: string) => {
  const env = (id: string, turn: "first" | "next", at: number, event: EventInput) =>
    envelope(event, { eventId: `${threadId}-${id}`, threadId, orderId: `${threadId}-${turn}`, host: "root", at });
  const turnOrder = (turn: "first" | "next", body: string, createdAt: number, n: number) =>
    order({ orderId: `${threadId}-${turn}`, threadId, from, body, createdAt, turn: n });
  return [
    env("created1", "first", 1, created(turnOrder("first", "first", 1, 1))),
    env("reply", "first", 2, replied("saved answer", { agentId: "worker" })),
    env("close1", "first", 3, closed("done")),
    env("created2", "next", 4, created(turnOrder("next", "follow-up", 4, 2))),
    env("routed2", "next", 5, { type: "order.routed", decision: { targets: [], mode: "unicast", reason: "no recipient", router: "explicit", candidates: [] } }),
    env("close2", "next", 6, closed("failed")),
  ];
};

// Round 96 (#319 v12 A1): the follow-up outcome is decided from `events` when the current Order
// closes as failed; the per-event projection, its progress table and its 1 s sweep are gone.
describe("follow-up outcome", () => {
  it("exposes the historical answer through the HTTP list after an unroutable follow-up", async () => {
    const root = await startDaemon("followup-outcome", { mode: "root" });
    try {
      const worker = await barista(root.addr, identity("worker"), async (handle) => {
        await handle.ack();
        await handle.reply("saved answer");
      });
      const caller = await customer(root.addr);
      try {
        const first = await caller.ask({ to: "worker", body: "first question" });
        await waitFor(() => root.daemon.thread(first.threadId)?.meta.status === "done");
        worker.client.close();
        await waitFor(() => {
          const agent = root.daemon.registry.get(worker.rec.agentId);
          return !agent || agent.status === "offline";
        });
        const next = await caller.ask({ threadId: first.threadId, body: "follow-up" });
        expect(next.decision.targets).toEqual([]);
        const response = await fetch(`http://${root.addr}/api/threads`);
        expect(response.ok).toBe(true);
        const threads = await response.json() as ThreadMeta[];
        expect(threads.find((thread) => thread.threadId === first.threadId)).toMatchObject({
          orderId: next.orderId,
          status: "failed",
          replies: [],
          followupOutcome: { orderId: next.orderId, answer: { orderId: first.orderId, text: "saved answer" } },
        });
      } finally {
        caller.close();
        worker.client.close();
      }
    } finally {
      await root.stop();
    }
  });
  it("decides a new failed follow-up on its close event, and only there", () => {
    const { store } = fixture();
    const file = join(store.home, "sessions", "live.jsonl");
    let current: ThreadMeta = { ...meta("live", file), orderId: "live-first", status: "routing", summaryTurn: 1, turns: 1 };
    store.putThread(current);
    const decidedAt: string[] = [];
    for (const env of history("live")) {
      if (env.event.type === "order.created") {
        current = { ...current, orderId: env.event.order.orderId, status: "routing", turns: env.event.order.turn, summaryTurn: env.event.order.turn, replies: [] };
      } else if (env.event.type === "order.routed") current = { ...current, status: "delivering" };
      else if (env.event.type === "order.closed" && "status" in env.event) current = { ...current, status: env.event.status };
      store.appendEvent(file, env);
      const next = nextFollowupOutcome(store, current, env, () => "worker@root");
      if (next) { current = next; decidedAt.push(env.eventId); }
    }
    expect(decidedAt).toEqual(["live-close2"]);
    expect(current).toMatchObject({ orderId: "live-next", status: "failed", followupOutcome: { orderId: "live-next", answer: { orderId: "live-first", turn: 1, address: "worker@root", text: "saved answer" } } });
    // A late routing puts the row back to delivering: the outcome no longer describes it (review I2).
    const late = envelope(
      { type: "order.routed", decision: { targets: ["w"], mode: "unicast", reason: "late", router: "explicit", candidates: [] } },
      { eventId: "live-late", threadId: "live", orderId: "live-next", host: "root", at: 7 },
    );
    store.appendEvent(file, late);
    expect(nextFollowupOutcome(store, { ...current, status: "delivering" }, late)?.followupOutcome).toBeUndefined();
    store.close();
  });

  it("reads a bounded page by record count", () => {
    const { store } = fixture();
    const file = join(store.home, "sessions", "bounded.jsonl");
    for (const env of history("bounded")) store.appendEvent(file, env as never);
    // Round 85: the byte bound became a seq cursor; the promise is now "a page, then the next".
    expect(store.readEventsFromSeq(store.threadIdOf(file)!, 0).length).toBeGreaterThan(2);
    const page = store.readEventsPage(file, 2).events;
    expect(page).toHaveLength(2);
    expect(store.readEventsPage(file, 2, page[0]!.eventId).events.every((e) => e.eventId !== page[0]!.eventId)).toBe(true);
    store.close();
  });

});
