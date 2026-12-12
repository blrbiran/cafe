import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { TeamSpec } from "@cafe/protocol";
import { CafeClient } from "@cafe/protocol/client";
import { teamResumeStore } from "../packages/pi-extension/src/cafe.ts";
import { customer, identity, startDaemon, untilClosed, waitFor, useCleanup } from "./helpers.ts";

const cleanup = useCleanup();

// #348: `cafe_reply({ finalResult: true })` on a person's Order is followed by the extension's
// report of the same text. The daemon kept a third copy because the duplicate check only looked at
// `order.reported` rows. A report that repeats the accepted final answer is already in the journal.
describe("a result report that repeats the accepted final answer (#348)", () => {
  it("stores no second copy, while a genuinely new late result still lands", async () => {
    const cafeHome = mkdtempSync(join(tmpdir(), "cafe-r348-"));
    const saved = process.env.CAFE_HOME;
    process.env.CAFE_HOME = cafeHome;
    cleanup.push(() => { process.env.CAFE_HOME = saved; rmSync(cafeHome, { recursive: true, force: true }); });
    const d = await startDaemon("r348", { mode: "root" });
    cleanup.push(d.stop);
    d.daemon.publishRoster(d.home, TeamSpec.parse({ name: "lab", channel: "lab", members: [{ name: "dev", duty: "orchestrator", channels: ["lab"] }] }));
    const me = identity("dev", { team: "lab", teamChannel: "lab", member: "dev", duty: "orchestrator", channels: ["lab"], mode: "headless" });
    const dev = new CafeClient({ daemon: d.addr, resumeStore: teamResumeStore(me) });
    cleanup.push(() => dev.close());
    dev.onOrder((h) => void h.ack().then(() => { h.markDispatched?.(); return h.reply("r96 shipped on main", true); }).catch(() => {}));
    await dev.connect(me);
    const c = await customer(d.addr);
    cleanup.push(() => c.close());
    const order = await c.ask({ body: "did r96 ship?", channel: "lab" });
    await untilClosed(c, order.threadId, order.orderId);

    // The extension's follow-up report carries the very text that just became the final answer.
    await dev.report({ threadId: order.threadId, orderId: order.orderId, text: "r96 shipped on main" });
    const file = d.daemon.thread(order.threadId)!.meta.file;
    const types = d.daemon.store.readOrderEvents(file, order.orderId).map((e) => e.event.type);
    expect(types.filter((t) => t === "order.reported")).toEqual([]);
    expect(types.filter((t) => t === "order.replied")).toHaveLength(1);

    // A later, different result is not a duplicate of the answer and must still be recorded.
    await dev.report({ threadId: order.threadId, orderId: order.orderId, text: "LONG-DONE" });
    await waitFor(() => d.daemon.thread(order.threadId)?.meta.finalReport?.text === "LONG-DONE", 5000);
    const after = d.daemon.store.readOrderEvents(file, order.orderId).map((e) => e.event.type);
    expect(after.filter((t) => t === "order.reported")).toHaveLength(1);
  });
});
