import { appendFile, link, readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ThreadEnvelope } from "@cafe/protocol";
import { appendWitnessedCreation, inspectCreationWitness, prepareCreationWitness } from "../../packages/daemon/src/journal-witness.ts";

const [, , home, step] = process.argv;
if (!process.send || !home || !basename(home).startsWith("cafe-k1b-strict-")) throw new Error("isolated fixture required");
const request = JSON.parse(await readFile(join(home, "request.json"), "utf8")) as ThreadEnvelope;
const file = join(home, "thread.jsonl");
const stagedName = ".cafe-witness-stage";
const stage = join(home, stagedName);
const reopen = step === "inspect";
const db = new DatabaseSync(join(home, "reservation.db"), { readOnly: reopen });

let value: string | undefined;
try {
  if (reopen) {
    const row = db.prepare("SELECT evidence FROM reservation WHERE id = 1").get();
    if (!row) throw new Error("no committed reservation");
    value = (await inspectCreationWitness(file, JSON.parse(String(row.evidence)))).state;
  } else {
    await writeFile(stage, "", { flag: "wx" });
    const ready = await prepareCreationWitness(file, request, stagedName);
    if (!ready) throw new Error("could not prepare the empty reservation");
    db.exec("CREATE TABLE reservation(id INTEGER PRIMARY KEY, evidence TEXT NOT NULL)");
    db.prepare("INSERT INTO reservation VALUES (1, ?)").run(JSON.stringify(ready.witness));
    if (step === "linked" || step === "partial") {
      // Simulate the exact intermediate filesystem state without adding hooks to the writer.
      await link(stage, file);
      if (step === "partial") await appendFile(file, ready.frame.subarray(0, -1));
    } else if (step === "complete") {
      const result = await appendWitnessedCreation(file, ready.witness, ready.frame);
      if (result.state !== "complete") throw new Error(`unexpected append result: ${result.state}`);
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
