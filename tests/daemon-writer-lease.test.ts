import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { runDaemon } from "../packages/daemon/src/index.ts";
import { waitFor } from "./helpers.ts";

const bin = resolve(import.meta.dirname, "../packages/cli/bin/cafe.js");
const timeScale = Math.max(1, Number(process.env.CAFE_TEST_TIME_SCALE) || 1);
const sidecar = "daemon-lease.db";
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function home() {
  const path = mkdtempSync(join(tmpdir(), "cafe-writer-"));
  cleanups.push(() => rmSync(path, { force: true, recursive: true }));
  return path;
}

function launch(dir: string, args: string[]) {
  const child: ChildProcess = spawn(process.execPath, args, {
    env: { ...process.env, HOME: dir, CAFE_HOME: dir, CAFE_SERVICE_ACCOUNT_HOME: dir, CAFE_DAEMON: "", CAFE_TOKEN: "", CAFE_DISCOVERY: "0", CAFE_CONNECTOR_SKIP_RUNTIME: "1" },
  });
  let output = "";
  child.stdout!.on("data", (data) => { output += data; });
  child.stderr!.on("data", (data) => { output += data; });
  let result: { code: number | null; signal: NodeJS.Signals | null } | undefined;
  const exit = new Promise<NonNullable<typeof result>>((done) => {
    child.once("close", (code, signal) => { result = { code, signal }; done(result); });
  });
  cleanups.push(async () => {
    if (!result) child.kill("SIGKILL");
    await exit;
  });
  return { child, exit, output: () => output, result: () => result };
}

function cli(dir: string, ...args: string[]) {
  return launch(dir, [bin, ...args]);
}

function configure(dir: string) {
  writeFileSync(join(dir, "config.yml"), "host: writer-test\nmode: root\ndiscovery: false\nsecurity:\n  mode: plaintext\n");
}

async function listening(dir: string, proc: ReturnType<typeof cli>) {
  let port = 0;
  await waitFor(async () => {
    const path = join(dir, "daemon.log");
    if (!existsSync(path) || proc.result()) return false;
    const log = readFileSync(path, "utf8");
    const start = log.lastIndexOf(`pid ${proc.child.pid} mode root`);
    if (start < 0) return false;
    port = Number(/listening on :(\d+) as root/.exec(log.slice(start))?.[1]);
    if (!port) return false;
    const res = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(500 * timeScale) });
    return res.ok && (await res.json() as { pid: number }).pid === proc.child.pid;
  }, 5_000 * timeScale);
  return `http://127.0.0.1:${port}`;
}

it("acknowledges shutdown only for the expected PID and Home when guarded", async () => {
  const dir = home();
  configure(dir);
  const proc = cli(dir, "daemon", "run", "--port", "0");
  const base = await listening(dir, proc);
  const initial = await (await fetch(`${base}/api/health`)).json() as { pid: number; homeId: string };
  const stop = (pid: number, homeId: string) => fetch(`${base}/api/shutdown`, {
    method: "POST", headers: { "x-cafe-expected-pid": String(pid), "x-cafe-expected-home": homeId },
  });
  expect((await stop(initial.pid + 1, initial.homeId)).status).toBe(409);
  expect((await stop(initial.pid, "not-the-home")).status).toBe(409);
  const ack = await stop(initial.pid, initial.homeId);
  expect(ack.status).toBe(200);
  expect(await ack.json()).toEqual({ ok: true, pid: initial.pid, homeId: initial.homeId });
  expect((await proc.exit).code).toBe(0);
});

it("publishes the bound listener and still finds it when the next port is invalid", async () => {
  const dir = home();
  configure(dir);
  const proc = cli(dir, "daemon", "run", "--port", "0");
  const base = await listening(dir, proc);
  const { pid, homeId, startedAt } = (await (await fetch(`${base}/api/health`)).json()) as { pid: number; homeId: string; startedAt: number };
  writeFileSync(join(dir, "config.yml"), "port: 70000\n");
  const status = cli(dir, "daemon", "status");
  expect((await status.exit).code).toBe(0);
  expect(status.output()).toContain(base);
  expect(status.output()).toMatch(/config\.yml.*port.*70000/);
  const summary = cli(dir, "status", "--json");
  expect((await summary.exit).code, summary.output()).toBe(0);
  expect(JSON.parse(summary.output())).toMatchObject({ running: true, base, configError: expect.stringMatching(/port.*70000/) });
  expect(JSON.parse(readFileSync(join(dir, "daemon.endpoint.json"), "utf8"))).toMatchObject({ pid, homeId, startedAt, port: Number(new URL(base).port) });
  const stop = cli(dir, "daemon", "stop");
  expect((await stop.exit).code, stop.output()).toBe(0);
  expect((await proc.exit).code).toBe(0);
  expect(existsSync(join(dir, "daemon.endpoint.json"))).toBe(false);
});

