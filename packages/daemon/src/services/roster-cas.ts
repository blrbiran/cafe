import { createHash, randomUUID } from "node:crypto";
import { canonicalJson, Methods, type TeamRecord, type TeamRosterAckRequest, type TeamRosterAckResult, type TeamRosterStateResult } from "@cafe/protocol";
import type { Peer } from "@cafe/protocol/peer";
import { canonicalPathOrMissing } from "../team-paths.ts";
import { rosterKey } from "../teams/roster-store.ts";

interface RosterCasDesired {
  roster: TeamRecord;
  contentHash: string;
  tombstones: TeamRecord[];
}

interface RosterCasAcknowledged extends RosterCasDesired {
  revision: number;
}

interface TeamRosterCasState {
  rosterRootId: string;
  rosterDir: string;
  status: "publish_pending" | "acknowledged" | "revision_conflict";
  acknowledged?: RosterCasAcknowledged;
  desired: RosterCasDesired;
  pending?: TeamRosterAckRequest;
}

/** What the roster CAS reads from the Daemon; every member is evaluated per call (#319 v9 rule 6). */
export interface RosterCasDeps {
  kv: { get<T>(key: string): T | undefined; set(key: string, value: unknown): void };
  rootSupports(feature: string): boolean;
  /** Whether `peer` is still this Host's live uplink to an online Root (a retry only goes there). */
  uplinkIs(peer: Peer): boolean;
  log(message: string): void;
}

/**
 * Round 92 (#319 v9 S5a): the child side of roster publication with compare-and-swap
 * (`team-roster-ack-v1`): per roster (keyed by a stable rosterRootId) the desired content, the
 * revision the Root acknowledged, and the one request in flight. Durable in kv `teamRosterCas`.
 * Split out of `daemon.ts` with the state it alone owns.
 */
export class RosterCas {
  private readonly deps: RosterCasDeps;
  /** Durable CAS cursor and exact in-flight request, keyed by stable rosterRootId. */
  private readonly states: Record<string, TeamRosterCasState>;
  private readonly sending = new Set<string>();

  constructor(deps: RosterCasDeps) {
    this.deps = deps;
    this.states = deps.kv.get<Record<string, TeamRosterCasState>>("teamRosterCas") ?? {};
  }

  /** Whether the roster in `rosterDir` still waits for the Root's acknowledgement (child side). */
  publishPending(rosterDir: string): boolean {
    const ids = this.deps.kv.get<Record<string, string>>("rosterRootIds") ?? {};
    const id = ids[canonicalPathOrMissing(rosterDir)];
    return !id || this.states[id]?.status !== "acknowledged";
  }

  /** A roster moved to another directory (team relocation). */
  relocated(rosterRootId: string, toPath: string): void {
    const state = this.states[rosterRootId];
    if (!state) return;
    state.rosterDir = toPath;
    this.persist();
  }

  private persist(): void {
    this.deps.kv.set("teamRosterCas", this.states);
  }

  /** The stable id of the roster in `canonicalDir`, minted on first use. */
  rootIdFor(canonicalDir: string): string {
    const ids = this.deps.kv.get<Record<string, string>>("rosterRootIds") ?? {};
    if (ids[canonicalDir]) return ids[canonicalDir]!;
    const rosterRootId = randomUUID();
    this.deps.kv.set("rosterRootIds", { ...ids, [canonicalDir]: rosterRootId });
    return rosterRootId;
  }

  private contentHash(roster: TeamRecord): string {
    const { revision: _revision, contentHash: _hash, rosterOwnerHostId: _owner, rosterCasRevision: _casRevision,
      rosterCasContentHash: _casHash, rosterCasRequestHash: _requestHash, ...content } = roster;
    return createHash("sha256").update(canonicalJson(content)).digest("hex");
  }

  private desiredMatchesAck(state: TeamRosterCasState): boolean {
    return state.desired.contentHash === state.acknowledged?.contentHash &&
      canonicalJson(state.desired.tombstones) === canonicalJson(state.acknowledged.tombstones);
  }

  private tombstones(state: TeamRosterCasState, roster: TeamRecord, revision: number): TeamRecord[] {
    const candidates = [...state.desired.tombstones];
    if (state.acknowledged && (state.acknowledged.roster.team !== roster.team || state.acknowledged.roster.channel !== roster.channel)) {
      candidates.push(state.acknowledged.roster);
    }
    const unique = new Map(candidates.map((record) => [rosterKey(record), record]));
    return [...unique.values()].map((record) => ({ ...record, rosterRootId: state.rosterRootId, members: [], revision, removed: true }));
  }

