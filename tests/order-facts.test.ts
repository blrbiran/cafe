import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ThreadEnvelope } from "@cafe/protocol";
import { Store } from "../packages/daemon/src/store.ts";
import type { OrderFacts } from "../packages/daemon/src/order-facts.ts";
import { ProjectionOrderFacts } from "../packages/daemon/src/order-facts.ts";

/**
 * Round 83 S1: one behaviour fixture for every named fact query. Each case is raw journal bytes plus
 * the answer a reader must get. Every implementation of OrderFacts (scan today, projection later)
 * runs this same table — that is the control arm for the store track.
 */

const at = 1_735_689_600_000;
const threadId = "t1";
const host = "h1";
const from = { id: "cli:owner", address: "cli@h1", host };

let seq = 0;
function env(orderId: string, event: Record<string, unknown>, when = at + ++seq, extra: Partial<ThreadEnvelope> = {}): ThreadEnvelope {
  return { eventId: `${String(event.type)}-${orderId}-${seq}`, threadId, orderId, host, at: when, event, ...extra } as unknown as ThreadEnvelope;
}

const order = (orderId: string, turn = 1, extra: Record<string, unknown> = {}) => ({
  orderId, threadId, kind: "order", from, body: `body-${orderId}`, createdAt: at, turn, chain: [], depth: 0, history: [], ...extra,
});
const created = (orderId: string, turn = 1, extra: Record<string, unknown> = {}) =>
  env(orderId, { type: "order.created", order: order(orderId, turn, extra) });
const replaced = (previousOrderId: string, orderId: string, extra: Record<string, unknown> = {}) =>
  env(orderId, {
    type: "order.replaced", previousOrderId, order: order(orderId),
    decision: { targets: [], mode: "unicast", reason: "explicit", router: "explicit", candidates: [] },
    assignments: [], ...extra,
  });
const assigned = (orderId: string, assignmentId: string, agentId = "worker", targetHostId = host) =>
  env(orderId, { type: "order.assigned", assignment: { assignmentId, targetAgentId: agentId, targetHostId, bodyHash: "0".repeat(64) } });
const delivered = (orderId: string, agentId = "worker", extra: Record<string, unknown> = {}, when?: number) =>
  env(orderId, { type: "order.delivered", agentId, assignmentId: `a-${orderId}`, ...extra }, when);
const replied = (orderId: string, text: string, final = true, extra: Record<string, unknown> = {}, when?: number) =>
  env(orderId, { type: "order.replied", agentId: "worker", text, final, ...extra }, when);
const reported = (orderId: string, text: string, extra: Record<string, unknown> = {}) =>
  env(orderId, { type: "order.reported", agentId: "worker", text, ...extra });
const closed = (orderId: string, status = "done") => env(orderId, { type: "order.closed", status });
const overridden = (orderId: string, agentId: string, final: boolean, text = "operator") =>
  env(orderId, { type: "order.overridden", targetAgentId: agentId, text, final });
const childClosed = (parentOrderId: string, childThreadId: string, parentThreadId = threadId) =>
  env(parentOrderId, { type: "subthread.closed", childThreadId, status: "done", summary: "done" }, at + ++seq, { threadId: parentThreadId });

const jsonl = (events: ThreadEnvelope[]): string => events.map((e) => JSON.stringify(e)).join("\n") + "\n";

type Impl = { name: string; make: (home: string) => { facts: OrderFacts; close(): void } };

/**
 * The scan implementation is the reference; the projection runs the identical table. The fixture
 * writes the journal through `appendEvent` so the projection is populated the way production does.
 */
const implementations: Impl[] = [
  {
    name: "scan",
    make: (home) => {
      const store = new Store(home, { journalIndex: false });
      return { facts: store.orderFacts, close: () => store.close() };
    },
  },
  {
    name: "projection",
    make: (home) => {
      const store = new Store(home, { journalIndex: false });
      return { facts: new ProjectionOrderFacts(store), close: () => store.close() };
    },
  },
];

