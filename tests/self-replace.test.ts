import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdirSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import { CafeClient } from "@cafe/protocol/client";
import { PROTOCOL_VERSION } from "@cafe/protocol";
import { RELOADS_ENV } from "@cafe/protocol/self-reload";
import { SelfReplacement, launcher } from "../packages/cli/src/self-replace.ts";
import { freePort } from "./harness/ports.ts";
import { customer, identity, replyOf, startDaemon, tempDir, untilClosed, useCleanup, waitFor } from "./helpers.ts";

const cleanup = useCleanup();
const cafeBin = resolve(import.meta.dirname, "../packages/cli/bin/cafe.js");
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); delete process.env[RELOADS_ENV]; });

/** A daemon of another protocol: it refuses every hello, after `accept` good ones. */
async function otherDaemon(port: number, issues?: object, accept = 0) {
  const hellos: any[] = [];
  const http = createServer((_req, res) => res.end(JSON.stringify({ ok: true, protocolVersion: PROTOCOL_VERSION })));
  const server = new WebSocketServer({ server: http });
  await new Promise<void>((r) => http.listen(port, "127.0.0.1", r));
  server.on("connection", (ws) => ws.on("message", (data) => {
    const frame = JSON.parse(String(data));
    if (frame.method === "initialize") hellos.push(frame.params);
    if (hellos.length > accept) ws.send(JSON.stringify({ id: frame.id, error: { code: "protocol_mismatch", message: "another cafe", ...(issues ? { issues } : {}) } }));
    else if (frame.id !== undefined) ws.send(JSON.stringify({ id: frame.id, result: frame.method === "initialize" ? { host: "x", protocolVersion: PROTOCOL_VERSION } : { agent: { agentId: "a", address: "a#1@x" } } }));
  }));
  const stop = () => new Promise<void>((r) => { for (const ws of server.clients) ws.terminate(); http.closeAllConnections(); http.close(() => r()); });
  cleanup.push(stop);
  return { addr: `127.0.0.1:${port}`, hellos, stop, drop: () => { for (const ws of server.clients) ws.terminate(); } };
}

describe("a client whose daemon moved to another protocol", () => {
  const watch = (addr: string, canReplace = true) => {
    const replace = vi.fn();
    const client = new CafeClient({ daemon: addr, token: "t0k", reconnect: true, outdated: { canReplace: () => canReplace, replace } });
    cleanup.push(() => client.close());
    return { client, replace };
  };

  it("is told once to load the new code, on the first connection, and does not redial", async () => {
    const d = await otherDaemon(await freePort(), { protocolVersion: PROTOCOL_VERSION + 1 });
    const { client, replace } = watch(d.addr);
    await expect(client.connect(identity("a"))).rejects.toMatchObject({ code: "protocol_mismatch" });
    await new Promise((r) => setTimeout(r, 1_500));
    expect(replace).toHaveBeenCalledTimes(1);
    expect(d.hellos).toHaveLength(1);
    expect(d.hellos[0]).toMatchObject({ replacesItself: true });
  });

  it("is told the same when a later connection is refused", async () => {
    const d = await otherDaemon(await freePort(), { protocolVersion: PROTOCOL_VERSION + 1 }, 1);
    const { client, replace } = watch(d.addr);
    await client.connect(identity("a"));
    d.drop();
    await waitFor(() => replace.mock.calls.length === 1);
    const seen = d.hellos.length;
    await new Promise((r) => setTimeout(r, 1_500));
    expect(d.hellos).toHaveLength(seen);
  });

  it.each([
    ["the daemon is older", { protocolVersion: PROTOCOL_VERSION - 1 }, true],
    ["the refusal has no number (a remote daemon)", undefined, true],
    ["it cannot replace itself", { protocolVersion: PROTOCOL_VERSION + 1 }, false],
  ] as const)("redials as before when %s", async (_title, issues, can) => {
    const d = await otherDaemon(await freePort(), issues, 1);
    const { client, replace } = watch(d.addr, can);
    await client.connect(identity("a"));
    d.drop();
    await waitFor(() => d.hellos.length >= 3, 10_000);
    expect(replace).not.toHaveBeenCalled();
    expect(!!d.hellos[0].replacesItself).toBe(can);
  });
});

describe("SelfReplacement", () => {
  const holder = () => ({ busy: false, stopped: 0, logs: [] as string[] });
  const make = (h = holder()) => {
    const exec = vi.fn();
    return { h, exec, r: new SelfReplacement({ idle: () => !h.busy, stop: () => { h.stopped++; }, log: (m) => h.logs.push(m) }, exec) };
  };

  it("waits for the running Order, stops the holder, then runs the launcher with the same arguments", async () => {
    vi.useFakeTimers();
    const { h, exec, r } = make();
    h.busy = true;
    r.replace();
    r.replace();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(r.pending).toBe(true);
    expect(h.stopped).toBe(0);
    h.busy = false;
    await vi.advanceTimersByTimeAsync(500);
    expect(h.stopped).toBe(1);
    expect(exec).toHaveBeenCalledTimes(1);
    expect(exec.mock.calls[0]![1].slice(-process.argv.length + 1)).toEqual([launcher(), ...process.argv.slice(2)]);
    expect(process.env[RELOADS_ENV]).toBe("1");
  });

  it("waits longer each time and gives up after four attempts", async () => {
    vi.useFakeTimers();
    vi.stubEnv(RELOADS_ENV, "1");
    const { exec, r } = make();
    expect(r.canReplace()).toBe(true);
    r.replace();
    await vi.advanceTimersByTimeAsync(9_000);
    expect(exec).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(exec).toHaveBeenCalledTimes(1);
    vi.stubEnv(RELOADS_ENV, "4");
    expect(make().r.canReplace()).toBe(false);
  });

  it("leaves a supervised worker to its daemon", () => {
    vi.stubEnv("CAFE_HEADLESS", "1");
    expect(make().r.canReplace()).toBe(false);
  });

  it("falls back to the Home's release when its own launcher was removed", () => {
    const home = tempDir(cleanup);
    expect(launcher("/gone/bin/cafe.js", home)).toBeUndefined();
    mkdirSync(join(home, "current", "bin"), { recursive: true });
    writeFileSync(join(home, "current", "bin", "cafe.js"), "");
    expect(launcher("/gone/bin/cafe.js", home)).toBe(join(home, "current", "bin", "cafe.js"));
    expect(launcher(cafeBin, home)).toBe(cafeBin);
  });
});

