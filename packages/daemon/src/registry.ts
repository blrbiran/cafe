import { EventEmitter } from "node:events";
import type { AgentRecord, RegistryDelta } from "@cafe/protocol";
import { parseAddress } from "@cafe/protocol";

/**
 * The Registry of all Agents. The Root owns the authoritative copy and bumps
 * `version` on every change; other Daemons hold a replica (ADR-0002).
 */
export class Registry extends EventEmitter<{ delta: [RegistryDelta] }> {
  version = 0;
  private agents = new Map<string, AgentRecord>();

  all(): AgentRecord[] {
    return [...this.agents.values()];
  }

  get(agentId: string): AgentRecord | undefined {
    return this.agents.get(agentId);
  }

  hasHost(host: string): boolean {
    for (const agent of this.agents.values()) if (agent.host === host) return true;
    return false;
  }

  /** Authoritative mutation (Root, or local-only Daemon while the Root is down). */
  upsert(records: AgentRecord[]): RegistryDelta {
    for (const r of records) this.agents.set(r.agentId, r);
    return this.bump({ version: 0, upsert: records, remove: [] });
  }

  remove(agentIds: string[]): RegistryDelta {
    const removed = agentIds.filter((id) => this.agents.delete(id));
    return this.bump({ version: 0, upsert: [], remove: removed });
  }

  /** Replica update from the Root. Returns false if a gap was detected (caller should resync). */
  applyDelta(delta: RegistryDelta): boolean {
    if (delta.version <= this.version) return true;
    if (delta.version !== this.version + 1) return false;
    for (const r of delta.upsert) this.agents.set(r.agentId, r);
    for (const id of delta.remove) this.agents.delete(id);
    this.version = delta.version;
    this.emit("delta", delta);
    return true;
  }

  applySnapshot(version: number, records: AgentRecord[]): void {
    const before = new Set(this.agents.keys());
    this.agents = new Map(records.map((r) => [r.agentId, r]));
    this.version = version;
    const remove = [...before].filter((id) => !this.agents.has(id));
    this.emit("delta", { version, upsert: records, remove });
  }

  /** Next free instance number for `name` on `host`. */
  nextInstance(name: string, host: string, local: Iterable<AgentRecord> = []): number {
    const used = new Set<number>();
    // The Root may not have echoed a new local registration yet.
    for (const records of [this.agents.values(), local]) {
      for (const record of records) {
        if (record.name === name && record.host === host) used.add(parseAddress(record.address)?.n ?? 0);
      }
    }
    let n = 1;
    while (used.has(n)) n++;
    return n;
  }

  /** Resolve an Address (`name#n@host`, `name@host`, or bare `name`) to Agent ids. */
  resolve(address: string, local?: ReadonlyMap<string, AgentRecord>): string[] {
    const a = parseAddress(address);
    if (!a) return this.agents.has(address) ? [address] : [];
    const matching: string[] = [];
    const canonical: string[] = [];
    const numberMatches = (record: AgentRecord) => parseAddress(record.address)?.n === a.n;
    for (const r of this.agents.values()) {
      if (a.host !== undefined && r.host !== a.host) continue;
      if (a.n !== undefined && !numberMatches(r)) continue;
      if (r.name === a.name) canonical.push(r.agentId);
      if (r.name === a.name || r.displayName === a.name || r.aliases.includes(a.name) || r.legacyAliases.includes(a.name)) matching.push(r.agentId);
    }
    if (a.n !== undefined && local) {
      for (const r of local.values()) {
        if (this.agents.has(r.agentId) || r.name !== a.name || (a.host !== undefined && r.host !== a.host) || !numberMatches(r)) continue;
        canonical.push(r.agentId);
      }
    }
    return a.n !== undefined && canonical.length ? canonical : matching;
  }

  private bump(delta: RegistryDelta): RegistryDelta {
    this.version += 1;
    const d = { ...delta, version: this.version };
    this.emit("delta", d);
    return d;
  }
}

