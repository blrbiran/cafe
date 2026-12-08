import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ThreadEnvelope, ThreadMeta } from "@cafe/protocol";
import { Store } from "../packages/daemon/src/store.ts";
import { DatabaseSync } from "node:sqlite";
import { nextFollowupOutcome, redecideFollowupOutcome } from "../packages/daemon/src/followup-outcome.ts";
import { barista, customer, identity, startDaemon, waitFor } from "./helpers.ts";

function fixture() {
  const home = mkdtempSync(join(tmpdir(), "cafe-followup-isolated-"));
  return { home, store: new Store(home) };
}
function meta(threadId: string, file: string): ThreadMeta {
  return { threadId, orderId: `${threadId}-next`, kind: "order", from: { id: "cli:user", address: "cli@root", host: "root" }, targets: [], status: "failed", summary: "question", summaryTurn: 2, createdAt: 1, file, turns: 2, replies: [], declines: [] };
}

const history = (threadId: string) => [
  { eventId: `${threadId}-created1`, threadId, orderId: `${threadId}-first`, host: "root", at: 1, event: { type: "order.created", order: { orderId: `${threadId}-first`, threadId, kind: "order", from: { id: "cli:user", address: "cli@root", host: "root" }, body: "first", chain: [], depth: 0, createdAt: 1, turn: 1, history: [] } } },
  { eventId: `${threadId}-reply`, threadId, orderId: `${threadId}-first`, host: "root", at: 2, event: { type: "order.replied", agentId: "worker", text: "saved answer", final: true } },
  { eventId: `${threadId}-close1`, threadId, orderId: `${threadId}-first`, host: "root", at: 3, event: { type: "order.closed", status: "done" } },
  { eventId: `${threadId}-created2`, threadId, orderId: `${threadId}-next`, host: "root", at: 4, event: { type: "order.created", order: { orderId: `${threadId}-next`, threadId, kind: "order", from: { id: "cli:user", address: "cli@root", host: "root" }, body: "follow-up", chain: [], depth: 0, createdAt: 4, turn: 2, history: [] } } },
  { eventId: `${threadId}-routed2`, threadId, orderId: `${threadId}-next`, host: "root", at: 5, event: { type: "order.routed", decision: { targets: [], mode: "unicast", reason: "no recipient", router: "explicit", candidates: [] } } },
  { eventId: `${threadId}-close2`, threadId, orderId: `${threadId}-next`, host: "root", at: 6, event: { type: "order.closed", status: "failed" } },
];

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
    for (const raw of history("live")) {
      const env = raw as unknown as ThreadEnvelope;
      if (env.event.type === "order.created") {
        current = { ...current, orderId: env.event.order.orderId, status: "routing", turns: env.event.order.turn, summaryTurn: env.event.order.turn, replies: [] };
      } else if (env.event.type === "order.routed") current = { ...current, status: "delivering" };
      else if (env.event.type === "order.closed" && "status" in env.event) current = { ...current, status: env.event.status };
      store.appendEvent(file, env as never);
      const next = nextFollowupOutcome(store, current, env, () => "worker@root");
      if (next) { current = next; decidedAt.push(env.eventId); }
    }
    expect(decidedAt).toEqual(["live-close2"]);
    expect(current).toMatchObject({ orderId: "live-next", status: "failed", followupOutcome: { orderId: "live-next", answer: { orderId: "live-first", turn: 1, address: "worker@root", text: "saved answer" } } });
    // A late routing puts the row back to delivering: the outcome no longer describes it (review I2).
    const late = { eventId: "live-late", threadId: "live", orderId: "live-next", host: "root", at: 7, event: { type: "order.routed", decision: { targets: ["w"], mode: "unicast", reason: "late", router: "explicit", candidates: [] } } } as unknown as ThreadEnvelope;
    store.appendEvent(file, late);
    expect(nextFollowupOutcome(store, { ...current, status: "delivering" }, late)?.followupOutcome).toBeUndefined();
    store.close();
  });

  it("is decided again for every failed Thread once at the daemon's start, then the progress table goes", () => {
    const { store } = fixture();
    for (const id of ["stalled", "fresh"]) {
      const file = join(store.home, "sessions", `${id}.jsonl`);
      store.putThread(meta(id, file));
      for (const env of history(id)) store.appendEvent(file, env as never);
    }
    store.close();
    // An older home: the projection of "stalled" claims to be complete but never decided (it stopped
    // on an offset mismatch, review I1); "fresh" has no progress row at all.
    const raw = new DatabaseSync(join(store.home, "cafe.db"));
    raw.exec("CREATE TABLE followup_projection_progress (thread_id TEXT PRIMARY KEY, offset INTEGER NOT NULL, complete INTEGER NOT NULL, state_json TEXT NOT NULL)");
    raw.exec("INSERT INTO followup_projection_progress VALUES ('stalled', 3, 1, '{}')");
    raw.close();
    const reopened = new Store(store.home);
    const decide = (m: ThreadMeta) => redecideFollowupOutcome(reopened, m, () => "worker@root");
    expect(reopened.finishFollowupProjection(decide)).toBe(2);
    for (const id of ["stalled", "fresh"]) expect(reopened.threads.get(id)?.followupOutcome).toMatchObject({ orderId: `${id}-next`, answer: { orderId: `${id}-first`, text: "saved answer" } });
    expect(reopened.finishFollowupProjection(decide)).toBe(0);
    reopened.close();
    const check = new DatabaseSync(join(store.home, "cafe.db"), { readOnly: true });
    expect(check.prepare("SELECT name FROM sqlite_master WHERE name = 'followup_projection_progress'").get()).toBeUndefined();
    check.close();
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
