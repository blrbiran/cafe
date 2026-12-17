import childProcess, { execFile, execFileSync, spawn, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import { once } from "node:events";
import { serviceFile } from "../packages/cli/src/service.ts";
import { createHash } from "node:crypto";
import fs, { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { createServer } from "node:net";
import { createServer as createHttpServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PROTOCOL_VERSION } from "../packages/protocol/src/version.ts";
import { MAX_HTTP_JSON_BYTES } from "@cafe/protocol";
import { homeId } from "../packages/daemon/src/config.ts";
import { applyUpdate as applyUpdateRaw, readUpdateState, rollbackUpdate as rollbackUpdateRaw, updateStatus } from "../packages/cli/src/update.ts";
import { acquireMaintenanceLock, daemonLeaseFree, maintenancePathInside } from "../packages/cli/src/maintenance-lock.ts";
import { lockServiceJob, serviceJob, type ServiceJobRunner } from "../packages/cli/src/service-job.ts";
import { barista, customer, identity, startDaemon, untilClosed, waitFor } from "./helpers.ts";

// Updater tests launch the candidate process, but never query the operator's service manager.
const absentJob: ServiceJobRunner = (cmd) => cmd[1] === "print" && cmd[2]?.split("/").length === 2
  ? { ok: true, stdout: "domain", stderr: "" }
  : { ok: false, stdout: "", stderr: cmd[1] === "print" ? "Could not find service" : "unexpected command" };
const isolatedJob = (home: string) => ({
  platform: "darwin" as const,
  accountHome: home,
  lockDir: join(home, "service-locks"),
  label: "dev.cafe.round111-test",
  runner: absentJob,
});
const applyUpdate = (opts: Parameters<typeof applyUpdateRaw>[0]) => applyUpdateRaw({ ...opts, serviceJobOptions: isolatedJob(opts.home) });
const rollbackUpdate = (opts: Parameters<typeof rollbackUpdateRaw>[0]) => rollbackUpdateRaw({ ...opts, serviceJobOptions: isolatedJob(opts.home) });

const homes: string[] = [];
const ports: number[] = [];
afterEach(async () => {
  for (const port of ports.splice(0)) {
    try {
      await fetch(`http://127.0.0.1:${port}/api/shutdown`, { method: "POST", signal: AbortSignal.timeout(1000) });
    } catch {
      // already gone
    }
  }
  await new Promise((r) => setTimeout(r, 300));
  while (homes.length) rmSync(homes.pop()!, { recursive: true, force: true });
});

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });
}

/** A minimal release whose `bin/cafe.js` speaks just enough for the updater. */
function makeRelease(work: string, version: string, opts: { failStart?: boolean; failSnapshot?: boolean; bumpOnStart?: number; bumpOnShutdown?: number; protocol?: number; name?: string; schema?: number; probeMarker?: boolean; managed?: boolean; rejectShutdownAck?: boolean; wrongShutdownPid?: boolean; neverReady?: boolean; snapshotInterrupted?: boolean; snapshotRedirect?: boolean; webPayload?: string; webLink?: boolean; retryableDrain?: boolean } = {}): string {
  const root = join(work, `rel-${version}`);
  const pkg = join(root, "package");
  mkdirSync(join(pkg, "bin"), { recursive: true });
  mkdirSync(join(pkg, "dist"), { recursive: true });
  mkdirSync(join(pkg, "web"), { recursive: true });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: opts.name ?? "@blrbiran/cafe", version }));
  writeFileSync(join(pkg, "dist", "cli.js"), "// fake\n");
  if (opts.webLink) symlinkSync("index.html", join(pkg, "web", "link.html"));
  writeFileSync(join(pkg, "web", "index.html"), opts.webPayload ?? "<title>cafe</title>\n");
  writeFileSync(
    join(pkg, "bin", "cafe.js"),
    `import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
const args = process.argv.slice(2);
const version = ${JSON.stringify(version)};
${opts.probeMarker ? `if (["--version", "protocol-version", "schema-version"].includes(args[0])) writeFileSync(join(process.env.CAFE_HOME, "probe-wrote"), args[0]);` : ""}
if (args[0] === "--version") { console.log(version); process.exit(0); }
if (args[0] === "protocol-version") { console.log(${opts.protocol ?? PROTOCOL_VERSION}); process.exit(0); }
if (args[0] === "schema-version") { console.log(${opts.schema ?? 4}); process.exit(0); }
if (args[0] === "daemon" && args[1] === "run") {
  const home = process.env.CAFE_HOME;
  const managed = ${!!opts.managed};
  const lease = managed ? new DatabaseSync(join(home, "daemon-lease.db")) : undefined;
  lease?.exec("BEGIN IMMEDIATE");
  const pendingCandidate = managed && process.env.CAFE_TEST_MANAGED_LAUNCH === "2";
  if (${opts.bumpOnStart !== undefined}) {
    const db = new DatabaseSync(join(home, "cafe.db"));
    db.exec("PRAGMA user_version = ${opts.bumpOnStart ?? 0}");
    db.close();
  }
  ${opts.failStart ? "process.exit(1);" : ""}
  const homeId = createHash("sha256").update(realpathSync(home)).digest("hex").slice(0, 16);
  const cfg = readFileSync(join(home, "config.yml"), "utf8");
  const port = Number(/port:\\s*(\\d+)/.exec(cfg)?.[1] ?? 4777);
  const send = (res, code, obj) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(obj)); };
  const server = createServer((req, res) => {
    if (req.url === "/api/health") return send(res, 200, { ok: true, host: "t", homeId, isRoot: true, pid: process.pid, version, draining: false });
    if (${!!opts.snapshotRedirect} && req.url === "/ready") return send(res, 200, { host: "t" });
    if (req.url === "/api/snapshot") {
      if (${!!opts.snapshotRedirect}) { res.writeHead(302, { location: "/ready" }); res.end(); return; }
      if (${!!opts.snapshotInterrupted} && !pendingCandidate) {
        res.writeHead(200, { "content-type": "application/json", "content-length": "100" });
        res.write("{"); setTimeout(() => res.destroy(), 30); return;
      }
      return send(res, ${!!opts.failSnapshot || !!opts.neverReady} || pendingCandidate ? 503 : 200, { host: "t", isRoot: true, registryVersion: 0, threads: [], agents: [], daemons: [] });
    }
    if (req.method === "POST" && req.url === "/api/shutdown") {
      if (pendingCandidate && (req.headers["x-cafe-expected-pid"] !== String(process.pid) || req.headers["x-cafe-expected-home"] !== homeId)) {
        return send(res, 409, { error: "conflict" });
      }
      ${opts.bumpOnShutdown === undefined ? "" : `
      if (!managed || pendingCandidate) {
        const temporaryLease = managed ? undefined : new DatabaseSync(join(home, "daemon-lease.db"));
        const db = new DatabaseSync(join(home, "cafe.db"));
        try {
          temporaryLease?.exec("BEGIN IMMEDIATE");
          db.exec("PRAGMA user_version = ${opts.bumpOnShutdown}");
        } finally { db.close(); temporaryLease?.close(); }
      }
      `}
      send(res, ${opts.rejectShutdownAck ? 503 : 200}, {
        ok: ${!opts.rejectShutdownAck}, pid: process.pid + ${opts.wrongShutdownPid ? 1 : 0}, homeId,
      });
      setTimeout(() => { lease?.close(); process.exit(0); }, 20); return;
    }
    if (req.method === "POST" && req.url === "/api/drain") return send(res, 200, ${opts.retryableDrain
      ? '{ waitedMs: 2, openThreads: 2, retryable: ["fixture-thread"] }' : '{ waitedMs: 0, openThreads: 0, retryable: [] }'});
    send(res, 404, { error: "not_found" });
  });
  server.listen(port, "127.0.0.1");
  setInterval(() => {}, 1000);
}
`,
  );
  const tgz = join(work, `cafe-${version}.tgz`);
  // npm-pack layout: a top-level `package/` directory.
  execFileSync("tar", ["-czf", tgz, "-C", root, "package"]);
  return tgz;
}

