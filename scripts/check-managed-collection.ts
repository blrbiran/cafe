import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout } from "node:timers/promises";
import { orderReplyView, type ThreadEnvelope } from "@cafe/protocol";
import { CafeClient } from "@cafe/protocol/client";
import { PROTOCOL_VERSION } from "@cafe/protocol/version";
import { backupDatabase } from "../packages/cli/src/database-backup.ts";
import { defaultRunner, lockServiceJob, observeServiceJob, serviceJob } from "../packages/cli/src/service-job.ts";
import { serviceFile } from "../packages/cli/src/service.ts";
import { applyUpdate, currentTarget, readUpdateState, rollbackUpdate, switchCurrent } from "../packages/cli/src/update.ts";
import { homeId } from "../packages/daemon/src/config.ts";

// Use trusted scratch packages built with the literal loopback bind from the drill design.
const [olderFile, olderHash, candidateFile, candidateHash, extra] = process.argv.slice(2);
assert(process.platform === "darwin" && olderFile && olderHash && candidateFile && candidateHash && !extra,
  "usage on macOS: node scripts/check-managed-collection.ts <older.tgz> <sha256> <candidate.tgz> <sha256>");
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "cafe-managed-collection-")));
const domain = `gui/${process.getuid?.()}`;
assert(defaultRunner(["launchctl", "print", domain]).ok, `no accessible launchd GUI domain ${domain}`);

const cleanups: Array<() => void | Promise<void>> = [];
const token = randomUUID();
const jsonHeaders = { authorization: `Bearer ${token}`, "content-type": "application/json", "x-cafe-order-owner": randomBytes(32).toString("hex") };
const exact = ({ threadId, orderId }: { threadId: string; orderId: string }) => `/api/threads/${threadId}/result?orderId=${orderId}`;
type Result = { status: string; replies: { text: string }[] };
type Health = { version: string; pid: number; homeId: string; schema: { version: number }; features: string[] };

function packageFixture(file: string, hash: string, ceiling: number) {
  file = resolve(file);
  assert.equal(createHash("sha256").update(readFileSync(file)).digest("hex"), hash);
  const directory = join(scratch, `package-${ceiling}`);
  const probeHome = join(scratch, `package-probe-${ceiling}`);
  mkdirSync(directory);
  mkdirSync(probeHome);
  execFileSync("tar", ["-xzf", file, "-C", directory, "--strip-components=1"]);
  const cli = (command: string) => execFileSync(process.execPath, [join(directory, "bin", "cafe.js"), command], {
    cwd: probeHome, env: { ...process.env, CAFE_HOME: probeHome, CAFE_DAEMON: "", CAFE_TOKEN: "", CAFE_DISCOVERY: "0" },
    encoding: "utf8", timeout: 5000,
  }).trim();
  const version = cli("--version");
  assert.match(version, /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/);
  assert.equal(cli("protocol-version"), String(PROTOCOL_VERSION));
  assert.equal(cli("schema-version"), String(ceiling));
  return { directory, hash, file, version };
}

function databaseFacts(home: string, selection?: { threadId: string; orderId: string }) {
  const db = new DatabaseSync(join(home, "cafe.db"), { readOnly: true });
  try {
    db.exec("BEGIN");
    const schema = Number(db.prepare("PRAGMA user_version").get()!.user_version);
    const rows = db.prepare("SELECT json FROM events ORDER BY thread_id, seq").all();
    if (selection) {
      const events = db.prepare("SELECT json FROM events WHERE thread_id = ? AND order_id = ? ORDER BY seq")
        .all(selection.threadId, selection.orderId)
        .map((row) => (JSON.parse(String(row.json)) as ThreadEnvelope).event);
      assert(events.some((event) => (event.type === "order.created" || event.type === "order.routed") && event.collectionPolicy?.version === "local-collection-v1"));
      const close = events.findIndex((event) => event.type === "order.closed");
      assert(close >= 0);
      const finals = events.slice(0, close).flatMap((event) => {
        const reply = orderReplyView(event);
        return reply?.final ? [reply.text] : [];
      });
      assert.deepEqual(finals, ["fast", "slow"]);
    }
    return { schema, events: createHash("sha256").update(JSON.stringify(rows)).digest("hex"), count: rows.length };
  } finally { db.close(); }
}

async function listen(server: Server) {
  await new Promise<void>((ok, fail) => { server.once("error", fail); server.listen(0, "127.0.0.1", ok); });
  return (server.address() as AddressInfo).port;
}