it("leaves the running daemon alone if the requested restart port is occupied", async () => {
  const dir = home();
  configure(dir);
  const first = cli(dir, "daemon", "run", "--port", "0");
  const base = await listening(dir, first);
  const blocker = createServer((_req, res) => res.end("not a daemon"));
  await new Promise<void>((done) => blocker.listen(0, "127.0.0.1", done));
  cleanups.push(() => new Promise<void>((done) => blocker.close(() => done())));
  const port = (blocker.address() as { port: number }).port;
  const saved = cli(dir, "config", "set", "port", String(port));
  expect((await saved.exit).code).toBe(0);
  const restart = cli(dir, "daemon", "restart");
  expect((await restart.exit).code).toBe(1);
  expect(restart.output()).toMatch(/port .*already in use/);
  expect((await (await fetch(`${base}/api/health`)).json()).pid).toBe(first.child.pid);
}, 20_000 * timeScale);

it("restarts the same Home from its bound endpoint onto a newly saved port", async () => {
  const dir = home();
  configure(dir);
  const first = cli(dir, "daemon", "run", "--port", "0");
  const base = await listening(dir, first);
  const other = createServer();
  await new Promise<void>((done) => other.listen(0, "127.0.0.1", done));
  const address = other.address();
  if (!address || typeof address === "string") throw new Error("expected a temporary TCP port");
  await new Promise<void>((done, fail) => other.close((error) => error ? fail(error) : done()));
  const changed = cli(dir, "config", "set", "port", String(address.port));
  expect((await changed.exit).code, changed.output()).toBe(0);
  expect(changed.output()).toContain("restart required");
  const next = `http://127.0.0.1:${address.port}`;
  const status = cli(dir, "status", "--json");
  expect((await status.exit).code, status.output()).toBe(0);
  expect(JSON.parse(status.output())).toMatchObject({ running: true, base, pending: [expect.objectContaining({ key: "port" })] });
  const threads = cli(dir, "threads", "--json");
  expect((await threads.exit).code, threads.output()).toBe(0);
  const previous = await (await fetch(`${base}/api/health`)).json();
  const restart = cli(dir, "daemon", "restart");
  try {
    expect((await restart.exit).code, restart.output()).toBe(0);
    expect(restart.output()).toContain(next);
    expect((await first.exit).code).toBe(0);
    const current = await (await fetch(`${next}/api/health`)).json();
    expect(current.homeId).toBe(previous.homeId);
    expect(current.pid).not.toBe(previous.pid);
    expect(current.orderRecovery).toBe("complete");
  } finally {
    const stop = cli(dir, "daemon", "stop");
    expect((await stop.exit).code, stop.output()).toBe(0);
  }
}, 30_000 * timeScale);

it("rejects a contender before first config or business writes without a PID marker", async () => {
  const dir = home();
  const alias = join(home(), "alias");
  symlinkSync(dir, alias, "dir");
  const holder = launch(dir, ["--input-type=module", "-e", `
    import { DatabaseSync } from 'node:sqlite';
    const db = new DatabaseSync(process.argv[1]);
    db.exec('BEGIN IMMEDIATE');
    process.stdout.write('lease held\\n');
    process.stdin.resume();`, join(dir, sidecar)]);
  await waitFor(() => holder.output().includes("lease held"));
  const contender = cli(alias, "daemon", "run", "--port", "0");
  const config = join(dir, "config.yml");
  await waitFor(() => !!contender.result() || existsSync(config), 5_000 * timeScale);
  expect(existsSync(config)).toBe(false);
  expect(contender.result()?.code, contender.output()).toBe(1);
  expect(contender.output()).toMatch(/already running/);
  for (const file of ["daemon.lock", "cafe.db", "daemon.log", "sessions"]) {
    expect(existsSync(join(dir, file)), file).toBe(false);
  }
  const status = cli(dir, "daemon", "status");
  expect((await status.exit).code).toBe(1);
  expect(status.output()).toContain("writer_still_active");
});

