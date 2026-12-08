import type { AgentRecord } from "@cafe/protocol";
import type { SqliteDb } from "./core.ts";

/**
 * Round 92 (#319 v9 C): what the Store knows about Agents — one outcome row per Agent per Order
 * (`agent_events`, for routing hints and stats), the external session a bridged Barista uses per
 * Thread (`agent_sessions`), and the Root's registry cache (`registry` + the `registryVersion` kv).
 * Statements only: `Store.saveRegistry` owns the one multi-row write's transaction.
 */
export class AgentRecords {
  private readonly db: SqliteDb;

  constructor(db: SqliteDb) {
    this.db = db;
  }

  /** External session (Codex thread / Claude session) used by a bridged Barista in `cwd` for a cafe Thread. */
  getSession(kind: string, cwd: string, threadId: string): string | undefined {
    const row = this.db.prepare("SELECT session_id FROM agent_sessions WHERE kind = ? AND cwd = ? AND thread_id = ?").get(kind, cwd, threadId) as { session_id: string } | undefined;
    return row?.session_id;
  }

  setSession(kind: string, cwd: string, threadId: string, sessionId: string): void {
    this.db
      .prepare("INSERT INTO agent_sessions(kind, cwd, thread_id, session_id, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(kind, cwd, thread_id) DO UPDATE SET session_id=excluded.session_id, updated_at=excluded.updated_at")
      .run(kind, cwd, threadId, sessionId, Date.now());
  }

  /** Forget the session mappings of these Threads (pruning). Only cafe's mapping goes; the Codex / Claude history stays. */
  deleteSessions(threadIds: string[]): void {
    const del = this.db.prepare("DELETE FROM agent_sessions WHERE thread_id = ?");
    for (const id of threadIds) del.run(id);
  }

