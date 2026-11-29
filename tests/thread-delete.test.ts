import { describe, expect, it } from "vitest";
import { barista, customer, identity, startDaemon, untilClosed } from "./helpers.js";

// #166: there was no way to delete one Thread by id, and a hand-edited DB left ghost search rows.
describe("delete a finished Thread by id (#166)", () => {
  it("deletes a finished Thread and refuses an open one", async () => {
    const d = await startDaemon("thread-del", { mode: "root" });
    try {
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      const slow = await barista(d.addr, identity("slow", { name: "slow" }), async (h) => { await h.ack(); await gate; await h.reply("done"); });
      const c = await customer(d.addr);
      const open = await c.ask({ body: "work", to: "slow#1@thread-del" });
      // An open Order cannot be deleted.
      expect(() => d.daemon.deleteThread(open.threadId)).toThrow(/open Order/i);
      release();
      await untilClosed(c, open.threadId, open.orderId);
      const res = d.daemon.deleteThread(open.threadId);
      expect(res.threadId).toBe(open.threadId);
      expect(d.daemon.thread(open.threadId)).toBeFalsy();
      c.close();
      slow.client.close();
    } finally {
      await d.stop();
    }
  });
});