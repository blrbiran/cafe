import { expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ThreadEnvelope } from "@cafe/protocol";
import type { Peer } from "@cafe/protocol/peer";
import { replicationCheck } from "../packages/cli/src/doctor.ts";
import { barista, identity, startDaemon, untilClosed, customer, useCleanup } from "./helpers.ts";

/**
 * Round 169: an event another Host sent that this Host refused is history this Home does not have.
 * The refusal is kept in cafe.db (not only in memory), so it survives a restart and `cafe doctor`
 * names it; it goes away when the same event is stored after all.
 */
const cleanup = useCleanup();
const ROOT_ID = "01JRRRRRRRRRRRRRRRRRRRRRRR";
type AnyDaemon = Record<string, any>;
const priv = (d: unknown) => d as AnyDaemon;

async function history(): Promise<ThreadEnvelope[]> {
  const root = await startDaemon("refusal-root", { mode: "root" });
  cleanup.push(root.stop);
  const dev = await barista(root.addr, identity("dev"));
  cleanup.push(() => dev.client.close());
  const c = await customer(root.addr);
  cleanup.push(() => c.close());
  const asked = await c.ask({ body: "some work", to: "dev" });
  await untilClosed(c, asked.threadId);
  return root.daemon.store.readEvents(root.daemon.metaOf(asked.threadId)!.file);
}

async function child(home: string) {
  const d = await startDaemon("refusal-child", { home });
  priv(d.daemon).rootHostId = ROOT_ID;
  const uplink = { meta: { kind: "daemon", host: "refusal-root" }, hostIdentity: { hostId: ROOT_ID }, isClosed: false } as unknown as Peer;
  const fromRoot = (env: ThreadEnvelope) =>
    priv(d.daemon).applyReceived(structuredClone(env), { from: uplink, log: { mode: "fromRoot" } }, "refusal-root") as { kind: string; code?: string };
  return { d, fromRoot };
}