/** The real processes: refused once by a newer daemon, they come back in the same PID and answer. */
describe("a session across an update", () => {
  const start = (args: string[], addr: string, dir: string, extra: NodeJS.ProcessEnv = {}) => {
    const env: NodeJS.ProcessEnv = { ...process.env, CAFE_HOME: join(dir, "home"), CAFE_DAEMON: addr, CAFE_TOKEN: "t0k", ...extra };
    delete env.CAFE_HEADLESS;
    const child = spawn(process.execPath, [cafeBin, ...args], { cwd: dir, env, stdio: ["ignore", "pipe", "pipe"] });
    cleanup.push(() => { child.kill("SIGKILL"); });
    const lines: string[] = [];
    let err = "";
    createInterface({ input: child.stdout }).on("line", (l) => lines.push(l));
    child.stderr.on("data", (d) => { err += d; });
    return { child, lines, err: () => err };
  };
  const project = () => {
    const dir = tempDir(cleanup);
    writeFileSync(join(dir, ".cafe"), "name: falcon\ndescription: knows falcon\nrole: barista\n");
    return dir;
  };

  it("session-host keeps its PID and pipe and reports ready to the plugin", async () => {
    const port = await freePort();
    const newer = await otherDaemon(port, { protocolVersion: PROTOCOL_VERSION + 1 });
    const dir = project();
    const s = start(["session-host", "--agent", "claude", "--dir", dir], newer.addr, dir);
    await waitFor(() => newer.hellos.length === 1, 20_000);
    await newer.stop();
    const root = await startDaemon("root", { mode: "root", config: { port } });
    cleanup.push(root.stop);
    await waitFor(() => s.lines.some((l) => l.includes('"ready"')), 30_000).catch((e) => { throw new Error(`${e.message}\n${s.lines.join("\n")}\n${s.err()}`); });
    expect(s.child.exitCode).toBeNull();
    expect(root.daemon.registry.all().find((r) => r.name === "falcon")).toMatchObject({ mode: "tui", agent: "claude" });
  }, 60_000);

  // The update restarts or rolls back the daemon while the new code starts; or the attempts are used up.
  it.each([
    ["no daemon answers yet", "1", undefined],
    ["the old daemon is back", "1", PROTOCOL_VERSION - 1],
    ["no attempt is left", "4", PROTOCOL_VERSION + 1],
  ] as const)("the new code keeps dialling when %s", async (_title, attempts, protocolVersion) => {
    const port = await freePort();
    const other = protocolVersion && await otherDaemon(port, { protocolVersion });
    const dir = project();
    const s = start(["session-host", "--agent", "claude", "--dir", dir], `127.0.0.1:${port}`, dir, { [RELOADS_ENV]: attempts });
    await waitFor(() => s.err().includes("trying again"), 20_000);
    if (other) await other.stop();
    const root = await startDaemon("root", { mode: "root", config: { port } });
    cleanup.push(root.stop);
    await waitFor(() => s.lines.some((l) => l.includes('"ready"')), 40_000).catch((e) => { throw new Error(`${e.message}\n${s.lines.join("\n")}\n${s.err()}`); });
  }, 70_000);

  it("serve answers an Order after it", async () => {
    const port = await freePort();
    const newer = await otherDaemon(port, { protocolVersion: PROTOCOL_VERSION + 1 }, 1);
    const dir = project();
    const s = start(["serve", "--exec", "echo pid-$PPID"], newer.addr, dir);
    await waitFor(() => s.err().includes("serving as"), 20_000);
    newer.drop();
    await waitFor(() => newer.hellos.length === 2);
    await newer.stop();
    const root = await startDaemon("root", { mode: "root", config: { port } });
    cleanup.push(root.stop);
    await waitFor(() => root.daemon.registry.all().some((r) => r.name === "falcon"), 30_000).catch((e) => { throw new Error(`${e.message}\n${s.err()}`); });
    const c = await customer(root.addr);
    cleanup.push(() => c.close());
    const o = await c.ask({ body: "who?", to: "falcon" });
    expect(replyOf(await untilClosed(c, o.threadId, o.orderId))).toContain("pid-");
    expect(root.daemon.registry.all().find((r) => r.name === "falcon")?.pid).toBe(s.child.pid);
  }, 60_000);
});
