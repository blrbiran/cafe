import { PROTOCOL_VERSION } from "@cafe/protocol";
// #88: `cafe daemon stop|restart` must only stop the daemon that belongs to this CAFE_HOME.
// A decoy HTTP server stands in for "some other daemon on the port"; no real daemon is
// started here, because /api/shutdown on an in-process daemon would SIGTERM the test worker.
import { spawn } from "node:child_process";
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { stringify } from "yaml";
import { homeId } from "../packages/daemon/src/config.ts";
import { useCleanup, tempDir } from "./helpers.ts";

const BIN = resolve(import.meta.dirname, "../packages/cli/bin/cafe.js");
const cleanup = useCleanup();

function scratch(): string {
  const d = tempDir(cleanup, "cafe-own-");
  return d;
}

type Decoy = { port: number; hits: string[]; authHeaders: Array<string | undefined> };
async function decoy(health: Record<string, unknown>, shutdown?: (headers: Record<string, unknown>) => object, stillListening = () => true): Promise<Decoy> {
  const hits: string[] = [];
  const authHeaders: Array<string | undefined> = [];
  const server: Server = createServer((req, res) => {
    hits.push(`${req.method} ${req.url}`);
    authHeaders.push(req.headers.authorization);
    const url = req.url ?? "";
    if (url === "/api/health" && !stillListening()) {
      res.end(JSON.stringify({ ok: false }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    const body = url === "/api/health" ? { ok: true, isRoot: true, pid: 4242, version: "0.0.0", protocolVersion: PROTOCOL_VERSION, ...health }
      : url === "/api/snapshot" ? { threads: [], agents: [], daemons: [], webStale: false }
      : url === "/api/config" ? { pending: [] }
      : ["/api/agents", "/api/baristas", "/api/baristas/stopped"].includes(url) ? []
      : url === "/api/shutdown" && shutdown ? shutdown(req.headers)
      : { ok: true };
    res.end(JSON.stringify(body));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  cleanup.push(() => new Promise((r) => server.close(r)));
  return { port: (server.address() as any).port, hits, authHeaders };
}

function cafe(home: string, ...args: string[]): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return runCafe(home, { target: "" }, ...args);
}

function runCafe(home: string, { target, token = "" }: { target: string; token?: string }, ...args: string[]): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((done) => {
    const p = spawn(process.execPath, [BIN, ...args], { env: { ...process.env, CAFE_HOME: home, CAFE_SERVICE_ACCOUNT_HOME: home, CAFE_DAEMON: target, CAFE_TOKEN: token, CAFE_DAEMON_START_WAIT_MS: "1500" } });
    let stdout = "";
    let stderr = "";
    p.stdout.on("data", (d) => (stdout += d));
    p.stderr.on("data", (d) => (stderr += d));
    p.on("close", (status) => done({ status, stdout, stderr }));
  });
}

function initHome(port: number, host = "mine"): string {
  const home = scratch();
  writeFileSync(join(home, "config.yml"), stringify({ host, port, token: "t", security: { mode: "plaintext" } }));
  return home;
}

describe("daemon stop/restart only touch this CAFE_HOME's daemon (#88)", () => {
  it.skipIf(process.platform !== "darwin" && process.platform !== "linux")("does not print an install recipe for a Home whose port belongs to another daemon (#386)", async () => {
    const d = await decoy({ homeId: "0000000000000000" });
    const home = initHome(d.port);
    const before = readFileSync(join(home, "config.yml"));
    const override = await decoy({ homeId: "0000000000000001" });
    const r = await runCafe(home, { target: `127.0.0.1:${override.port}`, token: "not-a-real-test-token" }, "daemon", "install", "--root", "--dry-run");
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/another CAFE_HOME/);
    expect(r.stdout).not.toMatch(/bootstrap|systemctl/);
    expect(d.hits).toEqual(["GET /api/health"]);
    expect(d.authHeaders).toEqual([undefined]);
    expect(override.hits).toEqual([]);
    expect(readFileSync(join(home, "config.yml"))).toEqual(before);
  });

  it("refuses to stop a daemon that reports another CAFE_HOME", async () => {
    const d = await decoy({ host: "mine", homeId: "0000000000000000" });
    const home = initHome(d.port);
    const r = await cafe(home, "daemon", "stop");
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/another CAFE_HOME/);
    expect(d.hits).not.toContain("POST /api/shutdown");
  });

  it("refuses to restart a daemon that reports another CAFE_HOME", async () => {
    const d = await decoy({ host: "mine", homeId: "0000000000000000" });
    const home = initHome(d.port);
    const r = await cafe(home, "daemon", "restart");
    expect(r.status).toBe(1);
    expect(d.hits).not.toContain("POST /api/shutdown");
  });

  it("restart waits for a daemon that is just replacing itself in place, instead of calling it unconfirmed", async () => {
    const home = scratch();
    const health: Record<string, unknown> = { host: "mine", homeId: homeId(home), pid: process.pid, orderRecovery: "recovering" };
    const d = await decoy(health, () => ({}));
    writeFileSync(join(home, "daemon.lock"), String(process.pid));
    writeFileSync(join(home, "config.yml"), stringify({ host: "mine", port: d.port, token: "t", security: { mode: "plaintext" } }));
    const settle = setTimeout(() => { health.orderRecovery = "complete"; }, 1_500);
    cleanup.push(() => clearTimeout(settle));
    await cafe(home, "daemon", "restart");
    expect(d.hits).toContain("POST /api/shutdown");
  });

  it("stops the daemon whose homeId matches this CAFE_HOME", async () => {
    const home = scratch();
    const lock = join(home, "daemon.lock");
    const id = homeId(home);
    let received: Record<string, unknown> | undefined;
    let healthAfterShutdown = 0;
    const d = await decoy({ host: "mine", homeId: id, pid: process.pid }, (headers) => {
      received = headers;
      unlinkSync(lock);
      return { ok: true, pid: process.pid, homeId: id };
    }, () => !received || ++healthAfterShutdown === 1);
    writeFileSync(lock, String(process.pid));
    writeFileSync(join(home, "config.yml"), stringify({ host: "mine", port: d.port, token: "t", security: { mode: "plaintext" } }));
    const ignored = await decoy({ host: "ignored" });
    const r = await runCafe(home, { target: `127.0.0.1:${ignored.port}` }, "daemon", "stop");
    expect(r.status, r.stderr).toBe(0);
    expect(received).toMatchObject({ "x-cafe-expected-home": id, "x-cafe-expected-pid": String(process.pid) });
    expect(healthAfterShutdown).toBe(2);
    expect(ignored.hits).toEqual([]);
  });

  it("accepts the current local listener despite a stale endpoint record", async () => {
    const home = scratch();
    const id = homeId(home);
    const listener = await decoy({ host: "current-home", homeId: id, pid: process.pid, startedAt: 500 });
    writeFileSync(join(home, "config.yml"), stringify({ port: listener.port, security: { mode: "plaintext" } }));
    writeFileSync(join(home, "daemon.lock"), String(process.pid));
    writeFileSync(join(home, "daemon.endpoint.json"), JSON.stringify({ port: listener.port, pid: process.pid, homeId: id, startedAt: 100 }), { mode: 0o600 });
    const r = await cafe(home, "daemon", "start");
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain(`http://127.0.0.1:${listener.port}`);
    const ordinary = await cafe(home, "agents", "--json");
    expect(ordinary.status, ordinary.stderr || ordinary.stdout).toBe(0);
    expect(listener.hits).toContain("GET /api/agents");
  });

  it("refuses an older daemon that cannot report its CAFE_HOME (fail closed, #382)", async () => {
    // A daemon that reports no homeId cannot prove which Home it serves. The host name is not proof:
    // two Homes on one machine share it, so a same-host answer used to be accepted and must not be.
    const other = await decoy({ host: "someone-else" });
    const r1 = await cafe(initHome(other.port), "daemon", "stop");
    expect(r1.status).toBe(1);
    expect(other.hits).not.toContain("POST /api/shutdown");

    const same = await decoy({ host: "mine" });
    const r2 = await cafe(initHome(same.port), "daemon", "stop");
    expect(r2.status).toBe(1);
    expect(r2.stderr).toMatch(/another CAFE_HOME/);
    expect(same.hits).not.toContain("POST /api/shutdown");
  });

  it("refuses on an uninitialized CAFE_HOME without creating config.yml", async () => {
    const home = scratch();
    const r = await cafe(home, "daemon", "stop");
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/not initialized/);
    expect(existsSync(join(home, "config.yml"))).toBe(false);
  });

  it("cannot combine automatic startup with an explicit role change", async () => {
    const server = await decoy({ homeId: "0000000000000000" });
    const home = initHome(server.port);
    const file = join(home, "config.yml");
    const before = readFileSync(file, "utf8");
    const r = await cafe(home, "daemon", "start", "--auto", "--root");
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/--auto.*--root|--root.*--auto/);
    expect(readFileSync(file, "utf8")).toBe(before);
  });

  it("start does not claim another CAFE_HOME's daemon as its own", async () => {
    const d = await decoy({ host: "mine", homeId: "0000000000000000" });
    const home = initHome(d.port);
    const r = await cafe(home, "daemon", "start");
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/another CAFE_HOME/);
  });

  it("a read-only command refuses an uninitialized home without creating config.yml (#390)", async () => {
    const home = scratch();
    const r = await cafe(home, "config", "get", "port");
    // It could answer 0 with in-process defaults, but then a token read here would not be the one
    // the daemon persists; refusing keeps "is this home initialized?" answerable.
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/not initialized/);
    expect(existsSync(join(home, "config.yml"))).toBe(false);
  });
});

