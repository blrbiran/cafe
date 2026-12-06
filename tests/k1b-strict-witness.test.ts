import { fork } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { appendFile, link, mkdtemp, readFile, rename, rm, truncate, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { DatabaseSync } from "node:sqlite";
import type { ThreadEnvelope } from "@cafe/protocol";
import { CafeClient } from "@cafe/protocol/client";
import { afterEach, expect, it } from "vitest";
import { appendWitnessedFrame, inspectJournalWitness, prepareAssignmentWitness, prepareCreationWitness } from "../packages/daemon/src/journal-witness.ts";
import { identity, startDaemon } from "./helpers.ts";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "cafe-k1b-strict-"));
  dirs.push(dir);
  return { dir, file: join(dir, "thread.jsonl") };
}

function creation(body = "问🌱"): ThreadEnvelope {
  return { eventId: "event-2", threadId: "thread", orderId: "order-2", host: "owner", at: 42, event: {
    type: "order.created", order: { orderId: "order-2", threadId: "thread", kind: "order",
      body, from: { id: "human", address: "human@owner", host: "owner" }, chain: [], depth: 0, createdAt: 42, turn: 2, history: [] },
  } };
}

const oldFrame = Buffer.from(`{"body":"${"x".repeat(2 ** 17)}尾🌿"}\n`);
const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

it("reads only adjacent bytes on recovery, including a multibyte frame and predecessor spanning chunks", async () => {
  const env = creation(`${"x".repeat(65535)}问🌱${"z".repeat(65536)}`);
  const expected = Buffer.from(`${JSON.stringify(env)}\n`);
  const measurements = [];
  for (const history of [Buffer.alloc(0), Buffer.from('{"unrelated":true}\n'.repeat(20000))]) {
    const { file } = await fixture();
    await writeFile(file, Buffer.concat([history, oldFrame]));
    const prepared = (await prepareCreationWitness(file, env))!;
    expect(prepared).toBeDefined();
    expect(prepared.readBytes).toBeLessThanOrEqual(oldFrame.length * 2 + 65536 + 2);
    expect(prepared.frame.equals(expected)).toBe(true);
    expect((await inspectJournalWitness(file, prepared.witness)).state).toBe("unwritten");
    expect((await appendWitnessedFrame(file, prepared.witness, prepared.frame)).state).toBe("complete");
    const complete = await inspectJournalWitness(file, JSON.parse(JSON.stringify(prepared.witness)));
    expect(complete.state).toBe("complete");
    expect(complete.readBytes).toBeLessThanOrEqual(oldFrame.length + expected.length + 1);
    expect(complete.peakReadBufferBytes).toBeLessThanOrEqual(65536);
    expect((await readFile(file)).equals(Buffer.concat([history, oldFrame, expected]))).toBe(true);
    measurements.push(complete.readBytes - (history.length ? 1 : 0));
  }
  expect(measurements[0]).toBe(measurements[1]);
  expect(Buffer.concat([Buffer.from('{"unrelated":true}\n'.repeat(20000)), oldFrame, expected]).length)
    .toBeGreaterThan(measurements[1]); // A whole-file read would exceed the budget asserted above.
});

it.each(["old-middle", "new-middle", "shorter", "partial", "no-lf", "replaced", "different-id", "unexpected-suffix", "invalid-range"])(
  "preserves the journal when the reserved append is uncertain (%s)", async (fault) => {
    const { file } = await fixture();
    const env = creation();
    await writeFile(file, oldFrame);
    const prepared = (await prepareCreationWitness(file, env))!;
    let witness: unknown = prepared.witness;
    if (fault === "old-middle") {
      const different = Buffer.from(oldFrame);
      different[32768] = 0x41;
      await writeFile(file, different);
    } else if (fault === "new-middle") {
      const different = Buffer.from(prepared.frame);
      different[different.indexOf(Buffer.from("问"))] ^= 1;
      await appendFile(file, different);
    } else if (fault === "shorter") {
      await truncate(file, oldFrame.length - 1);
    } else if (fault === "partial" || fault === "no-lf") {
      await appendFile(file, prepared.frame.subarray(0, fault === "partial" ? -4 : -1));
    } else if (fault === "replaced") {
      await rename(file, `${file}.original`);
      await writeFile(file, oldFrame, { flag: "wx" });
    } else if (fault === "different-id") {
      await appendFile(file, prepared.frame);
      witness = { ...prepared.witness, eventId: "event-x", frameHash: hash(prepared.frame) };
    } else if (fault === "unexpected-suffix") {
      await appendFile(file, prepared.frame);
      await appendFile(file, `${JSON.stringify({ ...env, eventId: "event-3" })}\n`);
    } else {
      witness = { ...prepared.witness, baseLength: Number.MAX_SAFE_INTEGER };
    }
    const before = await readFile(file);
    expect((await inspectJournalWitness(file, witness)).state).toBe("unknown");
    expect((await appendWitnessedFrame(file, witness, prepared.frame)).state).toBe("unknown");
    expect((await readFile(file)).equals(before)).toBe(true);
  },
);

