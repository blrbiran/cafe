import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { digestThreadLine, renderTeamPlaybook, type ChannelDigest } from "@cafe/protocol";
import { digestPreview } from "../packages/daemon/src/services/observer-digest.ts";
import { defaultAccessNotice, memberAccessNote } from "../packages/cli/src/team-roster.ts";

/** v4-26 (#289/#290): what an observer's watch means, and how it records. */
const roster = [
  { name: "orch", duty: "orchestrator", online: true, frontDoor: true },
  { name: "dev", duty: "developer", online: true },
  { name: "mon", duty: "monitor", online: true, observer: true },
];
const play = (self: any, extra: { runtime?: string; roster?: any[] } = {}) =>
  renderTeamPlaybook({ team: "lab", channel: "lab", self, orchestrator: "orch", roster: extra.roster ?? roster, ...(extra.runtime ? { runtime: extra.runtime } : {}) });

describe("playbooks (v4-26)", () => {
  // #300 (r57): a digest shows a long reply's start and end only; a claim about what a member did
  // must come from that Thread's whole text, not the preview.
  it("an observer reads the whole Thread before saying what a member did or did not do", () => {
    for (const access of ["read-only", "write"] as const) {
      const text = renderTeamPlaybook({ team: "lab", channel: "lab", self: { ...roster.find((m) => m.name === "mon")!, access }, orchestrator: "orch", roster });
      expect(text).toMatch(/Before you say a member did or did not do something, read that exact Order in full with cafe_result\(\{ threadId, orderId \}\)/);
      expect(text).toMatch(/digest shows only the start and end of a long reply/);
    }
    const member = renderTeamPlaybook({ team: "lab", channel: "lab", self: roster.find((m) => m.name === "dev")!, orchestrator: "orch", roster });
    expect(member).not.toMatch(/read that Thread in full/);
  });

  it("an observer says what a watch is and what span its answer covers", () => {
    const text = play(roster[2]);
    expect(text).toMatch(/When asked to watch: .*digests.*Do not promise continuous watching/);
    expect(text).toMatch(/time span they cover/);
  });

  it("keeps supplemental observer review out of the default result path (#350)", () => {
    const text = play(roster[0]);
    expect(text).toMatch(/Observers \(mon\).*Report verified work when it is ready/);
    expect(text).not.toMatch(/ask each observer|before your final report/);
    expect(text).toContain("a fresh question directly to the observer");
    expect(text).toContain("without waiting or delegating");
    expect(text).toContain("original Thread and Order IDs");
    expect(text).toContain("review Thread and Order IDs as pending");
    expect(text).toContain("Attribute completed reviews to the observer");
    expect(text).toContain("coverage gaps and operator-override attribution");
    expect(text).toContain("silence does not establish coverage or findings");
    expect(text).toContain("A timeout, decline or empty close supplies no approval");
    expect(text).toContain("say what is incomplete");
    expect(play(roster[0], { roster: roster.slice(0, 2) })).not.toMatch(/Observers \(|supplemental review/);
  });

  it("keeps review briefs and replies explicit about verified evidence (#389)", () => {
    const brief = play(roster[0]);
    expect(brief).toContain("Do not present a reported discrepancy as fact until its sources are checked");
    const member = play(roster[1]);
    expect(member).toContain("name the revision for file:line references");
    expect(member).toContain("timestamp live counts");
    expect(member).toContain("label anything you could not verify");
  });

  it("does not turn every ledger entry into a front-door Order (#350)", () => {
    for (const access of ["read-only", "write"] as const) {
      const text = play({ ...roster[2], access });
      expect(text).toMatch(/Do not send an Order for each entry you record/);
      expect(text).toMatch(/only for something it must act on now, for example/);
      // The old rule ("then tell the orchestrator in one line which entry you wrote") was the amplifier.
      expect(text).not.toMatch(/tell the orchestrator in one line/);
      // Acknowledging a finding does not create a new one; genuinely new evidence remains in scope.
      expect(text).toMatch(/acknowledgement or explanation is not a new anomaly by itself/);
      expect(text).toContain("record independently verified new facts");
    }
    // A read-only observer still forwards entries — in one batch when asked, not one message each.
    expect(play({ ...roster[2], access: "read-only" })).toMatch(/in your review reply, not one Order per entry/);
    expect(play({ ...roster[2], access: "write" })).toContain("When asked for a review, return one summary");
  });

  it("a read-only observer forwards a record; a write observer is told whether its dir is a boundary", () => {
    expect(play(roster[2])).toMatch(/you cannot write files: send the orchestrator the exact entries/);
    // v4-26 rev.3: it reads a Thread itself with cafe_result before asking the orchestrator.
    expect(play({ ...roster[2], access: "read-only" })).toMatch(/To read an Order in full, call cafe_result\(\{ threadId, orderId \}\)/);
    expect(play({ ...roster[2], access: "write" }, { runtime: "pi" })).toMatch(/not confined to your directory/);
    expect(play({ ...roster[2], access: "write" })).toMatch(/not confined to your directory/);
    expect(play({ ...roster[2], access: "write" }, { runtime: "codex" })).toMatch(/confined to your directory; the ledger must be inside it/);
  });
});

describe("observer evidence labels", () => {
  const entry: ChannelDigest["threads"][number] = {
    threadId: "thread-1", status: "done", from: { id: "customer", address: "cli@root", host: "root" },
    summary: "Inspect the Parser", targets: ["worker"], replies: 1, declined: 0,
    lastReplier: "worker", lastReplyText: "I saw a test failure", lastReplierAddress: "worker#1@root",
  };

  it("discloses that a short legacy digest can only point to the current Order", () => {
    expect(digestThreadLine(entry, "cafe thread thread-1")).toContain("reads the current Order; a follow-up may have replaced the Order shown");
  });

  it("describes a child closing even when there is no parent reply (#388)", () => {
    const line = digestThreadLine({ ...entry, replies: 0, lastReplier: undefined, lastReplyText: undefined,
      lastChildClosed: { childThreadId: "child-1", childOrderId: "order-2", eventId: "closed-1", status: "cancelled", at: 1 },
    }, "read parent");
    expect(line).toContain("child child-1 (order order-2): cancelled");
    expect(line).not.toContain("last from");
  });

  it("attributes an overridden result to the operator and cites its envelope", () => {
    const line = digestThreadLine({ ...entry, orderId: "order-1", lastReplyEventId: "reply-1", lastReplySource: "operator" }, "cafe thread thread-1 --order order-1");
    expect(line).toContain("operator override for worker#1@root");
    expect(line).toContain("reply reply-1");
  });
});

describe("digest preview (v4-26)", () => {
  it("keeps head and tail of a long reply, and short replies unchanged", () => {
    const long = `start ${"x".repeat(1990)}bash: NODE_TOO_OLD ${"y".repeat(180)}`;
    const p = digestPreview(long);
    expect(p.startsWith("start x")).toBe(true);
    expect(p).toContain("NODE_TOO_OLD");
    expect(p).toContain(" … ");
    expect(p.length).toBe(120 + 3 + 280);
    expect(digestPreview("short")).toBe("short");
    expect(digestPreview("z".repeat(400))).toBe("z".repeat(400));
  });
});

describe("team start/sync wording (v4-26)", () => {
  const dirs: string[] = [];
  afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
  const orch = { name: "orch", duty: "orchestrator", mode: "tui" as const, dir: "." };

  it("warns a read-only observer whose description promises a record, and nobody else", () => {
    const mon: any = { name: "mon", observer: true, dir: ".", description: "Records confirmed anomalies in the ledger" };
    expect(defaultAccessNotice([orch, mon])).toMatch(/warning: mon is read-only, so it cannot record anything itself.*trust-path.*reports to orch/);
    expect(defaultAccessNotice([orch, { ...mon, description: "Watches the catalog to spot drift" }]) ?? "").not.toMatch(/cannot record/);
    expect(defaultAccessNotice([orch, { ...mon, access: "write" as const, dir: "../notes" }]) ?? "").not.toMatch(/cannot record/);
  });

  it("team status says whether a writer's dir is a boundary", () => {
    const root = mkdtempSync(join(tmpdir(), "cafe-v426-"));
    dirs.push(root);
    mkdirSync(join(root, "a"));
    const dev = { name: "dev", duty: "developer", dir: "a" };
    const front = { name: "orch", duty: "orchestrator", dir: "." };
    expect(memberAccessNote(dev, [front, dev], "pi")).toBe(" (can run commands and change files; not confined to its directory)");
    expect(memberAccessNote(dev, [front, dev], "codex")).toBe(" (can run commands and change files inside its directory)");
  });
});
