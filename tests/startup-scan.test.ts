import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { ThreadMeta } from "@cafe/protocol";
import { Store } from "../packages/daemon/src/store.ts";
import { useCleanup } from "./helpers.ts";
import { openStore } from "./harness/store.ts";

/**
 * Round 92 (#319 v9 P1): starting a Daemon on 20,000 Threads took 4.3 s (measured, `scripts/perf-read.ts`).
 * The startup passes page through Threads by `(created_at, thread_id)`; `status IN (...)` made each page
 * a temp B-tree sort of every matching row, and two one-time repairs re-ran on every start.
 *
 * Deterministic gates instead of a timer: the statements the page methods actually prepare are planned
 * here (an index seek, never a sort). The repairs are the schema-4 ladder step now; that a home runs
 * them once is `tests/schema-ladder.test.ts`.
 */

const cleanups = useCleanup();

type Db = { prepare(sql: string): { all(...a: unknown[]): Array<{ detail: string }> } };

function recorded(store: Store): { statements: string[]; db: Db; restore: () => void } {
  const db = (store as unknown as { db: Db & { prepare(sql: string): unknown } }).db;
  const original = db.prepare.bind(db);
  const statements: string[] = [];
  (db as { prepare: (sql: string) => unknown }).prepare = (sql: string) => { statements.push(sql); return original(sql); };
  return { statements, db: { prepare: original } as Db, restore: () => { (db as { prepare: unknown }).prepare = original; } };
}

const meta = (i: number, status: ThreadMeta["status"], file: string): ThreadMeta => ({
  threadId: `t${String(i).padStart(4, "0")}`, orderId: `o${i}`, kind: "order", status, summary: "q", turns: 1,
  createdAt: 1_000 + Math.floor(i / 2), from: { address: "cli@h", host: "h" }, targets: [], file, replies: [], declines: [],
  ...(i % 3 === 0 ? { reportedOrderId: `o${i}` } : {}),
}) as unknown as ThreadMeta;

describe("startup passes stay index-bounded (#319 v9 P1)", () => {
  it("pages open, terminal and reported Threads with an index seek, never a sort", () => {
    const home = mkdtempSync(join(tmpdir(), "cafe-startup-scan-"));
    const store = openStore(home);
    cleanups.push(() => { store.close(); rmSync(home, { recursive: true, force: true }); });
    const file = store.threadFile("x", 1_000);
    const statuses: ThreadMeta["status"][] = ["working", "done", "routing", "failed", "delivering", "cancelled"];
    for (let i = 0; i < 60; i++) store.putThread(meta(i, statuses[i % statuses.length]!, file));

    const { statements, db, restore } = recorded(store);
    // Walk every page with a page size that forces several keyset cursors (and same-ms ties).
    const walk = (page: (n: number, after?: { createdAt: number; threadId: string }) => ThreadMeta[]) => {
      const seen: string[] = [];
      let cursor: { createdAt: number; threadId: string } | undefined;
      for (;;) {
        const rows = page(7, cursor);
        if (!rows.length) return seen;
        seen.push(...rows.map((r) => r.threadId));
        cursor = { createdAt: rows.at(-1)!.createdAt, threadId: rows.at(-1)!.threadId };
      }
    };
    const open = walk((n, a) => store.threads.openPage(n, a));
    const terminal = walk((n, a) => store.threads.terminalPage(n, a));
    const reported = walk((n, a) => store.threads.reportedWithoutFinalReportPage(n, a));
    restore();

    // The keyset pages return exactly the rows the old status-list filter selected, in order.
    const all = Array.from({ length: 60 }, (_, i) => meta(i, statuses[i % statuses.length]!, file));
    const isOpen = (m: ThreadMeta) => m.status === "routing" || m.status === "delivering" || m.status === "working";
    expect(open).toEqual(all.filter(isOpen).map((m) => m.threadId));
    expect(terminal).toEqual(all.filter((m) => !isOpen(m)).map((m) => m.threadId));
    expect(reported).toEqual(all.filter((m) => !isOpen(m) && m.reportedOrderId).map((m) => m.threadId));

    const pageQueries = [...new Set(statements.filter((sql) => /FROM threads WHERE terminal = [01]/.test(sql)))];
    expect(pageQueries.length).toBeGreaterThanOrEqual(6);
    for (const sql of pageQueries) {
      const text = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map((r) => r.detail).join(" | ");
      // Round 96 (#319 v12 A3): open pages walk the partial open-Thread index, closed pages walk
      // (created_at, thread_id) and filter; neither sorts.
      expect(text, sql).toContain(sql.includes("terminal = 0") ? "threads_open_created" : "threads_created_id");
      expect(text, sql).not.toContain("TEMP B-TREE");
    }
  });
});
