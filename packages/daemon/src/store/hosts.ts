import type { HostIdentity } from "@cafe/protocol";
import type { SqliteDb } from "./core.ts";

/** First join must not select new credentials over any existing local identity or history. */
export function hasPreEnrollmentHistory(db: SqliteDb): boolean {
  // Fresh stores contain only kv, search_index_data and search_index_config. Any of these
  // tables holding a row is durable evidence of identity, history or local work, including
  // deleted/pruned histories and staged attachments. An unknown database is not fresh either.
  const tables = ["host_identities", "threads", "events", "deleted_threads", "artifacts", "caller_principals",
    "agent_events", "agent_sessions", "pending_events", "pending_relays", "order_assignments", "event_assignments",
    "journal_export", "recipient_assignments", "recipient_assignment_receipts", "owner_delivery_data", "search_meta",
    "thread_participants", "thread_hosts", "log_epochs", "host_invites", "invite_redemptions", "registry", "channel_stats"];
  const names = new Set(db.prepare(`SELECT name FROM sqlite_schema WHERE type = 'table' AND name IN (${tables.map(() => "?").join(",")})`).all(...tables).map((row) => row.name));
  const known = new Set(["kv", "search_index_data", "search_index_config", ...tables]);
  const anyKnown = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all().some((row) => typeof row.name === "string" && known.has(row.name));
  if (!anyKnown) return true;
  return tables.some((table) => names.has(table) && db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get() !== undefined);
}

/**
 * Round 92 (#319 v9 C): Host identities, enrollment invites and their redemptions — the Root's
 * record of which machine holds which key. Split out of the `Store` monolith after `inbox.ts`, under
 * the same rule: this module issues statements and never opens a transaction; the one multi-row
 * transition (`enroll`) runs inside `Store.commitHostEnrollment`'s transaction.
 */

export interface InviteRedemptionRecord {
  inviteDigest: string;
  requestId: string;
  publicKeyFingerprint: string;
  sansHash: string;
  hostId: string;
  /** Returned only while this issuance remains current; cleared on supersession. */
  certificate?: string;
  state: "current" | "superseded";
  supersededByHostId?: string;
  supersededByRevision?: number;
}

export interface HostInviteRecord {
  inviteDigest: string;
  createdAt: number;
  expiresAt: number;
  hostId: string;
  host: string;
  expectedHostRevision?: number;
  expectedKeyFingerprint?: string;
  /** Existing routing slug being re-enrolled, including legacy Hosts without HostIdentity yet. */
  replaceHostSlug?: string;
  state: "issued" | "consumed" | "superseded";
  requestId?: string;
  publicKeyFingerprint?: string;
  sansHash?: string;
}

export interface HostEnrollmentInput {
  inviteDigest: string;
  now: number;
  requestId: string;
  publicKeyFingerprint: string;
  sansHash: string;
  certificate: string;
  /** Computed by the Root immediately before the synchronous commit. */
  replacementHostOnline?: boolean;
}

export interface HostEnrollmentResult {
  identity: HostIdentity;
  redemption: InviteRedemptionRecord;
  retry: boolean;
}

export class HostDirectory {
  private readonly db: SqliteDb;

  constructor(db: SqliteDb) {
    this.db = db;
  }

  putHostIdentity(identity: HostIdentity): void {
    const record = JSON.stringify(identity);
    this.db.prepare(`
      INSERT INTO host_identities(host_id, host, key_fingerprint, state, revision, record_json)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(host_id) DO UPDATE SET
        host = excluded.host,
        key_fingerprint = excluded.key_fingerprint,
        state = excluded.state,
        revision = excluded.revision,
        record_json = excluded.record_json
    `).run(identity.hostId, identity.host, identity.keyFingerprint, identity.state, identity.revision ?? null, record);
  }

  listHostIdentities(): HostIdentity[] {
    return (this.db.prepare("SELECT record_json FROM host_identities").all() as { record_json: string }[])
      .map((row) => JSON.parse(row.record_json) as HostIdentity);
  }

  getHostIdentity(hostId: string): HostIdentity | undefined {
    const row = this.db.prepare("SELECT record_json FROM host_identities WHERE host_id = ?").get(hostId) as { record_json: string } | undefined;
    return row ? JSON.parse(row.record_json) as HostIdentity : undefined;
  }

  getHostIdentityByHost(host: string): HostIdentity | undefined {
    const row = this.db.prepare("SELECT record_json FROM host_identities WHERE host = ?").get(host) as { record_json: string } | undefined;
    return row ? JSON.parse(row.record_json) as HostIdentity : undefined;
  }