  countEventsBefore(cutoff: number): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM agent_events WHERE at < ?").get(cutoff) as { n: number }).n;
  }

  deleteEventsBefore(cutoff: number): number {
    return Number(this.db.prepare("DELETE FROM agent_events WHERE at < ?").run(cutoff).changes);
  }

  /**
   * `full`: replace (startup, registry snapshot). Otherwise the delta path: only rows whose
   * record changed are rewritten, and a version bump alone costs no row write (#34).
   */
  saveRegistry(version: number, records: AgentRecord[] | undefined, opts: { full?: boolean; changed?: AgentRecord[]; removed?: string[] } = {}): void {
    // Round 88 (#319 v6 P0): a delta carries exactly the rows that changed, so the common case
    // (one agent's status) writes one row instead of re-reading and re-serializing the whole
    // registry. `records` is only needed for a full snapshot; when it is omitted the caller has
    // already told us what changed.
    const existing = new Map<string, string>();
    if (!opts.changed && !opts.removed) {
      for (const row of this.db.prepare("SELECT agent_id, record FROM registry").all() as { agent_id: string; record: string }[]) existing.set(row.agent_id, row.record);
    }
    const keep = new Set((records ?? []).map((r) => r.agentId));
    const changed: Array<{ agentId: string; json: string }> = [];
    if (opts.changed) {
      for (const r of opts.changed) changed.push({ agentId: r.agentId, json: JSON.stringify(r) });
    } else {
      for (const r of records ?? []) {
        const json = JSON.stringify(r);
        if (opts.full || existing.get(r.agentId) !== json) changed.push({ agentId: r.agentId, json });
      }
    }
    const removed = opts.removed ?? [...existing.keys()].filter((id) => !keep.has(id));
    // A version bump with no row changes (the common status-toggle case) skips the row writes (#34).
    if (removed.length) {
      const del = this.db.prepare("DELETE FROM registry WHERE agent_id = ?");
      for (const id of removed) del.run(id);
    }
    if (changed.length) {
      const ins = this.db.prepare("INSERT INTO registry(agent_id, record) VALUES (?, ?) ON CONFLICT(agent_id) DO UPDATE SET record=excluded.record");
      for (const c of changed) ins.run(c.agentId, c.json);
    }
    this.db.prepare("INSERT INTO kv(key, value) VALUES ('registryVersion', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(String(version));
  }

  loadRegistry(): { version: number; records: AgentRecord[] } {
    const v = this.db.prepare("SELECT value FROM kv WHERE key='registryVersion'").get() as { value: string } | undefined;
    const rows = this.db.prepare("SELECT record FROM registry").all() as { record: string }[];
    return { version: v ? Number(v.value) : 0, records: rows.map((r) => JSON.parse(r.record) as AgentRecord) };
  }

  /** One outcome per Agent per Order (answered / declined / failed), for per-agent stats. */
  recordOutcome(
    agentId: string,
    kind: "answered" | "declined" | "failed",
    at: number,
    threadId: string,
    extra: { identity?: string; tokens?: string[]; resultId?: string } = {},
  ): void {
    this.db
      .prepare("INSERT OR IGNORE INTO agent_events(agent_id, kind, at, thread_id, identity, tokens, result_id) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(agentId, kind, at, threadId, extra.identity ?? null, extra.tokens?.length ? extra.tokens.join(" ") : null, extra.resultId ?? null);
  }

  /** Outcomes since `since`, for routing hints. `identity` is null on rows written before v2. */
  outcomes(since: number): { agentId: string; identity: string | null; kind: "answered" | "declined" | "failed"; at: number; tokens: string[] }[] {
    const rows = this.db
      .prepare("SELECT agent_id, identity, kind, at, tokens FROM agent_events WHERE at >= ?")
      .all(since) as { agent_id: string; identity: string | null; kind: string; at: number; tokens: string | null }[];
    return rows
      .filter((r) => r.kind === "answered" || r.kind === "declined" || r.kind === "failed")
      .map((r) => ({ agentId: r.agent_id, identity: r.identity, kind: r.kind as "answered", at: r.at, tokens: r.tokens ? r.tokens.split(" ") : [] }));
  }

  /**
   * Grouped outcome counts for routing hints (#68). The old `outcomes()` pulled every row of the last
   * seven days into JS (200k rows ≈ 258 ms of blocked event loop every 30 s). Counts are aggregated in
   * SQL; only the most recent decline rows are read back for their topic keywords, bounded per identity.
   */
  outcomeSummary(
    since: number,
    opts: { declineTopicRows?: number } = {},
  ): { identity: string; answered: number; declined: number; failed: number; declinedTopics?: string[]; declinedAt?: number }[] {
    const declineRows = Math.max(1, opts.declineTopicRows ?? 20);
    const rows = this.db
      .prepare(
        `SELECT identity,
                SUM(kind = 'answered') AS answered,
                SUM(kind = 'declined') AS declined,
                SUM(kind = 'failed')   AS failed,
                MAX(CASE WHEN kind = 'declined' THEN at END) AS declined_at
           FROM agent_events
          WHERE at >= ? AND identity IS NOT NULL AND kind IN ('answered','declined','failed')
          GROUP BY identity`,
      )
      .all(since) as { identity: string; answered: number; declined: number; failed: number; declined_at: number | null }[];
    const topics = this.db.prepare(
      `SELECT tokens FROM agent_events
        WHERE identity = ? AND kind = 'declined' AND at >= ? AND tokens IS NOT NULL
        ORDER BY at DESC LIMIT ?`,
    );
    return rows.map((r) => {
      const out: { identity: string; answered: number; declined: number; failed: number; declinedTopics?: string[]; declinedAt?: number } = {
        identity: r.identity,
        answered: r.answered,
        declined: r.declined,
        failed: r.failed,
      };
      if (r.declined_at !== null) out.declinedAt = r.declined_at;
      if (r.declined > 0) {
        const toks = new Set<string>();
        for (const row of topics.all(r.identity, since, declineRows) as { tokens: string }[]) {
          for (const t of row.tokens.split(" ")) if (t) toks.add(t);
        }
        out.declinedTopics = [...toks];
      }
      return out;
    });
  }

  stats(since: number): Record<string, { answered: number; declined: number; failed: number; lastAnsweredAt?: number }> {
    const rows = this.db
      .prepare("SELECT agent_id, kind, COUNT(*) AS n, MAX(at) AS last FROM agent_events WHERE at >= ? GROUP BY agent_id, kind")
      .all(since) as { agent_id: string; kind: string; n: number; last: number }[];
    const out: Record<string, { answered: number; declined: number; failed: number; lastAnsweredAt?: number }> = {};
    for (const r of rows) {
      const s = (out[r.agent_id] ??= { answered: 0, declined: 0, failed: 0 });
      if (r.kind === "answered" || r.kind === "declined" || r.kind === "failed") s[r.kind] = r.n;
      if (r.kind === "answered") s.lastAnsweredAt = r.last;
    }
    return out;
  }
}
