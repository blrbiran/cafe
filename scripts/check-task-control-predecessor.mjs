#!/usr/bin/env node
// Opt-in #399 evidence. This runs a trusted locally built package, never a supplied Home.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const [path, expectedEntry, expectedCheck, expectedCli, ...rest] = process.argv.slice(2);
assert(path && [expectedEntry, expectedCheck, expectedCli].every((hash) => /^[a-f\d]{64}$/.test(hash ?? "")) && !rest.length,
  "usage: node scripts/check-task-control-predecessor.mjs <trusted-unpacked-package/bin/cafe.js> <entry SHA-256> <node-check SHA-256> <dist/cli.js SHA-256>");
const entry = realpathSync(path);
assert.equal(basename(entry), "cafe.js", "expected the published package entry");
const files = [entry, join(dirname(entry), "node-check.mjs"), join(dirname(entry), "..", "dist", "cli.js")];
const hashes = files.map((file) => createHash("sha256").update(readFileSync(file)).digest("hex"));
assert.deepEqual(hashes, [expectedEntry, expectedCheck, expectedCli], "predecessor executable files do not match the expected artifact");

// `daemon run` has no bind option in this predecessor. Restrict the fixture's listener to an
// ephemeral loopback endpoint without changing its Store, lease, or startup code.
const loopbackOnly = `data:text/javascript,${encodeURIComponent(`
  import { Server } from 'node:net';
  const listen = Server.prototype.listen;
  Server.prototype.listen = function (port, host, ...rest) {
    if (port !== 0 || host !== '0.0.0.0') throw new Error('unexpected predecessor listener');
    this.once('listening', () => process.stdout.write('fixture-listening ' + this.address().port + '\\n'));
    return listen.call(this, port, '127.0.0.1', ...rest);
  };
`)}`;
const marker = "fixture:accepted-managed-task";
const pair = { threadId: "fixture-thread", orderId: "fixture-order" };
const acceptance = JSON.stringify(pair);
const bareMarker = JSON.stringify({ ...pair, fixtureOnly: true });
const envFor = (home) => ({ PATH: process.env.PATH, HOME: home, CAFE_HOME: home, CAFE_DISCOVERY: "0" });

function readDisk(home) {
  const db = new DatabaseSync(join(home, "cafe.db"), { readOnly: true });
  try {
    return {
      floor: db.prepare("PRAGMA user_version").get().user_version,
      accepted: db.prepare("SELECT value FROM kv WHERE key = ?").get(marker)?.value,
      events: db.prepare("SELECT count(*) AS n FROM events").get().n,
    };
  } finally { db.close(); }
}

// This is a synthetic promotion, not implementation of the task writer. A deferred foreign key
// gives an actual COMMIT failure rather than a fixture throwing before COMMIT is attempted.
function mark(home, value, floor, failCommit = false) {
  const db = new DatabaseSync(join(home, "cafe.db"));
  try {
    db.exec("BEGIN IMMEDIATE");
    db.prepare("INSERT OR REPLACE INTO kv(key,value) VALUES (?,?)").run(marker, value);
    if (floor !== undefined) db.exec(`PRAGMA user_version = ${floor}`);
    if (failCommit) {
      db.exec(`CREATE TABLE fixture_parent(id INTEGER PRIMARY KEY);
        CREATE TABLE fixture_child(id INTEGER REFERENCES fixture_parent(id) DEFERRABLE INITIALLY DEFERRED);
        INSERT INTO fixture_child VALUES (1);`);
      assert.throws(() => db.exec("COMMIT"), /FOREIGN KEY constraint failed/);
      db.exec("ROLLBACK");
    } else db.exec("COMMIT");
  } finally { db.close(); }
}

