import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CafeClient, keepAlive } from "@cafe/protocol/client";
import { barista, FAST, identity, startDaemon } from "./helpers.ts";

const BIN = resolve(import.meta.dirname, "../packages/cli/bin/cafe.js");
const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

/** Run the real `cafe` binary against a scratch daemon, capturing output and timing. */
function cafeAsync(addr: string, home: string, args: string[], killAfterMs: number) {
  return new Promise<{ code: number | null; stdout: string; stderr: string; ms: number }>((res) => {
    const started = Date.now();
    const p = spawn(process.execPath, [BIN, ...args], {
      env: { ...process.env, CAFE_HOME: home, CAFE_DAEMON: addr, CAFE_TOKEN: "t0k" },
    });
    let stdout = "";
    let stderr = "";
    p.stdout.on("data", (d) => (stdout += d));
    p.stderr.on("data", (d) => (stderr += d));
    const timer = setTimeout(() => p.kill("SIGKILL"), killAfterMs);
    p.on("close", (code) => {
      clearTimeout(timer);
      res({ code, stdout, stderr, ms: Date.now() - started });
    });
  });
}

describe("cafe ask --timeout cancels and exits (#258)", () => {
  it("gives up and cancels when a target acks but never replies", async () => {
    const d = await startDaemon("followto");
    cleanup.push(() => d.stop());
    // A target that acknowledges and keeps the lease alive, but never answers: the only exit is
    // the CLI's own timeout. Before #258 the SSE reader never observed the abort, so `cafe ask`
    // hung forever and the Order stayed `working`.
    const quiet = new CafeClient({ daemon: d.addr });
    quiet.onOrder((h) => {
      void h.ack();
      keepAlive(h, FAST.heartbeatIntervalMs);
    });
    await quiet.connect(identity("quiet"));
    cleanup.push(() => quiet.close());

    const home = mkdtempSync(join(tmpdir(), "cafe-cli-followto-"));
    writeFileSync(join(home, "config.yml"), `port: ${d.server.port}\nhost: cli\ntoken: t0k\n`);
    cleanup.push(() => rmSync(home, { recursive: true, force: true }));

    const r = await cafeAsync(d.addr, home, ["ask", "probe", "--to", "quiet", "--timeout", "2"], 15_000);
    // 2 s timeout must be honoured with a margin; 15 s would mean the old hang.
    expect(r.ms).toBeLessThan(8_000);
    expect(r.code).not.toBeNull();
    expect(r.code).not.toBe(0);
    expect(`${r.stdout}${r.stderr}`).toMatch(/gave up waiting on thread .+ after 2s/);

    // The Order must have been cancelled, not left `working`.
    const threads = await (await fetch(`http://${d.addr}/api/threads?limit=10`, { headers: { authorization: "Bearer t0k" } })).json() as Array<{ status: string }>;
    expect(threads.map((t) => t.status)).not.toContain("working");
  }, 30_000);
});