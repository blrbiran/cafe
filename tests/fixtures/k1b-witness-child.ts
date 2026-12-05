// Isolated synthetic process proof; do not connect this writer to Cafe.
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { checkWitness, prepareWitness, type ByteWitness } from "./k1b-byte-witness.ts";

const home = process.argv[2];
if (!process.send || !home || !basename(home).startsWith("cafe-k1b-witness-proof-") ||
    readFileSync(join(home, "witness-fixture"), "utf8") !== "k1b-ephemeral\n") throw new Error("isolated fixture required");
const db = new DatabaseSync(join(home, "witness.db"));
db.exec(`PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS hints(thread TEXT PRIMARY KEY, scope TEXT UNIQUE NOT NULL, ord TEXT NOT NULL, evidence TEXT NOT NULL, outcome TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS current_orders(thread TEXT PRIMARY KEY, ord TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS actions(kind TEXT NOT NULL, thread TEXT NOT NULL);`);

type Attempt = { thread: string; scope: string; order: string; event: string; fingerprint: string; previous?: string };
type Hint = Attempt & { witness: ByteWitness };
type Row = { thread: string; scope: string; ord: string; evidence: string; outcome: "pending" | "complete" };
const rows = () => db.prepare("SELECT * FROM hints ORDER BY thread LIMIT 9").all() as unknown as Row[];
const byThread = (thread: string) => db.prepare("SELECT * FROM hints WHERE thread = ?").get(thread) as Row | undefined;
const byScope = (scope: string) => db.prepare("SELECT * FROM hints WHERE scope = ?").get(scope) as Row | undefined;
const current = (thread: string) => db.prepare("SELECT ord FROM current_orders WHERE thread = ?").get(thread)?.ord;
const bounded = (x: unknown): x is string => typeof x === "string" && x.length > 0 && x.length <= 128;
const safeThread = (x: string) => bounded(x) && /^[a-z0-9-]+$/.test(x);
const file = (thread: string) => {
  if (!safeThread(thread)) throw new Error("invalid thread key");
  return join(home, `${thread}.jsonl`);
};
const line = ({ order, event }: Attempt) => Buffer.from(`${JSON.stringify({ type: "order.created", order, event })}\n`);
const put = (thread: string, order: string) => db.prepare("INSERT INTO current_orders VALUES(?, ?) ON CONFLICT(thread) DO UPDATE SET ord=excluded.ord").run(thread, order);

function hint(row: Row): Hint {
  if (!bounded(row.scope) || !safeThread(row.thread) || !bounded(row.ord) || row.evidence.length > 2048 || !["pending", "complete"].includes(row.outcome)) throw new Error("invalid persisted hint");
  const h = JSON.parse(row.evidence) as Hint;
  if (h.thread !== row.thread || h.scope !== row.scope || h.order !== row.ord || !bounded(h.event) || !bounded(h.fingerprint) ||
      (h.previous !== undefined && !bounded(h.previous)) || !h.witness || !bounded(h.witness.hash) ||
      !Number.isInteger(h.witness.length) || h.witness.length < 1 || h.witness.length > 65536) throw new Error("invalid persisted evidence");
  return h;
}

let loaded = false;
const pending = (thread: string, scope: string) => byThread(thread)?.outcome === "pending" || byScope(scope)?.outcome === "pending";
function handle(msg: { type: string; thread: string; scope: string; attempt: Attempt; mode?: "no-lf" | "torn" }) {
  const { type, thread, scope } = msg;
  if (type === "load") {
    loaded = false;
    const data = rows();
    if (data.length > 8) throw new Error("capacity overflow");
    data.forEach(hint);
    loaded = true;
    return "loaded";
  }
  if (type === "probe") {
    const admitted = loaded && !pending(thread, scope);
    return { append: admitted, dispatch: admitted };
  }
  if (!loaded) throw new Error("not ready");
  if (type === "try-append" || type === "try-dispatch") {
    if (pending(thread, scope)) throw new Error("pending witness");
    db.prepare("INSERT INTO actions VALUES(?, ?)").run(type, thread);
    return "performed";
  }
  if (type === "seed") {
    writeFileSync(file(thread), '{"type":"order.closed","order":"old-order","result":"kept"}\n', { flag: "wx" });
    put(thread, "old-order");
    return "seeded";
  }
  if (type === "prepare") {
    const a = msg.attempt;
    if (!safeThread(a.thread) || ![a.scope, a.order, a.event, a.fingerprint].every(bounded)) throw new Error("invalid attempt");
    const known = byScope(a.scope);
    if (known && (hint(known).fingerprint !== a.fingerprint || known.thread !== a.thread)) throw new Error("fingerprint conflict");
    if (known?.outcome === "complete") return known.ord;
    if (known || byThread(a.thread)) throw new Error("pending thread");
    if (rows().length >= 8) throw new Error("capacity reached");
    if (current(a.thread) !== a.previous) throw new Error("unexpected preceding Order");
    const evidence = JSON.stringify({ ...a, witness: prepareWitness(file(a.thread), line(a)) });
    if (evidence.length > 2048) throw new Error("byte capacity reached");
    // Autocommit of this SQLite statement completes before the `prepared` response.
    db.prepare("INSERT INTO hints VALUES (?, ?, ?, ?, 'pending')").run(a.thread, a.scope, a.order, evidence);
    return "prepared";
  }
  const row = byThread(thread);
  if (!row || row.scope !== scope) throw new Error("no matching witness");
  const h = hint(row);
  const path = file(thread);
  const disposition = checkWitness(path, h.witness);
  if (type === "classify") return disposition;
  if (type === "write") {
    if (row.outcome !== "pending" || disposition !== "unwritten") throw new Error("cannot append");
    const bytes = line(h);
    appendFileSync(path, msg.mode ? bytes.subarray(0, msg.mode === "no-lf" ? -1 : -5) : bytes);
    return "written";
  }
  if (type === "project") {
    if (disposition !== "complete") throw new Error("not complete");
    const before = current(thread);
    if (before === h.order) return h.order;
    if (before !== h.previous) throw new Error("unexpected projection");
    put(thread, h.order);
    return h.order;
  }
  if (type === "finish") {
    if (disposition === "complete") {
      if (current(thread) !== h.order) throw new Error("projection not committed");
      db.prepare("UPDATE hints SET outcome='complete' WHERE thread=? AND ord=?").run(thread, h.order);
    } else if (disposition === "unwritten" && row.outcome === "pending" && current(thread) === h.previous) {
      db.prepare("DELETE FROM hints WHERE thread=? AND ord=? AND outcome='pending'").run(thread, h.order);
    }
    return disposition;
  }
  throw new Error("unknown fixture step");
}

process.on("message", (msg: Parameters<typeof handle>[0]) => {
  try { process.send!({ type: msg.type, value: handle(msg) }); }
  catch (error) { process.send!({ type: msg.type, error: (error as Error).message }); }
});
process.on("disconnect", () => db.close());