it("rejects malformed or out-of-range persisted reservations without reading the journal", async () => {
  const { file } = await fixture();
  await writeFile(file, oldFrame);
  const { witness, frame } = (await prepareCreationWitness(file, creation()))!;
  for (const bad of [null, "wrong", ...[
    { version: 2 }, { eventId: undefined }, { anchorStart: -1 }, { anchorStart: oldFrame.length + 1 },
    { frameLength: 1 }, { frameLength: 128 * 1024 * 1024 + 1 }, { frameHash: "invalid" }, { dev: "NaN" },
    { stagedName: "../stage", baseLength: 0, anchorStart: 0 },
  ].map((change) => ({ ...witness, ...change }))]) {
    expect(await inspectJournalWitness(file, bad)).toEqual({ state: "unknown", readBytes: 0, peakReadBufferBytes: 0 });
    expect((await appendWitnessedFrame(file, bad, frame)).state).toBe("unknown");
  }
  expect((await readFile(file)).equals(oldFrame)).toBe(true);
});

it("rejects a parseable old tail without LF before touching the journal", async () => {
  const { file } = await fixture();
  const unsealed = oldFrame.subarray(0, -1);
  await writeFile(file, unsealed);
  expect(await prepareCreationWitness(file, creation())).toBeUndefined();
  expect((await readFile(file)).equals(unsealed)).toBe(true);
  const other = `${file}.other`;
  await writeFile(other, "", { flag: "wx" });
  const ready = (await prepareCreationWitness(other, creation()))!;
  expect((await appendWitnessedFrame(other, ready.witness, ready.frame)).state).toBe("complete");
});

it.each(["available", "linked-empty", "collision", "stage-missing", "stage-nonempty"])(
  "checks first-file publication by identity and presence (%s)", async (mode) => {
    const { dir, file } = await fixture();
    const stagedName = ".cafe-witness-stage";
    const staged = join(dir, stagedName);
    await writeFile(staged, "", { flag: "wx" });
    const ready = (await prepareCreationWitness(file, creation(), stagedName))!;
    if (mode === "linked-empty") await link(staged, file);
    if (mode === "collision") await writeFile(file, "owner's existing bytes", { flag: "wx" });
    if (mode === "stage-missing") await unlink(staged);
    if (mode === "stage-nonempty") await appendFile(staged, "unexpected bytes");
    const canAppend = mode === "available" || mode === "linked-empty";
    expect((await inspectJournalWitness(file, ready.witness)).state).toBe(canAppend ? "unwritten" : "unknown");
    expect((await appendWitnessedFrame(file, ready.witness, ready.frame)).state).toBe(canAppend ? "complete" : "unknown");
    if (canAppend) {
      expect((await readFile(file)).equals(ready.frame)).toBe(true);
      expect((await readFile(staged)).equals(ready.frame)).toBe(true);
    } else if (mode === "collision") {
      expect(await readFile(file, "utf8")).toBe("owner's existing bytes");
    } else {
      await expect(readFile(file)).rejects.toMatchObject({ code: "ENOENT" });
    }
  },
);