async function launch(home, refusal) {
  const child = spawn(process.execPath, ["--import", loopbackOnly, entry, "daemon", "run", "--port", "0"], {
    cwd: home, env: envFor(home), stdio: ["ignore", "pipe", "pipe"], timeout: 10_000, killSignal: "SIGKILL",
  });
  const closed = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
  let stdout = "";
  let stderr = "";
  let observePort;
  const ready = new Promise((resolve) => { observePort = resolve; });
  child.stdout.setEncoding("utf8").on("data", (s) => {
    stdout = (stdout + s).slice(-32_768);
    const port = /fixture-listening (\d+)\n/.exec(stdout)?.[1];
    if (port) observePort(Number(port));
  });
  child.stderr.setEncoding("utf8").on("data", (s) => { stderr = (stderr + s).slice(-32_768); });
  try {
    if (refusal) {
      const result = await Promise.race([closed, ready]);
      assert.deepEqual(result, { code: 1, signal: null }, `expected an actual schema refusal\n${stdout}\n${stderr}`);
      assert((stdout + stderr).includes(refusal), `${stdout}\n${stderr}`);
      return;
    }
    const port = await Promise.race([closed, ready]);
    assert(typeof port === "number" && port > 0, `predecessor did not start\n${stdout}\n${stderr}`);
    const response = await fetch(`http://127.0.0.1:${port}/api/health`, { redirect: "error", signal: AbortSignal.timeout(1_000) });
    assert(response.ok, `predecessor health: HTTP ${response.status}`);
    assert.equal((await response.json()).pid, child.pid, "health does not name the launched predecessor");
    assert(child.kill("SIGTERM"));
    assert.deepEqual(await closed, { code: 0, signal: null }, `${stdout}\n${stderr}`);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await closed.catch(() => {});
  }
}

const homes = [];
const results = [];
function scratchHome() {
  const home = mkdtempSync(join(tmpdir(), "cafe-task-predecessor-"));
  homes.push(home);
  writeFileSync(join(home, "config.yml"), "mode: root\nhost: task-predecessor\ndiscovery: false\nsecurity:\n  mode: plaintext\n", { flag: "wx" });
  return home;
}
try {
  const fresh = scratchHome();
  const executableValue = execFileSync(process.execPath, ["--import", loopbackOnly, entry, "schema-version"], {
    cwd: fresh, env: envFor(fresh), encoding: "utf8", timeout: 5_000,
  }).trim();
  assert.equal(executableValue, "13", "expected this predecessor generation's schema ceiling");
  const ceiling = 13;
  await launch(fresh);
  const openingFloor = readDisk(fresh).floor;
  assert.equal(openingFloor, 12, "expected the ordinary opening floor, distinct from the collection floor");
  for (const prior of [openingFloor, ceiling]) {
    const home = prior === openingFloor ? fresh : scratchHome();
    if (home !== fresh) await launch(home);
    mark(home, bareMarker, prior);
    await launch(home); // A marker at a still-readable version excludes nobody.
    const before = readDisk(home);
    assert.deepEqual(before, { floor: prior, accepted: bareMarker, events: 0 });
    mark(home, acceptance, ceiling + 1, true);
    assert.deepEqual(readDisk(home), before);
    await launch(home); // The aborted promotion does not fence the predecessor.
    mark(home, acceptance, ceiling + 1);
    const committed = { floor: ceiling + 1, accepted: acceptance, events: 0 };
    assert.deepEqual(readDisk(home), committed);
    const refusal = `schema version ${ceiling + 1}, newer than this cafe (${ceiling})`;
    await launch(home, refusal);
    const after = readDisk(home);
    assert.deepEqual(after, committed);
    assert(!existsSync(join(home, "daemon.lock")), "refused predecessor left its daemon PID marker");
    results.push({ prior: before, committed, after, refusal });
  }
  console.log(JSON.stringify({ cliHash: hashes[2], ceiling, openingFloor, syntheticAcceptanceOnly: true, results }, null, 2));
} finally {
  for (const home of homes) rmSync(home, { recursive: true, force: true });
}
