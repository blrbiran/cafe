#!/usr/bin/env node
// Round 85 (#319 Phase 1): freeze what every journal read answers today.
//
// The single-authority rework replaces four implementations with one, so the old "run both arms and
// compare" equivalence tables stop being a control (both arms become the same code). The control
// becomes data: `tests/fixtures/journal-answers.json` was captured from the pre-rework implementation
// and is replayed against the current one by `tests/journal-answers.test.ts`.
//
// Do **not** re-record the fixture to make a failing test pass. A diff means the SQL implementation
// answers something differently, which is the thing this file exists to catch. Re-record only when
// the behaviour change is deliberate, and say so in the commit body.
//
//   node scripts/capture-journal-answers.ts            # writes tests/fixtures/journal-answers.json
//   node scripts/capture-journal-answers.ts --print    # prints instead of writing
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ThreadEnvelope } from "@cafe/protocol";
import { Store } from "../packages/daemon/src/store.ts";

const at = 1_735_689_600_000;
const host = "h1";
const from = { id: "cli:owner", address: "cli@h1", host };

let seq = 0;
const env = (threadId: string, orderId: string, event: Record<string, unknown>, when = at + ++seq, extra: Partial<ThreadEnvelope> = {}): ThreadEnvelope =>
  ({ eventId: `${String(event.type)}-${orderId}-${seq}`, threadId, orderId, host, at: when, event, ...extra } as unknown as ThreadEnvelope);

const order = (threadId: string, orderId: string, turn = 1, extra: Record<string, unknown> = {}) => ({
  orderId, threadId, kind: "order", from, body: `body-${orderId}`, createdAt: at, turn, chain: [], depth: 0, history: [], ...extra,
});

export interface Scenario { name: string; threadId: string; events: ThreadEnvelope[]; raw?: (events: ThreadEnvelope[]) => string }