// #382/#387: ownership is decided once, at the CLI's request boundary, so every command (including
// the write paths that never called `ensureDaemon()`) inherits it. These cases use a decoy as "some
// other Home's daemon on the port" and assert nothing was sent to it.
describe("every CLI request is gated on ownership (#382/#387)", () => {
  it("status and daemon status refuse an uninitialized home", async () => {
    const home = scratch();
    for (const args of [["status"], ["daemon", "status"]]) {
      const r = await cafe(home, ...args);
      expect(r.status, args.join(" ")).toBe(1);
      expect(r.stderr).toMatch(/not initialized/);
      expect(r.stdout).not.toMatch(/recent thread/);
    }
    expect(existsSync(join(home, "config.yml"))).toBe(false);
  });

  it("status and daemon status do not report a foreign daemon", async () => {
    const d = await decoy({ host: "mine", homeId: "0000000000000000" });
    const home = initHome(d.port);
    for (const args of [["status"], ["daemon", "status"]]) {
      const r = await cafe(home, ...args);
      expect(r.status, args.join(" ")).toBe(1);
      expect(r.stderr).toMatch(/another CAFE_HOME/);
    }
    expect(d.hits).toEqual(["GET /api/health", "GET /api/health"]);
  });

  it("daemon drain does not reach another Home's daemon", async () => {
    const d = await decoy({ host: "mine", homeId: "0000000000000000", draining: false });
    const r = await cafe(initHome(d.port), "daemon", "drain", "--timeout", "0");
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/another CAFE_HOME/);
    expect(d.hits).not.toContain("POST /api/drain");
  });

  it("delete and abandon-copy do not reach another Home's daemon", async () => {
    const d = await decoy({ host: "mine", homeId: "0000000000000000" });
    for (const command of ["delete", "abandon-copy"]) {
      const r = await cafe(initHome(d.port), command, "01ZZZZZZZZZZZZZZZZZZZZZZZZZ");
      expect(r.status, command).toBe(1);
      expect(r.stderr).toMatch(/another CAFE_HOME/);
    }
    expect(d.hits.length).toBeGreaterThan(0);
    expect(d.hits.every((hit) => hit === "GET /api/health")).toBe(true);
  });

  it("thread/threads take no delete or manage flags and reach no daemon when given one (Round 160/161)", async () => {
    // Agent sandboxes allow these commands by prefix (spec 2026-12-19 one Customer entry §3.3): deleting and
    // abandoning copies live on their own commands, and the old flags are unknown options now.
    const d = await decoy({ host: "mine", homeId: "0000000000000000" });
    const home = initHome(d.port);
    for (const args of [
      ["thread", "01ZZZZZZZZZZZZZZZZZZZZZZZZZ", "--rm"],
      ["thread", "01ZZZZZZZZZZZZZZZZZZZZZZZZZ", "--abandon-copy"],
      ["threads", "--owned-by", "pc2", "--abandon-copies", "--yes"],
    ] as const) {
      const r = await cafe(home, ...args);
      expect(r.status, args.join(" ")).toBe(1);
      expect(r.stderr, args.join(" ")).toMatch(/unknown option/);
    }
    expect(d.hits).toEqual([]);
  });

  it("config set does not write or reload a home pointed at another daemon", async () => {
    const d = await decoy({ host: "mine", homeId: "0000000000000000" });
    const home = initHome(d.port);
    const before = readFileSync(join(home, "config.yml"), "utf8");
    const r = await cafe(home, "config", "set", "router.model", "test/example");
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/another CAFE_HOME/);
    expect(readFileSync(join(home, "config.yml"), "utf8")).toBe(before);
    expect(d.hits).not.toContain("POST /api/reload");
  });

  it("can save a replacement port without contacting the old port's daemon", async () => {
    const d = await decoy({ host: "mine", homeId: "0000000000000000" });
    const home = initHome(d.port);
    const replacement = d.port === 4799 ? 4800 : 4799;
    const r = await cafe(home, "config", "set", "port", String(replacement));
    expect(r.status).toBe(0);
    // Round 165: this Home's own daemon is not running (no lock), so the port takes effect when it starts.
    expect(r.stdout).toMatch(/takes effect when the daemon starts/);
    expect(readFileSync(join(home, "config.yml"), "utf8")).toContain(`port: ${replacement}`);
    expect(d.hits).toEqual([]);
  });

  it("--json carries a machine-readable code (#383)", async () => {
    const home = scratch();
    const r = await cafe(home, "--json", "status");
    expect(r.status).toBe(1);
    expect(JSON.parse(r.stdout)).toMatchObject({ error: "not_initialized" });
  });

  it("doctor does not report another Home's daemon as this home's", async () => {
    const d = await decoy({ host: "mine", homeId: "0000000000000000" });
    const home = initHome(d.port);
    const r = await new Promise<{ status: number | null; stdout: string; stderr: string }>((done) => {
      const p = spawn(process.execPath, [BIN, "doctor"], { cwd: home, env: { ...process.env, CAFE_HOME: home, CAFE_DAEMON: "", CAFE_TOKEN: "" } });
      let stdout = ""; let stderr = "";
      p.stdout.on("data", (x) => (stdout += x));
      p.stderr.on("data", (x) => (stderr += x));
      p.on("close", (status) => done({ status, stdout, stderr }));
    });
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/belongs to another CAFE_HOME/);
    // Walkthrough P3-8: a step that works in a fresh Home too (there may be no config.yml to check yet).
    expect(r.stdout).toMatch(new RegExp(`give it its own ports \\(any free ones\\): cafe config set port ${d.port + 10} && cafe config set security\\.tls\\.port \\d+`));
    expect(r.stdout).not.toContain("check CAFE_HOME and the port");
  });

  it("daemon status reads its Home without contacting the inherited target or sending its token", async () => {
    const home = scratch();
    const local = await decoy({ host: "local-home", homeId: homeId(home) });
    const unused = await decoy({ host: "other-home" });
    writeFileSync(join(home, "config.yml"), stringify({ port: local.port, security: { mode: "plaintext" } }));
    const result = await runCafe(home, { target: `127.0.0.1:${unused.port}`, token: "test-token" }, "daemon", "status");
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(`http://127.0.0.1:${local.port}`);
    expect(local.hits).toContain("GET /api/health");
    expect(local.authHeaders.every((header) => header === undefined)).toBe(true);
    expect(unused.hits).toEqual([]);
  });

  it("an explicit CAFE_DAEMON is still obeyed", async () => {
    const d = await decoy({ host: "mine", homeId: "0000000000000000" });
    const r = await new Promise<{ status: number | null; stdout: string; stderr: string }>((done) => {
      const p = spawn(process.execPath, [BIN, "status"], { env: { ...process.env, CAFE_HOME: scratch(), CAFE_DAEMON: `http://127.0.0.1:${d.port}`, CAFE_TOKEN: "" } });
      let stdout = ""; let stderr = "";
      p.stdout.on("data", (x) => (stdout += x));
      p.stderr.on("data", (x) => (stderr += x));
      p.on("close", (status) => done({ status, stdout, stderr }));
    });
    expect(r.status).toBe(0);
    expect(d.hits).toContain("GET /api/snapshot");
  });
});

// Found by the #16 regression: inside Codex's sandbox the loopback check fails with something other
// than "connection refused", the CLI concluded no daemon was running, tried to spawn a second one and
// reported `EPERM … daemon.stdout.log`. Only "nothing is listening" may start a daemon.
describe("an unreachable (not absent) daemon is reported, not replaced", () => {
  it("does not spawn a daemon when the port answers but the check fails", async () => {
    const { createServer: tcp } = await import("node:net");
    const s = tcp((sock) => sock.destroy());
    await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
    cleanup.push(() => new Promise((r) => s.close(() => r(undefined))));
    const home = initHome((s.address() as any).port);
    const r = await cafe(home, "agents");
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/cannot reach the cafe daemon/);
    expect(r.stderr).toMatch(/sandbox/);
    expect(existsSync(join(home, "daemon.stdout.log"))).toBe(false);
  });
});
