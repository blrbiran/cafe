import { describe, expect, it } from "vitest";
import type { ThreadEnvelope } from "@cafe/protocol";
import { startDaemon, useCleanup } from "./helpers.ts";

// #31 (tester's round 10): `/api/threads/:id/stream?after=<eventId>` sliced the default 200-event page.
// A cursor older than that page fell through `findIndex = -1` → the whole page was replayed, and the
// events between the cursor and the page start were never sent, with no gap marker. Now the replay
// reads from the cursor itself; a cursor the Thread does not have is announced as `event: gap`.
const cleanup = useCleanup();

const id = (i: number) => String(i).padStart(26, "0");

async function bigThread(n: number, answer?: string, missingReference = false) {
  const d = await startDaemon("sa1");
  cleanup.push(d.stop);
  const now = Date.now();
  const file = d.daemon.store.threadFile("big", now);
  d.daemon.store.ensureLogOpen();
  const at = (i: number) => now + i;
  d.daemon.store.appendEvent(file, { eventId: id(0), threadId: "big", orderId: "o1", host: "sa1", at: at(0), event: { type: "order.created", order: { orderId: "o1", threadId: "big", body: "q", from: { address: "cli@sa1" }, origin: "human" } } } as unknown as ThreadEnvelope);
  for (let i = 1; i < n - 1; i++) {
    const event = missingReference && i === 1 ? { type: "order.final-accepted", agentId: "a", assignmentId: "assignment", replyEventId: "gone" }
      : answer !== undefined ? { type: "order.replied", agentId: "a", text: i === 1 ? answer : "progress", final: i === 1 }
        : { type: "order.heartbeat", agentId: "a" };
    d.daemon.store.appendEvent(file, { eventId: id(i), threadId: "big", orderId: "o1", host: "sa1", at: at(i), event } as ThreadEnvelope);
  }
  d.daemon.store.appendEvent(file, { eventId: id(n - 1), threadId: "big", orderId: "o1", host: "sa1", at: at(n - 1), event: { type: "order.closed", status: "answered" } } as unknown as ThreadEnvelope);
  d.daemon.store.putThread({ threadId: "big", orderId: "o1", file, status: "answered", createdAt: now, lastActivityAt: at(n - 1), from: { address: "cli@sa1", host: "sa1" }, replies: [], declines: [] } as never);
  return d;
}

async function blocks(addr: string, query: string): Promise<Array<{ event?: string; cursor?: string; data: unknown }>> {
  const text = await (await fetch(`http://${addr}/api/threads/big/stream${query}`, { signal: AbortSignal.timeout(5000) })).text();
  return text
    .split("\n\n")
    .filter((b) => b.includes("data: "))
    .map((b) => {
      const lines = b.split("\n");
      const event = lines.find((l) => l.startsWith("event: "))?.slice(7);
      const cursor = lines.find((l) => l.startsWith("id: "))?.slice(4);
      return { ...(event ? { event } : {}), ...(cursor ? { cursor } : {}), data: JSON.parse(lines.find((l) => l.startsWith("data: "))!.slice(6)) };
    });
}

