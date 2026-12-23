import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ThreadMeta } from "@cafe/protocol";
import { Store } from "../packages/daemon/src/store.ts";
import { startDaemon } from "./helpers.ts";
import { openStore } from "./harness/store.ts";

// #255: "this agent's conversations" is answered from an index written with the Thread, so it
// covers history past the loaded window and counts a decline-only participant.
const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (await cleanup.pop()) await cleanup!.pop();
});

const seed = (store: InstanceType<typeof Store>, id: string, over: Partial<ThreadMeta> = {}) =>
  store.putThread({
    threadId: id, orderId: `${id}-order`, kind: "order", from: { id: "asker", address: "cli@solo", host: "solo" },
    targets: [], status: "done", summary: id, createdAt: 1000, file: `/s/${id}.jsonl`, turns: 1, replies: [], declines: [], ...over,
  } as unknown as ThreadMeta);

describe("participant index (#255)", () => {
  it("finds a Thread by asker, target, replier and decline-only participant", () => {
    const home = mkdtempSync(join(tmpdir(), "cafe-participant-"));
    try {
      const store = openStore(home);
      seed(store, "asked", { from: { id: "alice", address: "a@solo", host: "solo" } });
      seed(store, "declined", { targets: ["carol"], declines: [{ agentId: "carol", address: "c@solo", reason: "no", at: 2 }] });
      seed(store, "replied", { targets: ["dave"], replies: [{ agentId: "dave", address: "d@solo", text: "ok", at: 2 }] });
      seed(store, "target-only", { targets: ["frank"] });
      expect(store.threads.listByParticipant("alice").map((t) => t.threadId)).toEqual(["asked"]);
      expect(store.threads.listByParticipant("carol").map((t) => t.threadId)).toEqual(["declined"]);
      expect(store.threads.listByParticipant("dave").map((t) => t.threadId)).toEqual(["replied"]);
      // A routed target that never answered did not take part.
      expect(store.threads.listByParticipant("frank")).toHaveLength(0);
      // Re-writing a Thread replaces its participant set rather than accumulating stale ids.
      seed(store, "declined", { declines: [{ agentId: "erin", address: "e@solo", reason: "no", at: 2 }] });
      expect(store.threads.listByParticipant("carol")).toHaveLength(0);
      expect(store.threads.listByParticipant("erin").map((t) => t.threadId)).toEqual(["declined"]);
      store.close();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("serves a participant page over HTTP with a channel filter", async () => {
    const d = await startDaemon("participant-http", { mode: "root" });
    cleanup.push(d.stop);
    seed(d.daemon.store, "lab-1", { channel: "lab", replies: [{ agentId: "dev", address: "dev@solo", text: "ok", at: 2 }] });
    seed(d.daemon.store, "ops-1", { channel: "ops", replies: [{ agentId: "dev", address: "dev@solo", text: "ok", at: 2 }] });
    const all = await (await fetch(`http://${d.addr}/api/threads?agent=dev`)).json() as ThreadMeta[];
    expect(all.map((t) => t.threadId).sort()).toEqual(["lab-1", "ops-1"]);
    const lab = await (await fetch(`http://${d.addr}/api/threads?agent=dev&channel=lab`)).json() as ThreadMeta[];
    expect(lab.map((t) => t.threadId)).toEqual(["lab-1"]);
  });
});

describe("participant backfill (#255)", () => {
  it("finishes past a Thread whose events cannot be read", () => {
    const home = mkdtempSync(join(tmpdir(), "cafe-participant-bad-"));
    const store = openStore(home);
    try {
      seed(store, "broken", { file: "" });
      seed(store, "good", { createdAt: 2000, file: store.threadFile("good", 2000) });
      const read = (f: string) => store.readEvents(f);
      expect(() => read("")).toThrow();
      expect(store.backfillParticipants(read)).toEqual({ completed: true, scanned: 1 });
      expect(store.participantsBackfilled()).toBe(true);
    } finally {
      store.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("re-writes nothing on a second run and indexes only real participants", () => {
    const home = mkdtempSync(join(tmpdir(), "cafe-participant-backfill-"));
    try {
      const store = openStore(home);
      // A journal with two turns: the first was answered by alice, the second only routed to bob.
      const file = store.threadFile("multi", 1000);
      const ev = (event: unknown, orderId = "o1", at = 1) => ({ eventId: `e${Math.random()}`, threadId: "multi", orderId, host: "solo", at, event } as never);
      store.appendEvent(file, ev({ type: "order.created", order: { orderId: "o1", threadId: "multi", kind: "order", from: { id: "asker1", address: "a@solo", host: "solo" }, body: "q1", createdAt: 1, chain: [], depth: 0, history: [], turn: 1 } }));
      store.appendEvent(file, ev({ type: "order.replied", agentId: "alice", text: "a1", at: 2 }, "o1", 2));
      store.appendEvent(file, ev({ type: "order.created", order: { orderId: "o2", threadId: "multi", kind: "order", from: { id: "asker2", address: "b@solo", host: "solo" }, body: "q2", createdAt: 3, chain: [], depth: 0, history: [], turn: 2 } }, "o2", 3));
      seed(store, "multi", { orderId: "o2", file });
      const first = store.backfillParticipants((f) => store.readEvents(f));
      expect(first.completed).toBe(true);
      expect(store.threads.listByParticipant("asker1").map((t) => t.threadId)).toEqual(["multi"]);
      expect(store.threads.listByParticipant("asker2").map((t) => t.threadId)).toEqual(["multi"]);
      expect(store.threads.listByParticipant("alice").map((t) => t.threadId)).toEqual(["multi"]);
      // Running again is a no-op once the marker is set.
      expect(store.backfillParticipants((f) => store.readEvents(f))).toEqual({ completed: true, scanned: 0 });
      store.close();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
