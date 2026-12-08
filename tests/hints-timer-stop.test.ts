import { describe, expect, it } from "vitest";
import { startDaemon } from "./helpers.js";

// #227: the hints timer was the only periodic task without a try/catch. A tick that
// raced `stop()` (which closes the SQLite store) threw `database is not open` from
// `outcomeSummary()` and escaped as a process-level uncaught error. A push or a
// relayed publish must be a no-op once the Daemon has stopped.
describe("hints timer after stop (#227)", () => {
  it("a hints push after stop() is a no-op instead of a closed-store throw", async () => {
    const d = await startDaemon("hints-stop", { mode: "root" });
    const s = d.daemon as unknown as { hintsDirty: boolean; localHintsAt: number };
    s.hintsDirty = true; // force a recompute instead of returning the cached hints
    s.localHintsAt = 0;
    await d.stop();
    const push = (d.daemon as unknown as { pushHints: () => void }).pushHints.bind(d.daemon);
    // Before the fix this reached Store.agents.outcomeSummary() on a closed DB and threw
    // "database is not open". A stopped Daemon has nothing to publish.
    expect(() => push()).not.toThrow();
  });
});