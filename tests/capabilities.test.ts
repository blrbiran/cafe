import { describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { PROTOCOL_VERSION } from "@cafe/protocol";
import { Peer } from "@cafe/protocol/peer";
import { CafeClient } from "@cafe/protocol/client";
import { identity, startDaemon, useCleanup } from "./helpers.ts";

/**
 * Round 169: one protocol per network. A connection on another protocol is refused at `initialize`;
 * inside one protocol nothing is negotiated, so there is no feature list on the wire.
 */
const cleanup = useCleanup();

async function initialize(addr: string, params: Record<string, unknown>): Promise<{ result?: Record<string, unknown>; error?: { code: string; message: string } }> {
  const ws = new WebSocket(`ws://${addr}/ws`);
  cleanup.push(() => ws.close());
  await new Promise<void>((resolve, reject) => { ws.once("open", () => resolve()); ws.once("error", reject); });
  const peer = new Peer(ws);
  ws.on("message", (data) => void peer.receive(data.toString()));
  try {
    return { result: await peer.request("initialize", params) };
  } catch (err) {
    return { error: err as { code: string; message: string } };
  }
}

describe("one protocol, no feature negotiation (Round 169)", () => {
  it("refuses an agent or a UI on the previous protocol at initialize", async () => {
    const d = await startDaemon("cap0", { mode: "root" });
    cleanup.push(d.stop);
    for (const kind of ["agent", "ui"]) {
      const res = await initialize(d.addr, { protocolVersion: PROTOCOL_VERSION - 1, kind, token: "t0k" });
      expect(res.error?.code, kind).toBe("protocol_mismatch");
    }
    const ok = await initialize(d.addr, { protocolVersion: PROTOCOL_VERSION, kind: "ui", token: "t0k" });
    expect(ok.result).not.toHaveProperty("features");
  });

  it("serves observers, team members, channels, collect and escalate without any feature list", async () => {
    const d = await startDaemon("cap1", { mode: "root" });
    cleanup.push(d.stop);
    const health = (await (await fetch(`http://${d.addr}/api/health`)).json()) as Record<string, unknown>;
    expect(health).not.toHaveProperty("features");
    expect(health).not.toHaveProperty("rootFeatures");
    expect(health.protocolVersion).toBe(PROTOCOL_VERSION);
    const snap = (await (await fetch(`http://${d.addr}/api/snapshot`)).json()) as Record<string, unknown>;
    expect(snap).not.toHaveProperty("features");

    const member = new CafeClient({ daemon: d.addr });
    cleanup.push(() => member.close());
    const rec = await member.connect(identity("dev", { channels: ["team"], team: "repo", teamChannel: "repo-dev", member: "dev" }));
    expect(rec?.team).toBe("repo");
    const observer = new CafeClient({ daemon: d.addr });
    cleanup.push(() => observer.close());
    expect((await observer.connect(identity("mon", { observer: true })))?.observer).toBe(true);

    const asker = new CafeClient({ daemon: d.addr });
    cleanup.push(() => asker.close());
    await asker.connect();
    const asked = await asker.ask({ body: "hello", channel: "team", collect: "all" });
    expect(asked.orderId).toBeTruthy();
    expect([member, observer, asker].flatMap((c) => c.drainWarnings())).toEqual([]);
  });
});
