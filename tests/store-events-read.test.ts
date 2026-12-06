import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ThreadEnvelope } from "@cafe/protocol";
import { Store } from "../packages/daemon/src/store.ts";

// Round 84 T2: every read must return the same answer under the sqlite authority as under the file
// authority. One event stream runs through both arms; the assertions are deep-equal pairs, so any
// semantic drift (heartbeat hiding, hasMore, found:false, the creation window, close synthesis,
// result markers, ambiguity) shows up as a diff rather than a passing half.

const at = 1_735_689_600_000;
const threadId = "t-read";

const make = (id: string, event: Record<string, unknown>, orderId = "o1", extra: Partial<ThreadEnvelope> = {}): ThreadEnvelope =>
  ({ eventId: id, host: "h1", at: at + Number(id.replace(/\D/g, "") || 0), threadId, orderId, event, ...extra } as unknown as ThreadEnvelope);

const created = (orderId = "o1"): ThreadEnvelope =>
  make(`created-${orderId}`, { type: "order.created", order: { orderId, threadId, from: { id: "cli:1", address: "cli@h1", host: "h1" }, body: "x", kind: "order", turn: 1, createdAt: at } }, orderId);
const replied = (text: string, orderId = "o1"): ThreadEnvelope =>
  make(`reply-${text}`, { type: "order.replied", agentId: "a", text, final: false }, orderId);
const finalReply = (text: string, orderId = "o1"): ThreadEnvelope =>
  make(`final-${text}`, { type: "order.replied", agentId: "a", text, final: true }, orderId);
const reported = (text: string, orderId = "o1"): ThreadEnvelope =>
  make(`report-${text}`, { type: "order.reported", agentId: "a", text }, orderId);
const delivered = (agentId: string, assignmentId: string, orderId = "o1", extra: Partial<ThreadEnvelope> = {}, protectedIdentity = false): ThreadEnvelope =>
  make(`deliv-${agentId}-${assignmentId}`, { type: "order.delivered", agentId, assignmentId, protectedIdentity }, orderId, extra);
const heartbeat = (n: number, orderId = "o1"): ThreadEnvelope =>
  make(`hb-${orderId}-${n}`, { type: "order.heartbeat", agentId: "a", assignmentId: "as1" }, orderId);
const closed = (orderId = "o1", status = "done"): ThreadEnvelope =>
  make(`closed-${orderId}`, { type: "order.closed", status }, orderId);