async function setup() {
  const home = mkdtempSync(join(tmpdir(), "cafe-update-"));
  homes.push(home);
  const work = mkdtempSync(join(tmpdir(), "cafe-update-work-"));
  homes.push(work);
  const port = await freePort();
  ports.push(port);
  writeFileSync(join(home, "config.yml"), `port: ${port}\nhost: t\nmode: root\ndiscovery: false\nsecurity:\n  mode: plaintext\n`);
  return { home, work, port, base: `http://127.0.0.1:${port}` };
}

function setDiskSchema(home: string, version: number): void {
  const db = new DatabaseSync(join(home, "cafe.db"));
  try { db.exec(`PRAGMA user_version = ${version}`); } finally { db.close(); }
}

function diskSchema(path: string): number {
  const db = new DatabaseSync(path, { readOnly: true });
  try { return Number(db.prepare("PRAGMA user_version").get()?.user_version); } finally { db.close(); }
}


describe("controlled update (#27)", () => {
  afterEach(() => vi.unstubAllEnvs());
  const cli = (home: string, daemon: string, args: string[]) => promisify(execFile)(process.execPath,
    [join(import.meta.dirname, "../packages/cli/bin/cafe.js"), ...args], {
      env: { ...process.env, CAFE_HOME: home, CAFE_DAEMON: daemon }, timeout: 8000,
    });

  it("rejects a different configured endpoint before changing a release", async () => {
    const { home, work, base } = await setup();
    const file = makeRelease(work, "0.0.1");
    for (const args of [["apply", "--file", file], ["rollback"]]) {
      await expect(cli(home, "http://127.0.0.1:1", ["update", ...args])).rejects.toMatchObject({
        stderr: expect.stringContaining("update_endpoint_mismatch"),
      });
    }
    expect(existsSync(join(home, "current"))).toBe(false);
    writeFileSync(join(home, "config.yml"), "port: 0\n");
    await expect(cli(home, base, ["update", "apply", "--file", file])).rejects.toMatchObject({
      stderr: expect.stringContaining("update_endpoint_unavailable"),
    });
    expect(existsSync(join(home, "current"))).toBe(false);
  });

  it("reads configured endpoint status without attributing a foreign daemon to this Home", async () => {
    const { home, port } = await setup();
    const server = createHttpServer((_req, res) => res.end(JSON.stringify({ homeId: "another-home", version: "9.9.9", pid: 99 })))
      .listen(port, "127.0.0.1");
    await once(server, "listening");
    try {
      const status = await cli(home, "", ["--json", "update", "status"]);
      const payload = JSON.parse(status.stdout);
      expect(payload.running).toBeUndefined();
      expect(payload.runningUnconfirmed).toContain("did not identify this Home");
    } finally { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); }
  });

  it("refuses offline apply and rollback with live writer evidence outside the configured endpoint", async () => {
    vi.stubEnv("CAFE_DAEMON", "");
    const { home, work, base } = await setup();
    const file = makeRelease(work, "0.0.1");
    const previous = makeRelease(work, "0.0.2");
    await applyUpdate({ home, base, file: previous, healthTimeoutMs: 8000 });
    await applyUpdate({ home, base, file, healthTimeoutMs: 8000 });
    await fetch(`${base}/api/shutdown`, { method: "POST" });
    await waitFor(async () => !(await updateStatus(home, base)).running);
    // A legacy live writer can leave the PID marker without holding the cooperative lease.
    writeFileSync(join(home, "daemon.lock"), String(process.pid));
    const current = readlinkSync(join(home, "current"));
    await expect(applyUpdate({ home, file: previous, healthTimeoutMs: 8000 })).rejects.toThrow(/update_writer_unconfirmed/);
    await expect(rollbackUpdate({ home, healthTimeoutMs: 8000 })).rejects.toThrow(/update_writer_unconfirmed/);
    expect(readlinkSync(join(home, "current"))).toBe(current);
    expect(readFileSync(join(home, "daemon.lock"), "utf8")).toBe(String(process.pid));
  });

  it("refuses a changed daemon identity at the configured endpoint after drain", async () => {
    vi.stubEnv("CAFE_DAEMON", "");
    const { home, work, port } = await setup();
    const requests: string[] = [];
    let drained = false;
    const server = createHttpServer((req, res) => {
      requests.push(req.url!);
      if (req.url === "/api/drain") {
        drained = true;
        return res.end(JSON.stringify({ waitedMs: 0, openThreads: 0, retryable: [] }));
      }
      return res.end(JSON.stringify({ homeId: homeId(home), version: "0.0.1", pid: drained ? 22 : 11 }));
    }).listen(port, "127.0.0.1");
    await once(server, "listening");
    try {
      await expect(applyUpdate({ home, file: makeRelease(work, "0.0.2"), drainTimeoutMs: 0, healthTimeoutMs: 500 }))
        .rejects.toThrow(/update_writer_unconfirmed/);
      expect(requests).toContain("/api/drain");
      expect(requests).not.toContain("/api/shutdown");
      expect(existsSync(join(home, "current"))).toBe(false);
    } finally { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); }
  });

  it("refuses a changed configured endpoint after drain before shutdown or publication", async () => {
    vi.stubEnv("CAFE_DAEMON", "");
    const { home, work, port } = await setup();
    const changed = await freePort();
    const requests: string[] = [];
    const server = createHttpServer((req, res) => {
      requests.push(req.url!);
      if (req.url === "/api/drain") {
        writeFileSync(join(home, "config.yml"), `port: ${changed}\n`);
        return res.end(JSON.stringify({ waitedMs: 0, openThreads: 0, retryable: [] }));
      }
      return res.end(JSON.stringify({ homeId: homeId(home), version: "0.0.1", pid: process.pid }));
    }).listen(port, "127.0.0.1");
    await once(server, "listening");
    try {
      await expect(applyUpdate({ home, file: makeRelease(work, "0.0.2"), drainTimeoutMs: 0, healthTimeoutMs: 500 }))
        .rejects.toThrow(/update_endpoint_changed.*may still be draining/);
      expect(requests).toContain("/api/drain");
      expect(requests).not.toContain("/api/shutdown");
      expect(existsSync(join(home, "current"))).toBe(false);
    } finally { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); }
  });
  it("serializes foreground apply and rollback before target mutations", async () => {
    const { home, work, base } = await setup();
    const file = makeRelease(work, "1.0.0", { protocol: 99 });
    const lock = new DatabaseSync(join(home, "maintenance-lock.db"));
    try {
      lock.exec("BEGIN IMMEDIATE");
      await expect(applyUpdate({ home, base, file })).rejects.toThrow(/update_busy/);
      await expect(rollbackUpdate({ home, base })).rejects.toThrow(/update_busy/);
      expect(existsSync(join(home, "releases"))).toBe(false);
    } finally {
      lock.close();
    }
  });

  it("preserves legacy lock markers and reports their path for both update commands", async () => {
    const { home, work, base } = await setup();
    const file = makeRelease(work, "1.0.0", { protocol: 99 });
    const path = join(home, "update.lock");
    writeFileSync(path, "legacy fixture");
    await expect(applyUpdate({ home, base, file })).rejects.toThrow(path);
    await expect(rollbackUpdate({ home, base })).rejects.toThrow(path);
    expect(readFileSync(path, "utf8")).toBe("legacy fixture");
    expect(existsSync(join(home, "releases"))).toBe(false);
  });
  it("keeps the configured endpoint selected before package acquisition", async () => {
    vi.stubEnv("CAFE_DAEMON", "");
    const { home, base, work } = await setup();
    const changed = await freePort();
    ports.push(changed);
    writeFileSync(join(home, "config.yml"), `port: ${changed}\n`);
    await expect(applyUpdate({ home, expectedEndpoint: base, file: makeRelease(work, "0.0.1"), healthTimeoutMs: 500 }))
      .rejects.toThrow(/update_endpoint_changed/);
    expect(existsSync(join(home, "current"))).toBe(false);
  });

  it("does not publish current when the configured endpoint changes during database backup", async () => {
    vi.stubEnv("CAFE_DAEMON", "");
    const { home, work } = await setup();
    setDiskSchema(home, 4);
    const changed = await freePort();
    ports.push(changed);
    const copy = fs.copyFileSync;
    const hook = vi.spyOn(fs, "copyFileSync").mockImplementation((from, to, mode) => {
      copy(from, to, mode);
      if (from === join(home, "cafe.db")) writeFileSync(join(home, "config.yml"), `port: ${changed}\n`);
    });
    syncBuiltinESMExports();
    try {
      await expect(applyUpdate({ home, file: makeRelease(work, "0.0.1"), healthTimeoutMs: 500 }))
        .rejects.toThrow(/update_endpoint_changed/);
      expect(existsSync(join(home, "current"))).toBe(false);
      expect(existsSync(join(home, "update.json"))).toBe(false);
    } finally { hook.mockRestore(); syncBuiltinESMExports(); }
  });

  it("does not switch rollback current when the configured endpoint changes during the final schema probe", async () => {
    vi.stubEnv("CAFE_DAEMON", "");
    const { home, base, work } = await setup();
    const old = makeRelease(work, "0.0.1");
    const next = makeRelease(work, "0.0.2", { bumpOnStart: 4 });
    await applyUpdate({ home, base, file: old, healthTimeoutMs: 8000 });
    await applyUpdate({ home, base, file: next, healthTimeoutMs: 8000 });
    const current = readlinkSync(join(home, "current"));
    const changed = await freePort();
    ports.push(changed);
    const exec = childProcess.execFileSync;
    let probes = 0;
    const hook = vi.spyOn(childProcess, "execFileSync").mockImplementation((file, ...args) => {
      const result = Reflect.apply(exec, childProcess, [file, ...args]);
      if (Array.isArray(args[0]) && args[0].includes("schema-version") && ++probes === 2) {
        writeFileSync(join(home, "config.yml"), `port: ${changed}\n`);
      }
      return result;
    });
    syncBuiltinESMExports();
    try {
      await expect(rollbackUpdate({ home, healthTimeoutMs: 500 })).rejects.toThrow(/update_endpoint_changed/);
      expect(probes).toBe(2);
      expect(readlinkSync(join(home, "current"))).toBe(current);
    } finally { hook.mockRestore(); syncBuiltinESMExports(); }
  });

  it("rolls back a configured endpoint candidate whose readiness redirects", async () => {
    vi.stubEnv("CAFE_DAEMON", "");
    const { home, work } = await setup();
    const old = await applyUpdate({ home, file: makeRelease(work, "0.0.1"), healthTimeoutMs: 8000 });
    expect(old).toMatchObject({ ok: true, to: "0.0.1" });
    const result = await applyUpdate({ home, file: makeRelease(work, "0.0.2", { snapshotRedirect: true }), healthTimeoutMs: 2000 });
    expect(result).toMatchObject({ ok: false, rolledBack: true });
    expect((await updateStatus(home)).running?.version).toBe("0.0.1");
  });

  it("applies a release, health-checks it, and records lastGood", async () => {
    const { home, work, base } = await setup();
    const old = makeRelease(work, "0.0.1", { probeMarker: true, retryableDrain: true });
    const first = await applyUpdate({ home, base, file: old, healthTimeoutMs: 8000 });
    expect(first.ok).toBe(true);
    expect(existsSync(join(home, "probe-wrote"))).toBe(false);
    expect(existsSync(join(home, "releases", "0.0.1", "probe-wrote"))).toBe(false);
    expect(first.health.version).toBe("0.0.1");
    expect(readUpdateState(home)).toMatchObject({ current: "0.0.1", lastGood: "0.0.1" });

    const next = makeRelease(work, "9.9.9");
    const r = await applyUpdate({ home, base, file: next, healthTimeoutMs: 8000 });
    expect(r.ok).toBe(true);
    expect(r.from).toBe("0.0.1");
    expect(r.drained).toEqual({ waitedMs: 2, openThreads: 2, retryable: ["fixture-thread"] });
    expect(r.health.version).toBe("9.9.9");
    const s = await updateStatus(home, base);
    expect(s.running?.version).toBe("9.9.9");
    expect(s.current).toBe("9.9.9");
    expect(s.lastGood).toBe("9.9.9");
  }, 30_000);

  it.each([
    { label: "non-2xx", status: 409, body: '{"waitedMs":0,"openThreads":0,"retryable":[]}' },
    { label: "redirect", status: 307, body: "" },
    { label: "broken JSON", status: 200, body: "{" },
    { label: "array", status: 200, body: "[]" },
    { label: "missing fields", status: 200, body: '{"waitedMs":0}' },
    { label: "invalid number", status: 200, body: '{"waitedMs":1e999,"openThreads":0,"retryable":[]}' },
    { label: "invalid ID", status: 200, body: '{"waitedMs":0,"openThreads":1,"retryable":[7]}' },
    { label: "malformed UTF-8", status: 200, body: Buffer.concat([
      Buffer.from('{"waitedMs":0,"openThreads":1,"retryable":["'), Buffer.from([0xff]), Buffer.from('"]}'),
    ]) },
    { label: "duplicate field", status: 200, body: '{"waitedMs":0,"openThreads":2,"openThreads":0,"retryable":[]}' },
    { label: "duplicate IDs", status: 200, body: '{"waitedMs":0,"openThreads":2,"retryable":["T1","T1"]}' },
    { label: "missing retryable IDs", status: 200, body: '{"waitedMs":0,"openThreads":1,"retryable":[]}' },
    { label: "oversize stream", status: 200, body: `{"waitedMs":0,"openThreads":0,"retryable":[],"padding":"${"x".repeat(MAX_HTTP_JSON_BYTES)}"}`, keepOpen: true },
    { label: "lost connection", status: 0, body: "" },
  ])("does not publish after a failed drain ($label)", async ({ status, body, keepOpen }) => {
    const home = mkdtempSync(join(tmpdir(), "cafe-update-drain-"));
    homes.push(home);
    const work = join(home, "fixture");
    const old = join(home, "releases", "0.0.1");
    mkdirSync(old, { recursive: true });
    const current = join(home, "current");
    const state = join(home, "update.json");
    symlinkSync(old, current);
    writeFileSync(state, '{"current":"0.0.1","lastGood":"0.0.1","updatedAt":1,"log":[]}');
    const before = readFileSync(state);
    setDiskSchema(home, 4);
    const requests: string[] = [];
    let responseClosed = false;
    const listener = createHttpServer((req, res) => {
      const route = req.url ?? "";
      requests.push(route);
      if (route === "/api/health" && !requests.includes("/api/shutdown")) {
        res.end(JSON.stringify({ homeId: homeId(home), pid: process.pid, version: "0.0.1" }));
      } else if (route === "/api/drain") {
        if (!status) return req.socket.destroy();
        res.writeHead(status, status === 307 ? { location: "/unexpected" } : { "content-type": "application/json" });
        res.write(body.slice(0, 20));
        if (keepOpen) {
          res.once("close", () => { responseClosed = true; });
          res.write(body.slice(20));
        } else res.end(body.slice(20));
      } else {
        res.writeHead(503).end();
      }
    }).listen(0, "127.0.0.1");
    await once(listener, "listening");
    const { port } = listener.address() as { port: number };
    const base = `http://127.0.0.1:${port}`;
    writeFileSync(join(home, "config.yml"), `port: ${port}\n`);
    let pending: Promise<unknown> | undefined;
    try {
      const file = makeRelease(work, "9.9.9");
      pending = applyUpdate({ home, base, file, drainTimeoutMs: 0, healthTimeoutMs: 100 }).catch((error: unknown) => error);
      if (keepOpen) {
        await waitFor(() => requests.includes("/api/drain"));
        await waitFor(() => responseClosed, 3000); // stop reading before the 5 s exchange timeout
      }
      const outcome = await pending;
      expect(requests).not.toContain("/api/shutdown");
      expect(requests).not.toContain("/unexpected");
      expect(outcome).toMatchObject({ message: expect.stringMatching(/update_drain_unconfirmed.*may still be draining/) });
      expect(readlinkSync(current)).toBe(old);
      expect(readFileSync(state)).toEqual(before);
      expect(existsSync(join(home, "releases", "9.9.9"))).toBe(false);
      expect(existsSync(join(home, "backups"))).toBe(false);
    } finally {
      listener.closeAllConnections();
      await new Promise<void>((resolve) => listener.close(() => resolve()));
      await pending;
    }
  });

  it("rolls back automatically when the new release never becomes healthy", async () => {
    const { home, work, base } = await setup();
    await applyUpdate({ home, base, file: makeRelease(work, "0.0.1"), healthTimeoutMs: 8000 });
    const bad = makeRelease(work, "9.9.8", { failStart: true });
    const r = await applyUpdate({ home, base, file: bad, healthTimeoutMs: 2500 });
    expect(r.ok).toBe(false);
    expect(r.rolledBack).toBe(true);
    expect(r.health.ok).toBe(false);
    const s = await updateStatus(home, base);
    expect(s.running?.version).toBe("0.0.1");
    expect(s.current).toBe("0.0.1");
    expect(s.lastGood).toBe("0.0.1");
    expect(s.log.some((e) => e.action === "apply" && !e.ok)).toBe(true);
  }, 30_000);

  it.each(["recorded", "legacy"])("rolls back on demand to the previous healthy release (%s state)", async (stateFormat) => {
    const { home, work, base } = await setup();
    await applyUpdate({ home, base, file: makeRelease(work, "0.0.1"), healthTimeoutMs: 8000 });
    await applyUpdate({ home, base, file: makeRelease(work, "0.0.2"), healthTimeoutMs: 8000 });
    if (stateFormat === "legacy") {
      const { previousGood: _omit, ...state } = readUpdateState(home);
      state.log.push({ at: Date.now(), action: "apply", ok: false, from: "0.0.2", to: "0.0.3" });
      writeFileSync(join(home, "update.json"), JSON.stringify(state));
    }
    const r = await rollbackUpdate({ home, base, healthTimeoutMs: 8000 });
    expect(r.ok).toBe(true);
    expect(r.from).toBe("0.0.2");
    expect(r.to).toBe("0.0.1");
    expect((await updateStatus(home, base)).running?.version).toBe("0.0.1");
  }, 30_000);

  // #319 v17 §3.E: the daemon is stopped and the old schema is still on disk — copy it before new code
  // can migrate it, and refuse a rollback whose release cannot open the current schema.
  it("copies cafe.db before switching releases, and refuses a rollback older than the schema", async () => {
    const { home, work, base } = await setup();
    // A genuine SQLite header so the offline preflight reads the same fact as daemon startup.
    setDiskSchema(home, 4);
    const before = readFileSync(join(home, "cafe.db"));
    const first = await applyUpdate({ home, base, file: makeRelease(work, "0.0.1", { schema: 4 }), healthTimeoutMs: 8000 });
    expect(first.ok).toBe(true);
    expect(first.backup).toBe(join(home, "backups", "0.0.1-pre-update"));
    expect(readFileSync(join(first.backup!, "cafe.db"))).toEqual(before);
    setDiskSchema(home, 9);
    await expect(rollbackUpdate({ home, base, healthTimeoutMs: 2000 })).rejects.toThrow(/older release cannot open it/);
    expect((await updateStatus(home, base)).running?.version).toBe("0.0.1");
  }, 30_000);

  it("excludes a competing writer during backup and current publication, then hands off to startup", async () => {
    const { home, work, base } = await setup();
    setDiskSchema(home, 4);
    const version = "1.0.0";
    const file = makeRelease(work, version, { schema: 4, managed: true });
    const observations: Array<[string, boolean]> = [];
    const copy = fs.copyFileSync;
    const rename = fs.renameSync;
    const copyHook = vi.spyOn(fs, "copyFileSync").mockImplementation((from, to, mode) => {
      if (from === join(home, "cafe.db")) observations.push(["backup", daemonLeaseFree(home)]);
      return copy(from, to, mode);
    });
    const renameHook = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (to === join(home, "releases", version)) observations.push(["artifact", daemonLeaseFree(home)]);
      if (to === join(home, "current")) observations.push(["publish", daemonLeaseFree(home)]);
      return rename(from, to);
    });
    syncBuiltinESMExports();
    try {
      const result = await applyUpdate({ home, base, file, healthTimeoutMs: 8000 });
      // The fixture must take the real writer lease before it can become healthy.
      expect(result).toMatchObject({ ok: true, backup: join(home, "backups", `${version}-pre-update`) });
      expect(observations).toEqual([["artifact", false], ["backup", false], ["publish", false]]);
      expect(daemonLeaseFree(home)).toBe(false);
    } finally {
      copyHook.mockRestore();
      renameHook.mockRestore();
      syncBuiltinESMExports();
    }
  }, 30_000);

  it("refuses to switch an offline migrated home to an older schema", async () => {
    const { home, work, base } = await setup();
    await applyUpdate({ home, base, file: makeRelease(work, "0.0.1", { schema: 8 }), healthTimeoutMs: 8000 });
    setDiskSchema(home, 8);
    await applyUpdate({ home, base, file: makeRelease(work, "0.0.2", { schema: 12 }), healthTimeoutMs: 8000 });
    setDiskSchema(home, 12);
    await fetch(`${base}/api/shutdown`, { method: "POST" });
    await waitFor(async () => !(await updateStatus(home, base)).running);
    const entry = pathToFileURL(join(import.meta.dirname, "../packages/cli/src/update.ts")).href;
    const failure = execFileSync(process.execPath, ["--input-type=module", "-e", `
      import { rollbackUpdate } from ${JSON.stringify(entry)};
      import { join } from "node:path";
      try { await rollbackUpdate({ home: ".", base: process.argv[1], serviceJobOptions: {
        platform: "darwin", accountHome: process.cwd(), lockDir: join(process.cwd(), "service-locks"), label: "dev.cafe.round111-test", runner: (${absentJob.toString()})
      } }); }
      catch (error) { console.log(error.message); }
    `, base], { cwd: home, encoding: "utf8" });
    expect(failure).toMatch(/schema 12.*at most 8/);
    expect((await updateStatus(home, base)).currentTarget).toBe(join(home, "releases", "0.0.2"));
    expect(readUpdateState(home)).toMatchObject({ current: "0.0.2", lastGood: "0.0.2", previousGood: "0.0.1" });
  }, 30_000);

  it("rejects different payload bytes for an installed version before drain or shutdown", async () => {
    const { home, work, base } = await setup();
    const version = "1.0.0";
    const original = makeRelease(work, version, { webPayload: "original\n" });
    const nextWork = join(work, "repack");
    const replacement = makeRelease(nextWork, version, { webPayload: "replacement\n" });
    expect(readFileSync(join(nextWork, `rel-${version}`, "package", "bin", "cafe.js"))).toEqual(
      readFileSync(join(work, `rel-${version}`, "package", "bin", "cafe.js")),
    );
    setDiskSchema(home, 4);
    const first = await applyUpdate({ home, base, file: original, healthTimeoutMs: 8000 });
    expect(first.ok).toBe(true);
    const payload = join(home, "releases", version, "web", "index.html");
    const current = join(home, "current");
    const target = readlinkSync(current);
    const pointerInode = lstatSync(current).ino;
    const state = readFileSync(join(home, "update.json"));
    const backup = readFileSync(join(first.backup!, "cafe.db"));
    const requests = vi.spyOn(globalThis, "fetch");
    try {
      await expect(applyUpdate({ home, base, file: replacement, healthTimeoutMs: 8000 })).rejects.toThrow(/release_conflict/);
      expect(requests.mock.calls.filter(([url]) => /\/api\/(drain|shutdown)$/.test(String(url)))).toEqual([]);
    } finally {
      requests.mockRestore();
    }
    expect(readFileSync(payload, "utf8")).toBe("original\n");
    expect(readlinkSync(current)).toBe(target);
    expect(lstatSync(current).ino).toBe(pointerInode);
    expect(readFileSync(join(home, "update.json"))).toEqual(state);
    expect(readFileSync(join(first.backup!, "cafe.db"))).toEqual(backup);
    expect(readdirSync(join(home, "backups"))).toEqual([`${version}-pre-update`]);
  }, 30_000);

  it("extracts the checksum-verified snapshot after the input archive is replaced", async () => {
    const { home, work, base } = await setup();
    const version = "1.0.0";
    const file = makeRelease(work, version, { webPayload: "verified\n" });
    const replacement = makeRelease(join(work, "repack"), version, { webPayload: "refreshed\n" });
    const sha256 = createHash("sha256").update(readFileSync(file)).digest("hex");
    const originalExec = execFileSync;
    let archiveUsed: string | undefined;
    const tar = vi.spyOn(childProcess, "execFileSync").mockImplementation((command, args, options) => {
      if (command === "tar" && args?.[0] === "-xzf") {
        archiveUsed = args[1];
        expect(maintenancePathInside(home, args[3])).toBe(false);
        expect(existsSync(join(home, "releases", version))).toBe(false);
        renameSync(replacement, file);
      }
      return originalExec(command, args ?? [], options ?? {});
    });
    syncBuiltinESMExports();
    try {
      expect(await applyUpdate({ home, base, file, sha256, healthTimeoutMs: 8000 })).toMatchObject({ ok: true });
    } finally {
      tar.mockRestore();
      syncBuiltinESMExports();
    }
    expect(readFileSync(join(home, "releases", version, "web", "index.html"), "utf8")).toBe("verified\n");
    expect(archiveUsed).toBeDefined();
    expect(archiveUsed).not.toBe(file);
    expect(existsSync(archiveUsed!)).toBe(false);
    expect(readdirSync(join(home, "releases"))).toEqual([version]);
  }, 30_000);

  it.each(["--version", "protocol-version"])("refuses a packaged asset changed by the %s probe", async (probe) => {
    const { home, work, base } = await setup();
    const version = "1.0.0";
    const file = makeRelease(work, version);
    const originalExec = execFileSync;
    const probeHook = vi.spyOn(childProcess, "execFileSync").mockImplementation((command, args, options) => {
      const result = originalExec(command, args ?? [], options ?? {});
      if (command === process.execPath && args?.[1] === probe) {
        writeFileSync(join(args[0]!, "../../web/index.html"), "probe changed an asset\n");
      }
      return result;
    });
    syncBuiltinESMExports();
    try {
      await expect(applyUpdate({ home, base, file, healthTimeoutMs: 8000 })).rejects.toThrow(/bad_package/);
    } finally {
      probeHook.mockRestore();
      syncBuiltinESMExports();
    }
    expect(existsSync(join(home, "releases", version))).toBe(false);
    expect(existsSync(join(home, "current"))).toBe(false);
  }, 30_000);

  it("refuses a staging copy that changed before it can become selectable", async () => {
    const { home, work, base } = await setup();
    const version = "1.0.0";
    const file = makeRelease(work, version);
    const copy = fs.cpSync;
    const copyHook = vi.spyOn(fs, "cpSync").mockImplementation((from, to, options) => {
      copy(from, to, options);
      if (typeof to === "string" && to.startsWith(join(home, "releases", ".staging-"))) {
        writeFileSync(join(to, "web", "index.html"), "copy changed an asset\n");
      }
    });
    syncBuiltinESMExports();
    try {
      await expect(applyUpdate({ home, base, file, healthTimeoutMs: 8000 })).rejects.toThrow(/bad_package/);
    } finally {
      copyHook.mockRestore();
      syncBuiltinESMExports();
    }
    expect(readdirSync(join(home, "releases"))).toEqual([]);
    expect(existsSync(join(home, "current"))).toBe(false);
  }, 30_000);

  it("refuses a private release that changed after preflight, even before pointer publication", async () => {
    const { home, work, base } = await setup();
    setDiskSchema(home, 4);
    const file = makeRelease(work, "1.0.0");
    const request = globalThis.fetch;
    let changed = false;
    const fetchHook = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      if (!changed && String(input) === `${base}/api/health`) {
        const releases = join(home, "releases");
        const staged = readdirSync(releases).find((name) => name.startsWith(".staging-"))!;
        writeFileSync(join(releases, staged, "web", "index.html"), "updated after preflight\n");
        changed = true;
      }
      return request(input, init);
    });
    try {
      await expect(applyUpdate({ home, base, file, healthTimeoutMs: 8000 })).rejects.toThrow(/bad_package/);
    } finally {
      fetchHook.mockRestore();
    }
    expect(changed).toBe(true);
    expect(existsSync(join(home, "current"))).toBe(false);
    expect(existsSync(join(home, "backups", "1.0.0-pre-update"))).toBe(false);
    expect(readUpdateState(home).pending).toBeUndefined();
    expect(readdirSync(join(home, "releases"))).toEqual([]);
    expect(daemonLeaseFree(home)).toBe(true);
  }, 30_000);

  it.each(["mode", "kind", "extra entry", "hard link"])("rejects a release tree with a changed %s", async (difference) => {
    const { home, work, base } = await setup();
    const version = "1.0.0";
    const file = makeRelease(work, version, { webLink: true });
    const path = join(home, "releases", version);
    mkdirSync(path, { recursive: true });
    execFileSync("tar", ["-xzf", file, "-C", path, "--strip-components=1"]);
    chmodSync(path, 0o700);
    const link = join(path, "web", "link.html");
    if (difference === "mode") chmodSync(join(path, "dist", "cli.js"), 0o755);
    if (difference === "kind") {
      rmSync(link);
      writeFileSync(link, "<title>cafe</title>\n");
    }
    if (difference === "extra entry") mkdirSync(join(path, "extra"));
    if (difference === "hard link") {
      const asset = join(path, "web", "index.html");
      const outside = join(work, "outside.html");
      renameSync(asset, outside);
      fs.linkSync(outside, asset);
    }
    const inode = lstatSync(path).ino;
    await expect(applyUpdate({ home, base, file, healthTimeoutMs: 8000 })).rejects.toThrow(/release_conflict/);
    expect(lstatSync(path).ino).toBe(inode);
    expect(readUpdateState(home).current).toBeUndefined();
  }, 30_000);

  it.each(["file", "dangling link"])("preserves an occupied release path containing a %s", async (kind) => {
    const { home, work, base } = await setup();
    const version = "1.0.0";
    const path = join(home, "releases", version);
    mkdirSync(join(home, "releases"));
    if (kind === "file") writeFileSync(path, "fixture\n");
    else symlinkSync("missing", path);
    const inode = lstatSync(path).ino;
    await expect(applyUpdate({ home, base, file: makeRelease(work, version), healthTimeoutMs: 8000 })).rejects.toThrow(/release_conflict/);
    expect(lstatSync(path).ino).toBe(inode);
    expect(readUpdateState(home).current).toBeUndefined();
  }, 30_000);

  it("keeps the pre-migration backup when the target package is reapplied", async () => {
    const { home, work, base } = await setup();
    await applyUpdate({ home, base, file: makeRelease(work, "0.0.1", { schema: 8 }), healthTimeoutMs: 8000 });
    setDiskSchema(home, 8);
    const next = makeRelease(work, "0.0.2", { schema: 12, webLink: true });
    const migration = await applyUpdate({ home, base, file: next, healthTimeoutMs: 8000 });
    const installed = join(home, "releases", "0.0.2");
    const inode = lstatSync(installed).ino;
    const originalBackup = readFileSync(join(migration.backup!, "cafe.db"));
    setDiskSchema(home, 12);
    const repeat = await applyUpdate({ home, base, file: next, healthTimeoutMs: 8000 });
    expect(repeat.ok).toBe(true);
    expect(lstatSync(installed).ino).toBe(inode);
    expect(readlinkSync(join(installed, "web", "link.html"))).toBe("index.html");
    expect(readFileSync(join(migration.backup!, "cafe.db"))).toEqual(originalBackup);
    expect(repeat.backup).not.toBe(migration.backup);
    expect(diskSchema(join(migration.backup!, "cafe.db"))).toBe(8);
    expect(diskSchema(join(repeat.backup!, "cafe.db"))).toBe(12);
    await expect(rollbackUpdate({ home, base, healthTimeoutMs: 8000 })).rejects.toThrow(migration.backup!);
  }, 30_000);

  it("refuses an automatic fallback the old release cannot open, instead of leaving an unstartable Home", async () => {
    const { home, work, base } = await setup();
    await applyUpdate({ home, base, file: makeRelease(work, "0.0.1", { schema: 12 }), healthTimeoutMs: 8000 });
    // The candidate commits a local-collection policy (schema 13) and then fails its health check.
    setDiskSchema(home, 12);
    const candidate = makeRelease(work, "0.0.2", { schema: 13, bumpOnStart: 13, failStart: true });
    const r = await applyUpdate({ home, base, file: candidate, healthTimeoutMs: 2500 });
    expect(r.ok).toBe(false);
    expect(r.rolledBack).toBe(false);
    expect(r.warning).toMatch(/schema_too_new:.*schema 13.*at most 12/);
    // The candidate stays current; the old release is never switched in.
    expect(readUpdateState(home).current).toBe("0.0.2");
    expect(readUpdateState(home).pending).toBeUndefined();
    expect((await updateStatus(home, base)).currentTarget).toBe(join(home, "releases", "0.0.2"));
    expect(r.backup).toBe(join(home, "backups", "0.0.2-pre-update"));
  }, 30_000);

  it("falls back to the last healthy release when a live candidate fails the snapshot check", async () => {
    const { home, work, base } = await setup();
    await applyUpdate({ home, base, file: makeRelease(work, "0.0.1", { schema: 12 }), healthTimeoutMs: 8000 });
    setDiskSchema(home, 12);
    const r = await applyUpdate({ home, base, file: makeRelease(work, "0.0.2", { schema: 13, failSnapshot: true }), healthTimeoutMs: 2500 });
    expect(r.health.error).toMatch(/snapshot returned HTTP 503/);
    expect(r.rolledBack).toBe(true);
    expect(readUpdateState(home).current).toBe("0.0.1");
    expect((await updateStatus(home, base)).running?.version).toBe("0.0.1");
  }, 30_000);

  it.each(["explicit", "automatic"] as const)("rechecks schema when the candidate commits during %s rollback shutdown", async (mode) => {
    const { home, work, base } = await setup();
    await applyUpdate({ home, base, file: makeRelease(work, "0.0.1", { schema: 12 }), healthTimeoutMs: 8000 });
    setDiskSchema(home, 12);
    const candidate = makeRelease(work, "0.0.2", { schema: 13, bumpOnShutdown: 13, failSnapshot: mode === "automatic" });
    const applied = await applyUpdate({ home, base, file: candidate, healthTimeoutMs: mode === "explicit" ? 8000 : 2500 });
    if (mode === "explicit") {
      expect(applied.ok).toBe(true);
      expect(diskSchema(join(home, "cafe.db"))).toBe(12);
      await expect(rollbackUpdate({ home, base, healthTimeoutMs: 8000 })).rejects.toThrow(/schema_too_new:.*schema 13.*at most 12/);
    } else {
      expect(applied.health.error).toMatch(/snapshot returned HTTP 503/);
      expect(applied.rolledBack).toBe(false);
      expect(applied.warning).toMatch(/schema_too_new:.*schema 13.*at most 12/);
    }
    expect(diskSchema(join(home, "cafe.db"))).toBe(13);
    expect((await updateStatus(home, base)).currentTarget).toBe(join(home, "releases", "0.0.2"));
    expect(readUpdateState(home)).toMatchObject({ current: "0.0.2" });
    expect(readUpdateState(home).pending).toBeUndefined();
  }, 30_000);

  it.each(["restart", "already-online", "unacknowledged", "wrong-ack", "occupied", "snapshot-fails", "snapshot-interrupted"] as const)("managed schema fence: %s", async (scenario) => {
    const { home, work, base, port } = await setup();
    const opts = isolatedJob(home);
    const job = serviceJob(home, opts)!;
    const oldVersion = "1.0.0", candidateVersion = "1.0.1";
    const old = makeRelease(work, oldVersion, { managed: true, schema: 12 });
    const candidate = makeRelease(work, candidateVersion, {
      managed: true, schema: 13, bumpOnShutdown: 13, rejectShutdownAck: scenario === "unacknowledged",
      wrongShutdownPid: scenario === "wrong-ack", neverReady: scenario === "snapshot-fails", snapshotInterrupted: scenario === "snapshot-interrupted",
    });
    const current = join(home, "current");
    const bin = join(current, "bin", "cafe.js");
    const definition = serviceFile({ platform: "darwin", node: process.execPath, bin, cafeHome: home, path: "/usr/bin:/bin", home, label: opts.label });
    mkdirSync(join(job.file, ".."), { recursive: true });
    writeFileSync(job.file, definition.content);
    const oldDir = join(home, "releases", oldVersion);
    mkdirSync(oldDir, { recursive: true });
    execFileSync("tar", ["-xzf", old, "-C", oldDir, "--strip-components=1"]);
    symlinkSync(oldDir, current, "dir");
    setDiskSchema(home, 12);
    writeFileSync(join(home, "update.json"), JSON.stringify({ current: oldVersion, lastGood: oldVersion, previousGood: "0.9.9", updatedAt: 1, log: [] }));
    const starts: ChildProcess[] = [];
    const closed: Promise<unknown>[] = [];
    const other = createHttpServer((_req, res) => res.writeHead(404).end());
    let kickstarts = 0;
    const launch = () => {
      const child = spawn(process.execPath, [bin, "daemon", "run"], {
        env: { ...process.env, CAFE_HOME: home, CAFE_TEST_MANAGED_LAUNCH: String(starts.length + 1) }, stdio: "ignore",
      });
      closed.push(once(child, "close").catch((error: Error) => error));
      starts.push(child);
      if (scenario === "occupied" && starts.length === 2) child.once("exit", () => other.listen(port, "127.0.0.1"));
    };
    const runner: ServiceJobRunner = (cmd) => {
      if (cmd[1] === "print" && cmd[2] === job.domain) return { ok: true, stdout: "domain", stderr: "" };
      if (cmd[1] === "print-disabled" && cmd[2] === job.domain) {
        if (scenario === "already-online" && starts.length === 2) launch();
        return { ok: true, stdout: "disabled services = {\n}", stderr: "" };
      }
      const child = starts.at(-1);
      const active = child && child.exitCode === null && child.signalCode === null;
      if (cmd[1] === "print" && cmd[2] === `${job.domain}/${job.label}`) {
        return { ok: true, stderr: "", stdout: `${active ? `state = running\npid = ${child.pid}` : "state = not running"}\nprogram = ${process.execPath}\narguments = {\n\t${process.execPath}\n\t${bin}\n\tdaemon\n\trun\n}\npath = ${job.file}\nCAFE_HOME => ${home}` };
      }
      if (cmd[1] === "kickstart" && cmd[2] === `${job.domain}/${job.label}` && !active) {
        kickstarts++;
        launch();
        return { ok: true, stdout: "", stderr: "" };
      }
      return { ok: false, stdout: "", stderr: `unexpected command: ${cmd.join(" ")}` };
    };
    try {
      launch();
      await waitFor(async () => (await updateStatus(home, base)).running?.pid === starts[0].pid);
      const result = await applyUpdateRaw({ home, base, file: candidate, healthTimeoutMs: 2200, serviceJobOptions: { ...opts, runner } });
      expect(result).toMatchObject({ ok: false, rolledBack: false, health: { error: "snapshot returned HTTP 503" } });
      expect(result.warning).toMatch(/schema_too_new:.*schema 13.*at most 12/);
      expect(readUpdateState(home)).toMatchObject({ current: candidateVersion, lastGood: oldVersion, previousGood: "0.9.9" });
      expect(readUpdateState(home).pending).toBeUndefined();
      expect(result.backup).toBeDefined();
      expect(diskSchema(join(result.backup!, "cafe.db"))).toBe(12);
      expect(diskSchema(join(home, "cafe.db"))).toBe(13);
      expect(readFileSync(job.file, "utf8")).toBe(definition.content);
      const status = await updateStatus(home, base);
      expect(status.currentTarget).toBe(join(home, "releases", candidateVersion));
      if (scenario === "unacknowledged" || scenario === "wrong-ack" || scenario === "occupied") {
        expect(result.warning).toContain(scenario === "occupied" ? "not verified online" : "shutdown was not acknowledged");
        expect(starts).toHaveLength(2);
        expect(kickstarts).toBe(1);
        expect(status.running).toBeFalsy();
      } else {
        expect(starts).toHaveLength(3);
        expect(kickstarts).toBe(scenario === "already-online" ? 1 : 2);
        expect(starts[2].pid).not.toBe(starts[1].pid);
        expect(status.running).toMatchObject({ version: candidateVersion, pid: starts[2].pid });
        if (scenario === "snapshot-fails" || scenario === "snapshot-interrupted") expect(result.warning).toContain("not verified online");
        else expect(result.warning).toContain(`is online (PID ${starts[2].pid})`);
      }
    } finally {
      for (const child of starts.filter((p) => p.exitCode === null && p.signalCode === null)) child.kill();
      await Promise.all(closed);
      if (other.listening) {
        other.closeAllConnections();
        await new Promise<void>((resolve) => other.close(() => resolve()));
      }
    }
  }, 25_000);

  it("rejects a bad package name, a wrong checksum and a protocol mismatch", async () => {
    const { home, work, base } = await setup();
    await expect(applyUpdate({ home, base, file: makeRelease(work, "1.0.0", { name: "evil" }) })).rejects.toThrow(/bad_package/);
    await expect(applyUpdate({ home, base, file: makeRelease(work, "1.0.1"), sha256: "0".repeat(64) })).rejects.toThrow(/checksum_mismatch/);
    await expect(applyUpdate({ home, base, file: makeRelease(work, "1.0.2", { protocol: 99 }) })).rejects.toThrow(/protocol_mismatch/);
    expect(existsSync(join(home, "releases"))).toBe(false);
    expect(readUpdateState(home).current).toBeUndefined();
  }, 30_000);
});