it("witnesses the exact ordinary creation bytes from real HTTP and registered WS", async () => {
  const d = await startDaemon("witness-large", { mode: "root", bind: "127.0.0.1" });
  const client = new CafeClient({ daemon: d.addr });
  try {
    const text = "HTTP 问🌱";
    const body = JSON.stringify({ body: text + "x".repeat(1048576 - Buffer.byteLength(JSON.stringify({ body: text }))) });
    expect(Buffer.byteLength(body)).toBe(1048576);
    const http = await fetch(`http://${d.addr}/api/orders`, {
      method: "POST", headers: { "content-type": "application/json", "x-cafe-order-owner": "b".repeat(64) },
      body, signal: AbortSignal.timeout(8000),
    });
    expect(http.status).toBe(200);
    expect(await client.connect(identity("witness-registered"))).toMatchObject({ name: "witness-registered" });
    const wsBody = `${"x".repeat(65535)}问🌱${"x".repeat(2 * 1024 * 1024)}`;
    const ws = await client.ask({ body: wsBody });
    const result = [{ created: await http.json(), inputBytes: Buffer.byteLength(body), label: "HTTP" },
      { created: ws, inputBytes: Buffer.byteLength(wsBody), label: "WS body" }];
    for (const { created, inputBytes, label } of result) {
      const meta = d.daemon.store.getThread(created.threadId)!;
      const journal = await readFile(meta.file);
      const original = journal.subarray(0, journal.indexOf(10) + 1);
      const env = JSON.parse(original.toString("utf8")) as ThreadEnvelope;
      expect(env).toMatchObject({ orderId: created.orderId, event: { type: "order.created" } });
      expect(original.length).toBeGreaterThan(1048576);
      const { file } = await fixture();
      await writeFile(file, "", { flag: "wx" });
      const ready = (await prepareCreationWitness(file, env))!;
      expect(ready.frame.equals(original)).toBe(true);
      expect((await appendWitnessedFrame(file, ready.witness, ready.frame)).state).toBe("complete");
      expect((await readFile(file)).equals(original)).toBe(true);
      console.info(`${label}: ${inputBytes} input bytes, ${original.length} journal bytes`);
    }
  } finally {
    client.close();
    await d.stop();
  }
});

it("reports buffer and event-loop measurements for a 16 MiB internal envelope", async () => {
  const { file } = await fixture();
  const env = creation(`${"x".repeat(16 * 1024 * 1024)}尾🌿`);
  const old = Buffer.from(`${JSON.stringify({ ...env, eventId: "old" })}\n`);
  await writeFile(file, old);
  const lag = monitorEventLoopDelay({ resolution: 1 });
  lag.enable();
  const started = performance.now();
  try {
    const ready = (await prepareCreationWitness(file, env))!;
    expect(ready.frame.length).toBeGreaterThan(16 * 1024 * 1024);
    expect(ready.readBytes).toBeLessThanOrEqual(old.length * 2 + 1);
    const appended = await appendWitnessedFrame(file, ready.witness, ready.frame);
    expect(appended.state).toBe("complete");
    const inspected = await inspectJournalWitness(file, ready.witness);
    expect(inspected).toEqual({ state: "complete", readBytes: old.length + ready.frame.length, peakReadBufferBytes: 65536 });
    expect(lag.count).toBeGreaterThan(0);
    console.info(JSON.stringify({ frameBytes: ready.frame.length, prepareReadBytes: ready.readBytes, appendReadBytes: appended.readBytes,
      inspectionReadBytes: inspected.readBytes, readBufferBytes: inspected.peakReadBufferBytes,
      elapsedMs: performance.now() - started, eventLoopMaxMs: lag.max / 1e6 }));
  } finally {
    lag.disable();
  }
});

async function runChild(dir: string, command: string, request?: unknown, script = "k1b-strict-witness-child.ts") {
  const proc = fork(join(import.meta.dirname, "fixtures", script),
    [dir, command, ...(request ? [JSON.stringify(request)] : [])],
    { execArgv: [], stdio: ["ignore", "ignore", "inherit", "ipc"] });
  const signal = AbortSignal.timeout(5000);
  const exit = once(proc, "exit", { signal });
  const message = once(proc, "message", { signal });
  try {
    const value = await Promise.race([message.then(([value]) => value), exit.then(([code, why]) => {
      throw new Error(`fixture exited before ${command} barrier (${code}/${why})`);
    })]);
    expect(proc.kill("SIGKILL")).toBe(true);
    expect(await exit).toEqual([null, "SIGKILL"]);
    return value;
  } finally {
    if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
  }
}

it.each(["reserved", "linked", "partial", "complete"])("reopens a committed first-file reservation after SIGKILL (%s)", async (step) => {
  const { dir, file } = await fixture();
  await writeFile(join(dir, "request.json"), JSON.stringify(creation()), { flag: "wx" });
  expect(await runChild(dir, step)).toBe(step);
  const db = new DatabaseSync(join(dir, "reservation.db"), { readOnly: true });
  try {
    expect(db.prepare("SELECT COUNT(*) AS count FROM reservation").get()?.count).toBe(1);
  } finally {
    db.close();
  }
  expect(await runChild(dir, "inspect")).toBe(step === "complete" ? "complete" : step === "partial" ? "unknown" : "unwritten");
  if (step === "reserved") await expect(readFile(file)).rejects.toMatchObject({ code: "ENOENT" });
  else {
    const bytes = await readFile(file);
    const original = Buffer.from(`${JSON.stringify(creation())}\n`);
    const expected = step === "linked" ? Buffer.alloc(0) : step === "partial" ? original.subarray(0, -1) : original;
    expect(bytes.equals(expected)).toBe(true);
  }
});

