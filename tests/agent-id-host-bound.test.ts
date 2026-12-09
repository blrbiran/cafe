import { describe, expect, it } from "vitest";
import { CafeClient } from "@cafe/protocol/client";
import { identity, startDaemon, useCleanup } from "./helpers.ts";

/**
 * Round 101 (#319): an Agent ID belongs to the Host that issued it. A client that presents an ID this
 * Host never stored a proof for gets a new ID instead of adopting it, so an Agent never "moves" between
 * Hosts under the same ID (replication can then route a Thread's events by the Host that assigned them).
 */
const cleanup = useCleanup();

describe("an Agent ID is bound to the Host that issued it (#319)", () => {
  it("resuming another Host's Agent ID on this Host registers a new Agent", async () => {
    const a = await startDaemon("pc-a");
    cleanup.push(a.stop);
    const b = await startDaemon("pc-b");
    cleanup.push(b.stop);

    const onA = new CafeClient({ daemon: a.addr });
    cleanup.push(() => onA.close());
    const issued = await onA.connect(identity("tester"));
    expect(issued?.host).toBe("pc-a");

    const onB = new CafeClient({ daemon: b.addr });
    cleanup.push(() => onB.close());
    const registered = await onB.connect(identity("tester", { resumeAgentId: issued!.agentId }));
    expect(registered?.host).toBe("pc-b");
    expect(registered?.agentId).not.toBe(issued!.agentId);
  }, 30_000);

  it("the same Host still resumes the ID it issued to the client holding its proof", async () => {
    const a = await startDaemon("pc-a");
    cleanup.push(a.stop);
    const c = new CafeClient({ daemon: a.addr });
    cleanup.push(() => c.close());
    const first = await c.connect(identity("sticky"));
    c.close();
    const again = await c.connect({ ...identity("sticky"), resumeAgentId: first!.agentId });
    expect(again?.agentId).toBe(first!.agentId);
  }, 30_000);
});

describe("a client whose saved ID this Host never issued adopts the new one at once (#319)", () => {
  it("registers on the first try and saves the new ID", async () => {
    const a = await startDaemon("pc-a");
    cleanup.push(a.stop);
    const b = await startDaemon("pc-b");
    cleanup.push(b.stop);
    let saved: { agentId: string; proof: string; scope: string } | undefined;
    const store = { daemonScope: "team-file", load: () => saved, save: (s: typeof saved) => { saved = s; } };
    const first = new CafeClient({ daemon: a.addr, resumeStore: store });
    cleanup.push(() => first.close());
    const issued = await first.connect(identity("member"));
    first.close();
    const second = new CafeClient({ daemon: b.addr, resumeStore: store });
    cleanup.push(() => second.close());
    const started = Date.now();
    const record = await second.connect(identity("member"));
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(record?.agentId).not.toBe(issued!.agentId);
    expect(saved?.agentId).toBe(record!.agentId);
  }, 30_000);
});
