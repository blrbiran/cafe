import { describe, expect, it } from "vitest";
import { startDaemon, tempDir, useCleanup } from "./helpers.ts";

const cleanup = useCleanup();

describe("participants die with their Thread (#319 v13 review #16)", () => {
  it("deletes them with the Thread", async () => {
    const home = tempDir(cleanup, "cafe-participants-");
    const d = await startDaemon("participants", { home });
    cleanup.push(d.stop);
    const rows = () => ((d.daemon.store as unknown as { db: { prepare(sql: string): { all(): unknown[] } } }).db.prepare("SELECT thread_id FROM thread_participants").all() as Array<{ thread_id: string }>).map((r) => r.thread_id);
    const meta = { threadId: "kept", orderId: "o", file: d.daemon.store.threadFile("kept", 1), status: "done", createdAt: 1, from: { address: "cli@x", host: "x" }, targets: ["agent-1"], turns: 1, summary: "s", replies: [{ agentId: "agent-1", address: "dev@x", text: "x", at: 1 }], declines: [] } as unknown as import("@cafe/protocol").ThreadMeta;
    d.daemon.store.putThread(meta);
    expect(rows()).toContain("kept");
    d.daemon.store.deleteThreads([meta]);
    expect(rows()).toEqual([]);
  });
});
