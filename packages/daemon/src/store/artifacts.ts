import { existsSync } from "node:fs";
import type { SqliteDb } from "./core.ts";

/**
 * Round 92 (#319 v9 C): attachment metadata — one row per blob, `thread_id` unset while the blob is
 * staged before its Order exists. Split out of `Store`; statements only, no transactions. Row
 * deletion for a deleted Thread stays in `Store.deleteThreads`, which owns that transaction.
 */
export interface StoredArtifact {
  id: string;
  /** Unset while the blob is staged, before its Order (and Thread) exists. */
  threadId?: string;
  host: string;
  name: string;
  mime: string;
  size: number;
  sha256: string;
  createdAt: number;
}

interface ArtifactRow { id: string; thread_id: string | null; host: string; name: string; mime: string; size: number; sha256: string; created_at: number }

const artifactOf = (row: ArtifactRow): StoredArtifact => ({
  id: row.id, ...(row.thread_id ? { threadId: row.thread_id } : {}), host: row.host, name: row.name,
  mime: row.mime, size: row.size, sha256: row.sha256, createdAt: row.created_at,
});

export class ArtifactRecords {
  private readonly db: SqliteDb;

  constructor(db: SqliteDb) {
    this.db = db;
  }

  put(a: StoredArtifact): void {
    this.db
      .prepare("INSERT INTO artifacts(id, thread_id, host, name, mime, size, sha256, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET thread_id=excluded.thread_id, host=excluded.host, name=excluded.name, mime=excluded.mime, size=excluded.size, sha256=excluded.sha256, created_at=excluded.created_at")
      .run(a.id, a.threadId ?? null, a.host, a.name, a.mime, a.size, a.sha256, a.createdAt);
  }

  get(id: string): StoredArtifact | undefined {
    const row = this.db.prepare("SELECT * FROM artifacts WHERE id = ?").get(id) as ArtifactRow | undefined;
    return row ? artifactOf(row) : undefined;
  }

  forThread(threadId: string): StoredArtifact[] {
    return (this.db.prepare("SELECT * FROM artifacts WHERE thread_id = ? ORDER BY created_at").all(threadId) as unknown as ArtifactRow[]).map(artifactOf);
  }

  totalBytes(threadId: string): number {
    return (this.db.prepare("SELECT COALESCE(SUM(size), 0) AS bytes FROM artifacts WHERE thread_id = ?").get(threadId) as { bytes: number }).bytes;
  }

  /** Uploads that never became part of an Order, older than `cutoff` (orphan staging cleanup). */
  staged(cutoff: number): StoredArtifact[] {
    return (this.db.prepare("SELECT * FROM artifacts WHERE thread_id IS NULL AND created_at < ?").all(cutoff) as unknown as ArtifactRow[]).map(artifactOf);
  }

  deleteStaged(cutoff: number): number {
    return Number(this.db.prepare("DELETE FROM artifacts WHERE thread_id IS NULL AND created_at < ?").run(cutoff).changes);
  }

  deleteForThread(threadId: string): StoredArtifact[] {
    const rows = this.forThread(threadId);
    this.db.prepare("DELETE FROM artifacts WHERE thread_id = ?").run(threadId);
    return rows;
  }

  /**
   * Every artifact row, for reconciliation (#186): a blob with no row (a deleted Thread or a
   * restored backup) and a row with no blob are both reported. Never deletes.
   */
  all(): StoredArtifact[] {
    return (this.db.prepare("SELECT * FROM artifacts ORDER BY created_at").all() as unknown as ArtifactRow[]).map(artifactOf);
  }

  /** Report rows whose blob is missing. `present` lets a test substitute a fake filesystem. */
  reconcile(pathOf: (a: StoredArtifact) => string, present: (path: string) => boolean = existsSync): { missingBlob: StoredArtifact[] } {
    return { missingBlob: this.all().filter((a) => !present(pathOf(a))) };
  }

  /** Delete one artifact row by id (#186: a staged blob that is already gone leaves a dead row). */
  delete(id: string): void {
    this.db.prepare("DELETE FROM artifacts WHERE id = ?").run(id);
  }
}
