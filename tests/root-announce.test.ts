import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { startDaemon, useCleanup } from "./helpers.ts";

// Walkthrough P3-11 (Round 173): a Root restart at the same address announced it to every known
// Daemon, and each child rewrote the `root` its `cafe connect` wrote (the TLS address) to the Root's
// plain-port spelling. The Root announces only a move now.
const cleanup = useCleanup();

describe("Root address announcement", () => {
  it("announces only when the Root's address changed since the last announcement", async () => {
    const posts: string[] = [];
    const peer = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => { if (req.url === "/api/root") posts.push(JSON.parse(body).root); res.end("{}"); });
    });
    await new Promise<void>((r) => peer.listen(0, "127.0.0.1", r));
    cleanup.push(() => new Promise<void>((r) => peer.close(() => r())));
    const known = `127.0.0.1:${(peer.address() as AddressInfo).port}`;
    const root = await startDaemon("root", { mode: "root", config: { knownDaemons: { pc1: known } } });
    cleanup.push(root.stop);
    // The first start records its address; a restart at the same address says nothing.
    await root.daemon.announceRoot();
    await root.daemon.announceRoot();
    expect(posts).toEqual([]);
    // The Root moved: every known Daemon hears the new address, once.
    root.daemon.config.advertise = "127.0.0.2";
    await root.daemon.announceRoot();
    await root.daemon.announceRoot();
    expect(posts).toEqual([root.daemon.mainAddress()]);
  });
});
