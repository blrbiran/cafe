import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

// Standalone fixture only. No product imports, host data, network, or model.
const script = fileURLToPath(import.meta.url);
const event = Object.freeze({ id: "event-1", orderId: "order-1", assignmentId: "assignment-1", recipient: "worker-1" });
const assignment = { assignmentId: event.assignmentId, orderId: event.orderId, recipient: event.recipient };
const outbox = { eventId: event.id, recipient: event.recipient };
const phases = ["staged", "committed"];
const schema = `
  CREATE TABLE events (id TEXT PRIMARY KEY, order_id TEXT NOT NULL, assignment_id TEXT NOT NULL, recipient TEXT NOT NULL);
  CREATE TABLE assignments (id TEXT PRIMARY KEY, order_id TEXT NOT NULL, recipient TEXT NOT NULL);
  CREATE TABLE outbox (event_id TEXT PRIMARY KEY, recipient TEXT NOT NULL);
`;

function connect(path, create = false) {
  const db = new DatabaseSync(path);
  if (create) db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA synchronous = NORMAL");
  assert.equal(db.prepare("PRAGMA journal_mode").get().journal_mode, "wal");
  assert.equal(db.prepare("PRAGMA synchronous").get().synchronous, 1);
  if (create) db.exec(schema);
  return db;
}

const readEvents = `SELECT id, order_id AS orderId, assignment_id AS assignmentId, recipient FROM events`;
const readAssignments = `SELECT id AS assignmentId, order_id AS orderId, recipient FROM assignments`;
const readOutbox = `SELECT event_id AS eventId, recipient FROM outbox`;
const plain = (row) => ({ ...row });

function writeAssignment(db, input, staged = () => {}) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const prior = db.prepare(`${readEvents} WHERE id = ?`).get(input.id);
    if (prior) {
      if (!Object.keys(input).every((key) => prior[key] === input[key])) throw new Error("event identity conflict");
    } else {
      db.prepare("INSERT INTO events VALUES (?, ?, ?, ?)").run(input.id, input.orderId, input.assignmentId, input.recipient);
      db.prepare("INSERT INTO assignments VALUES (?, ?, ?)").run(input.assignmentId, input.orderId, input.recipient);
      db.prepare("INSERT INTO outbox VALUES (?, ?)").run(input.id, input.recipient);
      staged();
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function checkRows(db, visible) {
  assert.deepEqual(db.prepare(readEvents).all().map(plain), visible ? [event] : []);
  assert.deepEqual(db.prepare(readAssignments).all().map(plain), visible ? [assignment] : []);
  assert.deepEqual(db.prepare(readOutbox).all().map(plain), visible ? [outbox] : []);
}

function rebuildAssignments(db) {
  db.exec("BEGIN IMMEDIATE; DELETE FROM assignments; INSERT INTO assignments SELECT assignment_id, order_id, recipient FROM events;");
  if (process.env.CAFE_STORAGE_PROOF_CONTROL !== "uncommitted-rebuild") db.exec("COMMIT");
}

async function waitForExit(exited) {
  let timer;
  try {
    return await Promise.race([exited, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("writer did not exit after SIGKILL")), 2000);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

async function interrupt(path, phase) {
  const child = fork(script, ["writer", path, phase], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
  const exited = once(child, "exit");
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(new Error(`writer did not reach ${phase}`)), 5000);
  try {
    const [barrier] = await Promise.race([once(child, "message", { signal: abort.signal }), exited.then(([code, signal]) => {
      throw new Error(`writer exited before ${phase}: ${code ?? signal}`);
    })]);
    assert.equal(barrier, phase);
    assert(child.kill("SIGKILL"), "writer was not live at the barrier");
    assert.deepEqual(await waitForExit(exited), [null, "SIGKILL"]);
  } finally {
    clearTimeout(timer);
    abort.abort();
    if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
      try {
        child.kill("SIGKILL");
        await waitForExit(exited);
      } finally {
        child.channel?.unref();
        child.unref();
      }
    }
  }
}

if (process.argv[2] === "writer") {
  const [, , , path, phase] = process.argv;
  // The writer command is private to fork(); it never opens a path supplied to the top-level CLI.
  if (!process.send) throw new Error("writer requires parent IPC");
  if (process.env.CAFE_STORAGE_PROOF_CONTROL === "early-exit") {
    process.exitCode = 3;
    process.disconnect();
  } else {
    const db = connect(path);
    // Block the child only, keeping the connection and (in the staged case) transaction live.
    const barrier = (name) => {
      process.send(name);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15_000);
      throw new Error(`parent did not interrupt at ${name}`);
    };
    writeAssignment(db, event, () => { if (phase === "staged") barrier("staged"); });
    barrier("committed");
  }
} else {
  const output = fileURLToPath(new URL("../output/", import.meta.url));
  mkdirSync(output, { recursive: true });
  const scratch = mkdtempSync(join(output, "storage-transaction-"));
  for (const phase of phases) {
    const path = join(scratch, `${phase}.db`);
    connect(path, true).close();
    await interrupt(path, phase);
    const db = connect(path);
    try {
      checkRows(db, phase === "committed");
      writeAssignment(db, event);
      writeAssignment(db, event);
      assert.throws(() => writeAssignment(db, { ...event, recipient: "different" }), /event identity conflict/);
      checkRows(db, true);
      // Make the projection visibly stale so a no-op rebuild cannot pass.
      db.exec("DELETE FROM assignments");
      rebuildAssignments(db);
    } finally {
      db.close();
    }
    const rebuilt = connect(path);
    try {
      checkRows(rebuilt, true);
    } finally {
      rebuilt.close();
    }
  }
  console.log(JSON.stringify({ phases, exactRows: true, replay: "idempotent", rebuild: "pass", durability: "WAL/NORMAL", powerLoss: "not-tested" }));
}
