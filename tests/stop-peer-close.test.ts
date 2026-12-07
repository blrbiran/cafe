import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { barista, customer, identity, startDaemon, waitFor } from "./helpers.ts";

// #265 run2: a socket's "close" event arrives after Daemon.stop() closed the store. Failing the
// disconnected Agent's in-flight Order from there threw "database is not open" as an uncaught
// exception — and a shutdown must not fail Orders anyway: they are recovered on the next start.
describe("daemon stop and late socket close", () => {
  it("does not touch the closed store when an Agent's socket closes after stop", async () => {
    const home = mkdtempSync(join(tmpdir(), "cafe-stop-close-"));
    const d = await startDaemon("stop-close", { mode: "root", home });
    const uncaught: unknown[] = [];
    const onError = (err: unknown) => uncaught.push(err);
    process.on("uncaughtException", onError);
    try {
      const b = await barista(d.addr, identity("busy"), async (h) => { await h.ack(); });
      const c = await customer(d.addr);
      const order = await c.ask({ body: "hold this", to: "busy" });
      await waitFor(() => d.daemon.thread(order.threadId)?.meta.status === "working");
      const tracking = (d.daemon as unknown as { tracking: Map<string, { state: { targets: Map<string, string> } }> }).tracking;
      const targets = [...tracking.values()].find((t) => t.state.targets.has(b.rec!.agentId))!.state.targets;
      await d.stop();
      await new Promise((r) => setTimeout(r, 300));
      b.client.close();
      c.close?.();
      await new Promise((r) => setTimeout(r, 300));
      expect(uncaught.map(String)).toEqual([]);
      // A shutdown is not a disconnect verdict: the target is untouched (a stopped daemon's later
      // close path used to fail it and walk into the closed store, e.g. via noteChildClosed).
      expect(targets.get(b.rec!.agentId)).toBe("acked");
      // Nothing was written after stop: the Order is still open on disk, for recovery to resume.
      const journal = readdirSync(join(home, "sessions"), { recursive: true }).map(String).filter((f) => f.endsWith(".jsonl"))
        .map((f) => readFileSync(join(home, "sessions", f), "utf8")).join("\n");
      expect(journal).not.toContain("agent disconnected");
    } finally {
      process.off("uncaughtException", onError);
      rmSync(home, { recursive: true, force: true });
    }
  });
});
