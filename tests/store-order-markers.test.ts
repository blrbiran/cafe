import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { orderReplyView, type ThreadEnvelope, type ThreadEventBody } from "@cafe/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Store } from "../packages/daemon/src/store.ts";

const at = 1_735_689_600_000;
const threadId = "marker-thread";
const orderId = "marker-order";

const env = (when: number, event: ThreadEventBody, eventId = `${event.type}-${when}`): ThreadEnvelope =>
  ({ eventId, threadId, orderId, host: "h1", at: when, event });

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
  store = new Store(join(dir, "db"));
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

/** The pre-change oracle: two independent reverse scans over the same journal. */
function oracle(file: string) {
  const reported = !!store.findLastEvent(file, (e) => e.orderId === orderId && e.event.type === "order.reported");
  const finalReplyAt = store.findLastEvent(file, (e) => e.orderId === orderId && orderReplyView(e.event)?.final === true)?.at;
  return { reported, finalReplyAt };
}

function journal(rows: ThreadEnvelope[], options: { trailingLf?: boolean; malformed?: boolean } = {}) {
  const file = join(dir, `${Math.random().toString(36).slice(2)}.jsonl`);
  let text = rows.map((row) => JSON.stringify(row)).join("\n");
  if (options.malformed) text = `${text}\n{not json`;
  else if (options.trailingLf === false) { /* keep the final line unterminated */ }
  else text += "\n";
  writeFileSync(file, text);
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
    for (const options of [{ malformed: true }, { trailingLf: false }]) {
      const file = journal([report(at + 1), finalReply(at + 2)], options);
      expect(store.readOrderResultMarkers(file, orderId)).toEqual(oracle(file));
    }
  });

  it("reports nothing for a missing file", () => {
    expect(store.readOrderResultMarkers(join(dir, "missing.jsonl"), orderId)).toEqual({ reported: false, finalReplyAt: undefined });
  });
});
