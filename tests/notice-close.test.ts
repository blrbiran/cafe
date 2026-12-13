import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { barista, customer, identity, startDaemon, waitFor } from "./helpers.js";

it("points busy Notice senders to the exact running Order without replacing it (#392)", async () => {
  const d = await startDaemon("notice-busy", { mode: "root" });
  try {
    const worker = await barista(d.addr, identity("worker"), (handle) => handle.ack());
    const asker = await customer(d.addr);
    try {
      const first = await asker.ask({ body: "keep working", to: "worker" });
      const followUp = { body: "heads up", threadId: first.threadId };
      await expect(asker.ask({ ...followUp, kind: "notice" })).rejects.toMatchObject({
        code: "thread_busy",
        message: expect.stringContaining(`cafe thread ${first.threadId} --order ${first.orderId}`),
      });
      await expect(asker.ask(followUp)).rejects.toMatchObject({ code: "thread_busy", message: expect.stringContaining("cafe cancel") });
      expect(d.daemon.thread(first.threadId)?.meta.orderId).toBe(first.orderId);
      expect(d.daemon.closingEvent(first.threadId, first.orderId)).toBeUndefined();
    } finally {
      asker.close();
      worker.client.close();
    }
  } finally {
    await d.stop();
  }
});

// #159: a notice with a fast answer used to idle until the (long) broadcast deadline.
// Once every target is terminal it should close immediately.
describe("notice closes when its targets finish (#159)", () => {
  it("does not wait for the broadcast deadline after a reply", async () => {
    const d = await startDaemon("notice-close", { mode: "root", timing: { ackTimeoutMs: 300, heartbeatIntervalMs: 200, broadcastDeadlineMs: 60_000, reconnectMinMs: 50, reconnectMaxMs: 200 } });
    try {
      await barista(d.addr, identity("n", { name: "n" }));
      const owner = randomBytes(32).toString("hex");
      const post = (path: string, body: unknown) =>
        fetch(`http://${d.addr}${path}`, { method: "POST", headers: { "content-type": "application/json", "x-cafe-order-owner": owner }, body: JSON.stringify(body) }).then((r) => r.json());
      const created = await post("/api/orders", { body: "heads up", kind: "notice", to: "n#1@notice-close", as: "cli@notice-close" }) as { threadId: string; orderId: string };
      let status = "working";
      await waitFor(async () => {
        const meta = await fetch(`http://${d.addr}/api/threads/${created.threadId}`).then((r) => r.json()) as { meta: { status: string } };
        status = meta.meta.status;
        return status === "done" || status === "failed" || status === "cancelled";
      });
      // Closed by the reply: the deadline is 60 s, far beyond the wait, so only the reply can close it
      // (a notice's deadline also closes "done", so status alone would not prove it; #265 review).
      expect(status).toBe("done");
    } finally {
      await d.stop();
    }
  });
});