import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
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

it("offers a separate linked Notice only for an owned busy Order with an available exact target", async () => {
  const d = await startDaemon("notice-hint", { mode: "root" });
  const owner = randomBytes(32).toString("hex");
  const post = (body: object, key = owner) => fetch(`http://${d.addr}/api/orders`, {
    method: "POST", headers: { "content-type": "application/json", "x-cafe-order-owner": key }, body: JSON.stringify(body),
  }).then((r) => r.json());
  const received: string[] = [];
  const worker = await barista(d.addr, identity("worker"), async (handle) => {
    await handle.ack();
    received.push(handle.order.orderId);
  });
  try {
    const first = await post({ body: "keep working", to: worker.rec.address, channel: "--ops" });
    await waitFor(() => d.daemon.thread(first.threadId)?.meta.status === "working");
    const attempt = { body: "do-not-echo $(anything)", kind: "notice", threadId: first.threadId };
    const denied = await post(attempt);
    expect(denied).toMatchObject({ error: "thread_busy", message: expect.stringContaining(
      `cafe ask --notice --parent='${first.orderId}' --parent-thread='${first.threadId}' --channel='--ops' --to='${worker.rec.address}' -- '<notice text>'`,
    ) });
    expect(denied.message).toContain("original requester credential");
    expect(denied.message).toContain("original one");
    expect(denied.message).toContain("cafe web");
    expect(denied.message).not.toContain(attempt.body);
    for (const response of [await post(attempt, randomBytes(32).toString("hex")), await post({ ...attempt, to: "other" }),
      await post({ ...attempt, broadcast: true }), await post({ ...attempt, attachments: [{ id: "fixture-upload", name: "note.txt", size: 0, sha256: "0".repeat(64) }] })]) {
      expect(response).toMatchObject({ error: "thread_busy" });
      expect(response.message).not.toContain("cafe ask --notice");
    }
    writeFileSync(join(d.home, "order-owner.key"), owner, { mode: 0o600, flag: "wx" });
    const cli = resolve(import.meta.dirname, "../packages/cli/bin/cafe.js");
    const { stdout } = await promisify(execFile)(process.execPath, [cli, "--json", "ask", "--notice",
      `--parent=${first.orderId}`, `--parent-thread=${first.threadId}`, "--channel=--ops", `--to=${worker.rec.address}`, "--", "a separate notice"], {
      env: { ...process.env, CAFE_HOME: d.home, CAFE_DAEMON: d.addr, CAFE_TOKEN: "t0k" }, timeout: 5_000,
    });
    const linked = JSON.parse(stdout) as { threadId: string; orderId: string };
    expect(linked.threadId).not.toBe(first.threadId);
    expect(d.daemon.thread(linked.threadId)?.meta).toMatchObject({ parentThreadId: first.threadId, parentOrderId: first.orderId, kind: "notice", channel: "--ops" });
    await waitFor(() => received.includes(linked.orderId));
    expect(d.daemon.closingEvent(first.threadId, first.orderId)).toBeUndefined();
    // A stale active Order must not supply a target absent from the live Registry.
    d.daemon.registry.remove([worker.rec.agentId]);
    const unavailable = await post(attempt);
    expect(unavailable).toMatchObject({ error: "thread_busy" });
    expect(unavailable.message).not.toContain("cafe ask --notice");
  } finally {
    worker.client.close();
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