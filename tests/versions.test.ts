import { afterEach, describe, expect, it } from "vitest";
import { Methods, onlineVersions, PROTOCOL_VERSION } from "@cafe/protocol";
import { SCHEMA_VERSION } from "@cafe/daemon";
import { startDaemon, waitFor } from "./helpers.ts";

type D = Awaited<ReturnType<typeof startDaemon>>;
const running: D[] = [];
afterEach(async () => {
  while (running.length) await running.pop()!.stop();
});

/** Send one raw `initialize` frame and return the response frame. */
function rawInitialize(addr: string, params: Record<string, unknown>): Promise<any> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://${addr}/ws`);
    ws.addEventListener("open", () => ws.send(JSON.stringify({ id: 1, method: "initialize", params })));
    ws.addEventListener("message", (e) => {
      resolve(JSON.parse(String(e.data)));
      ws.close();
    });
    ws.addEventListener("error", () => reject(new Error("socket error")));
  });
}

it("keeps the wire names for exact Order and Host readiness RPCs", () => {
  expect(Methods).toMatchObject({
    orderReport: "order/report",
    orderResult: "order/result",
    orderResumeResults: "order/resume-results",
    orderCancelExact: "order/cancel-exact",
    registrySync: "registry/sync",
    hostReady: "host/ready",
    hostBindings: "host/bindings",
  });
});

describe("cafe versions across Daemons", () => {
  it("each side learns the other's cafe version", async () => {
    const root = await startDaemon("vr", { config: { mode: "root" }, version: "0.2.0" });
    running.push(root);
    const child = await startDaemon("vc", { config: { root: root.addr }, version: "0.1.0" });
    running.push(child);
    await waitFor(() => root.daemon.daemons().some((d) => d.host === "vc" && d.online));
    const seenByRoot = Object.fromEntries(root.daemon.daemons().map((d) => [d.host, d.version]));
    expect(seenByRoot).toEqual({ vr: "0.2.0", vc: "0.1.0" });
    expect(onlineVersions(root.daemon.daemons())).toEqual(["0.1.0", "0.2.0"]);
    await waitFor(() => child.daemon.daemons().some((d) => d.isRoot && d.online));
    expect(child.daemon.daemons().find((d) => d.isRoot)?.version).toBe("0.2.0");
  });

  it("refuses another protocol version and says how to fix it", async () => {
    const root = await startDaemon("vp", { config: { mode: "root" }, version: "0.3.0" });
    running.push(root);
    const res = await rawInitialize(root.addr, { protocolVersion: PROTOCOL_VERSION + 1, kind: "daemon", token: "t0k", host: "old", url: "ws://x", cafeVersion: "9.0.0" });
    expect(res.error.code).toBe("protocol_mismatch");
    expect(res.error.message).toContain("old (cafe 9.0.0)");
    expect(res.error.message).toContain("vp (cafe 0.3.0)");
    // Round 171: no npm version is named (it may not be published); the child's own next step decides.
    expect(res.error.message).toContain("every machine of a network runs the same release");
    expect(res.error.message).not.toContain("npm i");
  });

  // Round 171 (cross-version contract): the protocol is read before the hello's schema, so a release
  // whose InitializeParams changed shape is still told `protocol_mismatch`, not a validation error.
  it("refuses another protocol before validating the hello's shape", async () => {
    const root = await startDaemon("vs", { config: { mode: "root" }, version: "0.3.0" });
    running.push(root);
    const res = await rawInitialize(root.addr, { protocolVersion: PROTOCOL_VERSION + 1, kind: "a-kind-from-the-future", token: "t0k", host: 42, extra: { nested: true } });
    expect(res.error.code).toBe("protocol_mismatch");
  });

  // Round 187 (cross-version contract, item 9): a session on this machine learns that newer code is here.
  it("names its protocol to a refused local agent, and counts only one that a person must restart", async () => {
    const root = await startDaemon("vl", { config: { mode: "root" }, version: "0.9.0" });
    running.push(root);
    const hello = { protocolVersion: PROTOCOL_VERSION - 1, kind: "agent", token: "t0k", cafeVersion: "0.8.0" };
    const stale = async () => ((await (await fetch(`http://${root.addr}/api/health`)).json()) as any).update?.staleSession;
    const self = await rawInitialize(root.addr, { ...hello, replacesItself: true });
    expect(self.error).toMatchObject({ code: "protocol_mismatch", issues: { protocolVersion: PROTOCOL_VERSION } });
    expect(self.error.message).toContain("by itself");
    expect(await stale()).toBeUndefined();
    const newer = await rawInitialize(root.addr, { ...hello, protocolVersion: PROTOCOL_VERSION + 1 });
    expect(newer.error.message).toContain("cafe daemon restart");
    expect(await stale()).toBeUndefined();
    const old = await rawInitialize(root.addr, hello);
    expect(old.error.message).toContain("restart this session");
    expect(await stale()).toMatchObject({ version: "0.8.0" });
  });

  // #319 v10 B1 / Round 97: each protocol is a flag day; an older Host is refused, not served.
  it("refuses protocol-1 and previous-protocol peers", async () => {
    const root = await startDaemon("v1r", { config: { mode: "root" }, version: "0.3.0" });
    running.push(root);
    for (const protocolVersion of [1, 15]) {
      const res = await rawInitialize(root.addr, { protocolVersion, kind: "daemon", token: "t0k", host: "oldhost", url: "ws://x", cafeVersion: "0.2.0" });
      expect(res.error.code).toBe("protocol_mismatch");
      expect(res.error.message).toContain(`speaks protocol ${protocolVersion}`);
    }
  });

  it("reports its protocol version in /api/health for the CLI's one check", async () => {
    const root = await startDaemon("vh", { config: { mode: "root" } });
    running.push(root);
    const health = await (await fetch(`http://${root.addr}/api/health`)).json() as { protocolVersion?: number; schema?: { version: number; target: number } };
    expect(health.protocolVersion).toBe(PROTOCOL_VERSION);
    // #319 v17 §3.E: a person (and `cafe update rollback`) can read the schema the home is on.
    expect(health.schema).toEqual({ version: SCHEMA_VERSION, target: SCHEMA_VERSION, from: expect.any(Number), migrated: expect.any(Boolean) });
  });
});
