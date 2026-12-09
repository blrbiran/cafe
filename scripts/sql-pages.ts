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
import { dirname, join } from "node:path";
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

/**
 * `batch` (Round 101, `pages-gate.ts`): commit every `batch` recorded top-level transactions as one,
 * the way group commit merges events, so one recording answers "pages per COMMIT at group size N"
 * without depending on how a live run happened to group them.
 */
type ReplayOpts = { skip?: string; skipPrefixes?: string[]; setup?: string | ((db: DatabaseSync) => void); rewrite?: (op: TraceOp) => TraceOp | TraceOp[] | undefined; batch?: number };

/**
 * One working copy per snapshot, reused by every replay (Round 101: copying a 40 MB snapshot per
 * replay was most of an analysis's wall time). A replay only appends to the WAL (no checkpoint), and
 * `discard` drops the WAL, so the copy is the snapshot again; a copy whose file did change anyway
 * is made again.
 */
const working = new Map<string, { file: string; mtimeMs: number }>();
process.on("exit", () => {
  for (const w of working.values()) rmSync(dirname(w.file), { recursive: true, force: true });
});
function workingCopy(snapshot: string): string {
  const w = working.get(snapshot);
  if (w && statSync(w.file).mtimeMs === w.mtimeMs) return w.file;
  if (w) rmSync(dirname(w.file), { recursive: true, force: true });
  const file = join(mkdtempSync(join(tmpdir(), "cafe-pages-")), "r.db");
  copyFileSync(snapshot, file);
  working.set(snapshot, { file, mtimeMs: statSync(file).mtimeMs });
  return file;
}

/** Close a replay without checkpointing it into the working copy, then drop its WAL. */
function discard(db: DatabaseSync, file: string): void {
  // The last connection to close checkpoints the WAL into the file, unless it cannot write: close
  // the replay's connection while a read-only one is open, then the read-only one.
  const reader = new DatabaseSync(file, { readOnly: true });
  db.close();
  reader.close();
  rmSync(`${file}-wal`, { force: true });
  rmSync(`${file}-shm`, { force: true });
}

function replay(t: Trace, opts: ReplayOpts = {}): Replay {
  const file = workingCopy(t.snapshot);
  // No fsync: a replay is thrown away, and synchronous does not change the frames a COMMIT appends.
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = OFF; PRAGMA wal_autocheckpoint = 0; PRAGMA cache_size = -64000; PRAGMA temp_store = MEMORY;");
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
  const batch = Math.max(1, opts.batch ?? 1);
  let held = 0;
  const countCommit = () => {
    r.commits++;
    const now = walFrames();
    r.frames += now - before;
    before = now;
  };
  const expanded = opts.rewrite ? t.ops.flatMap((op) => opts.rewrite!(op) ?? []) : t.ops;
  for (const op of expanded) {
    const key = template(op.sql);
    if (opts.skip === key) continue;
    if (opts.skipPrefixes?.some((p) => op.sql.replace(/\s+/g, " ").trim().startsWith(p))) continue;
    const control = CONTROL.test(op.sql);
    if (batch > 1 && control) {
      // Inside a merged batch the recorded BEGIN finds the batch's transaction open, and every COMMIT
      // but the batch's last is held back.
      if (/^\s*BEGIN/i.test(op.sql) && db.isTransaction) continue;
      if (/^\s*COMMIT/i.test(op.sql) && ++held % batch !== 0) continue;
    }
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
    if (/^\s*COMMIT/i.test(op.sql)) countCommit();
    r.us.set(key, (r.us.get(key) ?? 0) + us);
    r.count.set(key, (r.count.get(key) ?? 0) + 1);
  }
  if (batch > 1 && held % batch !== 0 && db.isTransaction) {
    db.exec("COMMIT");
    countCommit();
  }
  if (db.isTransaction) db.exec("ROLLBACK");
  discard(db, file);
  return r;
}