it("releases ownership when config parsing fails", async () => {
  const dir = home();
  const opts = { home: dir, port: 0, bind: "127.0.0.1", noSupervisor: true, log: () => {} };
  writeFileSync(join(dir, "config.yml"), "security: [unterminated\n");
  await expect(runDaemon(opts)).rejects.toThrow(/config\.yml: invalid YAML \(line \d+, column \d+\)/i);
  expect(existsSync(join(dir, "daemon.lock"))).toBe(false);
  configure(dir);
  const running = await runDaemon(opts);
  await running.stop();
});

it("leaves a stopped Home offline when an already queued service runner starts", async () => {
  const dir = home();
  configure(dir);
  const socket = createServer();
  await new Promise<void>((done) => socket.listen(0, "127.0.0.1", done));
  const port = (socket.address() as { port: number }).port;
  await new Promise<void>((done) => socket.close(() => done()));
  expect((await cli(dir, "config", "set", "port", String(port)).exit).code).toBe(0);
  const stop = cli(dir, "daemon", "stop");
  expect((await stop.exit).code, stop.output()).toBe(0);
  const marker = join(dir, "daemon.stopped");
  const stopped = readFileSync(marker, "utf8");
  const queued = cli(dir, "daemon", "run");
  await waitFor(() => !!queued.result() || existsSync(join(dir, "cafe.db")));
  expect(existsSync(join(dir, "cafe.db")), queued.output()).toBe(false);
  expect((await queued.exit).code).toBe(0);
  expect(readFileSync(marker, "utf8")).toBe(stopped);
  for (const command of ["start", "restart"] as const) {
    const resume = cli(dir, "daemon", command);
    expect((await resume.exit).code, resume.output()).toBe(0);
    expect(existsSync(marker)).toBe(false);
    expect((await cli(dir, "daemon", "stop").exit).code).toBe(0);
  }
}, 30_000 * timeScale);

it("restores saved Supervisor state using one business connection per daemon start", async () => {
  const dir = home();
  configure(dir);
  const spec = { dir: join(dir, "absent-worker"), bin: join(dir, "absent-runtime") };
  writeFileSync(join(dir, "baristas.json"), JSON.stringify([spec]));
  const businessDb = join(realpathSync(dir), "cafe.db");
  const connections = new Set<DatabaseSync>();
  const prepare = DatabaseSync.prototype.prepare;
  const track = vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function (this: DatabaseSync, sql) {
    if (this.location() === businessDb) connections.add(this);
    return prepare.call(this, sql);
  });
  try {
    for (let i = 0; i < 2; i++) {
      connections.clear();
      const running = await runDaemon({ home: dir, port: 0, bind: "127.0.0.1", log: () => {} });
      try {
        expect(running.daemon.supervisor?.list().map((worker) => worker.dir)).toEqual([spec.dir]);
        expect(running.daemon.store.state.list("barista_specs")).toEqual([spec]);
        expect(connections.size).toBe(1);
      } finally {
        await running.stop();
      }
      expect(existsSync(join(dir, "daemon.lock"))).toBe(false);
    }
  } finally {
    track.mockRestore();
  }
});

it.each(["database", "operator key"] as const)("closes initialized SQLite connections when startup rejects its %s", async (fault) => {
  const dir = home();
  configure(dir);
  writeFileSync(join(dir, fault === "database" ? "cafe.db" : "operator.key"), "invalid fixture");
  const close = vi.spyOn(DatabaseSync.prototype, "close");
  try {
    await expect(runDaemon({ home: dir, port: 0, bind: "127.0.0.1", noSupervisor: true, log: () => {} }))
      .rejects.toThrow(fault === "database" ? /not a database/i : /invalid Cafe operator key/);
    // Initialization closes its config lock, then the failed business database and writer lease.
    expect(close).toHaveBeenCalledTimes(3);
    expect(existsSync(join(dir, "daemon.lock"))).toBe(false);
  } finally {
    close.mockRestore();
  }
});

