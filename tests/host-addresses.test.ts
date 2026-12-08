import { describe, expect, it } from "vitest";
import { endpointKeys, pinnedDialAddress, releasablePins, verifiedDialAddress } from "../packages/daemon/src/net/addresses.ts";

/** Round 92 (#319 v9): the Host address rules are pure (#75, #92, v4-8). */
describe("Host dial addresses (#319 v9)", () => {
  const tls = new Map([["10.0.0.2:4800", "wss://10.0.0.2:4843"]]);

  it("turns a pin into a dial address: ws:// in plaintext, the learned wss:// on TLS, never ws:// on TLS (#92)", () => {
    expect(pinnedDialAddress(undefined, false, tls)).toBeUndefined();
    expect(pinnedDialAddress("wss://x:1", true, tls)).toBe("wss://x:1");
    expect(pinnedDialAddress("10.0.0.2:4800", false, tls)).toBe("ws://10.0.0.2:4800");
    expect(pinnedDialAddress("10.0.0.2:4800", true, tls)).toBe("wss://10.0.0.2:4843");
    expect(pinnedDialAddress("10.0.0.3:4800", true, tls)).toBe("10.0.0.3:4800");
  });

  it("shares a pin only once it was proven, and drops a pre-TLS plaintext address (#75, #92)", () => {
    expect(verifiedDialAddress("ws://a:1", "ws://a:1", false)).toBe("ws://a:1");
    expect(verifiedDialAddress("ws://a:1", "ws://b:1", false)).toBe("ws://b:1");
    expect(verifiedDialAddress("wss://a:1", "ws://b:1", true)).toBeUndefined();
    expect(verifiedDialAddress(undefined, undefined, false)).toBeUndefined();
    expect(verifiedDialAddress(undefined, "", false)).toBeUndefined();
  });

  it("keeps a TLS pin another peer or the Root still uses (v4-8)", () => {
    expect(endpointKeys("ws://10.0.0.2:4800/ws", tls)).toEqual(["10.0.0.2:4800", "10.0.0.2:4843"]);
    const pins = { "10.0.0.2:4800": "a", "10.0.0.2:4843": "b", "10.0.0.9:1": "c" };
    expect(releasablePins("ws://10.0.0.2:4800", [], tls, pins)).toEqual(["10.0.0.2:4800", "10.0.0.2:4843"]);
    expect(releasablePins("ws://10.0.0.2:4800", ["wss://10.0.0.2:4843"], tls, pins)).toEqual(["10.0.0.2:4800"]);
    expect(releasablePins("ws://10.0.0.2:4800", ["10.0.0.2:4800"], tls, pins)).toEqual([]);
  });
});
