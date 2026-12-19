import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { discoverRoots } from "@cafe/daemon";
import { startDaemon, waitFor, useCleanup } from "./helpers.ts";

const cleanup = useCleanup();

// Opt back in to mDNS, on a service name no real Root uses.
const saved = { d: process.env.CAFE_DISCOVERY, s: process.env.CAFE_MDNS_SERVICE };
beforeAll(() => {
  process.env.CAFE_DISCOVERY = "1";
  process.env.CAFE_MDNS_SERVICE = `_cafe-test-${process.pid}._tcp.local`;
});
afterAll(() => {
  process.env.CAFE_DISCOVERY = saved.d;
  process.env.CAFE_MDNS_SERVICE = saved.s;
});

describe("mDNS discovery", () => {
  it("finds the Root and a Daemon without `root` joins it", async () => {
    const root = await startDaemon("hub", { config: { mode: "root" } });
    cleanup.push(root.stop);
    const found = await discoverRoots(1500);
    if (found.length === 0) {
      // Multicast is blocked in some sandboxes/CI; nothing else to check there.
      console.warn("mDNS multicast unavailable here; skipping");
      return;
    }
    expect(found).toEqual([{ host: "hub", addr: root.addr }]);

    const child = await startDaemon("pc9");
    cleanup.push(child.stop);
    await waitFor(() => child.daemon.rootOnline && child.daemon.config.root === root.addr, 8000);
  });

  // Round 165: an encrypted hub admits only enrolled machines; a TLS standalone that saw it is not a member.
  it("a TLS Daemon that finds a Root only says how to join; it does not point itself at it", async () => {
    const root = await startDaemon("hub2", { config: { mode: "root" } });
    cleanup.push(root.stop);
    if ((await discoverRoots(1500)).length === 0) return console.warn("mDNS multicast unavailable here; skipping");
    const logs: string[] = [];
    const child = await startDaemon("pc10", { config: { security: { mode: "tls", tls: { port: 0 } } }, log: (m: string) => logs.push(m) });
    cleanup.push(child.stop);
    await waitFor(() => logs.some((l) => l.includes("found the hub hub2")), 8000);
    expect(child.daemon.config.root).toBeUndefined();
    expect(child.daemon.expectsRoot()).toBe(false);
  });
});
