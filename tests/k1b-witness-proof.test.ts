import { fork, type Serializable } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });

function fixture() {
  const home = mkdtempSync(join(tmpdir(), "cafe-k1b-witness-proof-"));
  cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  writeFileSync(join(home, "witness-fixture"), "k1b-ephemeral\n", { flag: "wx" });
  return home;
}

function processAt(home: string) {
  const proc = fork(join(import.meta.dirname, "fixtures/k1b-witness-child.ts"), [home], {
    execArgv: [], stdio: ["ignore", "ignore", "inherit", "ipc"],
  });
  const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    proc.once("exit", (code, signal) => resolve({ code, signal }));
  });
  const stop = async () => {
    if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
    return exit;
  };
  cleanup.push(async () => { await stop(); });
  const call = (type: string, data = {}) => new Promise<unknown>((resolve, reject) => {
    let done = false;
    const finish = (error?: Error, value?: unknown) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      proc.off("message", onMessage);
      proc.off("error", onError);
      proc.off("exit", onExit);
      if (error) reject(error); else resolve(value);
    };
    const onMessage = (message: Serializable) => {
      const msg = message as { type: string; value?: unknown; error?: string };
      if (msg.type !== type) return finish(new Error(`unexpected response ${msg.type}, waiting for ${type}`));
      finish(msg.error ? new Error(msg.error) : undefined, msg.value);
    };
    const onError = (error: Error) => finish(error);
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => finish(new Error(`fixture exited before ${type}: ${code} ${signal}`));
    const timer = setTimeout(() => finish(new Error(`fixture did not reach ${type} barrier`)), 8000);
    proc.once("message", onMessage);
    proc.once("error", onError);
    proc.once("exit", onExit);
    proc.send({ type, ...data }, (error) => { if (error) finish(error); });
  });
  return { call, stop };
}

const attempt = { thread: "thread-one", order: "new-order", event: "creation-2", scope: "owner/key-1", fingerprint: "canonical-input" };
const probe = { thread: attempt.thread, scope: attempt.scope };
const denied = { append: false, dispatch: false };
const allowed = { append: true, dispatch: true };
const previous = Buffer.from('{"type":"order.closed","order":"old-order","result":"kept"}\n');
const line = Buffer.from('{"type":"order.created","order":"new-order","event":"creation-2"}\n');
const journal = (home: string) => join(home, `${attempt.thread}.jsonl`);

function sql(home: string, statement: string, ...values: string[]) {
  const db = new DatabaseSync(join(home, "witness.db"), { readOnly: true });
  try { return db.prepare(statement).all(...values); }
  finally { db.close(); }
}

it("durably reserves before the first byte and releases only a witnessed zero write", async () => {
  const home = fixture();
  let child = processAt(home);
  expect(await child.call("probe", probe)).toEqual(denied);
  await expect(child.call("try-append", probe)).rejects.toThrow(/not ready/);
  await expect(child.call("try-dispatch", probe)).rejects.toThrow(/not ready/);
  expect(sql(home, "SELECT kind FROM actions")).toEqual([]);
  await child.call("load");
  expect(await child.call("prepare", { attempt })).toBe("prepared");
  expect(await child.stop()).toEqual({ code: null, signal: "SIGKILL" });
  expect(sql(home, "SELECT ord, outcome FROM hints")).toEqual([{ ord: attempt.order, outcome: "pending" }]);
  expect(() => readFileSync(journal(home))).toThrow(/ENOENT/);
  child = processAt(home);
  expect(await child.call("probe", probe)).toEqual(denied);
  await child.call("load");
  expect(await child.call("probe", probe)).toEqual(denied);
  expect(await child.call("classify", probe)).toBe("unwritten");
  expect(await child.call("finish", probe)).toBe("unwritten");
  expect(await child.call("probe", probe)).toEqual(allowed);
  expect(sql(home, "SELECT ord FROM current_orders")).toEqual([]);
}, 30_000);

