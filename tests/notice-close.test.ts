import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { barista, identity, startDaemon } from "./helpers.js";

// #159: a notice with a fast answer used to idle until the (long) broadcast deadline.
// Once every target is terminal it should close immediately.
describe("notice closes when its targets finish (#159)", () => {
  it("does not wait for the broadcast deadline after a reply", async () => {
    const d = await startDaemon("notice-close", { mode: "root", timing: { ackTimeoutMs: 300, heartbeatIntervalMs: 200, broadcastDeadlineMs: 5000, reconnectMinMs: 50, reconnectMaxMs: 200 } });
    try {
      await barista(d.addr, identity("n", { name: "n" }));
      const owner = randomBytes(32).toString("hex");
      const post = (path: string, body: unknown) =>
        fetch(`http://${d.addr}${path}`, { method: "POST", headers: { "content-type": "application/json", "x-cafe-order-owner": owner }, body: JSON.stringify(body) }).then((r) => r.json());
      const created = await post("/api/orders", { body: "heads up", kind: "notice", to: "n#1@notice-close", as: "cli@notice-close" }) as { threadId: string; orderId: string };
      const started = Date.now();
      let status = "working";
      while (Date.now() - started < 3000) {
        const meta = await fetch(`http://${d.addr}/api/threads/${created.threadId}`).then((r) => r.json()) as { meta: { status: string } };
        status = meta.meta.status;
        if (status === "done" || status === "failed" || status === "cancelled") break;
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(status).toBe("done");
      // Closed by the reply, not by the 5 s deadline.
      expect(Date.now() - started).toBeLessThan(3000);
    } finally {
      await d.stop();
    }
  });
});