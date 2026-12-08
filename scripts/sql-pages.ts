/**
 * Round 96 (#319 v12 §1): how many pages each write statement costs at COMMIT.
 *
 * `node:sqlite` exposes no per-statement dirty-page counter, so this records every write a daemon's
 * connection issues during a measured window (SQL text and arguments, transaction control included),
 * snapshots the database at the window's start, and replays the recording on copies of the snapshot
 * with automatic checkpoints off. The WAL then grows by exactly one frame per page written at each
 * COMMIT, so `frames = (walSize - 32) / (pageSize + 24)` is the page count.
 *
 * Three replays answer three questions:
 *   - as recorded (same groups, same savepoints): total frames, frames per COMMIT, CPU per template;
 *   - leave one template out (same groups): the frames that template adds to real commits — the
 *     number that matters, since pages shared inside a group are written once;
 *   - drop one index: the frames that index adds.
 *
 * Measurement only; nothing here runs in the product.
 */
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { deserialize, serialize } from "node:v8";

export type TraceOp = { sql: string; args: unknown[] };
type Trace = { snapshot: string; ops: TraceOp[] };

const owners = new WeakMap<StatementSync, DatabaseSync>();
const active = new Map<DatabaseSync, Trace>();
const CONTROL = /^\s*(BEGIN|COMMIT|SAVEPOINT|RELEASE|ROLLBACK)\b/i;
const READ = /^\s*(SELECT|WITH|PRAGMA\s+\w+\s*(\(|$)|EXPLAIN)/i;

/** Patch `node:sqlite` once, before any daemon opens its database. */
export function installSqlTrace(): void {
  const proto = DatabaseSync.prototype as unknown as Record<string, (...a: unknown[]) => unknown>;
  const prepare = proto.prepare!;
  proto.prepare = function (this: DatabaseSync, ...a: unknown[]) {
    const s = prepare.apply(this, a) as StatementSync;
    owners.set(s, this);
    return s;
  };
  const exec = proto.exec!;
  proto.exec = function (this: DatabaseSync, ...a: unknown[]) {
    const t = active.get(this);
    if (t && !READ.test(String(a[0]))) t.ops.push({ sql: String(a[0]), args: [] });
    return exec.apply(this, a);
  };
  const sproto = StatementSync.prototype as unknown as Record<string, (...a: unknown[]) => unknown>;
  for (const method of ["run", "get", "all"] as const) {
    const original = sproto[method]!;
    sproto[method] = function (this: StatementSync, ...args: unknown[]) {
      const db = owners.get(this);
      const t = db && active.get(db);
      if (t && (method === "run" || !READ.test(this.sourceSQL))) t.ops.push({ sql: this.sourceSQL, args });
      return original.apply(this, args);
    };
  }
}

/** Snapshot `db` (file at `file`) and start recording its writes. Call with no transaction open. */
export function startTrace(db: DatabaseSync, file: string, dir: string): void {
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  const snapshot = join(dir, `snap-${active.size}.db`);
  copyFileSync(file, snapshot);
  active.set(db, { snapshot, ops: [] });
}

export function stopTraces(): Trace[] {
  const out = [...active.values()];
  active.clear();
  return out;
}

const template = (sql: string) => sql.replace(/\s+/g, " ").trim().slice(0, 140);

type Replay = { commits: number; frames: number; errors: number; us: Map<string, number>; count: Map<string, number> };

/** Keep a recording (snapshots + ops) so candidate schemas can be compared offline. */
export function saveTraces(traces: Trace[], dir: string): void {
  mkdirSync(dir, { recursive: true });
  traces.forEach((t, i) => {
    copyFileSync(t.snapshot, join(dir, `snap-${i}.db`));
    writeFileSync(join(dir, `ops-${i}.bin`), serialize(t.ops));
  });
}

export function loadTraces(dir: string): Trace[] {
  return readdirSync(dir).filter((f) => /^ops-\d+\.bin$/.test(f)).sort().map((f) => {
    const i = f.match(/\d+/)![0];
    return { snapshot: join(dir, `snap-${i}.db`), ops: deserialize(readFileSync(join(dir, f))) as TraceOp[] };
  });
}

type ReplayOpts = { skip?: string; skipPrefixes?: string[]; setup?: string | ((db: DatabaseSync) => void); rewrite?: (op: TraceOp) => TraceOp | TraceOp[] | undefined };

function replay(t: Trace, opts: ReplayOpts = {}): Replay {
  const dir = mkdtempSync(join(tmpdir(), "cafe-pages-"));
  const file = join(dir, "r.db");
  copyFileSync(t.snapshot, file);
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA wal_autocheckpoint = 0; PRAGMA cache_size = -64000; PRAGMA temp_store = MEMORY;");
  if (typeof opts.setup === "string") db.exec(opts.setup);
  else opts.setup?.(db);
  const pageSize = (db.prepare("PRAGMA page_size").get() as { page_size: number }).page_size;
  const walFrames = () => {
    try {
      const size = statSync(`${file}-wal`).size;
      return size > 32 ? (size - 32) / (pageSize + 24) : 0;
    } catch {
      return 0;
    }
  };
  const statements = new Map<string, StatementSync>();
  const r: Replay = { commits: 0, frames: 0, errors: 0, us: new Map(), count: new Map() };
  let before = walFrames();
  const expanded = opts.rewrite ? t.ops.flatMap((op) => opts.rewrite!(op) ?? []) : t.ops;
  for (const op of expanded) {
    const key = template(op.sql);
    if (opts.skip === key) continue;
    if (opts.skipPrefixes?.some((p) => op.sql.replace(/\s+/g, " ").trim().startsWith(p))) continue;
    const control = CONTROL.test(op.sql);
    let s = statements.get(op.sql);
    if (!s) {
      try {
        s = db.prepare(op.sql);
      } catch {
        r.errors++;
        continue;
      }
      statements.set(op.sql, s);
    }
    const t0 = process.hrtime.bigint();
    try {
      s.run(...(op.args as never[]));
    } catch {
      r.errors++;
      if (control && /^\s*COMMIT/i.test(op.sql) && db.isTransaction) db.exec("ROLLBACK");
    }
    const us = Number(process.hrtime.bigint() - t0) / 1000;
    if (/^\s*COMMIT/i.test(op.sql)) {
      r.commits++;
      const now = walFrames();
      r.frames += now - before;
      before = now;
    }
    r.us.set(key, (r.us.get(key) ?? 0) + us);
    r.count.set(key, (r.count.get(key) ?? 0) + 1);
  }
  if (db.isTransaction) db.exec("ROLLBACK");
  db.close();
  rmSync(dir, { recursive: true, force: true });
  return r;
}

/** Replay every trace and print the page breakdown. */
export function analyze(traces: Trace[], top = 18): string {
  const lines: string[] = [];
  const sum = (f: (t: Trace) => number) => traces.reduce((n, t) => n + f(t), 0);
  const bases = traces.map((t) => replay(t));
  const commits = bases.reduce((n, b) => n + b.commits, 0);
  const frames = bases.reduce((n, b) => n + b.frames, 0);
  const errors = bases.reduce((n, b) => n + b.errors, 0);
  lines.push(`replay: ${sum((t) => t.ops.length)} ops, ${commits} commits, ${frames} frames (${(frames / Math.max(1, commits)).toFixed(2)} pages/commit), ${errors} replay errors`);

  const count = new Map<string, number>();
  const us = new Map<string, number>();
  for (const b of bases) {
    for (const [k, v] of b.count) count.set(k, (count.get(k) ?? 0) + v);
    for (const [k, v] of b.us) us.set(k, (us.get(k) ?? 0) + v);
  }
  const writes = [...count.keys()].filter((k) => !CONTROL.test(k));
  lines.push("", "CPU in replay (µs, as recorded):");
  for (const k of [...us.keys()].sort((a, b) => us.get(b)! - us.get(a)!).slice(0, top)) {
    lines.push(`  ${String(Math.round(us.get(k)!)).padStart(9)} µs  ${String(count.get(k)).padStart(7)}×  ${(us.get(k)! / count.get(k)!).toFixed(1).padStart(6)} µs/op  ${k}`);
  }
  lines.push("", "Frames each template adds (leave it out, same groups):");
  const marginal: Array<[string, number, number]> = [];
  for (const k of writes.sort((a, b) => count.get(b)! - count.get(a)!).slice(0, top * 2)) {
    let without = 0;
    let errs = 0;
    for (const t of traces) {
      const r = replay(t, { skip: k });
      without += r.frames;
      errs += r.errors;
    }
    marginal.push([k, frames - without, errs - errors]);
  }
  for (const [k, d, e] of marginal.sort((a, b) => b[1] - a[1])) {
    lines.push(`  ${String(d).padStart(7)} frames  ${((d / Math.max(1, frames)) * 100).toFixed(1).padStart(5)}%  ${String(count.get(k)).padStart(7)}×${e ? ` (+${e} errors)` : ""}  ${k}`);
  }
  // Index cost: drop each secondary index on the snapshot, same replay.
  const probe = new DatabaseSync(traces[0]!.snapshot, { readOnly: true });
  const indexes = probe.prepare("SELECT name, tbl_name AS tbl FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL ORDER BY tbl_name, name").all() as Array<{ name: string; tbl: string }>;
  probe.close();
  lines.push("", "Frames each index adds (drop it, same replay):");
  const idx: Array<[string, number]> = [];
  for (const { name, tbl } of indexes) {
    let without = 0;
    for (const t of traces) without += replay(t, { setup: `DROP INDEX IF EXISTS "${name}"` }).frames;
    idx.push([`${tbl}.${name}`, frames - without]);
  }
  for (const [k, d] of idx.sort((a, b) => b[1] - a[1])) lines.push(`  ${String(d).padStart(7)} frames  ${((d / Math.max(1, frames)) * 100).toFixed(1).padStart(5)}%  ${k}`);
  return lines.join("\n");
}

/** Frames of each scenario against the plain replay of the same recording. */
export function compare(traces: Trace[], scenarios: Array<{ name: string } & ReplayOpts & { only?: number[] }>): string {
  const run = (o: ReplayOpts & { only?: number[] }) => traces.map((t, i) => (o.only && !o.only.includes(i) ? replay(t, { setup: o.setup }) : replay(t, o)));
  const base = run({});
  const frames = (rs: Replay[]) => rs.reduce((n, r) => n + r.frames, 0);
  const commits = base.reduce((n, r) => n + r.commits, 0);
  const f0 = frames(base);
  const lines = [`baseline: ${f0} frames, ${commits} commits, ${(f0 / commits).toFixed(2)} pages/commit, errors ${base.reduce((n, r) => n + r.errors, 0)}`];
  for (const s of scenarios) {
    const rs = run(s);
    const f = frames(rs);
    const us = rs.reduce((n, r) => n + [...r.us.values()].reduce((a, b) => a + b, 0), 0);
    lines.push(`${s.name.padEnd(44)} ${String(f).padStart(8)} frames  ${(((f - f0) / f0) * 100).toFixed(1).padStart(6)}%  ${(f / commits).toFixed(2)} pages/commit  replay ${(us / 1000).toFixed(0)} ms  errors ${rs.reduce((n, r) => n + r.errors, 0)}`);
  }
  return lines.join("\n");
}
