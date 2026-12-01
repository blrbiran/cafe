import { afterEach, describe, expect, it } from "vitest";
import { CafeClient } from "@cafe/protocol/client";
import { identity, startDaemon, waitFor } from "./helpers.ts";

// #222: `/api/agents` had no "when did this process start" field, so `cafe doctor`,
// `cafe extension status` and `cafe team status` all used `registeredAt`. A reconnect moves that
// forward, which made a member that had been running for hours look newer than the extension file —
// the false green that hid "your TUI still runs the old build".
const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

describe("agent process start (#222)", () => {
  it("reports processStartedAt at registration and keeps it across a reconnect", async () => {
    const d = await startDaemon("ps1", { mode: "root" });
    cleanup.push(d.stop);
    const c = new CafeClient({ daemon: d.addr, reconnect: true });
    const before = Date.now() - 60_000;
    const rec = await c.connect(identity("dev", { processStartedAt: before }));
    cleanup.push(() => c.close());
    expect(rec?.processStartedAt).toBe(before);

    const first = await (await fetch(`http://${d.addr}/api/agents`)).json() as Array<{ name: string; processStartedAt?: number; registeredAt: number }>;
    expect(first.find((a) => a.name === "dev")?.processStartedAt).toBe(before);

    // A reconnect (the client socket drops and re-registers) moves registeredAt but not the start.
    (c as unknown as { ws: { close(): void } }).ws.close();
    // A reconnect momentarily empties the local registry (the old record is dropped before the new
    // registration lands), so wait for the agent to come back rather than sampling that window.
    // #265: wait for the NEW registration (a later registeredAt) and assert on that same response;
    // sampling twice could see the old record first and then the empty window in between.
    const firstAt = first.find((a) => a.name === "dev")!.registeredAt;
    let again: { processStartedAt?: number; registeredAt: number } | undefined;
    await waitFor(async () => {
      const rows = await (await fetch(`http://${d.addr}/api/agents`)).json() as Array<{ name: string; processStartedAt?: number; registeredAt: number }>;
      again = rows.find((a) => a.name === "dev" && a.registeredAt > firstAt);
      return !!again;
    }, 5000);
    expect(again!.processStartedAt).toBe(before);
  }, 20_000);

  // The client fills the start time itself, so every client (pi, omp, serve, the bridges, MCP) is
  // covered without touching each call site.
  it("fills processStartedAt from the client process when the caller does not supply one", async () => {
    const d = await startDaemon("ps2", { mode: "root" });
    cleanup.push(d.stop);
    const c = new CafeClient({ daemon: d.addr });
    const rec = await c.connect(identity("implicit"));
    cleanup.push(() => c.close());
    expect(rec?.processStartedAt).toBeGreaterThan(0);
    expect(rec!.processStartedAt!).toBeLessThanOrEqual(Date.now());
    expect(rec!.processStartedAt!).toBeGreaterThanOrEqual(Math.round(Date.now() - process.uptime() * 1000) - 1000);
  }, 20_000);
});