  getHostIdentityByKeyFingerprint(keyFingerprint: string): HostIdentity | undefined {
    const row = this.db.prepare("SELECT record_json FROM host_identities WHERE key_fingerprint = ?").get(keyFingerprint) as { record_json: string } | undefined;
    return row ? JSON.parse(row.record_json) as HostIdentity : undefined;
  }

  createHostInvite(invite: HostInviteRecord): void {
    if (invite.state !== "issued" || !invite.inviteDigest || invite.expiresAt <= invite.createdAt) {
      throw new Error("invalid Host invite");
    }
    const current = this.getHostInvite(invite.inviteDigest);
    if (current) {
      if (JSON.stringify(current) === JSON.stringify(invite)) return;
      throw new Error("invite digest already exists");
    }
    if (invite.expectedHostRevision !== undefined) {
      const old = this.getHostIdentity(invite.hostId);
      if (!old || old.revision !== invite.expectedHostRevision || old.keyFingerprint !== invite.expectedKeyFingerprint) {
        throw new Error("Host replacement precondition does not match current identity");
      }
    } else if (invite.replaceHostSlug) {
      if (invite.replaceHostSlug !== invite.host || this.getHostIdentityByHost(invite.host)) throw new Error("legacy Host replacement precondition does not match current identity");
    } else if (this.getHostIdentity(invite.hostId) || this.getHostIdentityByHost(invite.host)) {
      throw new Error("Host identity or routing slug already exists");
    }
    this.db.prepare("INSERT INTO host_invites(invite_digest, host_id, expires_at, state, record_json) VALUES (?, ?, ?, ?, ?)")
      .run(invite.inviteDigest, invite.hostId, invite.expiresAt, invite.state, JSON.stringify(invite));
  }

  getHostInvite(inviteDigest: string): HostInviteRecord | undefined {
    const row = this.db.prepare("SELECT record_json FROM host_invites WHERE invite_digest = ?").get(inviteDigest) as { record_json: string } | undefined;
    return row ? JSON.parse(row.record_json) as HostInviteRecord : undefined;
  }

