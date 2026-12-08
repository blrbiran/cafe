import { describe, expect, it } from "vitest";
import { startDaemon } from "./helpers.js";

// #227: the hints timer was the only periodic task without a try/catch. A tick that
// raced `stop()` (which closes the SQLite store) threw `database is not open` from
// `outcomeSummary()` and escaped as a process-level uncaught error. A push or a
// relayed publish must be a no-op once the Daemon has stopped.
describe("hints timer after stop (#227)", () => {
  it("a hints push after stop() is a no-op instead of a closed-store throw", async () => {
    const d = await startDaemon("hints-stop", { mode: "root" });
    d.daemon.hints.invalidate(); // force a recompute instead of returning the cached hints
    await d.stop();
    const push = () => d.daemon.hints.push();
    // Before the fix this reached Store.agents.outcomeSummary() on a closed DB and threw
    // "database is not open". A stopped Daemon has nothing to publish.
    expect(() => push()).not.toThrow();
  });
});