describe.each(implementations)("OrderFacts behaviour ($name)", ({ make }) => {
  const dirs: string[] = [];
  const setup = (events: ThreadEnvelope[]) => {
    const dir = mkdtempSync(join(tmpdir(), "cafe-facts-"));
    dirs.push(dir);
    const file = join(dir, `${threadId}.jsonl`);
    // Populate through appendEvent so a projection implementation sees the same bytes the scan does.
    const writer = new Store(join(dir, "writer"), { journalIndex: false });
    for (const e of events) writer.appendEvent(file, e);
    writer.close();
    const { facts, close } = make(join(dir, "store"));
    return { file, facts, close };
  };
  afterEach(() => {
    while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
  });

  describe("creation", () => {
    it("returns the newest creation for that Order and nothing for another", () => {
      const { file, facts, close } = setup([
        created("o1"), replied("o1", "first"),
        created("o2"), replied("o2", "second"),
      ]);
      try {
        expect(facts.creation(file, "o1")?.eventId).toBeDefined();
        expect(facts.creation(file, "o2")?.orderId).toBe("o2");
        expect(facts.creation(file, "missing")).toBeUndefined();
      } finally { close(); }
    });

    it("treats a replacement that creates this Order as its creation", () => {
      const { file, facts, close } = setup([created("o1"), replaced("o1", "o2")]);
      try {
        expect(facts.creation(file, "o2")?.event.type).toBe("order.replaced");
      } finally { close(); }
    });
  });

  describe("replacementOf", () => {
    it("returns the replacement naming this Order as previous, and nothing else", () => {
      const { file, facts, close } = setup([created("o1"), replaced("o1", "o2"), replaced("o2", "o3")]);
      try {
        expect(facts.replacementOf(file, "o1")?.orderId).toBe("o2");
        expect(facts.replacementOf(file, "o3")).toBeUndefined();
      } finally { close(); }
    });
  });

  describe("finalReply", () => {
    it("takes the last appended final, keeping a zero timestamp", () => {
      const { file, facts, close } = setup([
        replied("o1", "earlier", true, {}, at + 30),
        replied("o1", "later", true, {}, at + 20),
      ]);
      try {
        expect(facts.finalReply(file, "o1")?.event).toMatchObject({ text: "later" });
        expect(facts.finalReply(file, "o1")?.at).toBe(at + 20);
      } finally { close(); }
    });

    it("keeps a final reply recorded at timestamp zero", () => {
      const { file, facts, close } = setup([replied("o1", "zero", true, {}, 0)]);
      try {
        expect(facts.finalReply(file, "o1")?.at).toBe(0);
        expect(facts.resultMarkers(file, "o1").finalReplyAt).toBe(0);
      } finally { close(); }
    });

    it("ignores a non-final reply after the final one", () => {
      const { file, facts, close } = setup([replied("o1", "answer", true), replied("o1", "aside", false)]);
      try {
        expect(facts.finalReply(file, "o1")?.event).toMatchObject({ text: "answer" });
      } finally { close(); }
    });

    it("counts an operator override as the final reply at that position", () => {
      const { file, facts, close } = setup([replied("o1", "agent", true), overridden("o1", "worker", true, "operator verdict")]);
      try {
        expect(facts.finalReply(file, "o1")?.event.type).toBe("order.overridden");
      } finally { close(); }
    });

    it("does not see another Order's final", () => {
      const { file, facts, close } = setup([created("o1"), replied("o2", "other", true)]);
      try {
        expect(facts.finalReply(file, "o1")).toBeUndefined();
      } finally { close(); }
    });
  });

  describe("resultMarkers", () => {
    it("reports both markers over one pass", () => {
      const { file, facts, close } = setup([replied("o1", "answer", true, {}, 111), reported("o1", "done")]);
      try {
        expect(facts.resultMarkers(file, "o1")).toEqual({ reported: true, finalReplyAt: 111 });
      } finally { close(); }
    });

    it("reports only the marker that exists", () => {
      const { file, facts, close } = setup([replied("o1", "answer", true, {}, 222)]);
      try {
        expect(facts.resultMarkers(file, "o1")).toEqual({ reported: false, finalReplyAt: 222 });
      } finally { close(); }
    });

    it("returns no final timestamp when the window has no final", () => {
      const { file, facts, close } = setup([reported("o1", "done")]);
      try {
        expect(facts.resultMarkers(file, "o1")).toEqual({ reported: true, finalReplyAt: undefined });
      } finally { close(); }
    });
  });

  describe("close", () => {
    it("returns the last close of exactly this Order", () => {
      const { file, facts, close } = setup([closed("o1", "failed"), closed("o1", "done"), closed("o2", "done")]);
      try {
        expect(facts.close(file, "o1")?.event).toMatchObject({ status: "done" });
        expect(facts.close(file, "missing")).toBeUndefined();
      } finally { close(); }
    });
  });

  describe("delivery", () => {
    it("matches agent and host, and separates protected identity", () => {
      const { file, facts, close } = setup([
        delivered("o1", "worker"),
        delivered("o1", "worker", { protectedIdentity: true }),
        delivered("o2", "worker"),
      ]);
      try {
        expect(facts.delivery(file, "o1", "worker", host)?.event).toMatchObject({ protectedIdentity: true });
        expect(facts.delivery(file, "o1", "worker", host, true)?.event).toMatchObject({ protectedIdentity: true });
        expect(facts.delivery(file, "o1", "other", host)).toBeUndefined();
        expect(facts.delivery(file, "o1", "worker", "h2")).toBeUndefined();
      } finally { close(); }
    });
  });

  describe("deliveryEvidence", () => {
    it("requires every supplied field and reports the legacy no-assignment case", () => {
      const { file, facts, close } = setup([
        delivered("o1", "worker", { assignmentId: undefined }),
        delivered("o1", "worker", { assignmentId: "a1", protectedIdentity: true }, at + 5),
      ]);
      try {
        // The newest delivery for the order/agent/host wins regardless of assignment.
        expect(facts.deliveryEvidence(file, { orderId: "o1", threadId, host, agentId: "worker" })?.event)
          .toMatchObject({ assignmentId: "a1" });
        // A filter on the exact assignment still finds it.
        expect(facts.deliveryEvidence(file, { orderId: "o1", assignmentId: "a1" })?.event)
          .toMatchObject({ assignmentId: "a1" });
        // A filter that only the older, assignment-less delivery satisfies finds nothing newer.
        expect(facts.deliveryEvidence(file, { orderId: "o1", assignmentId: "missing" })).toBeUndefined();
        // requireAssignmentId never returns the legacy delivery.
        expect(facts.deliveryEvidence(file, { orderId: "o1", requireAssignmentId: true })?.event)
          .toMatchObject({ assignmentId: "a1" });
        // A wrong host or source host matches nothing.
        expect(facts.deliveryEvidence(file, { orderId: "o1", host: "elsewhere" })).toBeUndefined();
        expect(facts.deliveryEvidence(file, { orderId: "o1", eventHostId: "h2" })).toBeUndefined();
      } finally { close(); }
    });

    it("returns a legacy delivery with no assignment when nothing else is required", () => {
      const { file, facts, close } = setup([delivered("o1", "worker", { assignmentId: undefined })]);
      try {
        expect(facts.deliveryEvidence(file, { orderId: "o1", agentId: "worker" })?.event).toMatchObject({ agentId: "worker" });
        expect(facts.deliveryEvidence(file, { orderId: "o1", requireAssignmentId: true })).toBeUndefined();
      } finally { close(); }
    });
  });

  describe("clarificationAnswer", () => {
    it("finds the newest clarification answer in the Thread and honours a host filter", () => {
      const { file, facts, close } = setup([
        created("q1", 1, { clarificationRecipient: { id: "human", address: "cli@h1", host } }),
        created("q2", 2, { clarificationRecipient: { id: "human", address: "cli@h1", host } }),
      ]);
      try {
        expect(facts.clarificationAnswer(file)?.orderId).toBe("q2");
        expect(facts.clarificationAnswer(file, host)?.orderId).toBe("q2");
        expect(facts.clarificationAnswer(file, "h2")).toBeUndefined();
      } finally { close(); }
    });

    it("ignores a creation without a clarification recipient", () => {
      const { file, facts, close } = setup([created("o1")]);
      try {
        expect(facts.clarificationAnswer(file)).toBeUndefined();
      } finally { close(); }
    });
  });

  describe("clarificationQuestion", () => {
    it("finds a needsHuman creation and ignores ordinary ones", () => {
      const { file, facts, close } = setup([created("o1"), created("q1", 1, { needsHuman: true })]);
      try {
        expect(facts.clarificationQuestion(file, "q1")?.event).toMatchObject({ type: "order.created" });
        expect(facts.clarificationQuestion(file, "o1")).toBeUndefined();
      } finally { close(); }
    });
  });

  describe("reportExists", () => {
    it("matches the agent and text exactly", () => {
      const { file, facts, close } = setup([reported("o1", "done"), reported("o1", "operator note", { source: "operator" })]);
      try {
        expect(facts.reportExists(file, "o1", "done", { agentId: "worker" })?.event).toMatchObject({ text: "done" });
        expect(facts.reportExists(file, "o1", "other", { agentId: "worker" })).toBeUndefined();
        expect(facts.reportExists(file, "o1", "operator note", { source: "operator" })?.event).toMatchObject({ source: "operator" });
      } finally { close(); }
    });
  });

  describe("overridden", () => {
    it("returns only a final override for that agent", () => {
      const { file, facts, close } = setup([overridden("o1", "worker", false), overridden("o1", "worker", true), overridden("o1", "other", true)]);
      try {
        expect(facts.overridden(file, "o1", "worker")?.event).toMatchObject({ final: true });
        expect(facts.overridden(file, "o1", "nobody")).toBeUndefined();
      } finally { close(); }
    });
  });

  describe("childClosed", () => {
    it("finds the parent-side close of a child Thread", () => {
      const { file, facts, close } = setup([childClosed("p1", "child-1")]);
      try {
        expect(facts.childClosed(file, "child-1")?.event).toMatchObject({ childThreadId: "child-1" });
        expect(facts.childClosed(file, "child-2")).toBeUndefined();
      } finally { close(); }
    });
  });

  describe("malformed input", () => {
    it("survives a malformed line and a final line with no LF", () => {
      const dir = mkdtempSync(join(tmpdir(), "cafe-facts-torn-"));
      dirs.push(dir);
      const journal = join(dir, `${threadId}.jsonl`);
      writeFileSync(journal, "{not json\n" + JSON.stringify(created("o1")) + "\n" + JSON.stringify(replied("o1", "tail")));
      const { facts, close } = make(join(dir, "store"));
      try {
        expect(facts.creation(journal, "o1")?.orderId).toBe("o1");
        expect(facts.finalReply(journal, "o1")?.event).toMatchObject({ text: "tail" });
      } finally { close(); }
    });
  });
});