import type { SqliteDb } from "./core.ts";

/**
 * Round 92 (#319 v9 C): caller principals — the stable principal id a hashed caller credential maps
 * to (a person's owner key, a connector key, the local operator credential). Statements only.
 */
export interface CallerPrincipalRecord {
  kind: "human" | "connector" | "operator";
  credentialDigest: string;
  principalId: string;
}

export class CallerPrincipals {
  private readonly db: SqliteDb;

  constructor(db: SqliteDb) {
    this.db = db;
  }

  put(principal: CallerPrincipalRecord): string {
    const existing = this.get(principal.kind, principal.credentialDigest);
    if (existing) return existing;
    this.db.prepare("INSERT INTO caller_principals(kind, credential_digest, principal_id) VALUES (?, ?, ?)")
      .run(principal.kind, principal.credentialDigest, principal.principalId);
    return principal.principalId;
  }

  get(kind: CallerPrincipalRecord["kind"], credentialDigest: string): string | undefined {
    const row = this.db.prepare("SELECT principal_id FROM caller_principals WHERE kind = ? AND credential_digest = ?")
      .get(kind, credentialDigest) as { principal_id: string } | undefined;
    return row?.principal_id;
  }

  remove(kind: CallerPrincipalRecord["kind"], credentialDigest: string): boolean {
    const result = this.db.prepare("DELETE FROM caller_principals WHERE kind = ? AND credential_digest = ?")
      .run(kind, credentialDigest);
    return result.changes > 0;
  }
}
