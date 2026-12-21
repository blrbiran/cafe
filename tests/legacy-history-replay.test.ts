import { expect, it, vi } from "vitest";
import type { ThreadEnvelope } from "@cafe/protocol";
import type { Peer } from "@cafe/protocol/peer";
import type { LogSender } from "../packages/daemon/src/links/sender.ts";
import { barista, identity, startDaemon, untilClosed, customer, useCleanup, tempDir, waitFor } from "./helpers.ts";
import { startEnrolledChild } from "./tls-helpers.ts";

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
  expect(health.refusals.recent).toEqual([expect.objectContaining({ threadId: created.threadId, eventId: other.eventId, code: "event_conflict", from: "legacy-root" })]);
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
  const reasons = priv(d.daemon).replicationHealth().refusals.recent.map((r: { message: string }) => r.message).join("\n");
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
  expect(priv(d.daemon).replicationHealth().refusals.recent.at(-1)).toMatchObject({ type: "order.closed", code: "bad_identity", message: expect.stringContaining("recorded Order owner") });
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

it("names a missing Root route of a closed Order without rearming full replay on restart", async () => {
  const { tempDir } = await import("./helpers.ts");
  const [created, ...later] = await legacyHistory();
  if (created?.event.type !== "order.created" || !created.event.decision) throw new Error("expected inline route in fixture");
  const decision = created.event.decision;
  const route: ThreadEnvelope = {
    ...created, eventId: "legacy-separate-route", originSeq: 2,
    event: { type: "order.routed", decision },
  };
  created.event = { type: "order.created", order: created.event.order };
  const home = tempDir(cleanup, "cafe-closed-history-");
  const first = await startDaemon("legacy-closed-gap", { home });
  cleanup.push(first.stop);
  const daemon = priv(first.daemon);
  daemon.rootHostId = ROOT_ID;
  const from = { meta: { kind: "daemon", host: "legacy-root" }, hostIdentity: { hostId: ROOT_ID }, isClosed: false } as unknown as Peer;
  const receive = (env: ThreadEnvelope) => daemon.applyReceived(structuredClone(env), { from, log: { mode: "fromRoot" } }, "legacy-root");
  for (const env of [created, ...later]) expect(receive(env).kind).toBe("stored");

  expect(receive(route)).toEqual({ kind: "rejected", code: "closed_history" });
  expect(daemon.replicationHealth().refusals.recent).toEqual([expect.objectContaining({
    code: "closed_history", eventId: route.eventId, threadId: route.threadId, orderId: route.orderId,
  })]);
  expect(first.daemon.metaOf(route.threadId)?.status).toBe("done");
  const conflicted: ThreadEnvelope = { ...route, eventId: "prior-classified", event: {
    type: "order.routed", decision: { ...decision, variants: { worker: "private" } },
  } };
  expect(receive(conflicted)).toEqual({ kind: "rejected", code: "bad_assignment" });
  expect(receive({ ...route, eventId: conflicted.eventId })).toEqual({ kind: "rejected", code: "closed_history" });
  expect(daemon.replicationHealth().refusals.byCode).toEqual({ closed_history: 1, bad_assignment: 1 });
  // The full-log retry of the unrelated refusal is unchanged. Remove that test row before checking the restart behavior of closed_history alone.
  daemon.receivedRefusals.resolve(conflicted.eventId);
  first.daemon.store.transaction(() => first.daemon.store.logReceived.put({
    peer: ROOT_ID, logId: "old-root-log", mode: "fromRoot", epochN: null, epochRun: null, pos: 4453, priorCursor: null, ownOrigin: false,
  }));
  await first.stop();

  const second = await startDaemon("legacy-closed-gap", { home });
  cleanup.push(second.stop);
  expect(second.daemon.store.logReceived.all()).toMatchObject([{ mode: "fromRoot", pos: 4453 }]);
  expect(second.daemon.replicationHealth().refusals.byCode).toEqual({ closed_history: 1 });
});

