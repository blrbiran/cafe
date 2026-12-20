import { describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { PROTOCOL_VERSION } from "@cafe/protocol";
import { Peer } from "@cafe/protocol/peer";
import { useCleanup, waitFor } from "./helpers.ts";
import { rootChild } from "./harness/pair.ts";

// Round 171 (walkthrough P2-2): the hub said only "offline: laptop" while it was refusing laptop for
// running another protocol. It now names the release and the step; a successful link clears it.
const cleanup = useCleanup();

async function hello(addr: string, params: Record<string, unknown>): Promise<string | undefined> {
  const ws = new WebSocket(`ws://${addr}/ws`);
  cleanup.push(() => ws.close());
  await new Promise<void>((resolve, reject) => { ws.once("open", () => resolve()); ws.once("error", reject); });
  const peer = new Peer(ws);
  ws.on("message", (data) => void peer.receive(data.toString()));
  try {
    await peer.request("initialize", params);
    return undefined;
  } catch (err) {
    return (err as { code: string }).code;
  }
}

describe("the hub names a machine it refused for its protocol", () => {
  it("shows the refused release on the machines check until that machine links again", async () => {
    const { root, child, close } = await rootChild({ childHost: "pc1" });
    cleanup.push(close);
    await waitFor(() => child.daemon.rootOnline);
    await child.stop();
    await waitFor(() => root.daemon.daemons().some((d) => d.host === "pc1" && !d.online));

    const code = await hello(root.addr, { protocolVersion: PROTOCOL_VERSION - 1, kind: "daemon", host: "pc1", cafeVersion: "0.1.9", token: root.daemon.config.token });
    expect(code).toBe("protocol_mismatch");
    const machines = () => root.daemon.doctor().checks.find((c: { name: string }) => c.name === "machines")!;
    expect(machines().detail).toContain(`pc1 runs cafe 0.1.9 (protocol ${PROTOCOL_VERSION - 1})`);
    expect(machines().next).toBe("install the same cafe release as this machine on pc1");

    // An agent or UI on another protocol is not a machine and is not recorded.
    await hello(root.addr, { protocolVersion: PROTOCOL_VERSION - 1, kind: "ui", host: "pc2", token: root.daemon.config.token });
    expect(machines().detail).not.toContain("pc2");

    // The same machine linking on the right protocol clears the reason.
    await hello(root.addr, { protocolVersion: PROTOCOL_VERSION, kind: "daemon", host: "pc1", cafeVersion: "0.2.0", token: root.daemon.config.token, url: "http://127.0.0.1:1" });
    expect(machines().detail ?? "").not.toContain("runs cafe 0.1.9");
  }, 30_000);
});