  /** Record what this Host wants the Root to hold for the roster in `rosterDir`; returns its rosterRootId. */
  prepare(rosterDir: string, roster: TeamRecord, tombstones: TeamRecord[] = []): string {
    const rosterRootId = this.rootIdFor(rosterDir);
    const baseRoster: TeamRecord = { ...roster, rosterRootId };
    const contentHash = this.contentHash(baseRoster);
    const current: TeamRosterCasState = this.states[rosterRootId] ?? {
      rosterRootId,
      rosterDir,
      status: "publish_pending",
      desired: { roster: baseRoster, contentHash, tombstones },
    };
    current.rosterDir = rosterDir;
    current.desired = { roster: baseRoster, contentHash, tombstones };
    if (!current.pending && this.desiredMatchesAck(current)) {
      current.status = "acknowledged";
    } else if (!current.pending) {
      const revision = (current.acknowledged?.revision ?? 0) + 1;
      const nextRoster = { ...baseRoster, revision, contentHash };
      const casTombstones = this.tombstones(current, nextRoster, revision);
      current.pending = {
        rosterRootId,
        baseRevision: current.acknowledged?.revision ?? 0,
        baseContentHash: current.acknowledged?.contentHash ?? null,
        revision,
        contentHash,
        roster: nextRoster,
        tombstones: casTombstones,
      };
      current.status = "publish_pending";
    } else {
      current.status = "publish_pending";
    }
    this.states[rosterRootId] = current;
    this.persist();
    return rosterRootId;
  }

  /** Send the pending revision for one roster (at most one request in flight per roster). */
  async sync(peer: Peer, rosterRootId: string): Promise<void> {
    if (this.sending.has(rosterRootId) || peer.isClosed || !this.deps.rootSupports("team-roster-ack-v1")) return;
    this.sending.add(rosterRootId);
    let retryAfter = false;
    try {
      for (let pass = 0; pass < 2; pass++) {
        let state = this.states[rosterRootId];
        if (!state) return;
        const rootState = await peer.request<TeamRosterStateResult>(Methods.teamRosterState, { rosterRootId });
        state = this.states[rosterRootId]!;
        const matches = (revision: number, contentHash: string | null) => rootState.revision === revision && rootState.contentHash === contentHash;
        if (state.pending && matches(state.pending.revision, state.pending.contentHash)) {
          state.acknowledged = { roster: state.pending.roster, contentHash: state.pending.contentHash, tombstones: state.pending.tombstones, revision: state.pending.revision };
          state.pending = undefined;
          state.status = "acknowledged";
          this.persist();
        } else if (state.acknowledged
          ? !matches(state.acknowledged.revision, state.acknowledged.contentHash)
          : !matches(0, null)) {
          state.status = "revision_conflict";
          this.persist();
          this.deps.log(`team roster ${rosterRootId} conflicts with Root revision ${rootState.revision}; inspect and resolve before publishing`);
          return;
        }
        if (!state.pending && !this.desiredMatchesAck(state)) {
          const revision = (state.acknowledged?.revision ?? 0) + 1;
          const roster = { ...state.desired.roster, revision, contentHash: state.desired.contentHash };
          const tombstones = this.tombstones(state, roster, revision);
          state.pending = {
            rosterRootId,
            baseRevision: state.acknowledged?.revision ?? 0,
            baseContentHash: state.acknowledged?.contentHash ?? null,
            revision,
            contentHash: state.desired.contentHash,
            roster,
            tombstones,
          };
          state.status = "publish_pending";
          this.persist();
        }
        if (!state.pending) return;
        const pending = state.pending;
        const result = await peer.request<TeamRosterAckResult>(Methods.teamRosterAck, pending);
        state = this.states[rosterRootId]!;
        if (result.status === "conflict") {
          state.status = "revision_conflict";
          this.persist();
          this.deps.log(`team roster ${rosterRootId} conflicts with Root state (${result.reason}, revision ${result.revision}); inspect and resolve before publishing`);
          return;
        }
        if (result.rosterRootId !== rosterRootId || result.revision !== pending.revision || result.contentHash !== pending.contentHash) {
          state.status = "revision_conflict";
          this.persist();
          this.deps.log(`Root acknowledged an unexpected revision for team roster ${rosterRootId}; inspect and resolve before publishing`);
          return;
        }
        state.acknowledged = { roster: pending.roster, contentHash: pending.contentHash, tombstones: pending.tombstones, revision: pending.revision };
        state.pending = undefined;
        state.status = "acknowledged";
        this.persist();
        if (state.desired.contentHash === state.acknowledged.contentHash) return;
      }
      const latest = this.states[rosterRootId];
      retryAfter = !!latest && !this.desiredMatchesAck(latest);
    } catch (error) {
      const state = this.states[rosterRootId];
      if (state) {
        state.status = "publish_pending";
        this.persist();
      }
      this.deps.log(`team roster ${rosterRootId} publication pending: ${(error as Error).message}`);
    } finally {
      this.sending.delete(rosterRootId);
      if (retryAfter && this.deps.uplinkIs(peer)) {
        const timer = setTimeout(() => void this.sync(peer, rosterRootId), 0);
        timer.unref?.();
      }
    }
  }

  syncAll(peer: Peer): void {
    for (const rosterRootId of Object.keys(this.states)) void this.sync(peer, rosterRootId);
  }
}