function scratchHome(): string {
  const home = mkdtempSync(join(tmpdir(), "cafe-refusals-"));
  cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

it("keeps a refusal across a restart and drops it once the same event is stored", async () => {
  const events = await history();
  const created = events.find((e) => e.event.type === "order.created")!;
  const closed = events.find((e) => e.event.type === "order.closed")!;
  const home = scratchHome();

  const first = await child(home);
  expect(first.fromRoot(created).kind).not.toBe("rejected");
  // The close as a Host that is not the Order's owner would send it: refused.
  expect(first.fromRoot({ ...closed, eventHostId: "01JZZZZZZZZZZZZZZZZZZZZZZZ" })).toMatchObject({ kind: "rejected", code: "bad_identity" });
  expect(priv(first.d.daemon).replicationHealth().refusals).toMatchObject({
    count: 1,
    byCode: { bad_identity: 1 },
    recent: [expect.objectContaining({ eventId: closed.eventId, threadId: closed.threadId, type: "order.closed", code: "bad_identity", from: "refusal-root" })],
  });
  await first.d.stop();

  const second = await child(home);
  cleanup.push(second.d.stop);
  expect(priv(second.d.daemon).replicationHealth().refusals).toMatchObject({ count: 1, byCode: { bad_identity: 1 } });

  // The event arrives as its owner sent it (a repair, a re-read): the refusal is resolved.
  for (const env of events) expect(second.fromRoot(env).kind, env.event.type).not.toBe("rejected");
  expect(priv(second.d.daemon).replicationHealth().refusals).toEqual({ count: 0, byCode: {}, recent: [] });
});

it("reads the refusing link's log again after a restart, so a new release can accept what an older one refused", async () => {
  const events = await history();
  const created = events.find((e) => e.event.type === "order.created")!;
  const closed = events.find((e) => e.event.type === "order.closed")!;
  const home = scratchHome();
  const first = await child(home);
  expect(first.fromRoot(created).kind).not.toBe("rejected");
  expect(first.fromRoot({ ...closed, eventHostId: "01JZZZZZZZZZZZZZZZZZZZZZZZ" }).kind).toBe("rejected");
  priv(first.d.daemon).store.transaction(() => priv(first.d.daemon).store.logReceived.put({ peer: "refusal-root", logId: "L1", mode: "fromRoot", epochN: null, epochRun: null, pos: 99, priorCursor: null, ownOrigin: false }));
  await first.d.stop();

  const second = await child(home);
  cleanup.push(second.d.stop);
  // The position past the refused event is forgotten: the link pages the Root's log from its start.
  expect(priv(second.d.daemon).store.logReceived.all().filter((r: { mode: string }) => r.mode === "fromRoot")).toEqual([]);
  expect(priv(second.d.daemon).replicationHealth().refusals.count).toBe(1);
});

it("forgets a refusal whose Thread was deleted here", async () => {
  const events = await history();
  const created = events.find((e) => e.event.type === "order.created")!;
  const closed = events.find((e) => e.event.type === "order.closed")!;
  const home = scratchHome();
  const first = await child(home);
  expect(first.fromRoot(created).kind).not.toBe("rejected");
  expect(first.fromRoot({ ...closed, eventHostId: "01JZZZZZZZZZZZZZZZZZZZZZZZ" }).kind).toBe("rejected");
  priv(first.d.daemon).removeThreads([first.d.daemon.metaOf(created.threadId)!]);
  expect(priv(first.d.daemon).replicationHealth().refusals.count).toBe(0);
  await first.d.stop();
});

it("shows a repeated refusal as the newest", async () => {
  const events = await history();
  const created = events.find((e) => e.event.type === "order.created")!;
  const closed = events.find((e) => e.event.type === "order.closed")!;
  const home = scratchHome();
  const c = await child(home);
  cleanup.push(c.d.stop);
  expect(c.fromRoot(created).kind).not.toBe("rejected");
  const bad = { ...closed, eventHostId: "01JZZZZZZZZZZZZZZZZZZZZZZZ" };
  c.fromRoot(bad);
  c.fromRoot({ ...closed, eventId: "01JOTHERREFUSAL00000000000", orderId: "no-order" });
  c.fromRoot(bad);
  expect(priv(c.d.daemon).replicationHealth().refusals.recent.at(-1).eventId).toBe(closed.eventId);
});

it("keeps at most the newest refusals, oldest going first", async () => {
  const events = await history();
  const closed = events.find((e) => e.event.type === "order.closed")!;
  const home = scratchHome();
  const c = await child(home);
  cleanup.push(c.d.stop);
  expect(c.fromRoot(events.find((e) => e.event.type === "order.created")!).kind).not.toBe("rejected");
  const max = priv(c.d.daemon).receivedRefusals.max as number;
  for (let i = 0; i < max + 3; i++) {
    c.fromRoot({ ...closed, eventId: `01JREFUSED${String(i).padStart(16, "0")}`, orderId: `no-order-${i}` });
  }
  const health = priv(c.d.daemon).replicationHealth().refusals;
  expect(health.count).toBe(max);
  expect(health.recent.at(-1).eventId).toBe(`01JREFUSED${String(max + 2).padStart(16, "0")}`);
  expect(priv(c.d.daemon).store.state.map("replication_refusals")[`01JREFUSED${"0".padStart(16, "0")}`]).toBeUndefined();
});

it("doctor names a closed Order whose source history could not be checked", () => {
  const check = replicationCheck({ closedHistory: { count: 1, recent: [
    { threadId: "thread-old", orderId: "order-old", closeEventId: "close-old", reason: "Root history exceeds one repair page" },
  ] } });
  expect(check).toMatchObject({ name: "replication", level: "warn" });
  expect(check!.detail).toContain("order-old");
  expect(check!.detail).toContain("exceeds one repair page");
  expect(check!.detail).not.toContain("refused");
});

it("doctor warns about refused events and stays quiet without them", () => {
  expect(replicationCheck(undefined)).toBeUndefined();
  expect(replicationCheck({ refusals: { count: 0, byCode: {}, recent: [] } })).toBeUndefined();
  const check = replicationCheck({ refusals: { count: 2, byCode: { bad_identity: 2 }, recent: [
    { eventId: "e1", threadId: "t1", type: "order.created", code: "bad_identity", message: "Order creation conflicts with the journal", from: "ssh1", at: 1 },
    { eventId: "e2", threadId: "t1", type: "order.routed", code: "bad_identity", message: "only the recorded Order owner Host may emit this transition", from: "ssh1", at: 2 },
  ] } });
  expect(check).toMatchObject({ name: "replication", level: "warn" });
  expect(check!.detail).toContain("2 events from other machines were refused");
  expect(check!.detail).toContain("only the recorded Order owner Host may emit this transition");
  expect(check!.detail).toContain("ssh1");
  expect(check!.next).toBeTruthy();
});