async function until<T>(read: () => Promise<T | undefined> | T | undefined, description: string) {
  const start = performance.now();
  do {
    const result = await read();
    if (result !== undefined) return result;
    await setTimeout(40);
  } while (performance.now() - start < 8000);
  throw new Error(`timed out: ${description}`);
}

async function json<T>(base: string, path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(base + path, { ...init, headers: jsonHeaders, signal: AbortSignal.timeout(2000), redirect: "error" });
  assert.equal(res.status, 200, path);
  return await res.json() as T;
}

async function prepare(name: string, host = name) {
  const home = join(scratch, name);
  const accountHome = join(home, "account");
  const label = `dev.cafe.collection-drill.${randomUUID()}`;
  const reservation = createServer();
  const port = await listen(reservation);
  await new Promise<void>((ok) => reservation.close(() => ok()));
  mkdirSync(home);
  writeFileSync(join(home, "config.yml"), JSON.stringify({
    host, port, token, advertise: "127.0.0.1", mode: "root", discovery: false, security: { mode: "plaintext" },
  }), { mode: 0o600, flag: "wx" });
  return { home, base: `http://127.0.0.1:${port}`, port, jobOptions: { accountHome, label, lockDir: join(home, "locks") } };
}

type Fixture = Awaited<ReturnType<typeof prepare>>;

function boot(f: Fixture, bin: string) {
  const { accountHome, label } = f.jobOptions;
  const definition = serviceFile({ platform: "darwin", node: process.execPath, bin, cafeHome: f.home, path: "/usr/bin:/bin", home: accountHome, label });
  const job = serviceJob(f.home, f.jobOptions)!;
  assert.equal(job.domain, domain);
  assert.equal(job.file, definition.file);
  assert.equal(observeServiceJob(job, f.home).kind, "absent");
  assert.equal(defaultRunner(["launchctl", "print", `${domain}/${label}`]).ok, false);
  cleanups.push(async () => {
    const observed = observeServiceJob(job, f.home);
    if (observed.kind === "absent" || (observed.kind === "owned" && !observed.loaded)) return;
    assert(observed.kind === "owned" && observed.loaded, `fixture job ownership unknown: ${label}`);
    const stopped = defaultRunner(["launchctl", "bootout", `${domain}/${label}`]);
    assert(stopped.ok, stopped.stderr);
    await until(() => {
      const final = observeServiceJob(job, f.home);
      return final.kind === "owned" && !final.loaded ? true : undefined;
    }, `unload ${label}`);
  });
  const { locked, release } = lockServiceJob(job, f.jobOptions);
  try { locked.install(f.home, definition); } finally { release(); }
  return job;
}

async function managedHealth(f: Fixture, job: ReturnType<typeof boot>, version: string, bin: string) {
  const health = await until(async () => {
    const value = await json<Health>(f.base, "/api/health").catch(() => undefined);
    return value?.version === version ? value : undefined;
  }, `health for ${version}`);
  assert.equal(health.homeId, homeId(f.home));
  const observed = observeServiceJob(job, f.home);
  assert(observed.kind === "owned" && observed.loaded && observed.active, observed.detail);
  assert.equal(observed.bin, bin);
  assert.equal(observed.mainPid, health.pid);
  const listeners = execFileSync("lsof", ["-nP", "-a", "-p", String(health.pid), "-iTCP", "-sTCP:LISTEN", "-Fn"], { encoding: "utf8" });
  assert.deepEqual(listeners.split("\n").filter((line) => line.startsWith("n")), [`n127.0.0.1:${f.port}`]);
  await json(f.base, "/api/snapshot");
  return health;
}

async function answer(f: Fixture, collect = false) {
  const clients: CafeClient[] = [];
  const callbacks: Promise<void>[] = [];
  let callbackError: unknown;
  try {
    for (const name of collect ? ["fast", "slow"] : ["original"]) {
      const client = new CafeClient({ daemon: `127.0.0.1:${f.port}`, token });
      clients.push(client);
      client.onOrder((h) => {
        callbacks.push((async () => {
          await h.ack();
          if (name === "slow") await setTimeout(2400);
          await h.reply(name, true);
        })().catch((error) => { callbackError ??= error; }));
      });
      await client.connect({ name, description: name, tags: [], scope: [], cwd: f.home, role: "barista", mode: "headless", concurrency: 1 });
    }
    const created = await json<{ threadId: string; orderId: string; collectionPolicy?: { version: string } }>(f.base, "/api/orders", {
      method: "POST", body: JSON.stringify(collect
        ? { body: "collect both members", broadcast: true, collect: "any", collection: "local-collection-v1" }
        : { body: "previous release evidence", to: "original" }),
    });
    if (collect) assert.equal(created.collectionPolicy?.version, "local-collection-v1");
    const settled = await until(async () => {
      const result = await json<Result>(f.base, exact(created));
      return result.status === "done" ? result : undefined;
    }, "exact answer");
    await Promise.all(callbacks);
    if (callbackError) throw callbackError;
    assert.deepEqual(settled.replies.map((r) => r.text).sort(), collect ? ["fast", "slow"] : ["original"]);
    return created;
  } finally {
    for (const client of clients) client.close();
    await Promise.all(callbacks);
  }
}

