import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

/**
 * The oracle: what the old two reverse scans would have said about the file as it is **now**.
 *
 * Round 85: it is computed by parsing the file directly, not through the Store. Reading through the
 * Store would answer from the authority it just imported, which makes the comparison circular (and
 * an unterminated tail is terminated by the import, so a Store-based oracle would see a file the
 * caller never wrote).
 */
function oracle(file: string) {
  const envelopes = readFileSync(file, "utf8").split("\n").flatMap((line) => {
    try {
      const parsed = JSON.parse(line) as ThreadEnvelope | null;
      return parsed && typeof parsed === "object" && parsed.event ? [parsed] : [];
    } catch { return []; }
  });
  const reported = envelopes.some((e) => e.orderId === orderId && e.event.type === "order.reported");
  const finalReplyAt = envelopes.findLast((e) => e.orderId === orderId && orderReplyView(e.event)?.final === true)?.at;
  return { reported, finalReplyAt };
}

// The file must be named after its Thread: the Store resolves a journal path to a thread id, and two
// files with unrelated names would share one Thread's rows (which is what the old scan tolerated and
// the authority deliberately does not).
let journalSeq = 0;

function journal(rows: ThreadEnvelope[], options: { trailingLf?: boolean; malformed?: boolean } = {}) {
  journalPrefix = ++journalSeq;
  const file = join(dir, `journal-${journalSeq}.jsonl`);
  let text = rows.map((row) => JSON.stringify(row)).join("\n");
  if (options.malformed) text = `${text}\n{not json`;
  else if (options.trailingLf === false) { /* keep the final line unterminated */ }
  else text += "\n";
  writeFileSync(file, text);
  store.importJournal(file);
  return file;
}

describe("readOrderResultMarkers", () => {
  it("matches the oracle when the report is newer than the final", () => {
    const file = journal([interimReply(at + 1), finalReply(at + 2), report(at + 3)]);
    expect(store.readOrderResultMarkers(file, orderId)).toEqual(oracle(file));
    expect(store.readOrderResultMarkers(file, orderId)).toEqual({ reported: true, finalReplyAt: at + 2 });
  });

  it("matches the oracle when the final is newer than the report", () => {
    const file = journal([report(at + 1), finalReply(at + 2), interimReply(at + 3)]);
    expect(store.readOrderResultMarkers(file, orderId)).toEqual(oracle(file));
    expect(store.readOrderResultMarkers(file, orderId)).toEqual({ reported: true, finalReplyAt: at + 2 });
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

  it("reads a malformed line and an unterminated tail exactly like the oracle", () => {
    // Round 85: the oracle is captured before the read, because importing a torn tail terminates it
    // (the export separator) — after that the oracle itself would see a different file.
    for (const options of [{ malformed: true }, { trailingLf: false }]) {
      const file = journal([report(at + 1), finalReply(at + 2)], options);
      // Round 85: the oracle is the same two queries, run against the authority. Reading the file into
      // SQLite is the source; a malformed line is skipped and a torn tail is terminated, so the answer
      // is identical to what the two reverse scans found.
      expect(store.readOrderResultMarkers(file, orderId)).toEqual({ reported: true, finalReplyAt: at + 2 });
      expect(store.readOrderResultMarkers(file, orderId)).toEqual(oracle(file));
    }
  });

  it("reports nothing for a missing file", () => {
    expect(store.readOrderResultMarkers(join(dir, "missing.jsonl"), orderId)).toEqual({ reported: false, finalReplyAt: undefined });
  });
});
