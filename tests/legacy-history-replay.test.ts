import { expect, it } from "vitest";
import type { ThreadEnvelope } from "@cafe/protocol";
import type { Peer } from "@cafe/protocol/peer";
import { barista, identity, startDaemon, untilClosed, customer, useCleanup } from "./helpers.ts";

/**
 * #376 (spec 2026-12-18 legacy history replay, rev.2): a child replaying its Root's history over the
 * authenticated uplink accepts rows that carry no `eventHostId` as the Root's own history (§3.1),
 * writes one creation per Order (§3.2) and names any refusal in health (§3.4).
 *
 * Legacy-shaped rows come from a plaintext Root: it writes no `eventHostId` and no `assignmentId`,
 * exactly as older releases did.
 */
const cleanup = useCleanup();
const ROOT_ID = "01JRRRRRRRRRRRRRRRRRRRRRRR";
type AnyDaemon = Record<string, any>;
const priv = (d: unknown) => d as AnyDaemon;

async function legacyHistory(): Promise<ThreadEnvelope[]> {
  const root = await startDaemon("legacy-root", { mode: "root" });
  cleanup.push(root.stop);
  const dev = await barista(root.addr, identity("dev"));
  cleanup.push(() => dev.client.close());
  const c = await customer(root.addr);
  cleanup.push(() => c.close());
  const asked = await c.ask({ body: "legacy work", to: "dev" });
  await untilClosed(c, asked.threadId);
  const meta = root.daemon.metaOf(asked.threadId)!;
  const events = root.daemon.store.readEvents(meta.file);
  expect(events.every((e) => !e.eventHostId)).toBe(true);
  return events;
}

async function child(name: string) {
  const d = await startDaemon(name);
  cleanup.push(d.stop);
  priv(d.daemon).rootHostId = ROOT_ID;
  const uplink = { meta: { kind: "daemon", host: "legacy-root" }, hostIdentity: { hostId: ROOT_ID }, isClosed: false } as unknown as Peer;
  const fromRoot = (env: ThreadEnvelope, log: Record<string, unknown> = { mode: "fromRoot" }) =>
    priv(d.daemon).applyReceived(structuredClone(env), { from: uplink, log }, "legacy-root") as { kind: string; code?: string };
  return { d, uplink, fromRoot };
}

it("stores the Root's legacy history: owner-only transitions and agent events without assignments", async () => {
  const history = await legacyHistory();
  const { d, fromRoot } = await child("legacy-child");
  const outcomes = history.map((env) => [env.event.type, fromRoot(env).kind]);
  expect(outcomes.filter(([, kind]) => kind === "rejected")).toEqual([]);
  const meta = d.daemon.metaOf(history[0]!.threadId)!;
  expect(d.daemon.store.readEvents(meta.file).map((e) => e.eventId)).toEqual(history.map((e) => e.eventId));
  expect(meta.status).toBe("done");
  expect(priv(d.daemon).replicationHealth().skipped).toEqual({});
});

it("keeps every check for the same rows arriving as live relay, not as the Root's log", async () => {
  const history = await legacyHistory();
  const { d, uplink } = await child("legacy-live");
  const live = (env: ThreadEnvelope) => priv(d.daemon).applyReceived(structuredClone(env), { from: uplink }, "legacy-root") as { kind: string };
  const kinds = history.map((env) => { try { return live(env).kind; } catch { return "thrown"; } });
  expect(kinds.some((k) => k === "rejected" || k === "staged")).toBe(true);
});

it("writes one creation per Order: a scaffold synthetic creation is the same one; a different one is a named conflict", async () => {
  const history = await legacyHistory();
  const created = history.find((e) => e.event.type === "order.created")!;
  const { d, fromRoot } = await child("legacy-synthetic");
  // What the original scaffold's adoptOrder stored on a recipient: `<orderId>:created`, no route, a
  // relayed copy of the Order that may differ in fields added later.
  const order = { ...(created.event as { order: Record<string, unknown> }).order, laterField: "differs" };
  const synthetic = { eventId: `${created.orderId}:created`, threadId: created.threadId, orderId: created.orderId, host: created.host, at: created.at, event: { type: "order.created", order } } as unknown as ThreadEnvelope;
  d.daemon.recordEvent(synthetic);
  for (const env of history) expect(fromRoot(env).kind, env.event.type).not.toBe("rejected");
  const meta = d.daemon.metaOf(created.threadId)!;
  expect(d.daemon.store.readEvents(meta.file).filter((e) => e.event.type === "order.created").map((e) => e.eventId)).toEqual([synthetic.eventId]);
  expect(meta.status).toBe("done");

  // A different creation under an Order ID held canonically is corruption: refused, counted, named.
  const second = await child("legacy-conflict");
  expect(second.fromRoot(created).kind).not.toBe("rejected");
  const other = { ...created, eventId: "01JDZFFERENTCREATZ0N0000000", event: { ...created.event, order: { ...(created.event as { order: Record<string, unknown> }).order, body: "another Order" } } } as ThreadEnvelope;
  expect(second.fromRoot(other)).toMatchObject({ kind: "rejected", code: "event_conflict" });
  const health = priv(second.d.daemon).replicationHealth();
  expect(health.skipped).toEqual({ event_conflict: 1 });
  expect(health.recentRejections).toEqual([expect.objectContaining({ threadId: created.threadId, eventId: other.eventId, code: "event_conflict", from: "legacy-root" })]);
  expect(second.d.daemon.store.readEvents(second.d.daemon.metaOf(created.threadId)!.file).filter((e) => e.event.type === "order.created")).toHaveLength(1);
});

