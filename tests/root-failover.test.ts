import { createServer } from "node:net";
import { WebSocket } from "ws";
import { describe, expect, it } from "vitest";
import { Peer } from "../packages/protocol/src/peer.ts";
import { Methods, PROTOCOL_VERSION } from "../packages/protocol/src/index.ts";
import { FAST, startDaemon, waitFor, useCleanup } from "./helpers.ts";

/**
 * #104: `config.root` was the only address a child ever redialled, discovery ran only when it was
 * empty, and `root/moved` existed in the protocol without an implementation. A Root whose DHCP/VPN
 * address changed therefore needed a person on every child.
 *
 * v4-10: the Root hands out its address set (`root/moved`), children keep it as reconnect candidates
 * and rotate them; the address that finally works becomes the new `config.root`.
 */

const cleanup = useCleanup();

async function closedPort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const port = (s.address() as { port: number }).port;
  await new Promise((r) => s.close(r));
  return port;
}

describe("Root address failover (#104)", () => {
  it("reconnects through a learned address and persists it as the new root", async () => {
    const root = await startDaemon("root", { mode: "root" });
    cleanup.push(root.stop);
    const dead = `127.0.0.1:${await closedPort()}`;
    const child = await startDaemon("pc1", { config: { root: dead }, timing: FAST });
    cleanup.push(child.stop);
    expect(child.daemon.rootOnline).toBe(false);

    child.daemon.rootAddresses.remember([root.addr]);
    await waitFor(() => child.daemon.rootOnline, 8000);
    // No person ran `cafe root set`. The working address is remembered as a candidate (`lastRoot`),
    // while the person's configured `root:` is left alone.
    expect(child.daemon.config.root).toBe(dead);
    expect(child.daemon.store.getKv("lastRoot")).toBe(root.addr);
    const health = (await (await fetch(`http://${child.addr}/api/health`)).json()) as { rootConnected?: string };
    expect(health.rootConnected).toBe(root.addr);
  });

  // A rotated candidate may answer from a different Root (same token, sibling network). Only an
  // address the person set may change which Root this Host belongs to.
  it("refuses a learned address that answers as a different Root", async () => {
    const root1 = await startDaemon("root1", { mode: "root" });
    cleanup.push(root1.stop);
    const root2 = await startDaemon("root2", { mode: "root" });
    cleanup.push(root2.stop);
    const logs: string[] = [];
    const child = await startDaemon("pc1", { config: { root: root1.addr }, timing: FAST, log: (m) => logs.push(m) });
    cleanup.push(child.stop);
    await waitFor(() => child.daemon.rootOnline, 8000);

    child.daemon.rootAddresses.remember([root2.addr]);
    await root1.stop();
    await waitFor(() => logs.some((l) => l.includes("answers as root 'root2'")), 8000);
    expect(child.daemon.rootOnline).toBe(false);

    // An explicit choice is honoured: the person may really be moving this Host.
    child.daemon.setRoot(root2.addr);
    await waitFor(() => child.daemon.rootOnline, 8000);
    expect(child.daemon.rootConnected).toBe(root2.addr);
  }, 20_000);

  it("keeps a valid fallback without dialing a malformed previously saved candidate", async () => {
    const root = await startDaemon("known-root", { mode: "root" });
    cleanup.push(root.stop);
    const child = await startDaemon("stored-root-hints", { config: { root: "a bad address", discovery: false } });
    cleanup.push(child.stop);
    child.daemon.store.setKv("lastRoot", "old.test:1234/path");
    child.daemon.store.setKv("rootAddresses", ["another.test:1234/path", root.addr]);
    child.daemon.rootAddresses.load();
    expect(child.daemon.rootCandidates()).toEqual([root.addr]);
    child.daemon.connectRoot();
    await waitFor(() => child.daemon.rootOnline);
    expect(child.daemon.rootConnected).toBe(root.addr);
    expect(child.daemon.rootConfigError).toContain("host:port");
  });

  it("merges, dedupes and bounds the candidate list", async () => {
    const child = await startDaemon("pc1", { config: { root: "127.0.0.1:1" }, timing: FAST });
    cleanup.push(child.stop);
    child.daemon.rootAddresses.remember(["10.0.0.1:4777", "10.0.0.1:4777", "10.0.0.2:4777"]);
    expect(child.daemon.rootCandidates().filter((c) => c === "10.0.0.1:4777")).toHaveLength(1);
    child.daemon.rootAddresses.remember(Array.from({ length: 12 }, (_, i) => `10.1.0.${i}:4777`));
    const candidates = child.daemon.rootCandidates();
    expect(new Set(candidates).size).toBe(candidates.length);
    expect(candidates.length).toBeLessThanOrEqual(10);
    expect(candidates[0]).toBe("127.0.0.1:1"); // the configured address stays first
  });

  it("learns addresses only from the current uplink's daemon snapshot", async () => {
    const child = await startDaemon("child", { config: { discovery: false }, bind: "127.0.0.1" });
    cleanup.push(child.stop);
    const daemon = child.daemon;
    // This handler compares socket identity. Use live Peer instances without opening sockets.
    const socket = () => ({ send() {}, close() {} }) as unknown as WebSocket;
    const previous = socket();
    const current = socket();
    const previousPeer = new Peer(previous);
    const currentPeer = new Peer(current);
    daemon["bindUplinkHandlers"](previousPeer, previous);
    daemon["bindUplinkHandlers"](currentPeer, current);
    daemon["uplinkSocket"] = current;
    const host = "other-child";
    const liveUrl = "ws://127.0.0.1:9001";
    const snapshot = (url: string) => JSON.stringify({ method: Methods.daemonsChanged, params: [{ host, url, online: true }] });
    await currentPeer.receive(snapshot(liveUrl));
    expect(daemon.peerUrlFor(host)).toBe(liveUrl);
    await previousPeer.receive(snapshot("ws://127.0.0.1:9002"));
    expect(daemon.peerUrlFor(host)).toBe(liveUrl);
    expect(daemon.store.getKv("peerUrls")).toMatchObject({ [host]: liveUrl });
  });

  it("the Root tells a newly connected child where it can be reached", async () => {
    const root = await startDaemon("root", { mode: "root" });
    cleanup.push(root.stop);
    const ws = new WebSocket(`ws://${root.addr}/ws`);
    cleanup.push(() => ws.close());
    const peer = new Peer(ws);
    ws.on("message", (d) => void peer.receive(d.toString()));
    ws.on("error", () => {});
    let moved: string[] | undefined;
    peer.on(Methods.rootMoved, (x: { addresses: string[] }) => {
      moved = x.addresses;
    });
    await new Promise<void>((r) => ws.once("open", () => r()));
    void peer.request(Methods.initialize, {
      protocolVersion: PROTOCOL_VERSION,
      cafeVersion: "test",
      kind: "daemon",
      token: "t0k",
      host: "watcher",
      displayName: "watcher",
      aliases: [],
      url: "ws://127.0.0.1:1",
      registryVersion: 0,
    });
    await waitFor(() => (moved?.length ?? 0) > 0, 5000);
    expect(moved).toContain(root.addr);
  });
});
