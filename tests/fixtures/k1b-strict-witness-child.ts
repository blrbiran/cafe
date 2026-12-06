import { createHash } from "node:crypto";
import { appendFile, link, readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { CreateOrderParams, RoutingDecision, canonicalJson, type ThreadEnvelope } from "@cafe/protocol";
import { appendWitnessedFrame, inspectJournalWitness, prepareCreationWitness } from "../../packages/daemon/src/journal-witness.ts";

const [, , home, step, lookupJson] = process.argv;
if (!process.send || !home || !basename(home).startsWith("cafe-k1b-strict-")) throw new Error("isolated fixture required");
const file = join(home, "thread.jsonl");
const stagedName = ".cafe-witness-stage";
const stage = join(home, stagedName);
const reopen = step === "inspect" || step === "lookup";
const db = new DatabaseSync(join(home, "reservation.db"), { readOnly: reopen });

type Scope = { kind: string; principalId: string; key: string; request: unknown };
type SavedResponse = { threadId: string; orderId: string; decision: unknown };
function fingerprint(request: unknown): string {
  const { attachments, ...parsed } = CreateOrderParams.parse(request);
  return createHash("sha256").update(canonicalJson([1, parsed, attachments?.map(({ id }) => id) ?? []])).digest("hex");
}

async function lookup(query: Scope & { now: number }) {
  const row = db.prepare(`SELECT evidence, fingerprint, expires_at, response, state
    FROM reservation WHERE principal_kind = ? AND principal_id = ? AND request_key = ?`)
    .get(query.kind, query.principalId, query.key);
  const unresolved = { state: "unresolved" };
  if (!row || query.now >= Number(row.expires_at)) return { outcome: unresolved, readBytes: 0 };
  if (fingerprint(query.request) !== row.fingerprint) return { outcome: { state: "conflict" }, readBytes: 0 };

  const evidence = JSON.parse(String(row.evidence));
  const { threadId, orderId, eventId } = evidence;
  // Settled committed/responded rows were advanced synchronously at the append boundary, before
  // any later frame could append a suffix. Trust the structurally valid IDs without re-reading
  // the journal: suffixes would only make the EOF-based witness report unknown (K1b D P0-1).
  if (row.state === "committed") {
    if (typeof threadId !== "string" || typeof orderId !== "string" || typeof eventId !== "string") {
      return { outcome: unresolved, readBytes: 0 };
    }
    return { outcome: { state: "committed", threadId, orderId, eventId }, readBytes: 0 };
  }
  if (row.state === "responded" && row.response !== null) {
    const response = JSON.parse(String(row.response)) as SavedResponse;
    if (response.threadId !== threadId || response.orderId !== orderId || !RoutingDecision.safeParse(response.decision).success) {
      return { outcome: unresolved, readBytes: 0 };
    }
    return { outcome: { state: "responded", response }, readBytes: 0 };
  }
  // Still reserved: inspect the journal (only this state reads bytes). A complete frame means
  // the process died between append and settle; a suffix on a reserved row is unknown by design.
  const { state, readBytes } = await inspectJournalWitness(file, evidence);
  if (state === "unknown") return { outcome: unresolved, readBytes };
  if (state === "unwritten") return { outcome: { state, threadId, orderId, eventId }, readBytes };
  return { outcome: { state: "committed", threadId, orderId, eventId }, readBytes };
}

let value: string | Awaited<ReturnType<typeof lookup>>;
try {
  if (step === "lookup") {
    value = await lookup(JSON.parse(lookupJson));
  } else if (step === "inspect") {
    const row = db.prepare("SELECT evidence FROM reservation WHERE id = 1").get();
    if (!row) throw new Error("no committed reservation");
    value = (await inspectJournalWitness(file, JSON.parse(String(row.evidence)))).state;
  } else {
    const request = JSON.parse(await readFile(join(home, "request.json"), "utf8")) as ThreadEnvelope;
    const scopeJson = await readFile(join(home, "request-scope.json"), "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    });
    const scope = scopeJson ? JSON.parse(scopeJson) as Scope & { expiresAt: number; response: SavedResponse } : undefined;
    await writeFile(stage, "", { flag: "wx" });
    const ready = await prepareCreationWitness(file, request, stagedName);
    if (!ready) throw new Error("could not prepare the empty reservation");
    db.exec(`CREATE TABLE reservation(id INTEGER PRIMARY KEY, evidence TEXT NOT NULL, principal_kind TEXT,
      principal_id TEXT, request_key TEXT, fingerprint TEXT, expires_at INTEGER, response TEXT,
      state TEXT NOT NULL DEFAULT 'reserved')`);
    db.prepare(`INSERT INTO reservation(id, evidence, principal_kind, principal_id, request_key, fingerprint, expires_at)
      VALUES (1, ?, ?, ?, ?, ?, ?)`).run(JSON.stringify(ready.witness), scope?.kind ?? null,
      scope?.principalId ?? null, scope?.key ?? null, scope ? fingerprint(scope.request) : null, scope?.expiresAt ?? null);
    if (step === "linked" || step === "partial") {
      // Simulate the exact intermediate filesystem state without adding hooks to the writer.
      await link(stage, file);
      if (step === "partial") await appendFile(file, ready.frame.subarray(0, -1));
    } else if (step === "complete" || step === "complete-suffix" || step === "responded" || step === "responded-wrong-id") {
      const result = await appendWitnessedFrame(file, ready.witness, ready.frame);
      if (result.state !== "complete") throw new Error(`unexpected append result: ${result.state}`);
      // K1b D review P0-1: settle committed synchronously at the append boundary, before any
      // later frame can append a suffix the witnessed range no longer covers.
      db.prepare("UPDATE reservation SET state = 'committed' WHERE id = 1").run();
      if (step === "complete-suffix") {
        // The real entry appends order.routed milliseconds after order.created: a later frame is
        // a suffix the witnessed range no longer covers (K1b D review P0-1).
        await appendFile(file, Buffer.from(`${JSON.stringify({ ...request, eventId: "event-3", at: 43, event: { type: "order.routed", decision: { mode: "unicast", router: "explicit", reason: "fixture", candidates: [], targets: [] } } })}\n`));
      }
      if (step !== "complete" && step !== "complete-suffix") {
        if (!scope) throw new Error("no request scope for response");
        const response = step === "responded" ? scope.response : { ...scope.response, orderId: "another-order" };
        db.prepare("UPDATE reservation SET response = ?, state = 'responded' WHERE id = 1").run(JSON.stringify(response));
      }
    } else if (step !== "reserved") {
      throw new Error(`unknown fixture step: ${step}`);
    }
    value = step;
  }
} catch (error) {
  db.close();
  throw error;
}

// Keep the connection and IPC open through the barrier. The parent must not test a clean close.
process.on("disconnect", () => db.close());
process.on("message", () => {});
process.send(value);