const scope = { kind: "connector", principalId: "connector:fixture", key: "platform-event-1" };
const ids = { threadId: "thread", orderId: "order-2", eventId: "event-2" };
const response = { threadId: "thread", orderId: "order-2", decision: {
  mode: "unicast", router: "explicit", reason: "recorded outcome", candidates: ["agent"], targets: ["agent"],
} };

it.each([
  ["reserved", { state: "unwritten", ...ids }, false],
  ["partial", { state: "unresolved" }, true],
  ["complete", { state: "committed", ...ids }, true],
  // K1b D review P0-1: state settled committed before order.routed; later suffix does not hide
  // the exact committed IDs. The lookup trusts the settled row after structural validation.
  ["complete-suffix", { state: "committed", ...ids }, true],
  ["responded", { state: "responded", response }, true],
  ["responded-wrong-id", { state: "unresolved" }, true],
])("looks up the original witnessed request without writing after SIGKILL (%s)", async (step, expected, hasJournal) => {
  const { dir, file } = await fixture();
  const first = { id: "attachment-1", name: "one.txt", size: 1, sha256: "1".repeat(64) };
  const second = { id: "attachment-2", name: "two.txt", size: 2, sha256: "2".repeat(64) };
  const input = { ...scope, request: { body: "问🌱", attachments: [first, second] } };
  const recordedAt = 100;
  const expiresAt = recordedAt + 600_000;
  const order = creation();
  if (order.event.type !== "order.created") throw new Error("fixture must be a creation");
  order.event.order.attachments = [first, second].map((attachment) => ({ ...attachment, mime: "text/plain" }));
  await writeFile(join(dir, "request.json"), JSON.stringify(order), { flag: "wx" });
  await writeFile(join(dir, "request-scope.json"), JSON.stringify({ ...input, response, expiresAt }), { flag: "wx" });
  expect(await runChild(dir, step as string)).toBe(step);

  const reservation = join(dir, "reservation.db");
  const dbBefore = await readFile(reservation);
  const journalBefore = hasJournal ? await readFile(file) : undefined;
  if (journalBefore) {
    const frame = Buffer.from(`${JSON.stringify(order)}\n`);
    if (step === "complete-suffix") {
      expect(journalBefore.subarray(0, frame.length).equals(frame)).toBe(true);
      expect(journalBefore.length).toBeGreaterThan(frame.length);
    } else {
      expect(journalBefore.equals(step === "partial" ? frame.subarray(0, -1) : frame)).toBe(true);
    }
  }
  const lookup = (change: Record<string, unknown> = {}) => runChild(dir, "lookup", {
    ...input, request: { ...input.request, kind: "order" }, now: recordedAt, ...change,
  });
  const answer = await lookup();
  expect(answer).toEqual({ outcome: expected, readBytes: expect.any(Number) });
  if (step === "complete" || step === "complete-suffix" || step === "responded" || step === "responded-wrong-id") {
    // Settled rows are adjudicated from structurally validated IDs without a journal read.
    expect((answer as { readBytes: number }).readBytes).toBe(0);
  }
  if (step === "complete") {
    const missed = { outcome: { state: "unresolved" }, readBytes: 0 };
    expect(await lookup({ kind: "human" })).toEqual(missed);
    expect(await lookup({ principalId: "connector:other" })).toEqual(missed);
    expect(await lookup({ key: "unknown" })).toEqual(missed);
    expect(await lookup({ now: expiresAt })).toEqual(missed);
    expect(await lookup({ request: { ...input.request, body: "问🌱 " } })).toEqual({ outcome: { state: "conflict" }, readBytes: 0 });
    expect(await lookup({ request: { body: "问🌱", attachments: [second, first] } })).toEqual({ outcome: { state: "conflict" }, readBytes: 0 });
    expect(await lookup({ request: { body: "问🌱", attachments: [{ ...first, id: "changed-attachment" }, second] } }))
      .toEqual({ outcome: { state: "conflict" }, readBytes: 0 });
    expect(await lookup()).toEqual({ outcome: expected, readBytes: 0 });
  }
  expect((await readFile(reservation)).equals(dbBefore)).toBe(true);
  if (journalBefore) expect((await readFile(file)).equals(journalBefore)).toBe(true);
  else await expect(readFile(file)).rejects.toMatchObject({ code: "ENOENT" });
});

