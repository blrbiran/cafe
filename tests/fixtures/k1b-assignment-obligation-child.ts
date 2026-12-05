import { createHash } from "node:crypto";
import { appendFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { OrderAssignmentReference, ThreadEnvelope } from "@cafe/protocol";
import { appendWitnessedFrame, inspectJournalWitness, prepareAssignmentWitness } from "../../packages/daemon/src/journal-witness.ts";

const [, , home, step, wire] = process.argv;
if (!process.send || !home || !basename(home).startsWith("cafe-k1b-strict-")) throw new Error("isolated fixture required");
const file = join(home, "thread.jsonl");
const input = JSON.parse(wire) as { sourceHostId: string; targetHostId: string; generation: string; event?: ThreadEnvelope };
const db = new DatabaseSync(join(home, "obligation.db"), { readOnly: step === "inspect" });

async function inspect() {
  const row = db.prepare(`SELECT evidence, frame FROM obligation
    WHERE source_host_id = ? AND target_host_id = ? AND generation = ?`)
    .get(input.sourceHostId, input.targetHostId, input.generation);
  const unknown = { state: "unknown", readBytes: 0 };
  if (!row || typeof row.frame !== "string") return unknown;
  const evidence = JSON.parse(String(row.evidence));
  if (createHash("sha256").update(row.frame).digest("hex") !== evidence.frameHash) return unknown;
  const env = JSON.parse(row.frame) as ThreadEnvelope;
  if (!ThreadEnvelope.safeParse(env).success || env.event.type !== "order.assigned" || env.eventHostId !== input.sourceHostId) return unknown;
  const assignment = OrderAssignmentReference.strict().safeParse(env.event.assignment);
  if (!assignment.success || assignment.data.targetHostId !== input.targetHostId) return unknown;
  const { state, readBytes } = await inspectJournalWitness(file, evidence);
  if (state !== "complete") return { state, readBytes };
  return { state: "eligible", readBytes, eventId: env.eventId, threadId: env.threadId, orderId: env.orderId,
    sourceHostId: env.eventHostId, targetHostId: assignment.data.targetHostId, generation: input.generation,
    assignmentId: assignment.data.assignmentId, targetAgentId: assignment.data.targetAgentId };
}

async function write() {
  if (step !== "reserved" && step !== "partial" && step !== "complete") throw new Error("unknown fixture step");
  const env = input.event;
  if (!env || env.event.type !== "order.assigned" || !ThreadEnvelope.safeParse(env).success ||
      env.eventHostId !== input.sourceHostId || !input.generation) throw new Error("invalid fixture source");
  const assignment = OrderAssignmentReference.parse(env.event.assignment);
  if (assignment.targetHostId !== input.targetHostId) throw new Error("invalid fixture destination");
  const ready = await prepareAssignmentWitness(file, env);
  if (!ready) throw new Error("assignment witness unavailable");
  // The single slot is the fixture budget. It cannot be replaced by a different reservation.
  db.exec(`CREATE TABLE IF NOT EXISTS obligation(slot INTEGER PRIMARY KEY CHECK(slot = 1), evidence TEXT NOT NULL,
    source_host_id TEXT NOT NULL, target_host_id TEXT NOT NULL, generation TEXT NOT NULL, frame TEXT NOT NULL)`);
  const reservation = db.prepare("INSERT INTO obligation VALUES (1, ?, ?, ?, ?, ?) ON CONFLICT(slot) DO NOTHING")
    .run(JSON.stringify(ready.witness), input.sourceHostId, input.targetHostId, input.generation, ready.frame.toString("utf8"));
  if (!reservation.changes) return "full";
  if (step === "partial") await appendFile(file, ready.frame.subarray(0, -1));
  if (step === "complete" && (await appendWitnessedFrame(file, ready.witness, ready.frame)).state !== "complete") {
    throw new Error("assignment append did not complete");
  }
  return step;
}

try {
  const result = step === "inspect" ? await inspect() : await write();
  process.on("disconnect", () => db.close());
  process.on("message", () => {});
  process.send(result);
} catch (error) {
  db.close();
  throw error;
}