it("does not leave an incomplete PID marker after a real startup write fails", async () => {
  const dir = home();
  configure(dir);
  const entry = new URL("../packages/daemon/src/index.ts", import.meta.url).href;
  const proc = launch(dir, ["--input-type=module", "-e", `
    import { runDaemon } from ${JSON.stringify(entry)};
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { join } from 'node:path';
    const write = fs.writeSync;
    fs.writeSync = (fd, data, ...rest) => {
      if (data === String(process.pid)) throw Object.assign(new Error('PID write failed'), { code: 'ENOSPC' });
      return write(fd, data, ...rest);
    };
    syncBuiltinESMExports();
    try { await runDaemon(); throw new Error('expected rejection'); }
    catch (error) { if (error.message !== 'PID write failed') throw error; }
    if (fs.existsSync(join(process.env.CAFE_HOME, 'daemon.lock'))) throw new Error('incomplete marker remains');
  `]);
  await waitFor(() => !!proc.result());
  expect(proc.result()?.code, proc.output()).toBe(0);
});

it("does not silently replace a sidecar alias", async () => {
  const dir = home();
  const sentinel = join(home(), "sentinel");
  writeFileSync(sentinel, "not a lock database");
  symlinkSync(sentinel, join(dir, sidecar));
  configure(dir);
  const contender = cli(dir, "daemon", "run", "--root", "--port", "0");
  await waitFor(() => !!contender.result() || existsSync(join(dir, "cafe.db")), 5_000);
  expect(existsSync(join(dir, "cafe.db"))).toBe(false);
  expect(contender.result()?.code, contender.output()).toBe(1);
  expect(readFileSync(sentinel, "utf8")).toBe("not a lock database");
});

it("allows a new managed process to serve after the first is SIGKILLed", async () => {
  const dir = home();
  configure(dir);
  const first = cli(dir, "daemon", "run", "--root", "--port", "0");
  await listening(dir, first);
  const lock = statSync(join(dir, sidecar));
  expect(lock.mode & 0o777).toBe(0o600);
  const competitor = cli(dir, "daemon", "run", "--root", "--port", "0");
  await waitFor(() => !!competitor.result(), 5_000);
  expect(competitor.result()?.code, competitor.output()).toBe(1);
  expect(competitor.output()).toMatch(/already running/);
  expect(first.child.kill("SIGKILL")).toBe(true);
  expect(await first.exit).toEqual({ code: null, signal: "SIGKILL" });
  const next = cli(dir, "daemon", "run", "--root", "--port", "0");
  const base = await listening(dir, next);
  expect(statSync(join(dir, sidecar))).toMatchObject({ dev: lock.dev, ino: lock.ino });
  const accepted = await postOrder(base, "Order after SIGKILL takeover");
  expect(accepted.status, await accepted.clone().text()).toBe(200);
  expect(await accepted.json()).toMatchObject({ orderId: expect.any(String), threadId: expect.any(String) });
});

function postOrder(base: string, body: string) {
  return fetch(`${base}/api/orders`, {
    method: "POST", signal: AbortSignal.timeout(5000),
    headers: { "content-type": "application/json", "x-cafe-order-owner": "a".repeat(64) },
    body: JSON.stringify({ body }),
  });
}

it("rejects a bad TLS port through startup cleanup, not an uncaught callback", async () => {
  const dir = home();
  writeFileSync(join(dir, "config.yml"), "host: writer-test\nmode: root\ndiscovery: false\nsecurity:\n  mode: tls\n  tls:\n    port: 65536\n");
  const entry = new URL("../packages/daemon/src/index.ts", import.meta.url).href;
  const result = launch(dir, ["--input-type=module", "-e", `
    import { runDaemon } from ${JSON.stringify(entry)};
    import { writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    const home = process.env.CAFE_HOME;
    const opts = { home, port: 0, bind: '127.0.0.1', noSupervisor: true, log() {} };
    try { await runDaemon(opts); throw new Error('expected TLS startup to fail'); }
    catch (err) { if (!/port/i.test(err.message)) throw err; console.log('startup rejected'); }
    writeFileSync(join(home, 'config.yml'), 'host: writer-test\\nmode: root\\nsecurity:\\n  mode: plaintext\\n');
    const next = await runDaemon(opts);
    const health = await fetch('http://127.0.0.1:' + next.server.port + '/api/health');
    if (!health.ok) throw new Error('replacement unhealthy');
    await next.stop();`]);
  await waitFor(() => !!result.result(), 10_000);
  expect(result.result()?.code, result.output()).toBe(0);
  expect(result.output()).toContain("startup rejected");
});

