import { execFile } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { PROTOCOL_VERSION } from "@cafe/protocol/version";
import { loadConfig } from "../packages/daemon/src/config.ts";
import { acquireWriterLease } from "../packages/daemon/src/writer-lease.ts";
import { startDaemon, tempDir, useCleanup } from "./helpers.ts";

const cleanup = useCleanup();
const cli = fileURLToPath(new URL("../packages/cli/bin/cafe.js", import.meta.url));
const run = (home: string, target: string, ...args: string[]) => promisify(execFile)(process.execPath, [cli, ...args, "--json"], {
  env: { ...process.env, CAFE_HOME: home, CAFE_DAEMON: target, CAFE_TOKEN: "" }, timeout: 12_000,
}).then(({ stdout }) => ({ rc: 0, body: JSON.parse(stdout) }), (error) => ({ rc: error.code, body: JSON.parse(error.stdout) }));
const post = (addr: string, body: unknown) => fetch(`http://${addr}/api/root/settings`, {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
});
const config = (home: string) => join(home, "config.yml");
const offline = () => {
  const home = tempDir(cleanup, "cafe-root-settings-");
  writeFileSync(config(home), "host: offline\ntoken: fixture\nport: 0\nretention: {days: 37}\n");
  return home;
};

it("rejects malformed Root inputs before saving, online and offline, through either spelling", async () => {
  const d = await startDaemon("root-settings-child");
  cleanup.push(d.stop);
  const stopped = offline();
  for (const [home, target] of [[d.home, `http://${d.addr}`], [stopped, ""]]) {
    const before = readFileSync(config(home));
    for (const [args, value] of [[ ["config", "set", "root"], "not a url" ], [ ["root", "set"], "localhost:4777/docs" ], [ ["config", "set", "root"], "" ]] as const) {
      expect(await run(home, target, ...args, value)).toMatchObject({ rc: 1, body: { error: "bad_request" } });
      expect(readFileSync(config(home))).toEqual(before);
    }
  }
  expect(d.daemon.config.root).toBeUndefined();
});

it("sets an address with an explicit default port only on the selected Home", async () => {
  const a = await startDaemon("root-settings-a");
  cleanup.push(a.stop);
  const b = await startDaemon("root-settings-b", { config: { retention: { days: 37 } } });
  cleanup.push(b.stop);
  const before = readFileSync(config(a.home));
  expect(await run(a.home, `http://${b.addr}`, "config", "set", "root", "localhost:80")).toMatchObject({ rc: 0, body: { root: "localhost:80", applied: true } });
  expect(readFileSync(config(a.home))).toEqual(before);
  expect(loadConfig(b.home)).toMatchObject({ root: "localhost:80", retention: { days: 37 } });
  expect(b.daemon.config.root).toBe("localhost:80");
  expect(b.daemon.rootOnline).toBe(false);
});

it("adopts an address through the ready implicit Home and reports application", async () => {
  const d = await startDaemon("root-settings-implicit");
  cleanup.push(d.stop);
  expect(await run(d.home, "", "root", "set", "127.0.0.1:1")).toMatchObject({ rc: 0, body: { root: "127.0.0.1:1", applied: true } });
  expect(d.daemon.config.root).toBe("127.0.0.1:1");
});

it("initializes stable defaults when the first operation is an offline Root save", async () => {
  const home = tempDir(cleanup, "cafe-root-settings-new-");
  expect(await run(home, "", "root", "set", "[::1]:4777")).toMatchObject({ rc: 0, body: { root: "[::1]:4777", applied: false } });
  const token = loadConfig(home).token;
  expect(token).toMatch(/^[a-f0-9]{32}$/);
  expect(loadConfig(home)).toMatchObject({ token, root: "[::1]:4777" });
  expect(existsSync(join(home, "daemon.pid"))).toBe(false);
});

