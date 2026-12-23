import type { HostIdentity } from "@cafe/protocol";
import { RpcError } from "@cafe/protocol/peer";
import { isDeepStrictEqual } from "node:util";
import type { SqliteDb } from "./core.ts";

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

/**
 * Permission for one machine to register its own identity (spec 2026-12-23 permanent identity).
 * It names no identity itself, except the member that `--replace` lets back in or re-keys.
 */
export interface HostInviteRecord {
  inviteDigest: string;
  createdAt: number;
  expiresAt: number;
  /** Display name the hub gives the machine that redeems it. */
  name?: string;
  /** Slug of the member to take the place of, and its binding when the invitation was made (none: plaintext era). */
  replaceHost?: string;
  expectedHostRevision?: number;
  expectedKeyFingerprint?: string;
  state: "issued" | "consumed" | "superseded";
}

/** What the joining machine presents. */
export interface EnrollmentRequest {
  inviteDigest: string;
  now: number;
  requestId: string;
  publicKeyFingerprint: string;
  sansHash: string;
  hostId: string;
  host: string;
  /** Its history or rosters already refer to `hostId` and `host`: register exactly those, or refuse. */
  settled: boolean;
}

/** `member`: registered (also when removed); `plaintext`: known by slug only; `label`: a display name or alias of `host`. */
export interface NameHolder { host: string; kind: "member" | "plaintext" | "label" }

/** What the hub knows besides these tables. */
export interface NetworkNames {
  online(host: string): boolean;
  /** Who uses `name`, other than the machine `hostId` itself. */
  holder(name: string, hostId: string): NameHolder | undefined;
}

export interface EnrollmentPlan {
  invite: HostInviteRecord;
  identity: HostIdentity;
  /** The same request was already answered: hand back this certificate. */
  replay?: InviteRedemptionRecord;
}

/** Why a removed machine is refused, with the way back (spec 2026-12-18 host revocation). */
export function revokedMessage(host: string): string {
  return `this machine (${host}) was removed from the network by the hub, so its certificate no longer admits it; to bring it back, run \`cafe host invite --replace ${host}\` on the hub and run the command it prints on this machine`;
}

export const EMPTY_HOME = "to join as a new machine, run the command with CAFE_HOME set to an empty folder; this Home keeps working on its own";

