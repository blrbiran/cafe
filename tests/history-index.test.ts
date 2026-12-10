import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { ThreadEnvelope } from "@cafe/protocol";
import { orderReplyView } from "@cafe/protocol";
import { Store } from "../packages/daemon/src/store.ts";
import { openStore } from "./harness/store.ts";
import { useCleanup } from "./helpers.ts";

/**
 * #319 v18 §3.B.2: `history()` reads the prompt rows through partial indexes (schema v10) instead of
 * paging the Thread. This file holds the equivalence proof against the general predicate, plus the
 * plan that makes it cheap.
 */

const cleanup = useCleanup();
const at = 1_700_000_000_000;

function store(): { store: Store; file: string; home: string } {
  const home = mkdtempSync(join(tmpdir(), "cafe-history-"));
  const s = openStore(home);
  cleanup.push(() => { s.close(); rmSync(home, { recursive: true, force: true }); });
  return { store: s, file: s.threadFile("t", at), home };
}

const order = (orderId: string, turn: number) => ({
  orderId, threadId: "t", kind: "order" as const, channel: "default",
  from: { id: "cli:1", address: "cli@root", host: "root" }, origin: "human" as const,
  body: `question ${turn}`, chain: [], depth: 0, createdAt: at + turn, turn, history: [],
});

/** A Thread with every row kind that can reach the prompt history, including the subtle ones. */
function seed(s: Store, file: string): ThreadEnvelope[] {
  const env = (eventId: string, event: ThreadEnvelope["event"], offset = 0): ThreadEnvelope => ({ eventId, threadId: "t", orderId: "o1", host: "root", at: at + offset, event });
  const events: ThreadEnvelope[] = [
    env("e1", { type: "order.created", order: order("o1", 1) }),
    env("e2", { type: "order.replied", agentId: "a", text: "a working note", final: false }),
    // A final reply that awaits the owner's acceptance: not a final answer yet.
    env("e3", { type: "order.replied", agentId: "a", text: "the answer", final: true, awaitingOwner: true, assignmentId: "s1" }),
    // The accepted decision names that reply (protocol 6): this is the row history shows.
    env("e4", { type: "order.final-accepted", agentId: "a", assignmentId: "s1", replyEventId: "e3" }),
    env("e5", { type: "order.replied", agentId: "a", text: "another look", final: false }),
    // An operator override that is final counts as a final answer; a non-final one does not.
    env("e6", { type: "order.overridden", targetAgentId: "a", text: "override text", final: true }),
    env("e7", { type: "order.overridden", targetAgentId: "a", text: "not final", final: false }),
    env("e8", { type: "order.overridden", targetAgentId: "a", text: "audit only", final: false, auditOnly: true }),
    EnvCreatedSecond(),
  ];
  for (const e of events) s.appendEvent(file, e);
  return events;
}

/** A replacement creation, which is a turn row like `order.created`. */
function EnvCreatedSecond(): ThreadEnvelope {
  return { eventId: "e9", threadId: "t", orderId: "o2", host: "root", at: at + 9, event: { type: "order.replaced", previousOrderId: "o1", order: order("o2", 2) } };
}

describe("#319 v18 §3.B.2: indexed prompt history", () => {
  it("returns exactly the rows the general predicate returns, oldest first", () => {
    const { store: s, file } = store();
    seed(s, file);
    const expected = s.readMatchingEvents(file, 12, ({ event }) =>
      event.type === "order.created" || event.type === "order.replaced" || orderReplyView(event)?.final === true,
      ["order.created", "order.replaced", "order.replied", "order.final-accepted", "order.overridden"],
    );
    const actual = s.readHistoryEvents(file, 12);
    expect(actual.map((e) => e.eventId)).toEqual(expected.map((e) => e.eventId));
    // The subtle expectations, so a future change to either side is visible here:
    expect(actual.map((e) => e.eventId)).toEqual(["e1", "e4", "e6", "e9"]);
    // The accepted decision is hydrated: its text comes from the reply it names.
    expect(actual.find((e) => e.eventId === "e4")?.event).toMatchObject({ type: "order.final-accepted", text: "the answer" });
  });

  it("bounds the answer to the newest rows across a long Thread", () => {
    const { store: s, file } = store();
    for (let i = 0; i < 300; i++) {
      s.appendEvent(file, { eventId: `c${i}`, threadId: "t", orderId: "o1", host: "root", at: at + i, event: { type: "order.replied", agentId: "a", text: `note ${i}`, final: false } });
    }
    const events = seed(s, file);
    const actual = s.readHistoryEvents(file, 2);
    // e8 is an audit-only override and e7 a non-final one: neither is a history row.
    expect(events.map((e) => e.eventId)).toContain("e8");
    expect(actual.map((e) => e.eventId)).toEqual(["e6", "e9"]);
  });

  it("uses the partial indexes, not a Thread scan", () => {
    const { store: s } = store();
    const db = (s as unknown as { db: { prepare(sql: string): { all(...a: unknown[]): Array<{ detail: string }> } } }).db;
    const plan = (sql: string) => db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all("t", 12).map((r) => r.detail).join(" | ").replace(/\s+/g, " ");
    expect(plan(`SELECT seq, json FROM events WHERE thread_id = ?
      AND (type IN ('order.created', 'order.replaced', 'order.final-accepted') OR final_answer = 1
        OR (type = 'order.overridden' AND final = 1))
      ORDER BY seq DESC LIMIT ?`)).toMatch(/events_thread_history/);
  });
});
