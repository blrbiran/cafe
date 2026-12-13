import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { TeamSpec } from "@cafe/protocol";
import { CafeClient } from "@cafe/protocol/client";
import { teamResumeStore } from "../packages/pi-extension/src/cafe.ts";
import { customer, identity, startDaemon, untilClosed, useCleanup } from "./helpers.ts";

const cleanup = useCleanup();

/** E1 (#393): a wrong Order ID in a readable Thread must be corrected, not hidden as "no permission". */
it("tells an authorized observer which Order ID to use instead of hiding the Thread", async () => {
  const cafeHome = mkdtempSync(join(tmpdir(), "cafe-obsread-id-"));
  const saved = process.env.CAFE_HOME;
  process.env.CAFE_HOME = cafeHome;
  cleanup.push(() => { process.env.CAFE_HOME = saved; rmSync(cafeHome, { recursive: true, force: true }); });
  const d = await startDaemon("obs-id", { mode: "root" });
  cleanup.push(d.stop);
  d.daemon.publishRoster(d.home, TeamSpec.parse({ name: "lab", channel: "lab", members: [
    { name: "orch", duty: "orchestrator" }, { name: "mon", duty: "monitor", observer: true },
  ] }));
  const member = async (name: string, extra: Record<string, unknown>) => {
    const me = identity(name, { team: "lab", teamChannel: "lab", member: name, channels: ["lab"], ...extra });
    const c = new CafeClient({ daemon: d.addr, resumeStore: teamResumeStore(me) });
    cleanup.push(() => c.close());
    await c.connect(me);
    return c;
  };
  const orch = await member("orch", { duty: "orchestrator" });
  orch.onOrder((h) => void h.ack().then(() => h.reply("first answer", true)).catch(() => {}));
  const c = await customer(d.addr);
  cleanup.push(() => c.close());
  const first = await c.ask({ body: "first", channel: "lab", to: "orch" });
  await untilClosed(c, first.threadId, first.orderId);
  const second = await c.ask({ threadId: first.threadId, body: "second" });
  await untilClosed(c, second.threadId, second.orderId);
  const mon = await member("mon", { duty: "monitor", observer: true });

  // The thread ID used as an order ID: the readable Thread exists, so correct the ID.
  const wrong = await mon.observerRead(first.threadId, first.threadId).then(() => undefined, (e: Error) => e);
  expect(wrong?.message ?? "").toContain("order_not_in_thread");
  expect(wrong?.message ?? "").toContain(second.orderId);
  expect(wrong?.message ?? "").toContain("omit orderId");
  expect(wrong?.message ?? "").not.toContain("no Thread you can read here");

  // An omitted orderId reads the current turn.
  const latest = await mon.observerRead(first.threadId);
  expect(latest.orderId).toBe(second.orderId);
  expect(latest.status).toBe("done");

  // An Order ID from another Thread stays hidden: the ID could name a Thread this observer may not read.
  const elsewhere = await c.ask({ body: "elsewhere", to: "orch" }).catch(() => undefined);
  if (elsewhere) {
    await untilClosed(c, elsewhere.threadId, elsewhere.orderId);
    const hidden = await mon.observerRead(first.threadId, elsewhere.orderId).then(() => undefined, (e: Error) => e);
    expect(hidden?.message ?? "").toContain("no Thread you can read here");
  }

  // HTTP names the latest Order for the local caller.
  const http = await fetch(`http://${d.addr}/api/threads/${first.threadId}/result?orderId=${first.threadId}`);
  expect(http.status).toBe(400);
  const body = await http.json() as { error?: string; latestOrderId?: string };
  expect(body.error).toBe("order_not_in_thread");
  expect(body.latestOrderId).toBe(second.orderId);
});
