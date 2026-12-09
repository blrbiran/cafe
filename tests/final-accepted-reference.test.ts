import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { barista, customer, identity, startDaemon, untilClosed, useCleanup, waitFor, FAST } from "./helpers.ts";
import { startEnrolledChild } from "./tls-helpers.ts";
import { openStore } from "./harness/store.ts";
import { tempDir } from "./helpers.ts";

/**
 * #319 v17 §3.B (protocol 6): an `order.final-accepted` names its answer (`replyEventId`) instead of
 * copying its text. The row the log and the wire carry is the small one; every reader — the Thread's
 * metadata, the exact result, search, the live view and another Host's copy — sees the text through
 * `Store.hydrate`. A row written before the change keeps its text and is read as it is.
 */
const cleanup = useCleanup();

function rawEvent(home: string, threadId: string, type: string): Record<string, unknown> | undefined {
  const db = new DatabaseSync(join(home, "cafe.db"));
  try {
    const row = db.prepare("SELECT json FROM events WHERE thread_id = ? AND type = ? ORDER BY seq LIMIT 1").get(threadId, type) as { json: string } | undefined;
    return row ? (JSON.parse(row.json) as { event: Record<string, unknown> }).event : undefined;
  } finally {
    db.close();
  }
}

describe("the accepted answer is a reference (#319 v17 §3.B)", () => {
  // A TLS Root: `awaitingOwner` (and so the owner's `order.final-accepted`) is set only for an
  // authenticated agent event — the shape every real network produces.
  const tlsRoot = () => startDaemon("root", { mode: "root", config: { security: { mode: "tls", tls: { port: 0 } } } });
  it("stores no text, yet clients, the Thread's replies and search all carry it", async () => {
    const root = await tlsRoot();
    cleanup.push(root.stop);
    const w = await barista(root.addr, identity("ref-worker"));
    cleanup.push(() => w.client.close());
    const c = await customer(root.addr);
    cleanup.push(() => c.close());
    const ref = await c.ask({ body: "write the report", to: "ref-worker" });
    const events = await untilClosed(c, ref.threadId, ref.orderId);

    // The row on disk is the reference, not a second copy of the answer.
    const stored = rawEvent(root.home, ref.threadId, "order.final-accepted");
    expect(stored).toMatchObject({ replyEventId: expect.any(String) });
    expect(stored).not.toHaveProperty("text");

    // The wire to a client is hydrated.
    const decision = events.find(({ event }) => event.type === "order.final-accepted");
    expect((decision?.event as { text?: string })?.text).toContain("ref-worker says");

    // The Thread's metadata (lists, cards, follow-up responders) was folded from the hydrated event.
    expect(root.daemon.thread(ref.threadId)?.meta.replies.some((r) => r.text.includes("ref-worker says"))).toBe(true);

    // Search indexes the answer once (from the reply), and a reference row adds no duplicate hit.
    expect(root.daemon.retention.search("ref-worker says", 10, {}).length).toBeGreaterThanOrEqual(1);
  }, 60_000);

  it("a second Host rebuilds the same Thread from the shipped reference row", async () => {
    const root = await tlsRoot();
    cleanup.push(root.stop);
    const child = await startEnrolledChild(root, "ref-child", { timing: FAST });
    cleanup.push(child.stop);
    const w = await barista(root.addr, identity("cross-worker"));
    cleanup.push(() => w.client.close());
    // The child must know the Root's agent before an explicit `to:` can route there.
    await waitFor(() => !!child.daemon.registry.get(w.rec.agentId));
    // The customer is on the child: the child owns the Order, the Root receives its log.
    const c = await customer(child.addr);
    cleanup.push(() => c.close());
    const ref = await c.ask({ body: "cross host answer", to: "cross-worker" });
    await untilClosed(c, ref.threadId, ref.orderId);
    // The Root receives the child's rows over the log; its copy stores the reference…
    await waitFor(() => rawEvent(root.home, ref.threadId, "order.final-accepted") !== undefined, 20_000);
    const stored = rawEvent(root.home, ref.threadId, "order.final-accepted");
    expect(stored).toMatchObject({ replyEventId: expect.any(String) });
    expect(stored).not.toHaveProperty("text");
    // …and its view still has the text (hydration reads the reply the log delivered first).
    const view = root.daemon.thread(ref.threadId);
    expect(view?.events.some(({ event }) => event.type === "order.final-accepted" && ((event as { text?: string }).text ?? "").includes("cross-worker says"))).toBe(true);
  }, 60_000);

  it("a row written before the change (text inline) reads unchanged", async () => {
    const root = await startDaemon("root", { mode: "root" });
    cleanup.push(root.stop);
    const store = root.daemon.store;
    const legacy = { eventId: "x", threadId: "t", orderId: "o", host: "h", at: 1, event: { type: "order.final-accepted", agentId: "a", assignmentId: "s", replyEventId: "r", text: "legacy" } } as never;
    expect(store.hydrate(legacy).event).toEqual({ type: "order.final-accepted", agentId: "a", assignmentId: "s", replyEventId: "r", text: "legacy" });
  }, 60_000);
});

describe("hydration details (#319 v17 §3.B review)", () => {
  it("fills text and attachments from the reply, and only from the same Order's reply", () => {
    const store = openStore(tempDir(cleanup, "cafe-hyd-"), { host: "h" });
    cleanup.push(() => store.close());
    {
      const file = store.threadFile("T", 1);
      const at = 1_700_000_000_000;
      store.putThread({ threadId: "T", orderId: "o1", kind: "order", channel: "default", from: { id: "cli:1", address: "cli@h", host: "h" }, targets: [], status: "done", summary: "q", summaryTurn: 1, createdAt: at, file, turns: 1, replies: [], declines: [] } as never);
      store.appendEvent(file, { eventId: "r1", threadId: "T", orderId: "o1", host: "h", at, event: { type: "order.replied", agentId: "a", assignmentId: "s", text: "with a file", final: true, awaitingOwner: true, attachments: [{ id: "f1", name: "out.txt", mime: "text/plain", size: 3, sha256: "0".repeat(64), host: "h" }] } } as never);
      store.appendEvent(file, { eventId: "f1acc", threadId: "T", orderId: "o1", host: "h", at, event: { type: "order.final-accepted", agentId: "a", assignmentId: "s", replyEventId: "r1" } } as never);
      // A reference that names another Order's reply in the same Thread is not hydrated.
      store.appendEvent(file, { eventId: "f2acc", threadId: "T", orderId: "o2", host: "h", at, event: { type: "order.final-accepted", agentId: "a", assignmentId: "s", replyEventId: "r1" } } as never);

      const events = store.readEvents(file);
      const ok = events.find((e) => e.eventId === "f1acc")!;
      expect(ok.event).toMatchObject({ text: "with a file", attachments: [{ id: "f1" }] });
      const wrongOrder = events.find((e) => e.eventId === "f2acc")!;
      expect(wrongOrder.event).not.toHaveProperty("text");
      // The stored row stays a reference; `findEventById` is the evidence path and reads it raw.
      expect(store.findEventById(file, "f1acc")!.event).not.toHaveProperty("text");
    }
  });
});
