import { describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { WebSocketServer } from "ws";
import { TeamSpec } from "@cafe/protocol";
import { CafeClient, defaultReconnectMaxMs } from "@cafe/protocol/client";
import { managedAgentResumeStore } from "@cafe/protocol/cafe-file";
import { identity, startDaemon, tempDir, useCleanup, waitFor } from "./helpers.ts";
import { restartableRoot } from "./harness/pair.ts";

const cleanup = useCleanup();

it("keeps the managed Agent ID when the same worker state is reopened through the real Home path", async () => {
  const d = await startDaemon("rc-home-alias", { mode: "root" });
  cleanup.push(d.stop);
  const alias = join(tempDir(cleanup), "aliased-home");
  symlinkSync(d.home, alias, "dir");
  const through = (home: string) => new CafeClient({ daemon: d.addr, resumeStore: managedAgentResumeStore(join(home, "agent-identities", "worker.json")) });
  const old = through(alias);
  const next = through(d.home);
  cleanup.push(() => { old.close(); next.close(); });
  const agent = identity("keeper");
  const first = await old.connect(agent);
  old.close();
  expect(await next.connect(agent)).toMatchObject({ agentId: first!.agentId });
});

describe("client reconnect", () => {
  it("keeps retrying while the daemon stays down, then re-registers", async () => {
    // The daemon restarts on its own home (the real restart), so the client resumes its Agent ID.
    const root = await restartableRoot({ host: "rc" });
    const c = new CafeClient({ daemon: root.addr, token: "t0k", reconnect: true });
    let connects = 0;
    c.onConnect(() => void connects++);
    const rec = await c.connect(identity("echo"));
    await root.stop();
    // Long enough for several failed attempts: Node's WebSocket reports a refused
    // connection with `error` only, which used to end the retry chain.
    await new Promise((r) => setTimeout(r, 1800));
    await root.restart();
    try {
      await waitFor(() => connects >= 2, 8000);
      expect(c.record?.agentId).toBe(rec!.agentId);
    } finally {
      c.close();
      await root.close();
    }
  }, 15000);

  it("never opens a scheduled reconnect after the client is closed (#341)", async () => {
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    const sockets: Array<import("ws").WebSocket> = [];
    server.on("connection", (socket) => {
      sockets.push(socket);
      socket.on("message", (data) => {
        const { id } = JSON.parse(data.toString());
        socket.send(JSON.stringify({ id, result: {} }));
      });
    });
    await once(server, "listening");
    const { port } = server.address() as { port: number };
    const client = new CafeClient({ daemon: `127.0.0.1:${port}`, reconnect: true, reconnectMaxMs: 100 });
    try {
      await client.connect();
      sockets[0]!.close();
      await waitFor(() => !client.connected);
      client.close();
      await new Promise((resolve) => setTimeout(resolve, 250));
      expect(sockets).toHaveLength(1);
    } finally {
      client.close();
      for (const socket of sockets) socket.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("does not let an older connect retry replace an explicitly reopened client", async () => {
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    let sockets = 0;
    let closed!: () => void;
    const firstClosing = new Promise<void>((resolve) => { closed = resolve; });
    server.on("connection", (socket) => {
      const attempt = ++sockets;
      if (attempt === 1) socket.once("close", closed);
      socket.on("message", (data) => {
        const { id } = JSON.parse(data.toString());
        const response = attempt === 1 ? { error: { code: "team_handover", message: "wait for the member" } } : { result: {} };
        socket.send(JSON.stringify({ id, ...response }));
      });
    });
    await once(server, "listening");
    const { port } = server.address() as { port: number };
    const client = new CafeClient({ daemon: `127.0.0.1:${port}`, reconnect: true });
    try {
      const old = client.connect().then(() => "connected", () => "closed");
      await firstClosing;
      client.close();
      await client.connect();
      expect(await old).toBe("closed");
      expect(sockets).toBe(2);
      expect(client.connected).toBe(true);
    } finally {
      client.close();
      for (const socket of server.clients) socket.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("waits at most 5 s between attempts for a local daemon, 30 s for a remote one", () => {
    expect(defaultReconnectMaxMs("127.0.0.1:4777")).toBe(5000);
    expect(defaultReconnectMaxMs("localhost:4777")).toBe(5000);
    expect(defaultReconnectMaxMs("[::1]:4777")).toBe(5000);
    expect(defaultReconnectMaxMs("192.168.3.129:4777")).toBe(30000);
  });

  // A refused registration reset the backoff at `initialize`, so it retried every 500 ms forever.
  it("backs off while a member's previous connection is still registered, then joins", async () => {
    const d = await startDaemon("rc-dup", { mode: "root" });
    mkdirSync(join(d.home, "worktrees/dev"), { recursive: true });
    d.daemon.publishRoster(d.home, TeamSpec.parse({
      name: "lab", channel: "lab",
      members: [{ name: "orch", duty: "orchestrator", dir: ".", mode: "headless" }, { name: "dev", duty: "developer", dir: "worktrees/dev", mode: "headless" }],
    }));
    const dev = identity("dev", { team: "lab", teamChannel: "lab", member: "dev", duty: "developer", channels: ["lab"] });
    const old = new CafeClient({ daemon: d.addr });
    await old.connect(dev);
    const refusals: number[] = [];
    const next = new CafeClient({ daemon: d.addr, reconnect: true, log: (m) => { if (/previous connection/.test(m)) refusals.push(Date.now()); } });
    try {
      await expect(next.connect(dev)).rejects.toMatchObject({ code: "member_already_online" });
      await new Promise((r) => setTimeout(r, 2600));
      // 0 s, +0.5 s, +1 s, +2 s … — at 500 ms flat this would be 6.
      expect(refusals.length).toBeLessThanOrEqual(4);
      expect(refusals.length).toBeGreaterThanOrEqual(2);
      old.close();
      await waitFor(() => next.record?.member === "dev", 8000);
    } finally {
      next.close();
      old.close();
      await d.stop();
    }
  }, 15000);

  // A resume the daemon refuses (another proof owns the ID) can never succeed; it looped forever.
  it("registers as a new Agent once when its saved Agent ID is refused", async () => {
    const d = await startDaemon("rc-proof", { mode: "root" });
    const dir = mkdtempSync(join(tmpdir(), "cafe-rc-proof-"));
    const storeFile = join(dir, "agent.json");
    const first = new CafeClient({ daemon: d.addr, resumeStore: managedAgentResumeStore(storeFile) });
    const rec = await first.connect(identity("keeper"));
    first.close();
    // Same Agent ID, a proof that is not the owner's.
    const saved = JSON.parse(readFileSync(storeFile, "utf8"));
    writeFileSync(storeFile, JSON.stringify({ ...saved, proof: "f".repeat(64) }));
    const logs: string[] = [];
    const again = new CafeClient({ daemon: d.addr, reconnect: true, resumeStore: managedAgentResumeStore(storeFile), log: (m) => logs.push(m) });
    try {
      await expect(again.connect(identity("keeper"))).rejects.toMatchObject({ code: "bad_identity" });
      await waitFor(() => again.record !== undefined, 8000);
      expect(again.record!.agentId).not.toBe(rec!.agentId);
      expect(logs.some((m) => /registering as a new Agent/.test(m))).toBe(true);
      expect(JSON.parse(readFileSync(storeFile, "utf8")).agentId).toBe(again.record!.agentId);
    } finally {
      again.close();
      await d.stop();
    }
  }, 15000);

  // Review of round 46: a reconnect that races its own previous socket must not cost the Agent its
  // identity (in-flight Orders, results and queued rows are bound to it).
  it("takes over its previous connection instead of taking a new Agent ID", async () => {
    const d = await startDaemon("rc-held", { mode: "root" });
    const dir = mkdtempSync(join(tmpdir(), "cafe-rc-held-"));
    const storeFile = join(dir, "agent.json");
    const first = new CafeClient({ daemon: d.addr, resumeStore: managedAgentResumeStore(storeFile) });
    const rec = await first.connect(identity("keeper"));
    const again = new CafeClient({ daemon: d.addr, reconnect: true, resumeStore: managedAgentResumeStore(storeFile) });
    try {
      const rec2 = await again.connect(identity("keeper"));
      expect(rec2!.agentId).toBe(rec!.agentId);
      expect(rec2!.address).toBe(rec!.address);
      // The stale connection's close must not unregister the Agent that took over.
      await new Promise((r) => setTimeout(r, 300));
      expect(d.daemon.registry.get(rec!.agentId)?.status).not.toBe("offline");
    } finally {
      again.close();
      first.close();
      await d.stop();
    }
  }, 15000);
});