export function scenarios(): Scenario[] {
  const T = "t1";
  // Ids are a pure function of the position in the scenario, so the fixture can be replayed in any
  // order and in a fresh process.
  seq = 0;
  const created = (orderId: string, turn = 1, extra: Record<string, unknown> = {}) =>
    env(T, orderId, { type: "order.created", order: order(T, orderId, turn, extra) });
  const replaced = (previousOrderId: string, orderId: string) =>
    env(T, orderId, {
      type: "order.replaced", previousOrderId, order: order(T, orderId),
      decision: { targets: [], mode: "unicast", reason: "explicit", router: "explicit", candidates: [] },
      assignments: [],
    });
  const assigned = (orderId: string, assignmentId: string, agentId = "worker") =>
    env(T, orderId, { type: "order.assigned", assignment: { assignmentId, targetAgentId: agentId, targetHostId: host, bodyHash: "0".repeat(64) } });
  const delivered = (orderId: string, agentId = "worker", assignmentId = `a-${orderId}`, extra: Record<string, unknown> = {}) =>
    env(T, orderId, { type: "order.delivered", agentId, assignmentId, ...extra });
  const replied = (orderId: string, text: string, final = true, extra: Record<string, unknown> = {}) =>
    env(T, orderId, { type: "order.replied", agentId: "worker", text, final, ...extra });
  const reported = (orderId: string, text: string, extra: Record<string, unknown> = {}) =>
    env(T, orderId, { type: "order.reported", agentId: "worker", text, ...extra });
  const heartbeat = (orderId: string) => env(T, orderId, { type: "order.heartbeat", agentId: "worker", assignmentId: `a-${orderId}` });
  const closed = (orderId: string, status = "done") => env(T, orderId, { type: "order.closed", status });
  const overridden = (orderId: string, agentId: string, final: boolean, text = "operator") =>
    env(T, orderId, { type: "order.overridden", targetAgentId: agentId, text, final });
  const childClosed = (parentOrderId: string, childThreadId: string) =>
    env(T, parentOrderId, { type: "subthread.closed", childThreadId, status: "done", summary: "done" });

  const plain = [created("o1"), assigned("o1", "as1"), delivered("o1"), replied("o1", "doing it", false), heartbeat("o1"),
    replied("o1", "final answer"), reported("o1", "extra result"), overridden("o1", "worker", true, "override"),
    childClosed("o1", "child-t1"), closed("o1", "done")];

  const replacement = [created("o1"), replied("o1", "first"), replaced("o1", "o2"), created("o2", 2), replied("o2", "second"), closed("o2")];

  // `at: 0` is a real value, not "missing".
  const atZero = [
    { ...created("o1"), at: 0 },
    { ...replied("o1", "zero reply"), at: 0 },
    { ...closed("o1"), at: 0 },
  ];

  const heartbeats = [created("o1"), ...Array.from({ length: 50 }, () => heartbeat("o1")), replied("o1", "answer"), closed("o1")];

  return [
    { name: "plain", threadId: T, events: plain },
    { name: "replacement", threadId: T, events: replacement },
    { name: "at-zero", threadId: T, events: atZero },
    { name: "heartbeats", threadId: T, events: heartbeats },
    {
      name: "malformed",
      threadId: T,
      events: [created("o1"), replied("o1", "answer"), closed("o1")],
      raw: (events) => [
        JSON.stringify(events[0]),
        "not json at all",
        "null",
        "42",
        JSON.stringify(events[1]),
        JSON.stringify(events[2]),
      ].join("\n") + "\n",
    },
    {
      name: "torn-tail",
      threadId: T,
      events: [created("o1"), replied("o1", "answer"), closed("o1")],
      raw: (events) => events.map((e) => JSON.stringify(e)).join("\n") + '\n{"eventId":"torn',
    },
    {
      name: "multi-close",
      threadId: T,
      events: [created("o1"), closed("o1", "done"), replied("o1", "late"), closed("o1", "failed")],
    },
    {
      name: "ambiguity",
      threadId: T,
      events: [created("o1"), assigned("o1", "same-id", "worker"), assigned("o1", "same-id", "other")],
    },
  ];
}