it("refuses offline saving if a writer can still start, and refuses setting an uplink on a Root", async () => {
  const home = offline();
  const before = readFileSync(config(home));
  const release = acquireWriterLease(home);
  expect(release).toBeTruthy();
  cleanup.push(release!);
  expect(await run(home, "", "root", "set", "127.0.0.1:1")).toMatchObject({ rc: 1, body: { error: "daemon_unconfirmed" } });
  expect(readFileSync(config(home))).toEqual(before);
  const root = await startDaemon("already-root", { mode: "root" });
  cleanup.push(root.stop);
  const rootBefore = readFileSync(config(root.home));
  expect(await run(root.home, `http://${root.addr}`, "config", "set", "root", "127.0.0.1:1")).toMatchObject({ rc: 1, body: { error: "is_root" } });
  expect(readFileSync(config(root.home))).toEqual(rootBefore);
});

it("rejects a different implicit daemon instance and refuses writes while draining", async () => {
  const d = await startDaemon("root-settings-guard");
  cleanup.push(d.stop);
  const before = readFileSync(config(d.home));
  const foreign = await post(d.addr, { root: "127.0.0.1:1", instance: { homeId: "different", pid: process.pid, startedAt: d.daemon.startedAt } });
  expect(foreign.status).toBe(409);
  await d.daemon.drain(2000);
  const draining = await post(d.addr, { root: "127.0.0.1:1" });
  expect(draining.ok).toBe(false);
  expect(await draining.json()).toMatchObject({ error: "daemon_draining" });
  expect(readFileSync(config(d.home))).toEqual(before);
});

async function fixture(handler: Parameters<typeof createServer>[1]) {
  const server = createServer({}, handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanup.push(() => { server.closeAllConnections(); return new Promise<void>((r) => { server.close(() => r()); }); });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no TCP address");
  return `http://127.0.0.1:${address.port}`;
}

it("never falls back to either the old Root route or a local save when the selected daemon lacks the guarded route", async () => {
  const home = offline();
  const before = readFileSync(config(home));
  const paths: string[] = [];
  const target = await fixture((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/api/health") return res.end(JSON.stringify({ host: "older", protocolVersion: PROTOCOL_VERSION }));
    paths.push(req.url!);
    res.statusCode = 404;
    res.end(JSON.stringify({ error: "not_found", message: `no such API route: ${req.method} ${req.url}` }));
  });
  expect(await run(home, target, "root", "set", "127.0.0.1:1")).toMatchObject({ rc: 1, body: { error: "root_update_required" } });
  expect(paths).toEqual(["/api/root/settings"]);
  expect(readFileSync(config(home))).toEqual(before);
});

it("does not save locally when an explicitly selected daemon is stopped", async () => {
  const home = offline();
  const before = readFileSync(config(home));
  const d = await startDaemon("root-settings-stopped");
  await d.stop();
  expect((await run(home, `http://${d.addr}`, "root", "set", "127.0.0.1:1")).rc).toBe(1);
  expect(readFileSync(config(home))).toEqual(before);
});

it("does not infer a missing route from a non-Cafe response", async () => {
  const home = offline();
  const before = readFileSync(config(home));
  const target = await fixture((req, res) => {
    if (req.url === "/api/health") return res.end(JSON.stringify({ host: "fixture", protocolVersion: PROTOCOL_VERSION }));
    res.statusCode = 404;
    res.end("not available");
  });
  expect(await run(home, target, "root", "set", "127.0.0.1:1")).toMatchObject({ rc: 1, body: { error: "root_outcome_unknown" } });
  expect(readFileSync(config(home))).toEqual(before);
});

it("reports the outcome unknown when a selected Home commits but its reply is lost", async () => {
  const a = offline();
  const before = readFileSync(config(a));
  const b = await startDaemon("root-settings-lost-ack");
  cleanup.push(b.stop);
  const paths: string[] = [];
  const target = await fixture(async (req, res) => {
    if (req.url === "/api/health") {
      res.setHeader("content-type", "application/json");
      res.end(await (await fetch(`http://${b.addr}/api/health`)).text());
      return;
    }
    paths.push(req.url!);
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const result = await post(b.addr, JSON.parse(Buffer.concat(chunks).toString()));
    await result.text();
    res.destroy();
  });
  expect(await run(a, target, "config", "set", "root", "127.0.0.1:1")).toMatchObject({ rc: 1, body: { error: "root_outcome_unknown", next: expect.stringContaining("cafe status --json") } });
  expect(paths).toEqual(["/api/root/settings"]);
  expect(loadConfig(b.home).root).toBe("127.0.0.1:1");
  expect(readFileSync(config(a))).toEqual(before);
});
