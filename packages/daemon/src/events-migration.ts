import { existsSync } from "node:fs";
import type { ThreadMeta } from "@cafe/protocol";
import type { Store } from "./store.ts";

/**
 * Round 85 (#319 Phase 1): warming the `events` authority for a home.
 *
 * The ordinary path imports a Thread the first time anything touches it (`Store.ensureImported`), so
 * a daemon needs no migration step at all. This module is the operator's explicit warm-up: it walks
 * every Thread once, which is useful before a restart or a backup, and it reports what it found.
 *
 * An unreadable line is skipped and reported, exactly as the old readers skipped it. Blocking a
 * Thread forever would put a human in the loop for a crash-damaged journal — which is what this
 * rework exists to avoid.
 */
export interface WarmReport {
  threaded: number;
  imported: number;
  failed: Array<{ threadId: string; reason: string }>;
}

/** Import one Thread if it has not been imported yet. */
export function warmThread(store: Store, meta: ThreadMeta): { ok: boolean; reason?: string } {
  if (!existsSync(meta.file)) return { ok: true };
  try {
    store.importThread(meta.threadId, meta.file);
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: (error as Error).message };
  }
}

/** Import every Thread, page by page. Idempotent; resumable at page boundaries. */
export function warmAll(store: Store, opts: { limit?: number; log?: (m: string) => void } = {}): WarmReport {
  const failed: Array<{ threadId: string; reason: string }> = [];
  let imported = 0;
  let threaded = 0;
  // Keyset pages over (created_at, thread_id) DESC; the last row of a page is the next cursor.
  let before = Number.MAX_SAFE_INTEGER;
  let beforeId: string | undefined;
  const limit = opts.limit ?? 200;
  while (true) {
    const page = store.threads.list(limit, undefined, before, beforeId);
    if (!page.length) break;
    for (const meta of page) {
      threaded++;
      const result = warmThread(store, meta);
      if (result.ok) imported++;
      else failed.push({ threadId: meta.threadId, reason: result.reason ?? "unknown" });
    }
    const last = page[page.length - 1]!;
    before = last.createdAt;
    beforeId = last.threadId;
  }
  if (failed.length) opts.log?.(`journal warm-up: ${failed.length} thread(s) failed (${failed.slice(0, 5).map((f) => `${f.threadId}:${f.reason}`).join(", ")})`);
  store.setKv("journalWarm", { done: true, threaded, imported, failed: failed.length, at: Date.now() });
  return { threaded, imported, failed };
}
