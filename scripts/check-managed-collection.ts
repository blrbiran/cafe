// #332 gate (Round 169): the candidate must run with the local collection policy on. That is the daemon
// option `localCollection` (health shows `localCollection: true`); no CLI flag or config sets it yet,
// so this check needs a candidate build that passes it when the policy is ready to ship.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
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
import { guardedFixtureShutdown } from "./managed-collection-shutdown.ts";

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
type Health = { version: string; pid: number; homeId: string; schema: { version: number }; localCollection?: boolean };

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

function databaseFacts(home: string, selection?: { threadId: string; orderId: string }, slowAfterGrace = false) {
  const db = new DatabaseSync(join(home, "cafe.db"), { readOnly: true });
  try {
    db.exec("BEGIN");
    const schema = Number(db.prepare("PRAGMA user_version").get()!.user_version);
    const rows = db.prepare("SELECT json FROM events ORDER BY thread_id, seq").all();
    if (selection) {
      const events = db.prepare("SELECT json FROM events WHERE thread_id = ? AND order_id = ? ORDER BY seq")
        .all(selection.threadId, selection.orderId)
        .map((row) => JSON.parse(String(row.json)) as ThreadEnvelope);
      const policy = events.flatMap(({ event }) => event.type === "order.created" || event.type === "order.routed" ? [event.collectionPolicy] : [])
        .find((policy) => policy?.version === "local-collection-v1");
      assert(policy);
      const close = events.findIndex(({ event }) => event.type === "order.closed");
      assert(close >= 0);
      const byId = new Map(events.map((row) => [row.eventId, row]));
      const finals = events.slice(0, close).flatMap(({ at, event }) => {
        const reply = orderReplyView(event);
        if (!reply?.final) return [];
        if (event.type !== "order.final-accepted" || event.text !== undefined) return [{ at, text: reply.text, agentId: reply.agentId }];
        const original = byId.get(event.replyEventId)?.event;
        assert(original?.type === "order.replied" && original.final && original.agentId === event.agentId && original.assignmentId === event.assignmentId);
        return [{ at, text: original.text, agentId: original.agentId }];
      });
      assert.deepEqual(finals.map((reply) => reply.text).sort(), ["fast", "slow"]);
      if (slowAfterGrace) {
        const [fast, slow] = finals;
        assert.equal(fast?.text, "fast");
        assert.equal(slow?.text, "slow");
        assert(events.some(({ event, at }) => event.type === "order.acked" && event.agentId === slow.agentId && at <= fast.at));
        assert(slow.at > fast.at + policy.graceMs, "early-fenced slow final did not cross the recorded grace window");
      }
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
  const signal = init?.signal ? AbortSignal.any([init.signal, AbortSignal.timeout(2000)]) : AbortSignal.timeout(2000);
  const res = await fetch(base + path, { ...init, headers: jsonHeaders, signal, redirect: "error" });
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
  assertBoundListener(f, job, health, bin);
  await json(f.base, "/api/snapshot");
  return health;
}

function remainingMs(deadline: number) {
  const remaining = Math.floor(deadline - performance.now());
  assert(remaining > 0, "candidate observation budget expired");
  return remaining;
}

function assertBoundListener(f: Fixture, job: ReturnType<typeof boot>, health: Health, bin: string, deadline?: number) {
  assert.equal(health.homeId, homeId(f.home));
  const observed = observeServiceJob(job, f.home, deadline === undefined ? defaultRunner : (cmd) => defaultRunner(cmd, remainingMs(deadline)));
  assert(observed.kind === "owned" && observed.loaded && observed.active, observed.detail);
  assert.equal(observed.bin, bin);
  assert.equal(observed.mainPid, health.pid);
  const listeners = execFileSync("lsof", ["-nP", "-a", "-p", String(health.pid), "-iTCP", "-sTCP:LISTEN", "-Fn"], {
    encoding: "utf8", timeout: deadline === undefined ? 2000 : remainingMs(deadline),
  });
  assert.deepEqual(listeners.split("\n").filter((line) => line.startsWith("n")), [`n127.0.0.1:${f.port}`]);
}

async function responders(f: Fixture, collect: boolean, slowMs: number, lifetime?: AbortSignal) {
  const clients: CafeClient[] = [];
  const callbacks: Promise<void>[] = [];
  let callbackError: unknown;
  const delayedFinal = collect && slowMs > 0;
  let confirmSlowAck!: () => void;
  let confirmFastFinal!: () => void;
  const slowAck = new Promise<void>((resolve) => { confirmSlowAck = resolve; });
  const fastFinal = new Promise<void>((resolve) => { confirmFastFinal = resolve; });
  const release = () => { confirmSlowAck(); confirmFastFinal(); };
  const stopClients = () => { release(); for (const client of clients) client.close(); };
  const close = async () => {
    lifetime?.removeEventListener("abort", stopClients);
    stopClients();
    await Promise.all(callbacks);
  };
  lifetime?.addEventListener("abort", stopClients, { once: true });
  try {
    for (const name of collect ? ["fast", "slow"] : ["original"]) {
      lifetime?.throwIfAborted();
      const client = new CafeClient({ daemon: `127.0.0.1:${f.port}`, token });
      clients.push(client);
      client.onOrder((h) => {
        callbacks.push((async () => {
          await h.ack();
          if (delayedFinal && name === "slow") {
            confirmSlowAck();
            await fastFinal;
            await setTimeout(slowMs, undefined, { signal: lifetime });
          } else if (delayedFinal) await slowAck;
          lifetime?.throwIfAborted();
          if (callbackError) return;
          await h.reply(name, true);
          if (name === "fast") confirmFastFinal();
        })().catch((error) => { callbackError ??= error; release(); }));
      });
      await client.connect({ name, description: name, tags: [], scope: [], cwd: f.home, role: "barista", mode: "headless", concurrency: 1 });
    }
  } catch (error) { await close(); throw error; }
  return {
    close,
    async submit(signal?: AbortSignal) {
      const created = await json<{ threadId: string; orderId: string; collectionPolicy?: { version: string } }>(f.base, "/api/orders", {
        method: "POST", signal, body: JSON.stringify(collect
          ? { body: "collect both members", broadcast: true, collect: "any", collection: "local-collection-v1" }
          : { body: "previous release evidence", to: "original" }),
      });
      if (collect) assert.equal(created.collectionPolicy?.version, "local-collection-v1");
      const settled = await until(async () => {
        if (callbackError) throw callbackError;
        const result = await json<Result>(f.base, exact(created), { signal });
        return result.status === "done" ? result : undefined;
      }, "exact answer");
      if (callbackError) throw callbackError;
      assert.deepEqual(settled.replies.map((r) => r.text).sort(), collect ? ["fast", "slow"] : ["original"]);
      return created;
    },
  };
}

async function answer(f: Fixture, collect = false, signal?: AbortSignal) {
  const clients = await responders(f, collect, 2400, signal);
  try { return await clients.submit(signal); } finally { await clients.close(); }
}

type Answer = Awaited<ReturnType<typeof answer>>;

const older = packageFixture(olderFile, olderHash, 12);
const candidate = packageFixture(candidateFile, candidateHash, 13);
assert.notEqual(older.version, candidate.version);
let fencedEvidence: { snapshot: string; backup: string; operatorKeyFile: string; original: Answer } | undefined;
try {
  for (const arm of ["control", "early-fenced", "shutdown-race"] as const) {
    const early = arm === "early-fenced";
    const race = arm === "shutdown-race";
    const fenced = early || race;
    const f = await prepare(early ? "fenced" : arm);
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
    type Candidate = { health: Health; collection?: Answer; ready?: Awaited<ReturnType<typeof responders>> };
    let observedCandidate: Promise<Candidate> | undefined;
    let candidateEvidence: Candidate | undefined;
    let ready: Awaited<ReturnType<typeof responders>> | undefined;
    let guardedWork: Promise<void> | undefined;
    const proxyLife = new AbortController();
    let raceCollection: Answer | undefined;
    let shutdownReceipt: { ok: true; pid: number; homeId: string } | undefined;
    let guarded = false;
    let successorSnapshot = false;
    let faultError: unknown;
    let injected = 0;
    const commands: string[][] = [];
    const starts: Array<{ command: string[]; ok: boolean; priorRuns: number }> = [];
    const targetJob = `${domain}/${job.label}`;
    const jobOptions = { ...f.jobOptions, runner: (cmd: string[], budget?: number) => {
      commands.push(cmd);
      const recovery = race && shutdownReceipt && cmd[0] === "launchctl" && cmd[1] === "kickstart" && cmd.at(-1) === targetJob;
      if (!recovery) return defaultRunner(cmd, budget);
      const deadline = performance.now() + (budget ?? 15_000);
      // Only a clean exit excludes the definition's KeepAlive-on-failure path. An idle sample alone
      // cannot distinguish launchd's retry from an updater command that found it already active.
      const prior = defaultRunner(["launchctl", "print", targetJob], Math.min(5000, remainingMs(deadline)));
      const runs = /^\s*runs = (\d+)\s*$/m.exec(prior.stdout)?.[1];
      const cleanIdle = prior.ok && /^\s*state = not running\s*$/m.test(prior.stdout) &&
        /^\s*last exit code = 0\s*$/m.test(prior.stdout) && !/^\s*pid\s*=/m.test(prior.stdout) && runs !== undefined;
      if (!cleanIdle) return { ok: false, stdout: "", stderr: "could not attribute fixture recovery: no clean idle exit witness" };
      const result = defaultRunner(cmd, remainingMs(deadline));
      starts.push({ command: cmd, ok: result.ok, priorRuns: Number(runs) });
      return result;
    } };
    async function handle(req: IncomingMessage, res: ServerResponse) {
      try {
        assert(["/api/health", "/api/snapshot", "/api/drain", "/api/shutdown"].includes(req.url ?? ""));
        const hasGuard = req.headers["x-cafe-expected-pid"] !== undefined || req.headers["x-cafe-expected-home"] !== undefined;
        if (req.url === "/api/shutdown" && hasGuard) {
          assert(req.method === "POST" && candidateEvidence && injected > 0, "guarded shutdown before candidate observation");
          const { health, ready } = candidateEvidence;
          const caller = new AbortController();
          res.once("close", () => caller.abort(new Error("updater stopped waiting for the shutdown response")));
          const receipt = await guardedFixtureShutdown(f.base, health, req.headers, (signal, deadline) => {
            assert(!guarded, "duplicate guarded shutdown");
            guarded = true;
            return guardedWork = (async () => {
              if (!race) return;
              assert(ready);
              const observed = await json<Health>(f.base, "/api/health", { signal });
              assert.equal(observed.pid, health.pid);
              assert.equal(observed.schema.version, 12);
              assertBoundListener(f, job, observed, bin, deadline);
              remainingMs(deadline);
              signal.throwIfAborted();
              raceCollection = await ready.submit(signal);
              assert.equal(databaseFacts(f.home, raceCollection).schema, 13);
            })();
          }, { caller: AbortSignal.any([caller.signal, proxyLife.signal]), headers: jsonHeaders });
          caller.signal.throwIfAborted();
          assert(!res.destroyed, "the updater's response socket is gone");
          if (receipt.status === 200) {
            const body = JSON.parse(receipt.body);
            assert.equal(body.ok, true);
            assert.equal(body.pid, health.pid);
            assert.equal(body.homeId, health.homeId);
            shutdownReceipt = body;
          }
          res.writeHead(receipt.status, { "content-type": "application/json" }).end(receipt.body);
          return;
        }
        const observed = await json<Health>(f.base, "/api/health", { signal: proxyLife.signal });
        assert.equal(observed.homeId, homeId(f.home));
        if (race && req.url === "/api/shutdown" && observed.version === candidate.version) {
          throw new Error("the candidate shutdown lacked its guard pair");
        }
        let replacement = false;
        if (req.url === "/api/snapshot" && observed.version === candidate.version) {
          observedCandidate ??= (async () => {
            const health = await managedHealth(f, job, candidate.version, bin);
            assert.equal(health.pid, observed.pid);
            assert.equal(health.schema.version, 12);
            // #332: the candidate must run with the local collection policy on (`localCollection` in health).
            assert.equal(health.localCollection, true);
            ready = race ? await responders(f, true, 0, proxyLife.signal) : undefined;
            const collection = early ? await answer(f, true, proxyLife.signal) : undefined;
            proxyLife.signal.throwIfAborted();
            assert.equal(databaseFacts(f.home, collection, early).schema, early ? 13 : 12);
            return candidateEvidence = { health, collection, ready };
          })();
          const { health } = await observedCandidate;
          if (observed.pid === health.pid) {
            injected++;
            res.writeHead(503).end("fixture snapshot failure");
            return;
          }
          assert(race && shutdownReceipt && observed.schema.version === 13, "candidate changed before guarded recovery");
          assertBoundListener(f, job, observed, bin);
          replacement = true;
        }
        try {
          const body: Buffer[] = [];
          for await (const chunk of req) body.push(chunk);
          const upstream = await fetch(f.base + req.url, { method: req.method, headers: jsonHeaders, redirect: "error",
            ...(body.length ? { body: Buffer.concat(body) } : {}), signal: AbortSignal.any([proxyLife.signal, AbortSignal.timeout(3000)]) });
          const text = await upstream.text();
          if (res.destroyed) return;
          if (replacement && upstream.ok) res.once("finish", () => { successorSnapshot = true; });
          res.writeHead(upstream.status, { "content-type": "application/json" }).end(text);
        } catch (error) {
          if (!replacement) throw error;
          // The updater may retry readiness. A transport error is not a success or an identity fault.
          if (!res.destroyed) res.writeHead(502).end(String(error));
        }
      } catch (error) {
        // Refused connection can be normal while the updater is checking for process exit.
        if (req.url !== "/api/health") faultError ??= error;
        if (!res.destroyed) res.writeHead(502).end(String(error));
      }
    }
    const requests = new Set<Promise<void>>();
    const proxy = createServer((req, res) => {
      const task = handle(req, res);
      requests.add(task);
      void task.then(() => requests.delete(task), (error) => { requests.delete(task); faultError ??= error; });
    });
    const proxyPort = await listen(proxy);
    cleanups.push(async () => {
      proxyLife.abort(new Error("fixture proxy is shutting down"));
      const closed = new Promise<void>((ok) => proxy.close(() => ok()));
      proxy.closeAllConnections();
      await closed;
      await Promise.allSettled([...requests, guardedWork]);
      await ready?.close();
    });
    const base = `http://127.0.0.1:${proxyPort}`;
    // The actual plist has a 10-second ThrottleInterval. Let the original process age across
    // that interval so the health fault exercises an answering candidate, not launchd throttling.
    await setTimeout(Math.max(0, 10_500 - (performance.now() - startedAt)));
    const result = await applyUpdate({ home: f.home, base, file: candidate.file, sha256: candidate.hash, healthTimeoutMs: 16_000, serviceJobOptions: jobOptions });
    if (faultError) throw faultError;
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
    assert.equal(after.pid === evidence.health.pid, early);
    assert.deepEqual((await json<Result>(f.base, exact(original))).replies.map((r) => r.text), ["original"]);
    if (race) {
      assert.deepEqual(shutdownReceipt, { ok: true, pid: evidence.health.pid, homeId: evidence.health.homeId });
      assert.throws(() => process.kill(evidence.health.pid, 0), { code: "ESRCH" });
      assert(successorSnapshot, "the updater did not read the replacement snapshot");
      assert(starts.length === 1 && starts[0]!.ok, `no attributable launchd start after the guarded receipt: ${JSON.stringify(commands)}`);
      const native = defaultRunner(["launchctl", "print", targetJob]);
      assert(native.ok);
      assert.equal(Number(/^\s*runs = (\d+)\s*$/m.exec(native.stdout)?.[1]), starts[0]!.priorRuns + 1);
      assert.equal(Number(/^\s*pid = (\d+)\s*$/m.exec(native.stdout)?.[1]), after.pid);
      assert(result.warning?.includes(`candidate ${candidate.version} is online (PID ${after.pid})`));
    }
    if (fenced) {
      const collection = early ? evidence.collection : raceCollection;
      assert(collection);
      assert.deepEqual((await json<Result>(f.base, exact(collection))).replies.map((r) => r.text).sort(), ["fast", "slow"]);
      assert.match(result.warning ?? "", /schema_too_new/);
      assert(result.warning?.includes(result.backup));
      const beforeRefusal = databaseFacts(f.home);
      await assert.rejects(rollbackUpdate({ home: f.home, base: f.base, serviceJobOptions: jobOptions }), (error: Error) =>
        error.message.includes("schema_too_new") && error.message.includes(result.backup!));
      assert.equal(currentTarget(f.home), join(f.home, "releases", selected));
      assert.deepEqual(readUpdateState(f.home), state);
      assert.deepEqual(databaseFacts(f.home), beforeRefusal);
      assert.equal((await managedHealth(f, job, selected, bin)).pid, after.pid);
      if (early) {
        const snapshot = join(scratch, "schema13.db");
        assert.equal((await backupDatabase(f.home, snapshot)).schemaVersion, 13);
        fencedEvidence = { snapshot, backup: result.backup, operatorKeyFile: join(f.home, "operator.key"), original };
      }
    }
    console.log(JSON.stringify({ arm, schema: after.schema.version, injected, rolledBack: result.rolledBack, pidVerified: true, exactOriginalResult: true,
      ...(race ? { shutdownReceipt, replacementPid: after.pid, starts, commands } : {}) }));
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