it("refuses a Root-attested transition whose Order has no creation here, and keeps the shape checks", async () => {
  const history = await legacyHistory();
  const { d, fromRoot } = await child("legacy-shape");
  const created = history.find((e) => e.event.type === "order.created")!;
  const closed = history.find((e) => e.event.type === "order.closed")!;
  expect(fromRoot(created).kind).not.toBe("rejected");
  // A transition of another Order of this Thread that has no creation here.
  expect(fromRoot({ ...closed, eventId: "01JNOCREATION0000000000000", orderId: "no-such-order" })).toMatchObject({ kind: "rejected", code: "bad_identity" });
  // A malformed close is refused although it is Root-attested.
  expect(fromRoot({ ...closed, eventId: "01JBADSTATUS00000000000000", event: { ...closed.event, status: "working" } } as ThreadEnvelope)).toMatchObject({ kind: "rejected" });
  const reasons = priv(d.daemon).replicationHealth().recentRejections.map((r: { message: string }) => r.message).join("\n");
  expect(reasons).toMatch(/no creation of this Order here/);
});

it("keeps every check for a Root log entry that carries an eventHostId", async () => {
  const history = await legacyHistory();
  const { d, fromRoot } = await child("legacy-hostid");
  const created = history.find((e) => e.event.type === "order.created")!;
  const closed = history.find((e) => e.event.type === "order.closed")!;
  expect(fromRoot({ ...created, eventHostId: ROOT_ID }).kind).not.toBe("rejected");
  // The creation names a Host; a transition from a different one is not the owner's.
  expect(fromRoot({ ...closed, eventHostId: "01JZZZZZZZZZZZZZZZZZZZZZZZ" })).toMatchObject({ kind: "rejected", code: "bad_identity" });
  expect(priv(d.daemon).replicationHealth().recentRejections.at(-1)).toMatchObject({ type: "order.closed", code: "bad_identity", message: expect.stringContaining("recorded Order owner") });
});

it("§3.3: accepts subthread.closed from the recorded owner of its Order over a link, refuses it from another Host", async () => {
  const history = await legacyHistory();
  const created = history.find((e) => e.event.type === "order.created")!;
  const hub = await startDaemon("subthread-hub", { mode: "root" });
  cleanup.push(hub.stop);
  const OWNER_ID = "01JSSSSSSSSSSSSSSSSSSSSSSS";
  const owner = { meta: { kind: "peer", host: created.host }, hostIdentity: { hostId: OWNER_ID }, isClosed: false } as unknown as Peer;
  expect(hub.daemon.recordEvent({ ...structuredClone(created), eventHostId: OWNER_ID }, { from: owner }).kind).not.toBe("rejected");
  const closedChild = (eventId: string, eventHostId: string): ThreadEnvelope => ({
    eventId, threadId: created.threadId, orderId: created.orderId, host: created.host, eventHostId, at: created.at + 1,
    event: { type: "subthread.closed", childThreadId: "child-thread", status: "done", summary: "child finished" },
  } as ThreadEnvelope);
  expect(hub.daemon.recordEvent(closedChild("01JSUBTHREADCL0SED0000000A", OWNER_ID), { from: owner }).kind).not.toBe("rejected");
  expect(hub.daemon.store.readEvents(hub.daemon.metaOf(created.threadId)!.file).some((e) => e.event.type === "subthread.closed")).toBe(true);
  const other = { meta: { kind: "peer", host: created.host }, hostIdentity: { hostId: "01JTTTTTTTTTTTTTTTTTTTTTTT" }, isClosed: false } as unknown as Peer;
  expect(() => hub.daemon.recordEvent(closedChild("01JSUBTHREADCL0SED0000000B", "01JTTTTTTTTTTTTTTTTTTTTTTT"), { from: other })).toThrow(/parent Thread's own Host/);
});

it("§3.5: a child reads the Root's log from its start once after the upgrade, never again", async () => {
  const { tempDir } = await import("./helpers.ts");
  const { openStore } = await import("./harness/store.ts");
  const home = tempDir(cleanup, "cafe-legacy-replay-");
  const row = { peer: ROOT_ID, logId: "root-log", mode: "fromRoot" as const, epochN: null, epochRun: null, pos: 4453, priorCursor: null, ownOrigin: false };
  // A home from before this release: a position past rows it refused, no replay mark.
  const before = openStore(home);
  before.transaction(() => before.logReceived.put(row));
  before.close();
  const first = await startDaemon("legacy-replay", { home });
  expect(first.daemon.store.logReceived.all().filter((r) => r.mode === "fromRoot")).toEqual([]);
  await first.stop();
  // Positions read after the replay are kept on later starts.
  const later = openStore(home);
  later.transaction(() => later.logReceived.put({ ...row, pos: 12 }));
  later.close();
  const second = await startDaemon("legacy-replay", { home });
  cleanup.push(second.stop);
  expect(second.daemon.store.logReceived.all().filter((r) => r.mode === "fromRoot")).toMatchObject([{ pos: 12 }]);
});
