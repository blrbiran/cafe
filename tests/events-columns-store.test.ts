import { mkdtempSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ThreadEnvelope } from "@cafe/protocol";
import { eventColumns, eventColumnValues } from "../packages/daemon/src/event-columns.ts";
import { FIXTURE_AT, FIXTURE_HOST, envelope, order, type EventInput } from "./fixtures/envelopes.ts";
import { openStore } from "./harness/store.ts";

/**
 * Round 85: the columns are an assertion about the json, so they must never disagree with it. This is
 * the one test that reads both: every stored row is compared against `eventColumns(parse(json))`.
 */
const at = FIXTURE_AT;
const host = FIXTURE_HOST;
const T = "t-cols";

let n = 0;
const env = (orderId: string, event: EventInput): ThreadEnvelope =>
  envelope(event, { eventId: `e-${orderId}-${++n}`, threadId: T, orderId, at: at + n });

const stream = (): ThreadEnvelope[] => [
  env("o1", { type: "order.created", order: order({ threadId: T, needsHuman: true, clarificationRecipient: { id: "a", address: "a@h1", host: "h2" } }) }),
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
  env("o2", { type: "order.replaced", previousOrderId: "o1", order: order({ orderId: "o2", threadId: T }), decision: { targets: [] }, assignments: [] }),
];

describe("events columns", () => {
  const dirs: string[] = [];
  afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });

  it("every stored row's columns equal the extractor's answer for its json", () => {
    const dir = mkdtempSync(join(tmpdir(), "cafe-cols-"));
    dirs.push(dir);
    const store = openStore(dir);
    const file = store.threadFile(T, at);
    for (const e of stream()) store.appendEvent(file, e);
    const db = new DatabaseSync(join(dir, "cafe.db"), { readOnly: true });
    try {
      const rows = db.prepare("SELECT json, type, agent_id, assignment_id, previous_order_id, target_agent_id, child_thread_id, from_host, clarification_recipient, source, text_hash, needs_human, final, final_answer, audit_only, awaiting_owner, protected, status FROM events WHERE thread_id = ? ORDER BY seq").all(T) as Record<string, unknown>[];
      expect(rows).toHaveLength(stream().length);
      for (const row of rows) {
        const expected = eventColumnValues(eventColumns(JSON.parse(row.json as string) as ThreadEnvelope));
        const actual = [row.type, row.agent_id, row.assignment_id, row.previous_order_id, row.target_agent_id, row.child_thread_id, row.from_host, row.clarification_recipient, row.source, row.text_hash, row.needs_human, row.final, row.final_answer, row.audit_only, row.awaiting_owner, row.protected, row.status];
        expect(actual).toEqual(expected);
      }
    } finally {
      db.close();
      store.close();
    }
  });
});
