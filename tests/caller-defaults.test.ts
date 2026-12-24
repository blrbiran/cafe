import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { CafeClient, keepAlive } from "@cafe/protocol/client";
import { AGENT_WAIT_MS, callerDefaults, daemonSpawnEnv } from "../packages/cli/src/caller.ts";
import { FAST, identity, startDaemon, useCleanup } from "./helpers.ts";

const BIN = resolve(import.meta.dirname, "../packages/cli/bin/cafe.js");
const cleanup = useCleanup();

describe("callerDefaults (Round 160, spec one Customer entry §3.2)", () => {
  it("maps an agent host's markers to origin, label and a wait budget", () => {
    expect(callerDefaults({})).toEqual({ origin: "human", as: "cli" });
    expect(callerDefaults({ CODEX_THREAD_ID: "01abc" })).toEqual({ origin: "agent", as: "codex", waitTimeoutMs: AGENT_WAIT_MS, handBackOnQuestion: true });
    expect(callerDefaults({ CLAUDECODE: "1" })).toEqual({ origin: "agent", as: "claude-code", waitTimeoutMs: AGENT_WAIT_MS, handBackOnQuestion: true });
    // omp gives its shell Claude Code's marker too; pi has one of its own.
    expect(callerDefaults({ CLAUDECODE: "1", OMPCODE: "1" }).as).toBe("omp");
    expect(callerDefaults({ PI_CODING_AGENT: "true" })).toMatchObject({ origin: "agent", as: "pi" });
    expect(callerDefaults({ CLAUDECODE: "0" })).toEqual({ origin: "human", as: "cli" });
    expect(AGENT_WAIT_MS).toBeLessThan(120_000); // under Claude Code's default Bash timeout
  });

  it("keeps user configuration but drops the markers from a spawned daemon's environment", () => {
    const env = daemonSpawnEnv({ CLAUDECODE: "1", OMPCODE: "1", PI_CODING_AGENT: "true", CODEX_THREAD_ID: "t", CODEX_HOME: "/h", CLAUDE_CODE_USE_BEDROCK: "1", PATH: "/bin" });
    expect(env).toEqual({ CODEX_HOME: "/h", CLAUDE_CODE_USE_BEDROCK: "1", PATH: "/bin" });
  });
});

function cafe(addr: string, home: string, args: string[], extraEnv: Record<string, string>) {
  return new Promise<{ code: number | null; out: string; ms: number }>((res) => {
    const started = Date.now();
    const p = spawn(process.execPath, [BIN, ...args], { env: { ...process.env, CAFE_HOME: home, CAFE_DAEMON: addr, CAFE_TOKEN: "t0k", ...extraEnv } });
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (out += d));
    const timer = setTimeout(() => p.kill("SIGKILL"), 20_000);
    p.on("close", (code) => { clearTimeout(timer); res({ code, out, ms: Date.now() - started }); });
  });
}

describe("cafe ask inside an agent host", () => {
  it("records the agent, hands back at the wait budget and cancels nothing; explicit flags win", async () => {
    const d = await startDaemon("caller-defaults");
    cleanup.push(() => d.stop());
    const quiet = new CafeClient({ daemon: d.addr });
    quiet.onOrder((h) => { void h.ack(); keepAlive(h, FAST.heartbeatIntervalMs); });
    await quiet.connect(identity("quiet"));
    cleanup.push(() => quiet.close());
    const home = mkdtempSync(join(tmpdir(), "cafe-caller-"));
    writeFileSync(join(home, "config.yml"), `port: ${d.server.port}\nhost: cli\ntoken: t0k\n`);
    cleanup.push(() => rmSync(home, { recursive: true, force: true }));

    const agent = await cafe(d.addr, home, ["ask", "probe from claude", "--to", "quiet"], { CLAUDECODE: "1", CAFE_TEST_AGENT_WAIT_MS: "1500" });
    expect(agent.code, agent.out).toBe(0);
    expect(agent.ms).toBeLessThan(10_000);
    expect(agent.out).toMatch(/cafe wait \S+/);
    // Its own relay claim is not news to the asker (a reader of `cafe wait` still sees it).
    expect(agent.out).not.toContain("claimed relay");
    const threads = () => fetch(`http://${d.addr}/api/threads?limit=10`, { headers: { authorization: "Bearer t0k" } }).then((r) => r.json()) as Promise<Array<{ status: string; summary: string; origin?: string; from: { address: string } }>>;
    const first = (await threads()).find((t) => t.summary.includes("probe from claude"))!;
    expect(first.origin).toBe("agent");
    expect(first.from.address).toMatch(/^claude-code@/);
    expect(first.status).not.toBe("cancelled");

    const human = await cafe(d.addr, home, ["ask", "probe as a person", "--to", "quiet", "--origin", "human", "--as", "me", "--wait-timeout", "1"], { CODEX_THREAD_ID: "01x" });
    expect(human.code, human.out).toBe(0);
    const second = (await threads()).find((t) => t.summary.includes("probe as a person"))!;
    expect(second.origin ?? "human").toBe("human");
    expect(second.from.address).toMatch(/^me@/);
  }, 40_000);
});
