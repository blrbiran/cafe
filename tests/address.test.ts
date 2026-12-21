import { describe, expect, it } from "vitest";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stringify } from "yaml";
import { runDaemon, advertisedAddress } from "@cafe/daemon";
import { FAST, startDaemon, useCleanup, tempDir } from "./helpers.ts";

// #76: `advertise: 127.0.0.1:4801` used to become `ws://127.0.0.1:4801:4801`, which was then persisted
// as a child's `root:` and killed that daemon on every start with an uncaught Invalid URL.
const cleanup = useCleanup();

describe("daemon addresses (#76)", () => {
  it("does not append the port twice when advertise already carries one", async () => {
    const d = await startDaemon("pc1", { mode: "root", config: { advertise: "127.0.0.1:4801" } });
    cleanup.push(d.stop);
    expect(d.daemon.url()).toBe("ws://127.0.0.1:4801");
    const daemons = await fetch(`http://${d.addr}/api/daemons`).then((r) => r.json());
    expect(daemons.find((x: { host: string }) => x.host === "pc1").url).toBe("ws://127.0.0.1:4801");
  });

  it("keeps a bare host working", async () => {
    const d = await startDaemon("pc1", { mode: "root", config: { advertise: "10.0.0.5" } });
    cleanup.push(d.stop);
    expect(d.daemon.url()).toMatch(/^ws:\/\/10\.0\.0\.5:\d+$/);
  });

  // mDNS had its own `${advertise}:${port}` formatter, so it still advertised `host:port:port` after
  // the URL fix (#76) even though every other address went through hostWithPort.
  it("formats the mDNS address with the same port rule as the URL", () => {
    expect(advertisedAddress({ advertise: "127.0.0.1:4801", port: 4801 })).toBe("127.0.0.1:4801");
    expect(advertisedAddress({ advertise: "10.0.0.5", port: 4801 })).toBe("10.0.0.5:4801");
    expect(advertisedAddress({ port: 4777 })).toMatch(/:\d+$/);
    expect(advertisedAddress({ port: 4777 })).not.toMatch(/:\d+:\d+$/);
  });

  it("refuses a malformed Root address instead of persisting it", async () => {
    const d = await startDaemon("pc1", { config: { root: "127.0.0.1:4799" } });
    cleanup.push(d.stop);
    const bad = await fetch(`http://${d.addr}/api/root`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ root: "1.2.3.4:4777:4777" }) });
    expect(bad.status).toBe(400);
    expect(d.daemon.config.root).toBe("127.0.0.1:4799");
  });

  it("starts with an unusable persisted root instead of dying", async () => {
    const home = tempDir(cleanup, "cafe-badroot-");
    writeFileSync(join(home, "config.yml"), stringify({ host: "pc1", token: "t0k", port: 0, root: "1.2.3.4:4777:4777", security: { mode: "plaintext" } }));
    // An invalid URL used to throw out of a timer callback and exit the process.
    const r = await runDaemon({ home, timing: FAST, log: () => {}, noSupervisor: true, webDist: join(home, "no-web") });
    cleanup.push(r.stop);
    expect(r.daemon.config.root).toBe("1.2.3.4:4777:4777");
    const base = `http://127.0.0.1:${r.server.port}`;
    expect(await (await fetch(`${base}/api/health`)).json()).toMatchObject({ ok: true, rootExpected: true, rootOnline: false, rootConfigError: expect.stringContaining("host:port") });
    expect(r.daemon.rootCandidates()).toEqual([]);
    const doctor = await (await fetch(`${base}/api/doctor`)).json();
    expect(doctor.checks).toEqual(expect.arrayContaining([expect.objectContaining({ name: "root", next: "cafe root set <host:port>" })]));
    const configBefore = readFileSync(join(home, "config.yml"));
    const apply = await fetch(`${base}/api/reload`, { method: "POST", body: JSON.stringify({ key: "root" }) });
    expect(await apply.json()).toMatchObject({ error: "bad_request" });
    expect(readFileSync(join(home, "config.yml"))).toEqual(configBefore);
    const repaired = await fetch(`${base}/api/root/settings`, { method: "POST", body: JSON.stringify({ root: "127.0.0.1:1" }) });
    expect(await repaired.json()).toMatchObject({ root: "127.0.0.1:1", applied: true });
    const health = await (await fetch(`${base}/api/health`)).json();
    expect(health).toMatchObject({ root: "127.0.0.1:1", rootExpected: true });
    expect(health).not.toHaveProperty("rootConfigError");
  });
});