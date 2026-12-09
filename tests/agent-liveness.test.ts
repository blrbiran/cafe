import { WebSocket, WebSocketServer } from "ws";
import { describe, expect, it } from "vitest";
import { CafeClient } from "@cafe/protocol/client";
import { Peer } from "../packages/protocol/src/peer.ts";
import { daemonWsUrl } from "../packages/protocol/src/urls.ts";
import { Methods, PROTOCOL_VERSION } from "../packages/protocol/src/index.ts";
import { FAST, SHORT, barista, customer, identity, startDaemon, waitFor, useCleanup } from "./helpers.ts";

/**
 * #276 (v4-18): a frozen or half-open Agent never sends FIN, so it stayed "online · idle" forever,
 * and an Order sent to it failed `no ack` while the member still read healthy. Agent sockets are now
 * pinged; a dead one is closed and the ordinary close path takes it offline. A client whose own side
 * is half-open notices a silent Daemon and reconnects.
 */
const cleanup = useCleanup();

/** An Agent that registers and then behaves like a frozen process: no pongs, no frames. */
async function frozenAgent(addr: string, name: string): Promise<{ agentId: string; ws: WebSocket }> {
  const ws = new WebSocket(daemonWsUrl(addr), { autoPong: false });
  const peer = new Peer(ws as unknown as { send(d: string): void; close(): void });
  ws.on("message", (d) => void peer.receive(d.toString()));
  ws.on("error", () => {});
  await new Promise<void>((r) => ws.once("open", () => r()));
  await peer.request(Methods.initialize, { protocolVersion: PROTOCOL_VERSION, kind: "agent", token: "t0k" });
  const rec = await peer.request<{ agentId: string }>(Methods.agentRegister, identity(name));
  // From here on the "process" is frozen: it answers nothing (an Order is never acked either).
  ws.removeAllListeners("message");
  cleanup.push(() => ws.terminate());
  return { agentId: rec.agentId, ws };
}

describe("agent liveness (#276)", () => {
  it("takes a frozen Agent offline within a few ping intervals", async () => {
    const d = await startDaemon("live276", { mode: "root", timing: { ...FAST, agentPingMs: 100, agentProbeMs: 60_000 } });
    cleanup.push(d.stop);
    const frozen = await frozenAgent(d.addr, "frozen");
    expect(d.daemon.registry.get(frozen.agentId)?.status).toBe("idle");
    // misses (3) × interval, plus the first tick; the old behavior was "never". The no-ack probe is
    // 60 s away and no Order was sent, so only the ping can take it offline (#265: by cause).
    await waitFor(() => !d.daemon.registry.get(frozen.agentId) || d.daemon.registry.get(frozen.agentId)!.status === "offline", 3000);
  });

  it("an Order that fails `no ack` probes the target at once and takes it offline", async () => {
    // A long ping interval: only the no-ack probe can explain the quick offline. The ack lease is
    // what fails the Order here, so it is the short one.
    const d = await startDaemon("probe276", { mode: "root", timing: { ...FAST, ackTimeoutMs: SHORT.ackTimeoutMs, agentPingMs: 60_000, agentProbeMs: 200 } });
    cleanup.push(d.stop);
    const frozen = await frozenAgent(d.addr, "frozen");
    const c = await customer(d.addr);
    cleanup.push(() => c.close());
    const order = await c.ask({ body: "are you there?", to: "frozen" });
    await waitFor(() => d.daemon.thread(order.threadId)?.events.some((e) => e.event.type === "order.failed") ?? false, 5000);
    // The ping is 60 s away, so going offline inside this wait can only be the probe (#265: by cause).
    await waitFor(() => !d.daemon.registry.get(frozen.agentId) || d.daemon.registry.get(frozen.agentId)!.status === "offline", 3000);
  });

  it("never drops a healthy idle Agent", async () => {
    const d = await startDaemon("idle276", { mode: "root", timing: { ...FAST, agentPingMs: 50 } });
    cleanup.push(d.stop);
    const healthy = await barista(d.addr, identity("healthy"));
    cleanup.push(() => healthy.client.close());
    const events = async () => ((await (await fetch(`http://${d.addr}/api/health`)).json()) as { metrics: { eventsSinceStart: number } }).metrics.eventsSinceStart;
    const before = await events();
    await new Promise((r) => setTimeout(r, 800)); // ~16 ping intervals
    expect(d.daemon.registry.get(healthy.rec.agentId)?.status).toBe("idle");
    // Pings are transport frames: they create no Thread events.
    expect(await events()).toBe(before);
  });

  it("a client reconnects when the Daemon stops answering (its own side half-open)", async () => {
    // A Daemon stand-in that answers the handshake, then goes silent on the first connection.
    let connections = 0;
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((r) => wss.once("listening", () => r()));
    cleanup.push(() => new Promise<void>((r) => { for (const c of wss.clients) c.terminate(); wss.close(() => r()); }));
    wss.on("connection", (ws) => {
      const n = ++connections;
      const peer = new Peer(ws);
      ws.on("error", () => {});
      peer.on(Methods.initialize, () => ({ protocolVersion: PROTOCOL_VERSION, cafeVersion: "test", host: "stub", features: [] }));
      ws.on("message", (data) => {
        const text = data.toString();
        // Connection 1 goes silent after the handshake: it never answers anything again.
        if (n === 1 && !text.includes(Methods.initialize)) return;
        void peer.receive(text);
      });
    });
    const prev = process.env.CAFE_CLIENT_KEEPALIVE_MS;
    process.env.CAFE_CLIENT_KEEPALIVE_MS = "300";
    cleanup.push(() => { if (prev === undefined) delete process.env.CAFE_CLIENT_KEEPALIVE_MS; else process.env.CAFE_CLIENT_KEEPALIVE_MS = prev; });
    const logs: string[] = [];
    const client = new CafeClient({ daemon: `127.0.0.1:${(wss.address() as { port: number }).port}`, reconnect: true, reconnectMaxMs: 200, log: (m) => logs.push(m) });
    cleanup.push(() => client.close());
    await client.connect();
    await waitFor(() => connections >= 2, 5000);
    expect(logs.join("\n")).toMatch(/stopped answering; reconnecting/);
  });
});