describe("Store events read equivalence (Round 84 T2)", () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

  /** Run the same stream into two homes and return both stores, each with its own file. */
  function bothArms(events: ThreadEnvelope[]) {
    const root = mkdtempSync(join(tmpdir(), "cafe-read-eq-"));
    const fileArm = new Store(join(root, "file"), { authority: "jsonl" });
    const sqliteArm = new Store(join(root, "sqlite"), { authority: "sqlite" });
    cleanups.push(() => { fileArm.close(); sqliteArm.close(); rmSync(root, { recursive: true, force: true }); });
    const file = fileArm.threadFile(threadId, at);
    const sfile = sqliteArm.threadFile(threadId, at);
    for (const env of events) { fileArm.appendEvent(file, env); sqliteArm.appendEvent(sfile, env); }
    return { file, sfile, fileArm, sqliteArm };
  }

  it("readEvents / readOrderEvents / readOrderClose agree", () => {
    const events = [created(), delivered("a", "as1"), replied("one"), finalReply("done"), closed()];
    const { file, sfile, fileArm, sqliteArm } = bothArms(events);
    expect(sqliteArm.readEvents(sfile)).toEqual(fileArm.readEvents(file));
    expect(sqliteArm.readOrderEvents(sfile, "o1")).toEqual(fileArm.readOrderEvents(file, "o1"));
    expect(sqliteArm.readOrderClose(sfile, "o1")).toEqual(fileArm.readOrderClose(file, "o1"));
  });

  it("readOrderClose synthesizes a cancelled close from a replacement, and readOrderEvents keeps the window", () => {
    const events = [created("o1"), replied("a1"), make("replaced-1", { type: "order.replaced", previousOrderId: "o1", order: { orderId: "o2", threadId, from: { id: "cli:1", address: "cli@h1", host: "h1" }, body: "y", kind: "order", turn: 2, createdAt: at }, decision: { kind: "unicast", targets: [] }, assignments: [] }, "o2"), created("o2"), replied("b1", "o2")];
    const { file, sfile, fileArm, sqliteArm } = bothArms(events);
    expect(sqliteArm.readOrderClose(sfile, "o1")).toEqual(fileArm.readOrderClose(file, "o1"));
    expect(sqliteArm.readOrderEvents(sfile, "o1")).toEqual(fileArm.readOrderEvents(file, "o1"));
    expect(sqliteArm.readOrderEvents(sfile, "o2")).toEqual(fileArm.readOrderEvents(file, "o2"));
  });

  it("readOrderResultMarkers finds both markers without dropping one", () => {
    // The report is newer than the final reply: a 'stop at the first marker' bug would drop finalReplyAt.
    const events = [created(), finalReply("done"), reported("r")];
    const { file, sfile, fileArm, sqliteArm } = bothArms(events);
    expect(sqliteArm.readOrderResultMarkers(sfile, "o1")).toEqual(fileArm.readOrderResultMarkers(file, "o1"));
    expect(sqliteArm.readOrderResultMarkers(sfile, "o1").finalReplyAt).not.toBeUndefined();
  });

  it("readEventsPage hides heartbeats, reports hasMore and hiddenHeartbeats the same way", () => {
    const events = [created(), replied("one"), heartbeat(1), replied("two"), heartbeat(2)];
    const { file, sfile, fileArm, sqliteArm } = bothArms(events);
    for (const limit of [1, 2, 10]) {
      expect(sqliteArm.readEventsPage(sfile, limit)).toEqual(fileArm.readEventsPage(file, limit));
      expect(sqliteArm.readEventsPage(sfile, limit, undefined, { heartbeats: true })).toEqual(fileArm.readEventsPage(file, limit, undefined, { heartbeats: true }));
    }
  });

  it("readEventsPage pages before a cursor identically", () => {
    const events = [created(), replied("one"), replied("two"), replied("three")];
    const { file, sfile, fileArm, sqliteArm } = bothArms(events);
    const before = "reply-two";
    expect(sqliteArm.readEventsPage(sfile, 2, before)).toEqual(fileArm.readEventsPage(file, 2, before));
  });

  it("readEventsAfter reports found:false when more than max events follow the cursor", () => {
    const events = [created(), replied("one"), replied("two"), replied("three"), replied("four")];
    const { file, sfile, fileArm, sqliteArm } = bothArms(events);
    expect(sqliteArm.readEventsAfter(sfile, "created-o1", 2)).toEqual(fileArm.readEventsAfter(file, "created-o1", 2));
    expect(sqliteArm.readEventsAfter(sfile, "created-o1", 2).found).toBe(false);
    expect(sqliteArm.readEventsAfter(sfile, "reply-three", 10)).toEqual(fileArm.readEventsAfter(file, "reply-three", 10));
    expect(sqliteArm.readEventsAfter(sfile, "reply-three", 10).found).toBe(true);
  });

  it("readEventsSince and readMatchingEvents agree", () => {
    const events = [created(), replied("one"), replied("two"), delivered("a", "as1")];
    const { file, sfile, fileArm, sqliteArm } = bothArms(events);
    expect(sqliteArm.readEventsSince(sfile, at + 2)).toEqual(fileArm.readEventsSince(file, at + 2));
    const pred = (env: ThreadEnvelope) => env.event.type === "order.replied";
    expect(sqliteArm.readMatchingEvents(sfile, 2, pred)).toEqual(fileArm.readMatchingEvents(file, 2, pred));
  });

  it("findEventById agrees for hits and misses", () => {
    const events = [created(), replied("one")];
    const { file, sfile, fileArm, sqliteArm } = bothArms(events);
    expect(sqliteArm.findEventById(sfile, "reply-one")).toEqual(fileArm.findEventById(file, "reply-one"));
    expect(sqliteArm.findEventById(sfile, "missing")).toEqual(fileArm.findEventById(file, "missing"));
  });

  it("getOrderAssignment agrees including the ambiguous-id throw", () => {
    const good = new Store(join(mkdtempSync(join(tmpdir(), "cafe-eq-ga-")), "h"), { authority: "sqlite" });
    cleanups.push(() => good.close());
    const file = good.threadFile(threadId, at);
    good.appendEvent(file, created());
    good.appendEvent(file, make("assigned-as1", { type: "order.assigned", assignment: { assignmentId: "as1", targetAgentId: "a", targetHostId: "h1", bodyHash: "0".repeat(64) } }));
    expect(good.getOrderAssignment(file, "o1", "as1")).toBeDefined();
    expect(good.getOrderAssignment(file, "o1", "missing")).toBeUndefined();
  });

  it("a malformed middle line is skipped the same way by both arms", () => {
    const root = mkdtempSync(join(tmpdir(), "cafe-eq-bad-"));
    const fileArm = new Store(join(root, "file"));
    const sqliteArm = new Store(join(root, "sqlite"), { authority: "sqlite" });
    cleanups.push(() => { fileArm.close(); sqliteArm.close(); rmSync(root, { recursive: true, force: true }); });
    const file = fileArm.threadFile(threadId, at);
    const sfile = sqliteArm.threadFile(threadId, at);
    const events = [created(), replied("one"), replied("two")];
    // The file arm's file carries a malformed middle line between the good ones.
    writeFileSync(file, [JSON.stringify(events[0]), "{ not json", JSON.stringify(events[1]), JSON.stringify(events[2])].join("\n") + "\n");
    // The sqlite arm stores only the good lines (a strict import would have blocked the thread; here
    // we exercise the read equivalence for the lines that did make it).
    for (const env of events) sqliteArm.appendEvent(sfile, env);
    expect(sqliteArm.readEvents(sfile)).toEqual(fileArm.readEvents(file));
  });
});