export type Breakdown = {
  ops: number;
  commits: number;
  frames: number;
  errors: number;
  /** Write templates by count; `frames` is what leaving the template out saves (same groups). */
  templates: Array<{ sql: string; count: number; us: number; frames: number; errors: number }>;
  /** CPU of every template, transaction control included, as recorded. */
  cpu: Array<{ sql: string; count: number; us: number }>;
  /** Frames each secondary index adds (drop it, same replay). */
  indexes: Array<{ name: string; frames: number }>;
};

/** Replay every trace: totals, then the frames each write template and each index adds. */
export function breakdown(traces: Trace[], opts: { templates?: number; indexes?: boolean; batch?: number } = {}): Breakdown {
  const batch = opts.batch;
  const bases = traces.map((t) => replay(t, { batch }));
  const commits = bases.reduce((n, b) => n + b.commits, 0);
  const frames = bases.reduce((n, b) => n + b.frames, 0);
  const errors = bases.reduce((n, b) => n + b.errors, 0);
  const count = new Map<string, number>();
  const us = new Map<string, number>();
  for (const b of bases) {
    for (const [k, v] of b.count) count.set(k, (count.get(k) ?? 0) + v);
    for (const [k, v] of b.us) us.set(k, (us.get(k) ?? 0) + v);
  }
  const writes = [...count.keys()].filter((k) => !CONTROL.test(k)).sort((a, b) => count.get(b)! - count.get(a)!);
  const templates = writes.slice(0, opts.templates ?? writes.length).map((sql) => {
    let without = 0;
    let errs = 0;
    for (const t of traces) {
      const r = replay(t, { skip: sql, batch });
      without += r.frames;
      errs += r.errors;
    }
    return { sql, count: count.get(sql)!, us: us.get(sql)!, frames: frames - without, errors: errs - errors };
  });
  const probe = new DatabaseSync(traces[0]!.snapshot, { readOnly: true });
  const names = probe.prepare("SELECT name, tbl_name AS tbl FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL ORDER BY tbl_name, name").all() as Array<{ name: string; tbl: string }>;
  probe.close();
  const indexes = opts.indexes === false ? [] : names.map(({ name, tbl }) => {
    let without = 0;
    for (const t of traces) without += replay(t, { setup: `DROP INDEX IF EXISTS "${name}"`, batch }).frames;
    return { name: `${tbl}.${name}`, frames: frames - without };
  });
  return {
    ops: traces.reduce((n, t) => n + t.ops.length, 0),
    commits,
    frames,
    errors,
    templates,
    cpu: [...us.keys()].map((sql) => ({ sql, count: count.get(sql)!, us: us.get(sql)! })).sort((a, b) => b.us - a.us),
    indexes,
  };
}

/** Replay every trace and print the page breakdown. */
export function analyze(traces: Trace[], top = 18): string {
  const b = breakdown(traces, { templates: top * 2 });
  const lines: string[] = [];
  lines.push(`replay: ${b.ops} ops, ${b.commits} commits, ${b.frames} frames (${(b.frames / Math.max(1, b.commits)).toFixed(2)} pages/commit), ${b.errors} replay errors`);
  lines.push("", "CPU in replay (µs, as recorded):");
  for (const c of b.cpu.slice(0, top)) {
    lines.push(`  ${String(Math.round(c.us)).padStart(9)} µs  ${String(c.count).padStart(7)}×  ${(c.us / c.count).toFixed(1).padStart(6)} µs/op  ${c.sql}`);
  }
  lines.push("", "Frames each template adds (leave it out, same groups):");
  for (const t of [...b.templates].sort((x, y) => y.frames - x.frames)) {
    lines.push(`  ${String(t.frames).padStart(7)} frames  ${((t.frames / Math.max(1, b.frames)) * 100).toFixed(1).padStart(5)}%  ${String(t.count).padStart(7)}×${t.errors ? ` (+${t.errors} errors)` : ""}  ${t.sql}`);
  }
  lines.push("", "Frames each index adds (drop it, same replay):");
  for (const i of [...b.indexes].sort((x, y) => y.frames - x.frames)) lines.push(`  ${String(i.frames).padStart(7)} frames  ${((i.frames / Math.max(1, b.frames)) * 100).toFixed(1).padStart(5)}%  ${i.name}`);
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