describe("SSE replay after a cursor (#31)", () => {
  it("corrects an exact wait or cancel without substituting another Order", async () => {
    const d = await bigThread(3);
    const other = await d.daemon.createOrder({ kind: "order", body: "other Thread" });
    const base = `http://${d.addr}/api/threads`;
    const expected = { error: "order_not_in_thread", latestOrderId: "o1" };
    for (const wrong of ["big", "missing", other.orderId]) {
      const stream = await fetch(`${base}/big/stream?orderId=${wrong}&waitEvidence=1`);
      expect(stream.status).toBe(400);
      expect(await stream.json()).toMatchObject(expected);
      const cancel = await fetch(`${base}/big/orders/${wrong}/cancel`, { method: "POST" });
      expect(cancel.status).toBe(400);
      expect(await cancel.json()).toMatchObject(expected);
    }
    const closed = await fetch(`${base}/big/orders/o1/cancel`, { method: "POST" });
    expect(await closed.json()).toMatchObject({ error: "stale_order" });
    for (const path of ["big/stream?orderId=missing", "unknown/stream?orderId=missing&waitEvidence=1"]) {
      const res = await fetch(`${base}/${path}`);
      expect(res.status).toBe(404);
      expect(await res.json()).not.toHaveProperty("latestOrderId");
    }
    expect(d.daemon.thread("big", { heartbeats: true })?.events).toHaveLength(3);
  });
  it("recovers page-external finals without emitting a backward resume cursor", async () => {
    const d = await bigThread(225, "earlier final ☕");
    const opted = "?orderId=o1&waitEvidence=1";
    const legacy = await blocks(d.addr, "?orderId=o1");
    expect(legacy.some(({ data }) => (data as ThreadEnvelope).eventId === id(1))).toBe(false);
    for (const after of ["", "&after=missing"]) {
      const got = await blocks(d.addr, opted + after);
      const finals = got.filter(({ data }) => (data as ThreadEnvelope).eventId === id(1));
      expect(finals).toEqual([{ data: expect.objectContaining({ event: expect.objectContaining({ text: "earlier final ☕" }) }) }]);
      expect(got.at(-1)?.cursor).toBe(id(224));
    }
    const resumed = await blocks(d.addr, `${opted}&after=${id(224)}`);
    expect(resumed).toEqual([{ data: expect.objectContaining({ eventId: id(224) }) }]);
  });

  it("reports a replay gap even if all the archived finals were recovered", async () => {
    const d = await bigThread(225, "existing answer");
    const got = await blocks(d.addr, "?orderId=o1&waitEvidence=1&after=missing");
    expect(got[0]).toMatchObject({ event: "wait-evidence-partial" });
    expect(got.some(({ data }) => (data as ThreadEnvelope).eventId === id(1))).toBe(true);
  });

  it("marks a missing reference as partial, without displaying an empty answer or losing its cursor", async () => {
    const d = await bigThread(4, undefined, true);
    for (const after of ["", `&after=${id(0)}`]) {
      const got = await blocks(d.addr, `?orderId=o1&waitEvidence=1${after}`);
      expect(got.find(({ cursor }) => cursor === id(1))).toMatchObject({ event: "wait-evidence-partial" });
      expect(got.some(({ data }) => (data as ThreadEnvelope).event?.type === "order.final-accepted")).toBe(false);
      expect(got.at(-1)?.cursor).toBe(id(3));
    }
    const result = await (await fetch(`http://${d.addr}/api/threads/big/result?orderId=o1`)).json();
    expect(result).toMatchObject({ replies: [], evidencePartial: true });
  });

  it("announces omitted oversized evidence before visible replay", async () => {
    const d = await bigThread(225, "x".repeat(150 * 1024));
    const got = await blocks(d.addr, "?orderId=o1&waitEvidence=1");
    expect(got[0]).toMatchObject({ event: "wait-evidence-partial" });
    expect(got.some(({ data }) => (data as ThreadEnvelope).eventId === id(1))).toBe(false);
    expect(got.at(-1)?.cursor).toBe(id(224));
  });

  it("replays every event after a cursor older than the default page", async () => {
    const d = await bigThread(300);
    const got = await blocks(d.addr, `?after=${id(50)}`);
    const ids = got.map((b) => (b.data as ThreadEnvelope).eventId);
    expect(ids[0]).toBe(id(51));
    expect(ids).toHaveLength(249);
    expect(ids.at(-1)).toBe(id(299));
  }, 20_000);

  it("still resumes inside the default page", async () => {
    const d = await bigThread(300);
    const ids = (await blocks(d.addr, `?after=${id(290)}`)).map((b) => (b.data as ThreadEnvelope).eventId);
    expect(ids).toEqual([291, 292, 293, 294, 295, 296, 297, 298, 299].map(id));
  }, 20_000);

  it("announces a gap for a cursor the Thread does not have, then replays the page", async () => {
    const d = await bigThread(300);
    const got = await blocks(d.addr, `?after=nosuch`);
    expect(got[0]).toEqual({ event: "gap", data: { after: "nosuch", reason: "unknown_cursor" } });
    expect(got.slice(1).every((b) => b.event === undefined)).toBe(true);
    expect((got.at(-1)!.data as ThreadEnvelope).eventId).toBe(id(299));
  }, 20_000);
});
