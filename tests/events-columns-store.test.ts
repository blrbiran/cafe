import { mkdtempSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ThreadEnvelope } from "@cafe/protocol";
import { Store } from "../packages/daemon/src/store.ts";
import { eventColumns, eventColumnValues } from "../packages/daemon/src/event-columns.ts";

/**
 * Round 85: the columns are an assertion about the json, so they must never disagree with it. This is
 * the one test that reads both: every stored row is compared against `eventColumns(parse(json))`.
 */
const at = 1_735_689_600_000;
const host = "h1";
const from = { id: "cli:owner", address: "cli@h1", host };
const T = "t-cols";

let n = 0;
const env = (orderId: string, event: Record<string, unknown>, extra: Partial<ThreadEnvelope> = {}): ThreadEnvelope =>
  ({ eventId: `e-${orderId}-${++n}`, threadId: T, orderId, host, at: at + n, event, ...extra } as unknown as ThreadEnvelope);
const order = (orderId: string, extra: Record<string, unknown> = {}) => ({
  orderId, threadId: T, kind: "order", from, body: "body", createdAt: at, turn: 1, chain: [], depth: 0, history: [], ...extra,
});

const stream = (): ThreadEnvelope[] => [
  env("o1", { type: "order.created", order: order("o1", { needsHuman: true, clarificationRecipient: { id: "a", address: "a@h1", host: "h2" } }) }),
  env("o1", { type: "order.routed", decision: { targets: [] } }),
  env("o1", { type: "order.assigned", assignment: { assignmentId: "as1", targetAgentId: "w", targetHostId: host, bodyHash: "0".repeat(64) } }),
  env("o1", { type: "order.delivered", agentId: "w", assignmentId: "as1", protectedIdentity: true }),
  env("o1", { type: "order.acked", agentId: "w", assignmentId: "as1" }),
  env("o1", { type: "order.heartbeat", agentId: "w", assignmentId: "as1" }),
  env("o1", { type: "order.replied", agentId: "w", assignmentId: "as1", text: "draft", final: false, awaitingOwner: true }),
  env("o1", { type: "order.replied", agentId: "w", assignmentId: "as1", text: "answer", final: true }),
  env("o1", { type: "order.final-accepted", agentId: "w", assignmentId: "as1", replyEventId: "r1", text: "answer" }),
  env("o1", { type: "order.reported", agentId: "w", text: "extra", source: "operator" }),
  env("o1", { type: "order.overridden", targetAgentId: "w", text: "op", final: true }),
  env("o1", { type: "order.declined", agentId: "w", assignmentId: "as1", reason: "no" }),
  env("o1", { type: "order.dispatch-failed", agentId: "w", assignmentId: "as1", reason: "x" }),
  env("o1", { type: "order.failed", agentId: "w", assignmentId: "as1", reason: "x" }),
  env("o1", { type: "order.cancelled", by: "cli@h1" }),
  env("o1", { type: "subthread.closed", childThreadId: "t2", status: "done", summary: "s" }),
  env("o1", { type: "order.closed", status: "done" }),
  env("o2", { type: "order.replaced", previousOrderId: "o1", order: order("o2"), decision: { targets: [] }, assignments: [] }),
];

describe("events columns", () => {
  const dirs: string[] = [];
  afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });

  it("every stored row's columns equal the extractor's answer for its json", () => {
    const dir = mkdtempSync(join(tmpdir(), "cafe-cols-"));
    dirs.push(dir);
    const store = new Store(dir, { authority: "sqlite" });
    const file = store.threadFile(T, at);
    for (const e of stream()) store.appendEvent(file, e);
    const db = new DatabaseSync(join(dir, "cafe.db"), { readOnly: true });
    try {
      const rows = db.prepare("SELECT json, type, agent_id, assignment_id, previous_order_id, target_agent_id, child_thread_id, from_host, clarification_recipient, source, text_hash, needs_human, final, audit_only, awaiting_owner, protected, status FROM events WHERE thread_id = ? ORDER BY seq").all(T) as Record<string, unknown>[];
      expect(rows).toHaveLength(stream().length);
      for (const row of rows) {
        const expected = eventColumnValues(eventColumns(JSON.parse(row.json as string) as ThreadEnvelope));
        const actual = [row.type, row.agent_id, row.assignment_id, row.previous_order_id, row.target_agent_id, row.child_thread_id, row.from_host, row.clarification_recipient, row.source, row.text_hash, row.needs_human, row.final, row.audit_only, row.awaiting_owner, row.protected, row.status];
        expect(actual).toEqual(expected);
      }
    } finally {
      db.close();
      store.close();
    }
  });

  it("backfills an events table created without the columns, and is idempotent", () => {
    const dir = mkdtempSync(join(tmpdir(), "cafe-cols-old-"));
    dirs.push(dir);
    // Build the old shape and a row by hand, then open a Store on it.
    const db = new DatabaseSync(join(dir, "cafe.db"));
    db.exec(`CREATE TABLE events (event_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, order_id TEXT NOT NULL, seq INTEGER NOT NULL, at INTEGER NOT NULL, host TEXT NOT NULL, event_host_id TEXT, json TEXT NOT NULL, UNIQUE(thread_id, seq))`);
    const legacy = env("o1", { type: "order.replied", agentId: "w", text: "backfilled", final: true });
    db.prepare("INSERT INTO events(event_id, thread_id, order_id, seq, at, host, event_host_id, json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(legacy.eventId, T, "o1", 1, legacy.at, host, null, JSON.stringify(legacy));
    db.close();

    const store = new Store(dir, { authority: "sqlite" });
    try {
      const first = store.debugEventsColumns(legacy.eventId);
      expect(first).toMatchObject({ type: "order.replied", agent_id: "w", final: 1 });
      store.close();
      const again = new Store(dir, { authority: "sqlite" });
      try {
        expect(again.debugEventsColumns(legacy.eventId)).toEqual(first);
      } finally { again.close(); }
    } finally { try { store.close(); } catch { /* already closed */ } }
  });
});