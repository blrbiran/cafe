import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PROTOCOL_VERSION } from "../packages/protocol/src/version.ts";

// Round 171 (walkthrough P2-1): a health read in the same process as a protocol check waits for the
// check, which may restart this machine's daemon. Before, `/api/health` skipped the gate, so a command
// that read it in parallel (cafe agents) showed the daemon it had just replaced.
describe("health reads wait for the protocol check", () => {
  let server: Server | undefined;
  let home: string | undefined;
  afterEach(async () => {
    await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
    if (home) rmSync(home, { recursive: true, force: true });
  });

  it("sends a data read of /api/health only after the probe has answered", async () => {
    const arrivals: Array<{ path: string; at: number }> = [];
    let probeAnsweredAt = 0;
    let healthCalls = 0;
    server = createServer((req, res) => {
      arrivals.push({ path: req.url ?? "", at: Date.now() });
      res.setHeader("content-type", "application/json");
      if (req.url === "/api/health") {
        healthCalls++;
        const body = JSON.stringify({ host: "stub", version: "0.2.0", protocolVersion: PROTOCOL_VERSION });
        if (healthCalls === 1) {
          setTimeout(() => { probeAnsweredAt = Date.now(); res.end(body); }, 200);
          return;
        }
        return res.end(body);
      }
      res.end("[]");
    });
    await new Promise<void>((r) => server!.listen(0, "127.0.0.1", () => r()));
    home = mkdtempSync(join(tmpdir(), "cafe-health-gate-"));
    process.env.CAFE_HOME = home;
    process.env.CAFE_DAEMON = `127.0.0.1:${(server.address() as { port: number }).port}`;
    const { api } = await import("../packages/cli/src/context.ts");
    const [agents, health] = await Promise.all([api<unknown[]>("/api/agents"), api<{ host: string }>("/api/health")]);
    expect(agents).toEqual([]);
    expect(health.host).toBe("stub");
    const reads = arrivals.filter((a) => a.path === "/api/health");
    expect(reads).toHaveLength(2);
    expect(reads[1]!.at).toBeGreaterThanOrEqual(probeAnsweredAt);
  });
});
