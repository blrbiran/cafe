import { describe, expect, it } from "vitest";
import type { AgentRecord } from "@cafe/protocol";
import { deltaFor, publicationClass, publishableTo } from "../packages/daemon/src/registry.ts";

/**
 * Round 92 (#319 v9 S4a): `broadcastDelta` filters once per `publicationClass`, so two feature
 * sets with the same class must see exactly the same records. If `publishableTo` starts reading
 * another feature, this fails until `publicationClass` does too.
 */
const FEATURES = ["channels", "digests", "teams", "artifacts", "hints", "cursor-replication"];
const subsets = (xs: string[]): string[][] => xs.reduce<string[][]>((acc, x) => [...acc, ...acc.map((s) => [...s, x])], [[]]);
const rec = (extra: Partial<AgentRecord>) => ({ agentId: "a", name: "a", host: "h", address: "a@h", aliases: [], legacyAliases: [], ...extra }) as AgentRecord;
const RECORDS = [rec({}), rec({ observer: true }), rec({ channels: ["ops"] }), rec({ channels: ["default", "ops"] }), rec({ observer: true, channels: ["ops"] })];

describe("registry publication class", () => {
  it("feature sets in one class publish the same records", () => {
    const byClass = new Map<string, string>();
    for (const features of [undefined, ...subsets(FEATURES)]) {
      const seen = JSON.stringify(RECORDS.map((r) => publishableTo(r, features)));
      const key = publicationClass(features);
      if (byClass.has(key)) expect(seen).toBe(byClass.get(key));
      else byClass.set(key, seen);
    }
    expect(byClass.size).toBe(4);
  });

  it("returns the same delta object when nothing is withheld", () => {
    const delta = { version: 1, upsert: [rec({})], remove: [] };
    expect(deltaFor(delta, [])).toBe(delta);
    expect(deltaFor({ ...delta, upsert: [rec({ observer: true })] }, []).upsert).toEqual([]);
  });
});