it.each([false, true])("recovers one exact original Order through two repair interruptions, prior=%s", async (follow) => {
  const home = fixture();
  let child = processAt(home);
  await child.call("load");
  if (follow) await child.call("seed", { thread: attempt.thread });
  expect(await child.call("prepare", { attempt: { ...attempt, ...(follow ? { previous: "old-order" } : {}) } })).toBe("prepared");
  expect(await child.call("write", probe)).toBe("written");
  expect(await child.stop()).toEqual({ code: null, signal: "SIGKILL" });
  const bytes = follow ? Buffer.concat([previous, line]) : line;
  expect(readFileSync(journal(home))).toEqual(bytes);
  expect(sql(home, "SELECT ord FROM current_orders")).toEqual(follow ? [{ ord: "old-order" }] : []);

  child = processAt(home);
  await child.call("load");
  expect(await child.call("classify", probe)).toBe("complete");
  await expect(child.call("finish", probe)).rejects.toThrow(/projection/);
  expect(await child.stop()).toEqual({ code: null, signal: "SIGKILL" });

  child = processAt(home);
  await child.call("load");
  expect(await child.call("project", probe)).toBe(attempt.order);
  expect(await child.stop()).toEqual({ code: null, signal: "SIGKILL" });
  expect(sql(home, "SELECT ord, outcome FROM hints")).toEqual([{ ord: attempt.order, outcome: "pending" }]);
  expect(sql(home, "SELECT ord FROM current_orders")).toEqual([{ ord: attempt.order }]);

  child = processAt(home);
  await child.call("load");
  expect(await child.call("project", probe)).toBe(attempt.order);
  expect(await child.call("finish", probe)).toBe("complete");
  expect(await child.call("prepare", { attempt })).toBe(attempt.order);
  await expect(child.call("prepare", { attempt: { ...attempt, fingerprint: "changed" } })).rejects.toThrow(/fingerprint/);
  expect(readFileSync(journal(home))).toEqual(bytes);
  expect(sql(home, "SELECT ord FROM current_orders")).toEqual([{ ord: attempt.order }]);
}, 30_000);

it.each(["no-lf", "torn"])("keeps an uncertain %s attempt fenced across restart and independent capacity pressure", async (mode) => {
  const home = fixture();
  let child = processAt(home);
  await child.call("load");
  await child.call("prepare", { attempt });
  await child.call("write", { ...probe, mode });
  expect(await child.stop()).toEqual({ code: null, signal: "SIGKILL" });
  const bytes = line.subarray(0, mode === "no-lf" ? -1 : -5);
  expect(readFileSync(journal(home))).toEqual(bytes);
  child = processAt(home);
  await child.call("load");
  expect(await child.call("probe", probe)).toEqual(denied);
  expect(await child.call("probe", { thread: "thread-other", scope: "owner/key-other" })).toEqual(allowed);
  await expect(child.call("try-append", probe)).rejects.toThrow(/pending/);
  await expect(child.call("try-dispatch", probe)).rejects.toThrow(/pending/);
  await child.call("try-dispatch", { thread: "thread-other", scope: "owner/key-other" });
  expect(sql(home, "SELECT kind, thread FROM actions")).toEqual([{ kind: "try-dispatch", thread: "thread-other" }]);
  expect(await child.call("finish", probe)).toBe("unknown");
  await expect(child.call("project", probe)).rejects.toThrow(/not complete/);
  await expect(child.call("prepare", { attempt: { ...attempt, scope: "owner/alternate" } })).rejects.toThrow(/pending/);
  for (let i = 1; i < 8; i++) await child.call("prepare", { attempt: { ...attempt, thread: `fixture-${i}`, scope: `owner/fixture-${i}` } });
  await expect(child.call("prepare", { attempt: { ...attempt, thread: "overflow", scope: "owner/overflow" } })).rejects.toThrow(/capacity/);
  expect(await child.call("probe", probe)).toEqual(denied);
  expect(sql(home, "SELECT ord FROM current_orders")).toEqual([]);
  expect(readFileSync(journal(home))).toEqual(bytes);
}, 30_000);