it("does not publish a leaf renewal after shutdown begins", async () => {
  const dir = home();
  writeFileSync(join(dir, "config.yml"), "host: writer-test\nmode: root\ndiscovery: false\nsecurity:\n  mode: tls\n  tls:\n    port: 0\n");
  const running = await runDaemon({ home: dir, port: 0, bind: "127.0.0.1", noSupervisor: true, log: () => {} });
  cleanups.push(running.stop);
  const before = running.daemon.tlsContext!.current().cert;
  const renewalResult = running.daemon.tlsContext!.renew!(["127.0.0.1"]).then(() => "renewed", (err: Error) => err.message);
  await running.stop();
  expect(await renewalResult).toMatch(/stopping/);
  expect(running.daemon.tlsContext!.current().cert).toBe(before);
});

it("does not let a predecessor save an in-flight attachment after the Home has a successor", async () => {
  const dir = home();
  configure(dir);
  let answer!: (res: ServerResponse) => void;
  const pending = new Promise<ServerResponse>((resolve) => { answer = resolve; });
  const origin = createServer((_req, res) => { answer(res); });
  await new Promise<void>((resolve) => { origin.listen(0, "127.0.0.1", resolve); });
  cleanups.push(() => new Promise<void>((done) => {
    origin.close(() => done());
    origin.closeAllConnections();
  }));
  const address = origin.address();
  if (!address || typeof address === "string") throw new Error("attachment origin not listening");
  const opts = { home: dir, port: 0, bind: "127.0.0.1", noSupervisor: true, log: () => {} };
  const first = await runDaemon(opts);
  cleanups.push(first.stop);
  vi.spyOn(first.daemon, "hostRequest").mockImplementation((_host, path) => fetch(`http://127.0.0.1:${address.port}${path}`));
  const text = "body held until after restart";
  const pull = first.daemon.artifacts.pull({ id: "held", host: "origin", name: "test.txt", mime: "text/plain",
    size: Buffer.byteLength(text), sha256: createHash("sha256").update(text).digest("hex") }, "test-thread");
  const settled = pull.catch(() => {});
  const res = await pending;
  await first.stop();
  const successor = await runDaemon(opts);
  cleanups.push(successor.stop);
  res.end(text);
  await settled;
  expect(existsSync(join(dir, "artifacts", "test-thread", "held-test.txt"))).toBe(false);
  expect(successor.daemon.store.artifacts.get("held")).toBeUndefined();
});

it("keeps Connector installation and revocation usable while the managed daemon writes Orders", async () => {
  const dir = home();
  const source = home();
  writeFileSync(join(source, "cafe-connector.json"), JSON.stringify({
    name: "writer-fixture", kind: "customer-connector", version: "0.1.0", entry: "./index.ts", permissions: ["orders:write"],
  }));
  writeFileSync(join(source, "index.ts"), "export {};\n");
  configure(dir);
  const daemon = cli(dir, "daemon", "run", "--root", "--port", "0");
  const base = await listening(dir, daemon);
  const managed = join(dir, "connector-data", "writer-fixture");
  const db = new DatabaseSync(join(dir, "cafe.db"), { readOnly: true });
  try {
    const principal = db.prepare("SELECT principal_id FROM caller_principals WHERE kind = 'connector' AND credential_digest = ?");
    const install = cli(dir, "connector", "install", source);
    await waitFor(() => !!install.result());
    expect(install.result()?.code, install.output()).toBe(0);
    expect(db.prepare("SELECT count(*) AS total FROM threads").get()).toEqual({ total: 0 });
    const key = readFileSync(join(managed, "connector.key"), "utf8").trim();
    expect(key).toMatch(/^[a-f0-9]{64}$/);
    const digest = createHash("sha256").update(key).digest("hex");
    const { principalId } = JSON.parse(readFileSync(join(managed, "connector-principal.json"), "utf8"));
    expect(principalId).toMatch(/^connector:/);
    expect(principal.get(digest)).toEqual({ principal_id: principalId });

    const remove = cli(dir, "connector", "remove", "writer-fixture");
    const order = await postOrder(base, "Order while a Connector is removed");
    expect(order.status, await order.clone().text()).toBe(200);
    expect(await order.json()).toMatchObject({ orderId: expect.any(String), threadId: expect.any(String) });
    await waitFor(() => !!remove.result());
    expect(remove.result()?.code, remove.output()).toBe(0);
    expect(principal.get(digest)).toBeUndefined();
    expect(daemon.result()).toBeUndefined();
  } finally {
    db.close();
  }
});