it.each([
  ["reserved", "unwritten"],
  ["partial", "unknown"],
  ["replaced", "unknown"],
  ["complete", "eligible"],
] as const)("reopens the exact sender obligation after SIGKILL (%s)", async (step, verdict) => {
  const { dir, file } = await fixture();
  const seed = Buffer.from(`${JSON.stringify(creation())}\n`);
  await writeFile(file, seed, { flag: "wx" });
  const assignment = { assignmentId: "assignment-1", targetHostId: "recipient-host", targetAgentId: "recipient-agent",
    bodyHash: "a".repeat(64), relayMode: "strict" };
  const event = { ...ids, eventId: "assignment-event", host: "owner", eventHostId: "source-host", at: 43,
    event: { type: "order.assigned", assignment } };
  const scope = { sourceHostId: "source-host", targetHostId: "recipient-host", generation: "fixture-home-1" };
  const writer = { ...scope, event };
  const run = (command: string, input: unknown) => runChild(dir, command, input, "k1b-assignment-obligation-child.ts");
  expect(await run(step === "replaced" ? "complete" : step, writer)).toBe(step === "replaced" ? "complete" : step);
  const frame = Buffer.from(`${JSON.stringify({ eventId: event.eventId, threadId: event.threadId,
    orderId: event.orderId, host: event.host, eventHostId: event.eventHostId, at: event.at, event: event.event })}\n`);
  const bytes = step === "reserved" ? seed : Buffer.concat([seed, step === "partial" ? frame.subarray(0, -1) : frame]);
  expect((await readFile(file)).equals(bytes)).toBe(true);
  if (step === "replaced") {
    await rename(file, `${file}.original`);
    await writeFile(file, bytes, { flag: "wx" });
  }
  const stored = await readFile(join(dir, "obligation.db"));
  const expected = { state: verdict, ...(verdict === "eligible" ? { ...scope,
    assignmentId: assignment.assignmentId, targetAgentId: assignment.targetAgentId,
    threadId: event.threadId, orderId: event.orderId, eventId: event.eventId,
  } : {}) };
  if (step === "complete") {
    const other = { ...writer, event: { ...event, eventId: "next-event", event: { ...event.event,
      assignment: { ...assignment, assignmentId: "next-assignment" },
    } } };
    expect(await run("complete", other)).toBe("full");
    expect(await run("inspect", { ...scope, targetHostId: "wrong-host" })).toEqual({ state: "unknown", readBytes: 0 });
    expect(await run("inspect", { ...scope, sourceHostId: "wrong-host" })).toEqual({ state: "unknown", readBytes: 0 });
    expect(await run("inspect", { ...scope, generation: "wrong-generation" })).toEqual({ state: "unknown", readBytes: 0 });
  }
  const actual = await run("inspect", scope);
  expect(actual).toEqual({ ...expected, readBytes: expect.any(Number) });
  expect((await readFile(join(dir, "obligation.db"))).equals(stored)).toBe(true);
  if (step === "complete") {
    expect(actual).toEqual({ ...expected, readBytes: bytes.length });
    const reservationPath = join(dir, "obligation.db");
    const db = new DatabaseSync(reservationPath);
    try {
      db.prepare("UPDATE obligation SET target_host_id = ? WHERE slot = 1").run("other-target");
    } finally {
      db.close();
    }
    expect(await run("inspect", { ...scope, targetHostId: "other-target" })).toEqual({ state: "unknown", readBytes: 0 });
  }
  expect((await readFile(file)).equals(bytes)).toBe(true);
});

it("refuses a body-bearing legacy assignment at the strict witness boundary", async () => {
  const { file } = await fixture();
  const seed = Buffer.from(`${JSON.stringify(creation())}\n`);
  await writeFile(file, seed, { flag: "wx" });
  const assignment = { assignmentId: "assignment", targetHostId: "receiver", targetAgentId: "worker",
    bodyHash: "b".repeat(64), relayMode: "strict" as const, body: "private legacy body", history: [] };
  const candidate: ThreadEnvelope = { ...ids, host: "owner", eventHostId: "source-host", at: 43,
    event: { type: "order.assigned", assignment },
  };
  expect(await prepareAssignmentWitness(file, candidate)).toBeUndefined();
  expect((await readFile(file)).equals(seed)).toBe(true);
});