describe("daemon drain (#27)", () => {
  it("refuses new Orders while draining and reports still-open threads as retryable", async () => {
    const d = await startDaemon("pc1", { mode: "root" });
    const b = await barista(d.addr, identity("slow"), async (h) => {
      await h.ack();
      await new Promise((r) => setTimeout(r, 1200));
      await h.reply("done");
    });
    const c = await customer(d.addr);
    try {
      const res = await c.ask({ body: "hi", to: "slow" });
      await waitFor(() => d.daemon.thread(res.threadId)?.meta.status === "working");
      const drained = await d.daemon.drain(200);
      expect(drained.openThreads).toBe(1);
      expect(drained.retryable).toContain(res.threadId);
      const h = (await (await fetch(`http://${d.addr}/api/health`)).json()) as { draining?: boolean };
      expect(h.draining).toBe(true);
      await expect(c.ask({ body: "again" })).rejects.toThrow(/draining/);
      await untilClosed(c, res.threadId, res.orderId);
    } finally {
      await b.client.close();
      await c.close();
      await d.stop();
    }
  }, 15_000);

  it("releases the Home maintenance lock when the service job is already busy", async () => {
    const { home, work } = await setup();
    const label = process.platform === "darwin" ? "dev.cafe.round110-test" : "cafe-round110-test.service";
    const opts = { accountHome: home, lockDir: join(home, "service-locks"), label };
    const job = serviceJob(home, opts)!;
    const held = lockServiceJob(job, opts);
    try {
      await expect(applyUpdateRaw({ home, base: "http://127.0.0.1:1", file: makeRelease(work, "1.0.0"), serviceJobOptions: opts })).rejects.toThrow(/service_job_busy/);
      // The Home maintenance lock must not be left behind by the failed job-lock acquisition.
      acquireMaintenanceLock(home)();
    } finally {
      held.release();
    }
  });

  it("refuses to update a port answered by another Home's daemon", async () => {
    const { home, work, base, port } = await setup();
    const server = createHttpServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, host: "other", homeId: "another-home", version: "9.9.9" }));
    });
    await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
    try {
      await expect(applyUpdate({ home, base, file: makeRelease(work, "1.0.0") })).rejects.toThrow(/daemon_foreign/);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    expect(existsSync(join(home, "releases"))).toBe(false);
  });

  it("refuses to apply while another Home owns the service job", async () => {
    const { home, work, base } = await setup();
    const opts = isolatedJob(home);
    const file = join(home, "Library", "LaunchAgents", `${opts.label}.plist`);
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, `<key>CAFE_HOME</key><string>/someone/else</string>`);
    await expect(applyUpdateRaw({
      home, base, file: makeRelease(work, "1.0.0"), serviceJobOptions: opts,
    })).rejects.toThrow(/service_job_foreign/);
    expect(existsSync(join(home, "releases"))).toBe(false);
  });

  it("requires affirmative job absence before applying without an installed definition", async () => {
    const { home, work, base } = await setup();
    await expect(applyUpdateRaw({
      home, base, file: makeRelease(work, "1.0.0"),
      serviceJobOptions: {
        ...isolatedJob(home),
        runner: () => ({ ok: false, stdout: "", stderr: "manager unavailable" }),
      },
    })).rejects.toThrow(/service_job_unknown/);
    expect(existsSync(join(home, "releases"))).toBe(false);
  });

  it("reports rollback failure when neither the managed candidate nor the old service starts", async () => {
    const { home, work, base } = await setup();
    const label = "dev.cafe.round111-test";
    const file = join(home, "Library", "LaunchAgents", `${label}.plist`);
    const oldBin = join(home, "releases", "0.0.1", "bin", "cafe.js");
    mkdirSync(join(oldBin, ".."), { recursive: true });
    writeFileSync(oldBin, "// old\n");
    writeFileSync(join(home, "update.json"), JSON.stringify({ current: "0.0.1", lastGood: "0.0.1", updatedAt: 1, log: [] }));
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, `<key>ProgramArguments</key><array><string>/opt/node</string><string>${oldBin}</string></array><key>EnvironmentVariables</key><dict><key>CAFE_HOME</key><string>${home}</string></dict><key>PATH</key><string>/usr/bin</string>`);
    let starts = 0;
    const runner = (cmd: string[]) => {
      if (cmd[1] === "print" && cmd[2]?.split("/").length === 2) return { ok: true, stdout: "domain", stderr: "" };
      if (cmd[1] === "print") return { ok: false, stdout: "", stderr: "Could not find service" };
      if (cmd[1] === "bootout") return { ok: true, stdout: "", stderr: "" };
      if (cmd[1] === "bootstrap" || cmd[1] === "kickstart") {
        starts++;
        return { ok: false, stdout: "", stderr: "test manager refused start" };
      }
      return { ok: false, stdout: "", stderr: "unexpected command" };
    };
    const r = await applyUpdateRaw({
      home, base, file: makeRelease(work, "9.9.9"), healthTimeoutMs: 1200,
      serviceJobOptions: { platform: "darwin", accountHome: home, lockDir: join(home, "service-locks"), label, runner },
    });
    expect(starts).toBe(2);
    expect(r.ok).toBe(false);
    expect(r.health.error).toMatch(/test manager refused start/);
    expect(r.warning).toMatch(/rollback health:.*test manager refused start/);
    expect(r.rolledBack).toBe(false);
  });
});