  /** The enrollment state transition. Statements only: `Store.commitHostEnrollment` owns the transaction. */
  enroll(input: HostEnrollmentInput): HostEnrollmentResult {
    const invite = this.getHostInvite(input.inviteDigest);
    if (!invite) throw new Error("unknown Host invite");
    const existingRedemption = this.getInviteRedemption(input.inviteDigest);
    const sameRequest = invite.requestId === input.requestId &&
      invite.publicKeyFingerprint === input.publicKeyFingerprint && invite.sansHash === input.sansHash;
    const identity = this.getHostIdentity(invite.hostId);
    if (invite.state === "superseded" || existingRedemption?.state === "superseded") {
      if (!identity || !existingRedemption) throw new Error("credential_superseded");
      return { identity, redemption: existingRedemption, retry: false };
    }
    if (invite.state === "consumed") {
      if (!sameRequest || !existingRedemption) throw new Error("invite already redeemed by a different request");
      if (!identity || identity.keyFingerprint !== input.publicKeyFingerprint) throw new Error("credential_superseded");
      return { identity, redemption: existingRedemption, retry: true };
    }
    if (input.now >= invite.expiresAt) throw new Error("Host invite expired");
    if (invite.expectedHostRevision !== undefined || invite.replaceHostSlug) {
      if (input.replacementHostOnline !== false) throw new Error("Host replacement requires the previous Host to be offline");
      if (invite.expectedHostRevision !== undefined) {
        if (!identity || identity.revision !== invite.expectedHostRevision || identity.keyFingerprint !== invite.expectedKeyFingerprint) {
          throw new Error("Host replacement revision/fingerprint conflict");
        }
      } else if (identity || this.getHostIdentityByHost(invite.host)) {
        throw new Error("legacy Host replacement precondition changed");
      }
    } else if (identity || this.getHostIdentityByHost(invite.host)) {
      throw new Error("Host identity or routing slug already exists");
    }
    const nextRevision = invite.expectedHostRevision === undefined ? 1 : invite.expectedHostRevision + 1;
    const nextIdentity: HostIdentity = {
      hostId: invite.hostId,
      host: invite.host,
      keyFingerprint: input.publicKeyFingerprint,
      state: "enrolled",
      revision: nextRevision,
    };
    const redemption: InviteRedemptionRecord = {
      inviteDigest: invite.inviteDigest,
      requestId: input.requestId,
      publicKeyFingerprint: input.publicKeyFingerprint,
      sansHash: input.sansHash,
      hostId: invite.hostId,
      certificate: input.certificate,
      state: "current",
    };
    const consumed: HostInviteRecord = {
      ...invite,
      state: "consumed",
      requestId: input.requestId,
      publicKeyFingerprint: input.publicKeyFingerprint,
      sansHash: input.sansHash,
    };
    this.putHostIdentity(nextIdentity);
    this.db.prepare("UPDATE host_invites SET state = ?, record_json = ? WHERE invite_digest = ?")
      .run(consumed.state, JSON.stringify(consumed), invite.inviteDigest);
    this.db.prepare(`
      INSERT INTO invite_redemptions(invite_digest, request_id, public_key_fingerprint, sans_hash, host_id, state, record_json)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(redemption.inviteDigest, redemption.requestId, redemption.publicKeyFingerprint, redemption.sansHash,
      redemption.hostId, redemption.state, JSON.stringify(redemption));
    if (invite.expectedHostRevision !== undefined) {
      const oldRows = this.db.prepare("SELECT invite_digest, record_json FROM invite_redemptions WHERE host_id = ? AND invite_digest <> ? AND state = 'current'")
        .all(invite.hostId, invite.inviteDigest) as { invite_digest: string; record_json: string }[];
      for (const oldRow of oldRows) {
        const oldRedemption = JSON.parse(oldRow.record_json) as InviteRedemptionRecord;
        const tombstone: InviteRedemptionRecord = {
          ...oldRedemption,
          certificate: undefined,
          state: "superseded",
          supersededByHostId: invite.hostId,
          supersededByRevision: nextRevision,
        };
        this.db.prepare("UPDATE invite_redemptions SET state = ?, record_json = ? WHERE invite_digest = ?")
          .run(tombstone.state, JSON.stringify(tombstone), oldRow.invite_digest);
        const oldInvite = this.getHostInvite(oldRow.invite_digest);
        if (oldInvite) {
          this.db.prepare("UPDATE host_invites SET state = ?, record_json = ? WHERE invite_digest = ?")
            .run("superseded", JSON.stringify({ ...oldInvite, state: "superseded" }), oldRow.invite_digest);
        }
      }
    }
    return { identity: nextIdentity, redemption, retry: false };
  }

  putInviteRedemption(record: InviteRedemptionRecord): InviteRedemptionRecord {
    const existing = this.getInviteRedemption(record.inviteDigest);
    if (existing) {
      const sameRequest = existing.requestId === record.requestId &&
        existing.publicKeyFingerprint === record.publicKeyFingerprint &&
        existing.sansHash === record.sansHash;
      if (!sameRequest) throw new Error("invite already redeemed by a different request");
      if (existing.hostId !== record.hostId) throw new Error("invite redemption host identity conflict");
      if (existing.state === "superseded") return existing;
      return existing;
    }
    this.db.prepare(`
      INSERT INTO invite_redemptions(invite_digest, request_id, public_key_fingerprint, sans_hash, host_id, state, record_json)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(record.inviteDigest, record.requestId, record.publicKeyFingerprint, record.sansHash, record.hostId, record.state, JSON.stringify(record));
    return record;
  }

  getInviteRedemption(inviteDigest: string): InviteRedemptionRecord | undefined {
    const row = this.db.prepare("SELECT record_json, state FROM invite_redemptions WHERE invite_digest = ?").get(inviteDigest) as { record_json: string; state: InviteRedemptionRecord["state"] } | undefined;
    if (!row) return undefined;
    const record = JSON.parse(row.record_json) as InviteRedemptionRecord;
    return { ...record, ...(row.state === "superseded" ? { certificate: undefined } : {}) };
  }

  markInviteSuperseded(inviteDigest: string, supersededByHostId: string, revision: number): void {
    const current = this.getInviteRedemption(inviteDigest);
    if (!current) throw new Error("unknown invite redemption");
    const record: InviteRedemptionRecord = {
      ...current,
      certificate: undefined,
      state: "superseded",
      supersededByHostId,
      supersededByRevision: revision,
    };
    this.db.prepare("UPDATE invite_redemptions SET state = ?, record_json = ? WHERE invite_digest = ?")
      .run(record.state, JSON.stringify(record), inviteDigest);
  }
}
