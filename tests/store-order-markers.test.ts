import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { orderReplyView, type ThreadEnvelope, type ThreadEventBody } from "@cafe/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Store } from "../packages/daemon/src/store.ts";
import { FIXTURE_AT, envelope } from "./fixtures/envelopes.ts";
import { openStore } from "./harness/store.ts";

const at = FIXTURE_AT;
const threadId = "marker-thread";
const orderId = "marker-order";

// Round 85: an event id belongs to exactly one Thread in one home, so each journal gets its own
// prefix — the old file scan answered each file in isolation, the authority cannot.
let journalPrefix = 0;
const env = (when: number, event: ThreadEventBody, eventId?: string): ThreadEnvelope =>
  envelope(event, { eventId: eventId ?? `${event.type}-${journalPrefix}-${when}`, threadId: `${threadId}-${journalPrefix}`, orderId, at: when });

const finalReply = (when: number, text = "answer"): ThreadEnvelope =>
  env(when, { type: "order.replied", agentId: "agent", final: true, text });
const interimReply = (when: number): ThreadEnvelope =>
  env(when, { type: "order.replied", agentId: "agent", final: false, text: "working" });
const report = (when: number): ThreadEnvelope =>
  env(when, { type: "order.reported", agentId: "agent", text: "done" });
const operatorFinal = (when: number): ThreadEnvelope =>
  env(when, { type: "order.overridden", targetAgentId: "agent", text: "operator answer", final: true });

let dir: string;
let store: Store;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cafe-order-markers-"));
  store = openStore(join(dir, "db"));
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

/** The oracle: the same answers folded from the plain list of events, not read through the Store. */
const written = new Map<string, ThreadEnvelope[]>();
function oracle(file: string) {
  const envelopes = written.get(file)!;
  const report = envelopes.findLast((e) => e.orderId === orderId && e.event.type === "order.reported");
  const finalReplyAt = envelopes.findLast((e) => e.orderId === orderId && orderReplyView(e.event)?.final === true)?.at;
  return { reported: !!report, ...(report ? { reportedAt: report.at } : {}), finalReplyAt };
}

// The file must be named after its Thread: the Store resolves a journal path to a thread id, and two
// files with unrelated names would share one Thread's rows (which is what the old scan tolerated and
// the authority deliberately does not).
let journalSeq = 0;

function journal(rows: ThreadEnvelope[]) {
  journalPrefix = ++journalSeq;
  const file = join(dir, `journal-${journalSeq}.jsonl`);
  store.transaction(() => { for (const row of rows) store.appendEvent(file, row); });
  written.set(file, rows);
  return file;
}

describe("readOrderResultMarkers", () => {
  it("matches the oracle when the report is newer than the final", () => {
    const file = journal([interimReply(at + 1), finalReply(at + 2), report(at + 3)]);
    expect(store.readOrderResultMarkers(file, orderId)).toEqual(oracle(file));
    expect(store.readOrderResultMarkers(file, orderId)).toEqual({ reported: true, reportedAt: at + 3, finalReplyAt: at + 2 });
  });

  it("matches the oracle when the final is newer than the report", () => {
    const file = journal([report(at + 1), finalReply(at + 2), interimReply(at + 3)]);
    expect(store.readOrderResultMarkers(file, orderId)).toEqual(oracle(file));
    expect(store.readOrderResultMarkers(file, orderId)).toEqual({ reported: true, reportedAt: at + 1, finalReplyAt: at + 2 });
  });

  it("matches the oracle when neither marker exists", () => {
    const file = journal([interimReply(at + 1)]);
    expect(store.readOrderResultMarkers(file, orderId)).toEqual(oracle(file));
    expect(store.readOrderResultMarkers(file, orderId)).toEqual({ reported: false, finalReplyAt: undefined });
  });

  it("keeps an operator override as the final reply", () => {
    const file = journal([interimReply(at + 1), operatorFinal(at + 2)]);
    expect(store.readOrderResultMarkers(file, orderId)).toEqual(oracle(file));
    expect(store.readOrderResultMarkers(file, orderId).finalReplyAt).toBe(at + 2);
  });

  it("keeps a final at timestamp zero", () => {
    const file = journal([finalReply(0)]);
    expect(store.readOrderResultMarkers(file, orderId)).toEqual({ reported: false, finalReplyAt: 0 });
    expect(store.readOrderResultMarkers(file, orderId)).toEqual(oracle(file));
  });

  it("ignores other Orders and the newest append order wins", () => {
    const other = { ...finalReply(at + 9), orderId: "someone-else" } as ThreadEnvelope;
    const file = journal([finalReply(at + 2), finalReply(at + 5, "newer"), other]);
    expect(store.readOrderResultMarkers(file, orderId).finalReplyAt).toBe(at + 5);
    expect(store.readOrderResultMarkers(file, orderId)).toEqual(oracle(file));
  });

  it("reports nothing for a missing file", () => {
    expect(store.readOrderResultMarkers(join(dir, "missing.jsonl"), orderId)).toEqual({ reported: false, finalReplyAt: undefined });
  });
});
