import { afterEach, describe, expect, it } from "vitest";
import { TeamSpec } from "@cafe/protocol";
import { customer, startDaemon } from "./helpers.ts";

// #205/#192 residue: an observer that is listed in the roster but offline was reported as
// `unknown_team` when addressed by name outside its channel. Explicit addressing already reaches an
// online observer, so an offline one is "offline", not "unknown".
const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

describe("offline roster member outside its channel (#205)", () => {
  it("says no_online_barista for an offline observer named explicitly", async () => {
    const d = await startDaemon("offline-observer", { mode: "root" });
    cleanup.push(d.stop);
    d.daemon.publishRoster(d.home, TeamSpec.parse({
      name: "shop", channel: "shop",
      members: [{ name: "orch", duty: "orchestrator", dir: "." }, { name: "mon", duty: "monitor", observer: true, dir: "." }],
    }));
    const c = await customer(d.addr);
    cleanup.push(() => c.close());
    // No --channel: the default channel has no team scope, so this goes through the roster fallback.
    const res = await c.ask({ body: "ping mon", to: "mon" });
    expect(res.decision.failure).toBe("no_online_barista");
  });
});