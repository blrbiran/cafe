import { describe, expect, it } from "vitest";
import type { TeamRecord, TeamRosterAckRequest } from "@cafe/protocol";
import { planRosterAck, rosterCursor, rosterKey } from "../packages/daemon/src/teams/roster-store.ts";

/**
 * Round 92 (#319 v9 Teams): the Root's roster CAS is a pure decision over the stored records. The
 * daemon only authenticates the peer, persists `next` and notifies; these cases pin the decision.
 */
const H = (c: string) => c.repeat(64);
const ROOT = "root-1";
const OWNER = "host-id-a";
const member = (name: string) => ({ name, dir: name }) as TeamRecord["members"][number];
const roster = (over: Partial<TeamRecord> = {}): TeamRecord => ({ team: "dev", host: "a", channel: "dev", members: [member("x")], rosterRootId: ROOT, ...over });
const req = (over: Partial<TeamRosterAckRequest> = {}): TeamRosterAckRequest => ({
  rosterRootId: ROOT, baseRevision: 0, baseContentHash: null, revision: 1, contentHash: H("1"), roster: roster(), tombstones: [], ...over,
});
const apply = (records: Map<string, TeamRecord>, request: TeamRosterAckRequest) => {
  const plan = planRosterAck(records, request, "a", OWNER);
  if (plan.kind !== "commit") throw new Error(`expected commit, got ${plan.kind}`);
  return plan;
};

describe("planRosterAck (#319 v9 Teams)", () => {
  it("commits the first revision, stamps the cursor, and never mutates the input", () => {
    const records = new Map<string, TeamRecord>();
    const plan = apply(records, req());
    expect(records.size).toBe(0);
    expect(plan.result).toEqual({ status: "ack", rosterRootId: ROOT, revision: 1, contentHash: H("1") });
    expect(rosterCursor(plan.next.values(), ROOT, OWNER)).toMatchObject({ revision: 1, contentHash: H("1") });
    expect(plan.changed).toHaveLength(1);
  });

  it("answers a replayed request with ack and no commit", () => {
    const first = apply(new Map(), req());
    const replay = planRosterAck(first.next, req(), "a", OWNER);
    expect(replay).toEqual({ kind: "answer", result: { status: "ack", rosterRootId: ROOT, revision: 1, contentHash: H("1") } });
  });

  it("rejects a stale base and an out-of-sequence revision", () => {
    const first = apply(new Map(), req());
    const stale = planRosterAck(first.next, req({ revision: 2, baseRevision: 0, contentHash: H("2") }), "a", OWNER);
    expect(stale).toMatchObject({ kind: "answer", result: { status: "conflict", reason: "stale_base", revision: 1, contentHash: H("1") } });
    const skip = planRosterAck(first.next, req({ revision: 3, baseRevision: 1, baseContentHash: H("1"), contentHash: H("3") }), "a", OWNER);
    expect(skip).toMatchObject({ kind: "answer", result: { reason: "stale_base" } });
  });

  it("refuses a destination owned by another roster root", () => {
    const other = roster({ rosterRootId: "root-2" });
    const plan = planRosterAck(new Map([[rosterKey(other), other]]), req(), "a", OWNER);
    expect(plan).toMatchObject({ kind: "answer", result: { status: "conflict", reason: "destination_owned" } });
  });

  it("tombstones the old key on a rename and every row of the root carries the new cursor", () => {
    const first = apply(new Map(), req());
    const renamed = roster({ team: "ops", channel: "ops" });
    const plan = apply(first.next, req({ roster: renamed, baseRevision: 1, baseContentHash: H("1"), revision: 2, contentHash: H("2") }));
    const old = plan.next.get(rosterKey(roster()))!;
    expect(old.removed).toBe(true);
    expect(old.members).toEqual([]);
    expect(plan.next.get(rosterKey(renamed))?.removed).toBeUndefined();
    for (const record of plan.next.values()) expect(record.rosterCasRevision).toBe(2);
    expect(plan.changed.map((c) => c.next.team)).toEqual(["dev", "ops"]);
  });

  it("refuses a tombstone for a record this Host does not own", () => {
    const foreign = roster({ host: "b", team: "qa", channel: "qa", rosterRootId: undefined });
    const plan = planRosterAck(new Map([[rosterKey(foreign), foreign]]), req({ tombstones: [foreign] }), "a", OWNER);
    expect(plan.kind).toBe("invalid");
  });
});