function nameTaken(host: string, holder: NameHolder): RpcError {
  const next = holder.kind === "plaintext" ? `if that is this same machine, on the hub: cafe host invite --replace ${host}`
    : holder.kind === "label" ? `if it is an alias, remove it on ${holder.host} (cafe host unalias ${host}) and use this invitation again; otherwise, ${EMPTY_HOME}`
    : EMPTY_HOME;
  return new RpcError("host_name_taken", `another machine in this network ${holder.kind === "label" ? "is called" : "has the name"} '${host}', and this machine's conversations already use that name\nnext: ${next}`);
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
    // `host_id` predates this design (NOT NULL, never queried): the member named by `replaceHost`, else empty.
    const member = invite.replaceHost ? this.getHostIdentityByHost(invite.replaceHost)?.hostId : undefined;
    this.db.prepare("INSERT INTO host_invites(invite_digest, host_id, expires_at, state, record_json) VALUES (?, ?, ?, ?, ?)")
      .run(invite.inviteDigest, member ?? "", invite.expiresAt, invite.state, JSON.stringify(invite));
  }

  getHostInvite(inviteDigest: string): HostInviteRecord | undefined {
    const row = this.db.prepare("SELECT record_json FROM host_invites WHERE invite_digest = ?").get(inviteDigest) as { record_json: string } | undefined;
    return row ? JSON.parse(row.record_json) as HostInviteRecord : undefined;
  }

  /**
   * Which identity this request registers, or why it is refused (spec 2026-12-23 §4). Reads only: the
   * hub decides, signs the certificate for that ID, and `enroll` decides again before it writes.
   */
  plan(request: EnrollmentRequest, names: NetworkNames): EnrollmentPlan {
    const invite = this.getHostInvite(request.inviteDigest);
    if (!invite) throw new RpcError("invite_not_found", "this invitation is unknown or expired\nnext: on the hub, cafe host invite");
    const redemption = this.getInviteRedemption(request.inviteDigest);
    if (redemption) {
      const identity = this.getHostIdentity(redemption.hostId);
      // The original invitation replayed after a removal must not hand back the old certificate.
      if (identity?.state === "revoked") throw new RpcError("host_revoked", revokedMessage(identity.host));
      if (!identity || redemption.state === "superseded" || identity.keyFingerprint !== redemption.publicKeyFingerprint) {
        throw new RpcError("credential_superseded", "this invitation's certificate was replaced since\nnext: on the hub, cafe host invite");
      }
      if (redemption.requestId !== request.requestId || redemption.publicKeyFingerprint !== request.publicKeyFingerprint || redemption.sansHash !== request.sansHash) {
        throw new RpcError("invite_used", `this invitation was already used by ${identity.host}\nnext: on the hub, cafe host invite`);
      }
      return { invite, identity, replay: redemption };
    }
    if (request.now >= invite.expiresAt) throw new RpcError("invite_not_found", "this invitation is unknown or expired\nnext: on the hub, cafe host invite");
    const known = this.getHostIdentity(request.hostId);
    let current: HostIdentity | undefined;
    let host: string;
    if (invite.replaceHost) {
      host = invite.replaceHost;
      current = this.getHostIdentityByHost(host);
      if ((current && (current.revision ?? 1)) !== invite.expectedHostRevision || current?.keyFingerprint !== invite.expectedKeyFingerprint) {
        throw new RpcError("conflict", `${host} changed on the hub since this invitation was made\nnext: on the hub, cafe host invite --replace ${host}`);
      }
      if (names.online(host)) throw new RpcError("host_online", `${host} is connected to the hub right now; stop cafe on it first (cafe daemon stop)`);
      if (!current && known) throw this.identityInUse(host, known.host);
    } else if (known) {
      current = known;
      host = known.host;
      // Registered under a free name while unused, and then used alone before the answer arrived.
      if (request.settled && host !== request.host) {
        throw new RpcError("host_name_taken", `the hub registered this machine as '${host}' because '${request.host}' was in use, but its conversations already use '${request.host}'\nnext: ${EMPTY_HOME}`);
      }
      if (known.keyFingerprint !== request.publicKeyFingerprint) {
        throw new RpcError("host_key_changed", `${host} is registered with another key\nnext: on the hub, cafe host invite --replace ${host}`);
      }
      if (names.online(host)) {
        throw new RpcError("host_online", `${host} is already in this network and connected right now. If this is another machine, its Cafe Home is a copy of ${host}'s\nnext: ${EMPTY_HOME}`);
      }
      if (known.state === "revoked" && invite.createdAt <= (known.revokedAt ?? 0)) throw new RpcError("host_revoked", revokedMessage(host));
    } else {
      host = request.host;
      const holder = names.holder(host, request.hostId);
      if (holder && request.settled) throw nameTaken(host, holder);
      for (let n = 2; names.holder(host, request.hostId); n++) host = `${request.host.slice(0, 60)}-${n}`;
    }
    const hostId = current?.hostId ?? request.hostId;
    if (request.settled && (hostId !== request.hostId || host !== request.host)) throw this.identityInUse(host, request.host);
    const keyOwner = this.getHostIdentityByKeyFingerprint(request.publicKeyFingerprint);
    if (keyOwner && keyOwner.hostId !== hostId) {
      throw new RpcError("host_key_in_use", `this machine is already registered as ${keyOwner.host}\nnext: ${EMPTY_HOME}`);
    }
    return { invite, identity: { hostId, host, keyFingerprint: request.publicKeyFingerprint, state: "enrolled", revision: current ? (current.revision ?? 1) + 1 : 1 } };
  }

  private identityInUse(host: string, own: string): RpcError {
    return new RpcError("host_identity_in_use", `this machine already has its own identity (${own}), so it cannot take the place of ${host}\nnext: on the hub, cafe host invite (it joins under its own name); or, to come back as ${host}, run the command with CAFE_HOME set to an empty folder`);
  }

  /** The enrollment state transition. Statements only: `Store.commitHostEnrollment` owns the transaction. */
  enroll(request: EnrollmentRequest, names: NetworkNames, planned: EnrollmentPlan, certificate: string): { identity: HostIdentity; certificate: string; retry: boolean } {
    const { invite, identity, replay } = this.plan(request, names);
    if (replay) return { identity, certificate: replay.certificate!, retry: true };
    if (!isDeepStrictEqual(identity, planned.identity)) {
      throw new RpcError("conflict", "the network changed while this machine was joining; run the same command again");
    }
    this.putHostIdentity(identity);
    this.db.prepare("UPDATE host_invites SET state = ?, record_json = ? WHERE invite_digest = ?")
      .run("consumed", JSON.stringify({ ...invite, state: "consumed" }), invite.inviteDigest);
    const older = this.db.prepare("SELECT invite_digest FROM invite_redemptions WHERE host_id = ? AND state = 'current'").all(identity.hostId) as { invite_digest: string }[];
    for (const row of older) this.markInviteSuperseded(row.invite_digest, identity.hostId, identity.revision!);
    this.putInviteRedemption({
      inviteDigest: invite.inviteDigest, requestId: request.requestId, publicKeyFingerprint: request.publicKeyFingerprint,
      sansHash: request.sansHash, hostId: identity.hostId, certificate, state: "current",
    });
    return { identity, certificate, retry: false };
  }

  /** A child's own row replaces any other it kept for its slug or key (an identity a hub has since changed). */
  putOwnIdentity(identity: HostIdentity): void {
    this.db.prepare("DELETE FROM host_identities WHERE host_id <> ? AND (host = ? OR key_fingerprint = ?)").run(identity.hostId, identity.host, identity.keyFingerprint);
    this.putHostIdentity(identity);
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
