import { describe, expect, it } from "vitest";
import { startDaemon, useCleanup } from "./helpers.ts";

// #18 (narrowed): the Web does not edit the token (rotating it drops every child at once). Instead the
// Root's Settings shows how to add another machine: its address and CA fingerprint.
// #249: the same-machine Web may also read the token, because that person can already run
// `cafe config get token` (their proof is being at the keyboard). A request from another machine —
// or a rebound page, which fails the Host check first — still gets only the mask.
//
// Own file: a TLS Daemon adds its CA to the process-wide trust store.
const cleanup = useCleanup();

const settings = async (addr: string) => {
  const res = await fetch(`http://${addr}/api/settings`);
  return { text: await res.clone().text(), body: (await res.json()) as { join?: { address: string; caFingerprint?: string }; tokenHint?: string } };
};

describe("Settings shows how to join this Root", () => {
  it("gives the Root's main address and CA fingerprint, and the token only on this machine", async () => {
    const root = await startDaemon("jroot", { mode: "root", config: { security: { mode: "tls", tls: { port: 0 } } } });
    cleanup.push(root.stop);
    const { text, body } = await settings(root.addr);
    expect(body.join).toEqual({ address: `127.0.0.1:${root.server.tlsPort}`, addresses: [`127.0.0.1:${root.server.tlsPort}`], advertised: true, caFingerprint: `sha256:${root.daemon.tlsStatus().caFingerprint}`, rootHostId: root.daemon.hostId });
    // #249: this request is from the machine itself, so the token is offered for one-click copy...
    expect(text).toContain("t0k");
    // ...while the mask stays in the payload for any other device.
    expect(body.tokenHint).toContain("•");
  }, 30_000);

  it("explains the TLS requirement on a plaintext Root and gives no join hint on a child", async () => {
    const root = await startDaemon("proot", { mode: "root" });
    cleanup.push(root.stop);
    const plain = (await settings(root.addr)).body;
    expect(plain).toMatchObject({ joinUnavailable: "tls_required" });
    expect(plain.join).toBeUndefined();
    const child = await startDaemon("pchild", { config: { root: root.addr } });
    cleanup.push(child.stop);
    expect((await settings(child.addr)).body.join).toBeUndefined();
  }, 30_000);
});

// #95: a Root with several interfaces (LAN + VPN) is reached at a different address from each network.
// Offer every candidate unless the person set `advertise`, and the leaf must name all of them (#91).
import { joinAddresses } from "../packages/daemon/src/net/addresses.ts";
import { sanList } from "../packages/daemon/src/tls/certs.ts";

describe("join addresses on a multi-interface Root (#95)", () => {
  it("lists every local IPv4 address when advertise is not set, and the leaf names each", () => {
    const lan = ["192.168.3.132", "192.0.2.85"];
    expect(joinAddresses({ port: 4777, lan })).toEqual({ addresses: ["192.168.3.132:4777", "192.0.2.85:4777"], advertised: false });
    const sans = sanList({ host: "root", lan });
    for (const ip of lan) expect(sans).toContain(ip);
  });

  it("gives only the advertised address when advertise is set", () => {
    expect(joinAddresses({ port: 4777, lan: ["192.168.3.132", "192.0.2.85"], advertise: "cafe.lan" })).toEqual({ addresses: ["cafe.lan:4777"], advertised: true });
  });

  it("keeps the single-interface case unchanged", () => {
    expect(joinAddresses({ port: 4777, lan: ["192.168.3.132"] })).toEqual({ addresses: ["192.168.3.132:4777"], advertised: false });
    expect(joinAddresses({ port: 4777, lan: [] })).toEqual({ addresses: ["127.0.0.1:4777"], advertised: false });
  });
});

// Round 165 walkthrough: a proxy's TUN address (198.18.0.1) was offered as the way in.
it("join suggestions leave out addresses other machines cannot dial, unless nothing else exists", async () => {
  const { joinAddresses } = await import("../packages/daemon/src/net/addresses.ts");
  expect(joinAddresses({ port: 4777, tlsPort: 4778, lan: ["198.18.0.1", "192.168.3.9", "169.254.1.2"] }).addresses).toEqual(["192.168.3.9:4778"]);
  expect(joinAddresses({ port: 4777, tlsPort: 4778, lan: ["198.18.0.1"] }).addresses).toEqual(["198.18.0.1:4778"]);
});
