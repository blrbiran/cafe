import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { TeamSpec } from "@cafe/protocol";
import { CafeClient } from "@cafe/protocol/client";
import { teamResumeStore } from "../packages/pi-extension/src/index.ts";
import { customer, identity, startDaemon, untilClosed, waitFor } from "./helpers.ts";

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });

// #208: a member that restarts must keep the right to report on the Order it answered before the
// restart. End to end through the store the pi/omp extension uses for a team member
// (`teamResumeStore`): same agentId after the restart, and `order/report` is accepted.
// (A bare CafeClient without a resume store is a new identity by design and is refused.)
describe("report after a member restart (#208)", () => {
  it("re-registers with the same identity and can still report", async () => {
    const cafeHome = mkdtempSync(join(tmpdir(), "cafe-208-"));
    const saved = process.env.CAFE_HOME;
    process.env.CAFE_HOME = cafeHome;
    cleanup.push(() => { process.env.CAFE_HOME = saved; rmSync(cafeHome, { recursive: true, force: true }); });
    const d = await startDaemon("r208", { mode: "root" });
    cleanup.push(d.stop);
    d.daemon.publishRoster(d.home, TeamSpec.parse({ name: "lab", channel: "lab", members: [{ name: "orch", duty: "orchestrator", channels: ["lab"] }] }));
    const me = identity("orch", { team: "lab", teamChannel: "lab", member: "orch", duty: "orchestrator", channels: ["lab"], mode: "headless" });

    const first = new CafeClient({ daemon: d.addr, resumeStore: teamResumeStore(me) });
    cleanup.push(() => first.close());
    first.onOrder((h) => void h.ack().then(() => { h.markDispatched?.(); return h.reply("on it; will report", true); }).catch(() => {}));
    const before = await first.connect(me);
    const c = await customer(d.addr);
    cleanup.push(() => c.close());
    const order = await c.ask({ body: "ship the release", channel: "lab" });
    await untilClosed(c, order.threadId, order.orderId);
    first.close();
    await waitFor(() => (d.daemon.registry.get(before!.agentId)?.status ?? "offline") === "offline", 5000);

    const again = new CafeClient({ daemon: d.addr, resumeStore: teamResumeStore(me) });
    cleanup.push(() => again.close());
    again.onOrder(() => {});
    const after = await again.connect(me);
    expect(after?.agentId).toBe(before?.agentId);
    await again.report({ threadId: order.threadId, orderId: order.orderId, text: "released 1.2.3" });
    await waitFor(() => d.daemon.thread(order.threadId)?.events.some((e) => e.event.type === "order.reported") ?? false, 5000);
  });
});
