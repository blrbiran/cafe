import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { TeamSpec } from "@cafe/protocol";
import { CafeClient } from "@cafe/protocol/client";
import { customer, identity, startDaemon } from "./helpers.ts";

// #165: the same roster member could register twice on one Host. `to: <duty>` then became
// permanently `ambiguous_duty`, the error claimed "different Hosts" (it lied), and the Teams page
// showed only the first. A roster member is one member per Host.
const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

describe("one roster member per Host (#165)", () => {
  it("refuses a second live registration of the same member", async () => {
    const d = await startDaemon("dup-member", { mode: "root" });
    cleanup.push(d.stop);
    mkdirSync(join(d.home, "worktrees/dev"), { recursive: true });
    d.daemon.publishRoster(d.home, TeamSpec.parse({
      name: "lab", channel: "lab",
      members: [{ name: "orch", duty: "orchestrator", dir: ".", mode: "headless" }, { name: "dev", duty: "developer", dir: "worktrees/dev", mode: "headless" }],
    }));
    const first = new CafeClient({ daemon: d.addr });
    cleanup.push(() => first.close());
    await first.connect(identity("dev", { team: "lab", teamChannel: "lab", member: "dev", duty: "developer", channels: ["lab"] }));
    const second = new CafeClient({ daemon: d.addr });
    cleanup.push(() => second.close());
    await expect(second.connect(identity("dev2", { team: "lab", teamChannel: "lab", member: "dev", duty: "developer", channels: ["lab"] })))
      .rejects.toMatchObject({ code: "member_already_online" });
  });

  it("allows the same member to come back after the first left", async () => {
    const d = await startDaemon("dup-member-return", { mode: "root" });
    cleanup.push(d.stop);
    mkdirSync(join(d.home, "worktrees/dev"), { recursive: true });
    d.daemon.publishRoster(d.home, TeamSpec.parse({
      name: "lab", channel: "lab",
      members: [{ name: "orch", duty: "orchestrator", dir: ".", mode: "headless" }, { name: "dev", duty: "developer", dir: "worktrees/dev", mode: "headless" }],
    }));
    const first = new CafeClient({ daemon: d.addr });
    await first.connect(identity("dev", { team: "lab", teamChannel: "lab", member: "dev", duty: "developer", channels: ["lab"] }));
    first.close();
    const again = new CafeClient({ daemon: d.addr });
    cleanup.push(() => again.close());
    await expect(again.connect(identity("dev", { team: "lab", teamChannel: "lab", member: "dev", duty: "developer", channels: ["lab"] })))
      .resolves.toMatchObject({ member: "dev" });
  });

  it("does not touch ordinary agents sharing a name", async () => {
    const d = await startDaemon("dup-plain", { mode: "root" });
    cleanup.push(d.stop);
    const a = new CafeClient({ daemon: d.addr });
    const b = new CafeClient({ daemon: d.addr });
    cleanup.push(() => { a.close(); b.close(); });
    await expect(a.connect(identity("helper"))).resolves.toBeTruthy();
    await expect(b.connect(identity("helper"))).resolves.toBeTruthy();
    const c = await customer(d.addr);
    cleanup.push(() => c.close());
    // §4: two ordinary instances are two Agents, so a bare name is ambiguous by design.
    const ra = await a.connect(identity("helper"));
    const rb = await b.connect(identity("helper"));
    expect(ra?.address).not.toBe(rb?.address);
  });
});