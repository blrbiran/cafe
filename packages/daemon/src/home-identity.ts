import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ulid } from "ulid";
import { hostIdFromCertificate } from "./tls/certs.ts";

/** For a Home that has no identity yet. */
export const newHostId = (): string => ulid();

/**
 * A Home owns its Host ID, key and slug from its first TLS start (spec 2026-12-23 permanent
 * identity). A member of a network goes by its certificate; a standalone Home by the ID its store
 * has for its slug, since its certificate can be reissued. Undefined: this Home has none yet.
 */
export function homeHostId(leaf: { cert: string } | undefined, storedId: string | undefined, member: boolean): string | undefined {
  const certified = leaf ? hostIdFromCertificate(leaf.cert) : undefined;
  return member ? certified ?? storedId : storedId ?? certified;
}

/** The request `cafe connect` keeps, so that a retry after a lost answer is exactly the same request. */
export interface PendingJoin {
  requestId: string; publicKey: string; privateKey: string; sans: string[]; fingerprint: string; rootHostId: string; hostId: string; host: string;
}

/**
 * The identity a Home without a certificate already presented to a hub. The hub may have registered it
 * although the answer was lost, so the first start and any later invitation go on with it.
 */
export function pendingIdentity(home: string, host: string): PendingJoin | undefined {
  const dir = join(home, "tls");
  if (!existsSync(dir)) return undefined;
  for (const file of readdirSync(dir).filter((name) => /^enroll-[0-9a-f]{64}\.json$/.test(name)).sort()) {
    try {
      const saved = JSON.parse(readFileSync(join(dir, file), "utf8")) as PendingJoin;
      if (saved.hostId && saved.privateKey && saved.host === host) return saved;
    } catch { /* an unfinished write was never sent */ }
  }
  return undefined;
}

export interface HomeRecords {
  /** The Host ID the store has for this slug. */
  storedHostId?: string;
  /** Something refers to the identity: a conversation event, or a team roster (keyed by slug). */
  settled: boolean;
  /** Conversations with events under `hostId`: the ones a hub will receive. */
  conversations(hostId: string): number;
}

/** Read a Home's store without opening it for writing; its daemon may be running. */
export function readHomeRecords(home: string, host: string): HomeRecords {
  const path = join(home, "cafe.db");
  if (!existsSync(path)) return { settled: false, conversations: () => 0 };
  const read = <T>(query: (db: DatabaseSync) => T): T => {
    const db = new DatabaseSync(path, { readOnly: true, timeout: 5_000 });
    try { return query(db); } finally { db.close(); }
  };
  return read((db) => {
    const tables = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all().map((row) => row.name));
    const any = (table: string) => tables.has(table) && db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get() !== undefined;
    const stored = tables.has("host_identities") ? db.prepare("SELECT host_id FROM host_identities WHERE host = ?").get(host) as { host_id: string } | undefined : undefined;
    return {
      ...(stored ? { storedHostId: stored.host_id } : {}),
      settled: any("events") || any("state_team_rosters"),
      conversations: (hostId) => tables.has("events")
        ? read((again) => (again.prepare("SELECT COUNT(DISTINCT thread_id) AS n FROM events WHERE event_host_id = ?").get(hostId) as { n: number }).n)
        : 0,
    };
  });
}
