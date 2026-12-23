import { describe, expect, it } from "vitest";
import { barista, identity, startDaemon, useCleanup, waitFor } from "./helpers.ts";

const cleanup = useCleanup();

// #149/#514: `as` names a caller that is not an Agent. It becomes the first part of `from.address`, so it
// must never look like an Agent address, and `cafe inbox --as` must find every name an ask accepted.
describe("order `as` label (#149, #514)", () => {
  it("accepts exactly the names the inbox can filter by, and creates nothing otherwise", async () => {
    const d = await startDaemon("as-label", { mode: "root" });
    cleanup.push(d.stop);
    const w = await barista(d.addr, identity("worker"), async (h) => { await h.ack(); await h.reply("ok"); });
    cleanup.push(() => w.client.close());
    const headers = { "x-cafe-order-owner": "b".repeat(64) };
    const post = async (as: string) => {
      const r = await fetch(`http://${d.addr}/api/orders`, { method: "POST", headers, body: JSON.stringify({ body: "hi", to: "worker", as }) });
      return { status: r.status, body: await r.json() as { threadId: string; error?: string; message?: string } };
    };
    for (const as of ["orch#1", "orch#1@other-host", "a b", "", "x".repeat(65)]) {
      expect(await post(as)).toMatchObject({ status: 400, body: { error: "bad_request", message: expect.stringContaining("customer name") } });
    }
    expect(d.daemon.store.threads.openPage(10)).toEqual([]);
    const ok = await post("orch_1.b-c");
    await waitFor(() => !!d.daemon.thread(ok.body.threadId));
    expect(d.daemon.thread(ok.body.threadId)!.meta.from.address).toBe(`orch_1.b-c@${d.daemon.host}`);
    const inbox = await fetch(`http://${d.addr}/api/inbox?as=orch_1.b-c`, { headers }).then((r) => r.json()) as { threads: Array<{ threadId: string }> };
    expect(inbox.threads.map((t) => t.threadId)).toEqual([ok.body.threadId]);
  });
});
