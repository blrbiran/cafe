import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import type { Order, ThreadMeta } from "@cafe/protocol";
import { Store } from "../packages/daemon/src/store.ts";
import { useCleanup, tempDir } from "./helpers.ts";
import { restartableRoot } from "./harness/pair.ts";

const cleanup = useCleanup();

describe("historical final reply backfill (#240)", () => {
  it("repairs only missing timestamps from each terminal Order journal and reports per-start counts", async () => {
    const home = tempDir(cleanup, "cafe-final-reply-backfill-");
    const store = new Store(home);
    const host = "backfill";
    const parent = (threadId: string, orderId: string, createdAt: number): ThreadMeta => ({
      threadId, orderId, kind: "order", from: { id: `cli:${threadId}`, address: `cli@${host}`, host }, origin: "human",
      targets: [], status: "done", summary: threadId, summaryTurn: 1, createdAt, closedAt: createdAt + 500,
      file: store.threadFile(threadId, createdAt), turns: 1, replies: [], declines: [],
    });
    const child = (threadId: string, parentThreadId: string, parentOrderId: string, createdAt: number, closedAt: number): ThreadMeta => ({
      threadId, orderId: `order-${threadId}`, kind: "order", parentThreadId, parentOrderId,
      from: { id: "agent:dev", address: `dev@${host}`, host }, origin: "agent", targets: [], status: "done",
      summary: threadId, summaryTurn: 1, createdAt, closedAt, file: store.threadFile(threadId, createdAt),
      turns: 1, replies: [], declines: [],
    });
    const addTerminal = (meta: ThreadMeta, finalAt?: number) => {
      const order: Order = {
        orderId: meta.orderId, threadId: meta.threadId, kind: "order", channel: "default", from: meta.from,
        origin: meta.origin, body: meta.summary, chain: [], depth: 0, createdAt: meta.createdAt, turn: 1, history: [],
      };
      store.putThread(meta);
      store.appendEvent(meta.file, { eventId: `${meta.orderId}-created`, threadId: meta.threadId, orderId: meta.orderId, host, at: meta.createdAt, event: { type: "order.created", order } });
      if (finalAt !== undefined) store.appendEvent(meta.file, { eventId: `${meta.orderId}-reply`, threadId: meta.threadId, orderId: meta.orderId, host, at: finalAt, event: { type: "order.replied", agentId: "agent:lead", text: `answer ${meta.threadId}`, final: true } });
      store.appendEvent(meta.file, { eventId: `${meta.orderId}-closed`, threadId: meta.threadId, orderId: meta.orderId, host, at: meta.closedAt!, event: { type: "order.closed", status: "done" } });
    };

    const after = parent("after", "order-after", 100);
    const before = parent("before", "order-before", 1000);
    const none = parent("none", "order-none", 2000);
    addTerminal(after, 400);
    addTerminal(before, 1150);
    addTerminal(none);
    const broken = parent("broken", "order-broken", 50);
    // An inaccessible historical journal must not prevent later rows from being repaired.
    mkdirSync(broken.file);
    store.putThread(broken);
    store.putThread(child("child-after", after.threadId, after.orderId, 250, 300));
    store.putThread(child("child-before", before.threadId, before.orderId, 1250, 1300));
    const eventCounts = new Map([after, before, none].map((meta) => [meta.threadId, store.readOrderEvents(meta.file, meta.orderId).length]));
    store.close();
    // These rows predate the field: the home is one from before the schema-4 step that repairs them.
    const db = new DatabaseSync(join(home, "cafe.db"));
    db.exec("PRAGMA user_version = 3");
    db.close();

    const root = await restartableRoot({ host, home });
    cleanup.push(root.close);
    const first = root.current();
    const firstHealth = await fetch(`http://${first.addr}/api/health`).then((response) => response.json()) as { finalReplyAtBackfilled?: number };
    expect(firstHealth.finalReplyAtBackfilled).toBe(2);
    expect(first.daemon.store.threads.get(after.threadId)?.finalReplyAt).toBe(400);
    expect(first.daemon.store.threads.get(before.threadId)?.finalReplyAt).toBe(1150);
    expect(first.daemon.store.threads.get(none.threadId)?.finalReplyAt).toBeUndefined();
    expect((await first.daemon.projectTaskMeta(first.daemon.store.threads.get(after.threadId)!)).taskStatus).toBe("done");
    expect((await first.daemon.projectTaskMeta(first.daemon.store.threads.get(before.threadId)!)).taskStatus).toBe("awaiting_report");
    for (const meta of [after, before, none]) {
      expect(first.daemon.store.readOrderEvents(meta.file, meta.orderId)).toHaveLength(eventCounts.get(meta.threadId)!);
    }

    const repaired = first.daemon.store.threads.get(after.threadId)!;
    first.daemon.store.putThread({ ...repaired, finalReplyAt: undefined });
    await expect(first.daemon.orderResult(after.threadId, after.orderId)).resolves.toMatchObject({
      taskStatus: "done", finalReplyAt: 400, replies: [{ text: "answer after", final: true }],
    });
    first.daemon.store.putThread(repaired);

    await root.restart();
    const second = root.current();
    const secondHealth = await fetch(`http://${second.addr}/api/health`).then((response) => response.json()) as { finalReplyAtBackfilled?: number };
    expect(secondHealth.finalReplyAtBackfilled).toBe(0);
  }, 20_000);
});