it("restores only provable legacy routes behind an upgraded child's log position", async () => {
  const [example] = await legacyHistory();
  if (example?.event.type !== "order.created" || !example.event.decision) throw new Error("expected inline route in fixture");
  const { order, decision } = example.event;
  const root = await startDaemon("legacy-root", {
    mode: "root", home: tempDir(cleanup, "cafe-history-root-"), config: { security: { mode: "tls", tls: { port: 0 } } },
  });
  cleanup.push(root.stop);
  const home = tempDir(cleanup, "cafe-history-upgrade-");
  const before = await startDaemon("history-child", { home });
  cleanup.push(before.stop);
  const candidates = ["done", "done-later", "cancelled", "after-cancel", "conflict", "irrelevant", "deleted", "deleted-in-flight", "after-close", "over-limit"] as const;
  const threadOf = (name: typeof candidates[number]) => `history-${name === "done-later" ? "done" : name}`;
  for (const name of candidates) {
    const threadId = threadOf(name);
    const orderId = `order-${name}`;
    const originBase = name === "done-later" ? 3 : 0;
    const shared = { ...example, threadId, orderId, originHost: "legacy-root" };
    const created: ThreadEnvelope = {
      ...shared, eventId: `${name}-created`, originSeq: originBase + 1,
      event: { type: "order.created", order: { ...order, threadId, orderId, turn: name === "done-later" ? 2 : 1 } },
    };
    const route: ThreadEnvelope = {
      ...shared, eventId: `${name}-route`, originSeq: originBase + 2, event: { type: "order.routed", decision },
    };
    const cancel: ThreadEnvelope = {
      ...shared, eventId: `${name}-cancel`, originSeq: 3, event: { type: "order.cancelled", by: "owner" },
    };
    const cancelled = name === "cancelled" || name === "after-cancel";
    const close: ThreadEnvelope = {
      ...shared, eventId: `${name}-close`, originSeq: originBase + (cancelled ? 4 : 3), event: { type: "order.closed", status: cancelled ? "cancelled" : "done" },
    };
    root.daemon.recordEvent(created);
    if (name === "after-cancel") root.daemon.recordEvent(cancel);
    if (name !== "after-close" && name !== "deleted-in-flight") root.daemon.recordEvent(route);
    if (name === "cancelled") root.daemon.recordEvent(cancel);
    root.daemon.recordEvent(close);
    const rootStore = root.daemon.store;
    if (name === "after-close" || name === "deleted-in-flight") rootStore.appendEvent(root.daemon.metaOf(threadId)!.file, { ...route, at: route.at - 100 });
    if (name === "over-limit") {
      for (let i = 0; i < 2; i++) root.daemon.recordEvent({
        ...shared, eventId: `${name}-report-${i}`, originSeq: 4 + i,
        event: { type: "order.reported", agentId: "fixture-worker", text: "x".repeat(600_000) },
      });
    }
    if (name !== "irrelevant") rootStore.transaction(() => rootStore.threadHosts.note(threadId, ["history-child"], 0));

    before.daemon.recordEvent({ ...created, eventId: `${orderId}:created` });
    if (cancelled) before.daemon.recordEvent({ ...cancel, originSeq: 2 });
    before.daemon.recordEvent({
      ...close, originSeq: originBase + (cancelled ? 3 : 2),
      ...(name === "conflict" ? { event: { type: "order.closed", status: "failed" } as const } : {}),
    });
    if (name === "deleted") before.daemon.store.deleteThreads([before.daemon.metaOf(threadId)!], "manual");
  }
  const log = root.daemon.store.logIdentity();
  const pos = Math.max(...candidates.flatMap((name) => [...root.daemon.store.logScan.threadRows(threadOf(name), Number.MAX_SAFE_INTEGER, 0)].map((r) => r.rowid)));
  before.daemon.store.transaction(() => before.daemon.store.logReceived.put({
    peer: root.daemon.hostId, logId: log.id, mode: "fromRoot", epochN: log.epoch!.n, epochRun: log.epoch!.run, pos, priorCursor: null, ownOrigin: false,
  }));
  await before.stop();

  const sender = priv(root.daemon).logSender as LogSender;
  const sendPrior = sender.handlePrior.bind(sender);
  let releasePrior: (() => void) | undefined;
  let failOnce = true;
  const prior = vi.spyOn(sender, "handlePrior").mockImplementation((peer, params, reply) => {
    const { threadId } = params as { threadId: string };
    if (threadId === "history-deleted-in-flight") {
      releasePrior = () => sendPrior(peer, params, reply);
      return;
    }
    if (threadId === "history-conflict" && failOnce) {
      failOnce = false;
      reply.error("not_ready", "try this Thread again");
      return;
    }
    sendPrior(peer, params, reply);
  });
  const upgraded = await startEnrolledChild(root, "history-child", { home });
  cleanup.push(upgraded.stop);
  await waitFor(() => !!releasePrior);
  upgraded.daemon.store.deleteThreads([upgraded.daemon.metaOf("history-deleted-in-flight")!], "manual");
  releasePrior!();
  await waitFor(() => upgraded.daemon.store.logScan.holds("done-route") && upgraded.daemon.store.logScan.holds("cancelled-route"));
  await waitFor(() => upgraded.daemon.replicationHealth().closedHistory?.recent.some((r) => r.orderId === "order-over-limit") === true);
  expect(upgraded.daemon.replicationHealth().refusals.recent.map((r) => r.eventId)).toEqual(["after-cancel-route", "after-close-route"]);
  expect(upgraded.daemon.replicationHealth().closedHistory?.recent).toEqual([
    expect.objectContaining({ orderId: "order-conflict", reason: "Root close does not match the local close" }),
    expect.objectContaining({ orderId: "order-irrelevant", reason: "Root has no available history for the Thread" }),
    expect.objectContaining({ orderId: "order-over-limit", reason: "Root history exceeds one repair page" }),
  ]);
  const requested = prior.mock.calls.map(([, params]) => (params as { threadId: string }).threadId);
  expect(requested.filter((threadId) => threadId === "history-done")).toHaveLength(1);
  expect(requested.filter((threadId) => threadId === "history-after-close")).toHaveLength(1);
  expect(requested.filter((threadId) => threadId === "history-conflict")).toHaveLength(2);
  expect(upgraded.daemon.store.logReceived.all()).toMatchObject([{ mode: "fromRoot", pos }]);
  expect(upgraded.daemon.replicationHealth().originSeqReused).toBe(3);
  expect(upgraded.daemon.thread("history-done")).toMatchObject({ meta: { status: "done", targets: [] }, events: [
    { eventId: "order-done:created" }, { eventId: "done-close" },
    { eventId: "order-done-later:created" }, { eventId: "done-later-close" },
    { eventId: "done-route", at: example.at }, { eventId: "done-later-route", at: example.at },
  ] });
  expect(upgraded.daemon.thread("history-cancelled")?.meta.status).toBe("cancelled");
  expect(upgraded.daemon.store.originSeqIn("history-cancelled", "cancelled-route")).toBeNull();
  expect(upgraded.daemon.store.originSeqIn("history-cancelled", "cancelled-cancel")).toBe(2);
  for (const name of candidates.slice(3)) expect(upgraded.daemon.store.logScan.holds(`${name}-route`)).toBe(false);
  await upgraded.stop();

  const restarted = await startDaemon("history-child", { home });
  cleanup.push(restarted.stop);
  expect(restarted.daemon.thread("history-done")?.meta.status).toBe("done");
  expect(restarted.daemon.thread("history-done")?.events.filter((env) => env.eventId === "done-route")).toHaveLength(1);
  expect(restarted.daemon.thread("history-cancelled")?.meta.status).toBe("cancelled");
  expect(restarted.daemon.replicationHealth().closedHistory?.count).toBe(3);
  expect(restarted.daemon.replicationHealth().refusals.byCode).toEqual({ closed_history: 2 });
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