const older = packageFixture(olderFile, olderHash, 12);
const candidate = packageFixture(candidateFile, candidateHash, 13);
assert.notEqual(older.version, candidate.version);
let fencedEvidence: { snapshot: string; backup: string; operatorKeyFile: string; original: Awaited<ReturnType<typeof answer>> } | undefined;
try {
  for (const fenced of [false, true]) {
    const f = await prepare(fenced ? "fenced" : "control");
    const olderRelease = join(f.home, "releases", older.version);
    mkdirSync(olderRelease, { recursive: true });
    execFileSync("tar", ["-xzf", older.file, "-C", olderRelease, "--strip-components=1"]);
    switchCurrent(f.home, older.version);
    writeFileSync(join(f.home, "update.json"), JSON.stringify({ current: older.version, lastGood: older.version, updatedAt: Date.now(), log: [] }), { flag: "wx" });
    const bin = join(f.home, "current", "bin", "cafe.js");
    const job = boot(f, bin);
    const startedAt = performance.now();
    const before = await managedHealth(f, job, older.version, bin);
    assert.equal(before.schema.version, 12);
    const original = await answer(f);
    let observedCandidate: Promise<{ health: Health; collection?: Awaited<ReturnType<typeof answer>> }> | undefined;
    let injected = 0;
    const proxy = createServer(async (req, res) => {
      try {
        assert(["/api/health", "/api/snapshot", "/api/drain", "/api/shutdown"].includes(req.url ?? ""));
        const observed = await json<Health>(f.base, "/api/health");
        assert.equal(observed.homeId, homeId(f.home));
        if (req.url === "/api/snapshot" && observed.version === candidate.version) {
          observedCandidate ??= (async () => {
            const health = await managedHealth(f, job, candidate.version, bin);
            assert.equal(health.schema.version, 12);
            assert(health.features.includes("local-collection-v1"));
            const collection = fenced ? await answer(f, true) : undefined;
            assert.equal(databaseFacts(f.home, collection).schema, fenced ? 13 : 12);
            return { health, collection };
          })();
          await observedCandidate;
          injected++;
          res.writeHead(503).end("fixture snapshot failure");
          return;
        }
        const body: Buffer[] = [];
        for await (const chunk of req) body.push(chunk);
        const upstream = await fetch(f.base + req.url, { method: req.method, headers: jsonHeaders, redirect: "error",
          ...(body.length ? { body: Buffer.concat(body) } : {}), signal: AbortSignal.timeout(3000) });
        res.writeHead(upstream.status, { "content-type": "application/json" }).end(await upstream.text());
      } catch (error) {
        res.writeHead(502).end(String(error));
      }
    });
    const proxyPort = await listen(proxy);
    cleanups.push(() => { proxy.closeAllConnections(); return new Promise<void>((ok) => proxy.close(() => ok())); });
    const base = `http://127.0.0.1:${proxyPort}`;
    // The actual plist has a 10-second ThrottleInterval. Let the original process age across
    // that interval so the health fault exercises an answering candidate, not launchd throttling.
    await setTimeout(Math.max(0, 10_500 - (performance.now() - startedAt)));
    const result = await applyUpdate({ home: f.home, base, file: candidate.file, sha256: candidate.hash, healthTimeoutMs: 12_000, serviceJobOptions: f.jobOptions });
    assert(observedCandidate && injected > 0, `candidate did not reach the fault gate: ${JSON.stringify(result)}`);
    const evidence = await observedCandidate;
    assert.notEqual(evidence.health.pid, before.pid);
    assert.equal(result.health.error, "snapshot returned HTTP 503");
    assert.equal(result.ok, false);
    assert.equal(result.switched, true);
    assert.equal(result.rolledBack, !fenced);
    assert(result.backup);
    assert.equal(databaseFacts(result.backup).schema, 12);
    const selected = fenced ? candidate.version : older.version;
    assert.equal(currentTarget(f.home), join(f.home, "releases", selected));
    const state = readUpdateState(f.home);
    assert.equal(state.current, selected);
    assert.equal(state.lastGood, older.version);
    assert.equal(state.pending, undefined);
    const after = await managedHealth(f, job, selected, bin);
    assert.equal(after.schema.version, fenced ? 13 : 12);
    assert.equal(after.pid === evidence.health.pid, fenced);
    assert.deepEqual((await json<Result>(f.base, exact(original))).replies.map((r) => r.text), ["original"]);
    if (fenced) {
      assert(evidence.collection);
      assert.deepEqual((await json<Result>(f.base, exact(evidence.collection))).replies.map((r) => r.text).sort(), ["fast", "slow"]);
      assert.match(result.warning ?? "", /schema_too_new/);
      assert(result.warning?.includes(result.backup));
      const beforeRefusal = databaseFacts(f.home);
      await assert.rejects(rollbackUpdate({ home: f.home, base: f.base, serviceJobOptions: f.jobOptions }), (error: Error) =>
        error.message.includes("schema_too_new") && error.message.includes(result.backup!));
      assert.equal(currentTarget(f.home), join(f.home, "releases", selected));
      assert.deepEqual(readUpdateState(f.home), state);
      assert.deepEqual(databaseFacts(f.home), beforeRefusal);
      assert.equal((await managedHealth(f, job, selected, bin)).pid, after.pid);
      const snapshot = join(scratch, "schema13.db");
      assert.equal((await backupDatabase(f.home, snapshot)).schemaVersion, 13);
      fencedEvidence = { snapshot, backup: result.backup, operatorKeyFile: join(f.home, "operator.key"), original };
    }
    console.log(JSON.stringify({ fenced, schema: after.schema.version, injected, rolledBack: result.rolledBack, pidVerified: true, exactOriginalResult: true }));
  }

  assert(fencedEvidence);
  const oldBin = join(older.directory, "bin", "cafe.js");
  const schemaRefusal = /schema version 13, newer than this cafe \(12\)/;
  for (const native of [false, true]) {
    const f = await prepare(native ? "native-refusal" : "foreground-refusal");
    copyFileSync(fencedEvidence.snapshot, join(f.home, "cafe.db"));
    const before = databaseFacts(f.home);
    if (native) {
      const job = boot(f, oldBin);
      await until(() => {
        try { return schemaRefusal.test(readFileSync(join(f.home, "daemon.stdout.log"), "utf8")) ? true : undefined; }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; return undefined; }
      }, "native process's schema refusal");
      const state = observeServiceJob(job, f.home);
      assert(state.kind === "owned" && state.loaded && !state.active, state.detail);
    } else {
      const r = spawnSync(process.execPath, [oldBin, "daemon", "run"], { env: { ...process.env, CAFE_HOME: f.home, CAFE_DAEMON: "", CAFE_TOKEN: "", CAFE_DISCOVERY: "0" }, encoding: "utf8", timeout: 5000 });
      assert.equal(r.status, 1, r.stderr);
      assert.match(r.stderr + r.stdout, schemaRefusal);
    }
    await assert.rejects(fetch(f.base + "/api/health", { signal: AbortSignal.timeout(1000) }));
    assert.deepEqual(databaseFacts(f.home), before);
  }
  const restored = await prepare("restored", "fenced");
  copyFileSync(fencedEvidence.operatorKeyFile, join(restored.home, "operator.key"));
  for (const name of ["cafe.db", "cafe.db-wal", "cafe.db-shm"]) {
    const source = join(fencedEvidence.backup, name);
    if (existsSync(source)) copyFileSync(source, join(restored.home, name));
  }
  const restoredJob = boot(restored, oldBin);
  assert.equal((await managedHealth(restored, restoredJob, older.version, oldBin)).schema.version, 12);
  assert.deepEqual((await json<Result>(restored.base, exact(fencedEvidence.original))).replies.map((r) => r.text), ["original"]);
  const { threadId, orderId } = fencedEvidence.original;
  const report = await json<{ reported: boolean }>(restored.base, `/api/threads/${threadId}/orders/${orderId}/report`, {
    method: "POST", body: JSON.stringify({ text: "verified original owner after restore" }),
  });
  assert.equal(report.reported, true);
  console.log(JSON.stringify({ nativeAndForegroundRefused: true, restoredBackupBooted: true, restoredOwnerReported: true, predecessor: older.version, candidate: candidate.version, hashes: [older.hash, candidate.hash] }));
} finally {
  const errors: unknown[] = [];
  for (const close of cleanups.reverse()) {
    try { await close(); } catch (error) { errors.push(error); }
  }
  console.log(`Scratch evidence: ${scratch}`);
  if (errors.length) throw new AggregateError(errors, "fixture cleanup could not be verified");
}