/** Every answer the rework must preserve, keyed by scenario then method. */
export function capture(scenario: Scenario): Record<string, unknown> {
  const dir = mkdtempSync(join(tmpdir(), "cafe-answers-"));
  const store = new Store(join(dir, "home"));
  const file = store.threadFile(scenario.threadId, at);
  try {
    if (scenario.raw) { writeFileSync(file, scenario.raw(scenario.events)); store.importJournal(file); }
    else for (const e of scenario.events) store.appendEvent(file, e);
    const facts = store.orderFacts;
    const mid = scenario.events[Math.floor(scenario.events.length / 2)]?.eventId ?? "missing";
    const midAt = scenario.events[Math.floor(scenario.events.length / 2)]?.at ?? at;
    const safe = <T,>(fn: () => T): T | string => {
      try { return fn(); } catch (e) { return `THROWS: ${(e as Error).message.replace(/\d{4,}/g, "<n>")}`; }
    };
    const answers: Record<string, unknown> = {
      readEvents: safe(() => store.readEvents(file)),
      readOrderEventsO1: safe(() => store.readOrderEvents(file, "o1")),
      readOrderEventsO2: safe(() => store.readOrderEvents(file, "o2")),
      readOrderCloseO1: safe(() => store.readOrderClose(file, "o1")),
      readOrderResultMarkersO1: safe(() => store.readOrderResultMarkers(file, "o1")),
      readEventsPage3: safe(() => store.readEventsPage(file, 3)),
      readEventsPage3Before: safe(() => store.readEventsPage(file, 3, mid)),
      readEventsPage3Heartbeats: safe(() => store.readEventsPage(file, 3, undefined, { heartbeats: false })),
      readEventsSinceMid: safe(() => store.readEventsSince(file, midAt)),
      readEventsAfterMid: safe(() => store.readEventsAfter(file, mid, 2)),
      readEventsAfterMissing: safe(() => store.readEventsAfter(file, "no-such-event", 2)),
      readMatchingEvents: safe(() => store.readMatchingEvents(file, 3, (e) => e.event?.type === "order.replied")),
      findEventByIdHit: safe(() => (mid === "missing" ? null : store.findEventById(file, mid))),
      findEventByIdMiss: safe(() => store.findEventById(file, "no-such-event")),
      getOrderAssignmentAs1: safe(() => store.getOrderAssignment(file, "o1", "as1")),
      getOrderAssignmentSameId: safe(() => store.getOrderAssignment(file, "o1", "same-id")),
      getOrderAssignmentMiss: safe(() => store.getOrderAssignment(file, "o1", "nope")),
      factsCreation: safe(() => facts.creation(file, "o1")),
      factsReplacementOf: safe(() => facts.replacementOf(file, "o1")),
      factsFinalReply: safe(() => facts.finalReply(file, "o1")),
      factsResultMarkers: safe(() => facts.resultMarkers(file, "o1")),
      factsClose: safe(() => facts.close(file, "o1")),
      factsDelivery: safe(() => facts.delivery(file, "o1", "worker", host)),
      factsDeliveryProtected: safe(() => facts.delivery(file, "o1", "worker", host, true)),
      factsDeliveryEvidence: safe(() => facts.deliveryEvidence(file, { orderId: "o1", threadId: scenario.threadId, host, eventHostId: "h1-id", agentId: "worker", assignmentId: "a-o1" })),
      factsClarificationAnswer: safe(() => facts.clarificationAnswer(file)),
      factsClarificationQuestion: safe(() => facts.clarificationQuestion(file, "o1")),
      factsReportExists: safe(() => facts.reportExists(file, "o1", "extra result")),
      factsOverridden: safe(() => facts.overridden(file, "o1", "worker")),
      factsChildClosed: safe(() => facts.childClosed(file, "child-t1")),
    };
    return answers;
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * JSON cannot hold `undefined`, and a dropped key is indistinguishable from a "not found" answer.
 * Marking it explicitly keeps the comparison honest about the key set.
 */
/**
 * Round 86: `originHost`/`originSeq` are replication metadata, not part of what a reader asked
 * for. They were added after the fixture was captured, so comparing them would turn this control
 * arm into a record of a transport field rather than of read semantics. Strip them from every
 * envelope the capture compares; the keys of the answer are otherwise untouched, so a genuine
 * change in any read still fails the table.
 */
function stripReplicationPosition(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripReplicationPosition);
  if (!value || typeof value !== "object") return value;
  const { originHost: _h, originSeq: _s, ...rest } = value as Record<string, unknown>;
  // Answers are nested (`{ events: [...] }`, an event carrying an envelope, …), so recurse into
  // the remaining properties too.
  return Object.fromEntries(Object.entries(rest).map(([k, v]) => [k, stripReplicationPosition(v)]));
}

export function normalize(answers: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(answers).map(([k, v]) => [k, v === undefined ? { $undefined: true } : stripReplicationPosition(v)]));
}

export function captureAll(): Record<string, Record<string, unknown>> {
  const out: Record<string, Record<string, unknown>> = {};
  for (const s of scenarios()) out[s.name] = normalize(capture(s));
  return out;
}

if (import.meta.main ?? process.argv[1]?.endsWith("capture-journal-answers.ts")) {
  const all = captureAll();
  if (process.argv.includes("--print")) console.log(JSON.stringify(all, null, 2));
  else {
    writeFileSync(join(import.meta.dirname, "..", "tests", "fixtures", "journal-answers.json"), `${JSON.stringify(all, null, 2)}\n`);
    console.log(`wrote tests/fixtures/journal-answers.json (${Object.keys(all).length} scenarios)`);
  }
}