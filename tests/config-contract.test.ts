import { describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { createPrivateKey, X509Certificate } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify } from "yaml";
import { configApplyMode, describeConfigChange, diffConfig, loadConfig, patchConfig, setConfigValue } from "../packages/daemon/src/config.ts";
import { runDaemon } from "../packages/daemon/src/index.ts";
import { LlmRouter } from "../packages/daemon/src/router.ts";
import { startDaemon, useCleanup } from "./helpers.ts";

const cleanup = useCleanup();

describe("config apply modes", () => {
  it("marks router and root as hot, everything else as restart-required", () => {
    expect(configApplyMode("router.model")).toBe("hot");
    expect(configApplyMode("router.timeoutMs")).toBe("hot");
    expect(configApplyMode("root")).toBe("hot");
    expect(configApplyMode("host")).toBe("restart-required");
    expect(configApplyMode("retention.days")).toBe("restart-required");
  });

  it("requires a restart for changes to the active CA, including its configured pin", () => {
    expect(configApplyMode("security.tls.caFingerprint")).toBe("restart-required");
    expect(configApplyMode("security.tls.pins.desk")).toBe("hot");
    expect(configApplyMode("security.tls.port")).toBe("restart-required");
    expect(configApplyMode("security.tls.ca")).toBe("restart-required");
    expect(configApplyMode("security.mode")).toBe("restart-required");
  });
});

describe("config diff", () => {
  it("reports a changed restart-required value", () => {
    const file = { host: "new-name", router: { model: "p/m" } };
    const running = { host: "old-name", router: { model: "p/m" } };
    expect(diffConfig(file, running)).toEqual([{ key: "host", file: "new-name", running: "old-name", mode: "restart-required" }]);
  });

  it("reports a changed TLS mode as restart-required (v4-6)", () => {
    const file = { security: { mode: "plaintext" } };
    const running = { security: { mode: "tls" } };
    expect(diffConfig(file, running)).toEqual([{ key: "security.mode", file: "plaintext", running: "tls", mode: "restart-required" }]);
  });

  it("reports a changed hot value", () => {
    const file = { router: { model: "p/new" } };
    const running = { router: { model: "p/old" } };
    expect(diffConfig(file, running)).toEqual([{ key: "router.model", file: "p/new", running: "p/old", mode: "hot" }]);
  });

  it("does not leave a semantically identical manually edited Root pending", () => {
    expect(diffConfig({ root: "EXAMPLE.test:04777/" }, { root: "example.test:4777" })).toEqual([]);
  });

  it("does not suggest hot apply when a saved Root hint has been removed", () => {
    expect(diffConfig({}, { root: "10.0.0.1:4877" })).toEqual([
      { key: "root", file: undefined, running: "10.0.0.1:4877", mode: "restart-required" },
    ]);
  });

  it("returns nothing when the running daemon already matches the file", () => {
    const same = { host: "a", router: { model: "p/m", learn: true }, retention: { days: 7 } };
    expect(diffConfig(same, structuredClone(same))).toEqual([]);
  });

  // Walkthrough P2-3: `cafe config diff` and `cafe daemon status` printed the arrow opposite ways.
  it("writes a change one way everywhere: running -> config.yml", () => {
    const [row] = diffConfig({ root: "10.0.0.1:4878" }, { root: "10.0.0.1:4877" });
    expect(describeConfigChange(row!)).toBe("root: 10.0.0.1:4877 -> 10.0.0.1:4878 (hot)");
    expect(describeConfigChange({ key: "advertise", file: undefined, running: "a", mode: "restart-required" })).toBe("advertise: a -> (not set) (restart-required)");
  });

  it("compares every setting, hides the token, and reads two spellings of one value as equal (#549)", () => {
    const running = { token: "secret-one", security: { tls: { sans: ["b", "a"], caFingerprint: "ab".repeat(32), rootHostId: "R1" } }, knownDaemons: { x: "h:1" }, aliases: ["old"] };
    const file = { token: "secret-two", security: { tls: { sans: ["a", "b"], caFingerprint: `sha256:${"AB:".repeat(31)}AB`, rootHostId: "R1" } } };
    expect(diffConfig(file, running)).toEqual([{ key: "token", file: "(hidden)", running: "(hidden)", mode: "restart-required" }]);
    expect(diffConfig({ security: { tls: { sans: ["a", "c"] } } }, { security: { tls: { sans: ["a"] } } })).toEqual([
      { key: "security.tls.sans", file: ["a", "c"], running: ["a"], mode: "restart-required" },
    ]);
    expect(diffConfig({ security: { tls: { sans: [] } } }, {})).toEqual([]);
  });

  it("ignores an ephemeral port (0) that the daemon resolved to a real one", () => {
    expect(diffConfig({ port: 0 }, { port: 57_828 })).toEqual([]);
  });
});

describe("router settings target", () => {
  const run = (home: string, target: string, ...args: string[]) => promisify(execFile)(process.execPath,
    [fileURLToPath(new URL("../packages/cli/bin/cafe.js", import.meta.url)), ...args, "--json"],
    { env: { ...process.env, CAFE_HOME: home, CAFE_DAEMON: target, CAFE_TOKEN: "" }, timeout: 5000 });

  it("changes only the explicitly selected Home and keeps other pending router fields", async () => {
    const a = await startDaemon("router-cli-a", { mode: "root" });
    cleanup.push(a.stop);
    const b = await startDaemon("router-cli-b", { mode: "root", routerFactory: async () => new LlmRouter(async () => "") });
    cleanup.push(b.stop);
    setConfigValue("router.timeoutMs", "12345", b.home);
    const { stdout } = await run(a.home, `http://${b.addr}`, "router", "set", "test/model");
    expect(JSON.parse(stdout)).toMatchObject({ ok: true, applied: true, model: "test/model" });
    expect(loadConfig(a.home).router.model).toBeUndefined();
    expect(loadConfig(b.home).router).toMatchObject({ model: "test/model", timeoutMs: 12345 });
    expect(b.daemon.runtimeConfig()).toMatchObject({ router: { model: "test/model", timeoutMs: 10000 }, pending: [expect.objectContaining({ key: "router.timeoutMs" })] });
    const diff = await run(a.home, `http://${b.addr}`, "config", "diff");
    expect(JSON.parse(diff.stdout)).toContainEqual({ key: "router.timeoutMs", running: 10000, file: 12345, mode: "hot" });
    const apply = await run(a.home, `http://${b.addr}`, "config", "set", "router.timeoutMs", "23456");
    expect(JSON.parse(apply.stdout)).toMatchObject({ applied: true });
    expect(b.daemon.runtimeConfig().router.timeoutMs).toBe(23456);
  });

  it("uses the Home from startup after its path alias is repointed during preparation", async () => {
    const b = await startDaemon("router-pinned-b", { mode: "root" });
    cleanup.push(b.stop);
    // Use stand-alone directories so the alias can move without replacing either file.
    const scratch = mkdtempSync(join(tmpdir(), "cafe-router-home-pin-"));
    cleanup.push(() => rmSync(scratch, { recursive: true, force: true }));
    const current = join(scratch, "selected");
    symlinkSync(scratch, current, "dir");
    writeFileSync(join(scratch, "config.yml"), "mode: root\nhost: router-pinned\nport: 0\nsecurity: {mode: plaintext}\n");
    let finish!: () => void;
    const prepared = new Promise<void>((resolve) => { finish = resolve; });
    const d = await runDaemon({ home: current, noSupervisor: true, bind: "127.0.0.1", log: () => {},
      routerFactory: async () => { await prepared; return new LlmRouter(async () => ""); } });
    cleanup.push(d.stop, finish);
    const switching = d.daemon.setRouterModel("test/model");
    unlinkSync(current);
    symlinkSync(b.home, current, "dir");
    finish();
    expect(await switching).toMatchObject({ ok: true, model: "test/model" });
    expect(loadConfig(scratch).router.model).toBe("test/model");
    expect(loadConfig(b.home).router.model).toBeUndefined();
  });

  it("can repair an invalid saved router value on a running Home", async () => {
    const root = await startDaemon("router-bad-value", { mode: "root" });
    cleanup.push(root.stop);
    const path = join(root.home, "config.yml");
    writeFileSync(path, `${readFileSync(path, "utf8")}router: {timeoutMs: 0}\n`);
    const { stdout } = await run(root.home, "", "config", "set", "router.timeoutMs", "5000");
    expect(JSON.parse(stdout)).toMatchObject({ applied: true });
    expect(loadConfig(root.home).router.timeoutMs).toBe(5000);
  });

  it("edits offline without starting a daemon and reports only a save", async () => {
    const home = mkdtempSync(join(tmpdir(), "cafe-router-offline-"));
    cleanup.push(() => rmSync(home, { recursive: true, force: true }));
    writeFileSync(join(home, "config.yml"), "host: router-offline\nport: 0\n");
    const { stdout } = await run(home, "", "router", "set", "test/on-start");
    expect(JSON.parse(stdout)).toMatchObject({ applied: false });
    expect(loadConfig(home).router.model).toBe("test/on-start");
  });

  it("rejects an old or different listener's implicit instance proof before editing", async () => {
    const root = await startDaemon("router-guard", { mode: "root" });
    cleanup.push(root.stop);
    const res = await fetch(`http://${root.addr}/api/router/settings`, {
      method: "POST",
      body: JSON.stringify({ key: "router.model", value: "", instance: { homeId: "another-home", pid: process.pid, startedAt: root.daemon.startedAt } }),
    });
    expect(res.status).toBe(409);
    expect(loadConfig(root.home).router.model).toBeUndefined();
  });

  it("does not turn an unreachable explicit target into an offline save", async () => {
    const home = mkdtempSync(join(tmpdir(), "cafe-router-unreachable-"));
    cleanup.push(() => rmSync(home, { recursive: true, force: true }));
    const path = join(home, "config.yml");
    const original = "host: router-cli-local\nport: 0\n";
    writeFileSync(path, original);
    const b = await startDaemon("router-cli-gone", { mode: "root" });
    await b.stop();
    await expect(run(home, `http://${b.addr}`, "config", "set", "router.model", "test/example")).rejects.toMatchObject({ code: 1 });
    expect(readFileSync(path, "utf8")).toBe(original);
  });
});

describe("runtime config endpoint", () => {
  it("exposes what the daemon is actually running, without the token", async () => {
    const d = await startDaemon("pc1", { config: { router: { model: "p/m" }, retention: { days: 7 }, displayName: "desk" },
      routerFactory: async () => new LlmRouter(async () => "") });
    cleanup.push(d.stop);
    expect(await d.daemon.applySavedRouter()).toMatchObject({ ok: true, model: "p/m" });
    const res = await fetch(`http://${d.addr}/api/config`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ host: "pc1", displayName: "desk", mode: "daemon", retention: { days: 7 }, router: { model: "p/m" } });
    expect(JSON.stringify(body)).not.toContain("t0k");
  });

  it("lists config.yml changes the running daemon has not applied", async () => {
    const d = await startDaemon("pc1");
    cleanup.push(d.stop);
    writeFileSync(join(d.home, "config.yml"), stringify({ host: "pc1", token: "t0k", port: 0, advertise: "127.0.0.1", mode: "root", security: { mode: "plaintext" } }));
    const body = (await (await fetch(`http://${d.addr}/api/config`)).json()) as { pending: unknown[] };
    expect(body.pending).toEqual([{ key: "mode", file: "root", running: "daemon", mode: "restart-required" }]);
  });
});

describe("effective startup role", () => {
  it("uses the temporary Root for TLS and Health without persisting it on a rename", async () => {
    const home = mkdtempSync(join(tmpdir(), "cafe-effective-role-"));
    cleanup.push(() => rmSync(home, { recursive: true, force: true }));
    const configPath = join(home, "config.yml");
    const child = { host: "effective-role", mode: "daemon", port: 0, discovery: false,
      security: { mode: "tls", tls: { port: 0 } } };
    writeFileSync(configPath, stringify(child));
    const options = { home, bind: "127.0.0.1", noSupervisor: true, log: () => {} };
    const root = await runDaemon({ ...options, mode: "root" });
    cleanup.push(root.stop);
    const base = `http://127.0.0.1:${root.server.port}`;
    expect(await (await fetch(`${base}/api/health`)).json()).toMatchObject({ isRoot: true, tls: { mode: "tls", network: true } });
    expect(await (await fetch(`${base}/api/config`)).json()).toMatchObject({ mode: "root", pending: expect.arrayContaining([
      { key: "mode", file: "daemon", running: "root", mode: "restart-required" },
    ]) });
    const ca = new X509Certificate(readFileSync(join(home, "tls", "ca.crt")));
    const key = createPrivateKey(readFileSync(join(home, "tls", "ca.key")));
    expect(ca.checkPrivateKey(key)).toBe(true);
    expect(loadConfig(home).mode).toBe("daemon");
    root.daemon.setHostIdentity("desk");
    expect(loadConfig(home)).toMatchObject({ mode: "daemon", displayName: "desk" });
    await root.stop();

    const normal = await runDaemon(options);
    cleanup.push(normal.stop);
    expect(await (await fetch(`http://127.0.0.1:${normal.server.port}/api/health`)).json()).toMatchObject({ isRoot: false });
  });

  it("reads the persisted role without validating unrelated pending settings", async () => {
    const d = await startDaemon("pending-settings", { config: { mode: "daemon", discovery: false } });
    cleanup.push(d.stop);
    writeFileSync(join(d.home, "config.yml"), "mode: root\nretention:\n  days: invalid\n");
    const renamed = d.daemon.setHostIdentity("new name");
    expect(readFileSync(join(d.home, "config.yml"), "utf8")).toContain("days: invalid");
    expect(renamed.displayName).toBe("new name");
  });

  it("preserves the live Root address when a role read prevents a config save", async () => {
    const d = await startDaemon("unreadable-role", { config: { discovery: false, root: "127.0.0.1:1" } });
    cleanup.push(d.stop);
    writeFileSync(join(d.home, "config.yml"), "mode: invalid\n");
    expect(() => d.daemon.setRoot("127.0.0.1:2")).toThrow();
    expect(d.daemon.config.root).toBe("127.0.0.1:1");
    expect(readFileSync(join(d.home, "config.yml"), "utf8")).toBe("mode: invalid\n");
  });

  it("keeps unrelated pending values when the running daemon saves its display name", async () => {
    const d = await startDaemon("saved-port");
    cleanup.push(d.stop);
    setConfigValue("port", "48111", d.home);
    setConfigValue("security.tls.port", "48112", d.home);
    setConfigValue("retention.days", "17", d.home);
    setConfigValue("router.model", "p/pending", d.home);
    d.daemon.setHostIdentity("new name");
    expect(loadConfig(d.home)).toMatchObject({ port: 48111, displayName: "new name", retention: { days: 17 }, router: { model: "p/pending" }, security: { tls: { port: 48112 } } });
  });

  it("reports a saved token and certificate name as waiting for a restart, without the token (#549)", async () => {
    const d = await startDaemon("pending-token", { mode: "root" });
    cleanup.push(d.stop);
    expect(d.daemon.runtimeConfig().pending).toEqual([]);
    setConfigValue("token", "a-new-network-token", d.home);
    setConfigValue("security.tls.sans", '["vpn.example"]', d.home);
    const body = await (await fetch(`http://${d.addr}/api/config`)).text();
    expect(JSON.parse(body).pending.map((p: { key: string }) => p.key).sort()).toEqual(["security.tls.sans", "token"]);
    for (const secret of ["a-new-network-token", "t0k"]) expect(body).not.toContain(secret);
  });

  it("keeps a completed persistent role edit when a running child saves other settings", async () => {
    const d = await startDaemon("persistent-role", { config: { mode: "daemon", discovery: false } });
    cleanup.push(d.stop);
    setConfigValue("mode", "root", d.home);
    d.daemon.setHostIdentity("new name");
    expect(loadConfig(d.home)).toMatchObject({ mode: "root", displayName: "new name" });
    expect(d.daemon.runtimeConfig()).toMatchObject({ mode: "daemon", pending: expect.arrayContaining([
      { key: "mode", file: "root", running: "daemon", mode: "restart-required" },
    ]) });
  });
});

it("changes only the requested branch when YAML maps share an anchor", () => {
  const home = mkdtempSync(join(tmpdir(), "cafe-config-alias-"));
  cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  writeFileSync(join(home, "config.yml"), "knownDaemons: &directory\n  child: 127.0.0.1:4001\npinnedDaemons: *directory\n");
  patchConfig(home, [[["knownDaemons", "child"], "127.0.0.1:4002"]]);
  expect(loadConfig(home)).toMatchObject({ knownDaemons: { child: "127.0.0.1:4002" }, pinnedDaemons: { child: "127.0.0.1:4001" } });
});

it("applying a saved Root does not await an unrelated router load or write the Root back later", async () => {
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  let entered!: () => void;
  const loading = new Promise<void>((resolve) => { entered = resolve; });
  const d = await startDaemon("reload-root", { config: { discovery: false }, routerFactory: async () => {
    entered();
    await blocked;
    throw new Error("the selected model is unavailable");
  } });
  cleanup.push(() => { release(); return d.stop(); });
  setConfigValue("root", "127.0.0.1:41001", d.home);
  setConfigValue("router.model", "p/slow", d.home);
  const api = (path: string, body?: object) => fetch(`http://${d.addr}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: body && JSON.stringify(body), signal: AbortSignal.timeout(2_000) });
  const older = api("/api/reload");
  try {
    await loading;
    d.daemon.setRoot("127.0.0.1:41002");
    setConfigValue("root", "127.0.0.1:41003", d.home);
    const newer = await api("/api/reload", { key: "root" });
    expect(await newer.json()).toMatchObject({ ok: true });
    expect(d.daemon.config.root).toBe("127.0.0.1:41003");
  } finally { release(); }
  expect(await (await older).json()).toMatchObject({ ok: false });
  expect(loadConfig(d.home).root).toBe("127.0.0.1:41003");
  expect(d.daemon.config.root).toBe("127.0.0.1:41003");
});

describe("config write API", () => {
  it("saves advertise and retention and reports them as pending", async () => {
    const d = await startDaemon("pc1", { mode: "root" });
    cleanup.push(d.stop);
    const res = await fetch(`http://${d.addr}/api/config`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ advertise: "10.0.0.9", retentionDays: 14 }) });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { restartRequired: boolean; pending: Array<{ key: string }> };
    expect(body.restartRequired).toBe(true);
    expect(body.pending.map((p) => p.key)).toEqual(expect.arrayContaining(["advertise", "retention.days"]));
    const bad = await fetch(`http://${d.addr}/api/config`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ retentionDays: 0 }) });
    expect(bad.status).toBe(400);
  });
});

describe("web build freshness", () => {
  it("marks the snapshot after the built UI changes on disk", async () => {
    const dist = mkdtempSync(join(tmpdir(), "cafe-web-"));
    writeFileSync(join(dist, "index.html"), "v1");
    const d = await startDaemon("pc1", { webDist: dist });
    cleanup.push(d.stop, () => rmSync(dist, { recursive: true, force: true }));

    const snap = async () => (await (await fetch(`http://${d.addr}/api/snapshot`)).json()) as { webStale?: boolean };
    expect((await snap()).webStale).toBeUndefined();
    writeFileSync(join(dist, "index.html"), "v2-rebuilt");
    expect((await snap()).webStale).toBe(true);
  });

  // #105: the check compared mtime+size, so `npm run build:web` (same bytes, new mtime) told the person
  // to restart a daemon that was already serving exactly that build. A restart is a real outage window.
  it("does not call a rebuild stale when the bytes are identical", async () => {
    const dist = mkdtempSync(join(tmpdir(), "cafe-web-same-"));
    writeFileSync(join(dist, "index.html"), "v1-same-bytes");
    const d = await startDaemon("pc1", { webDist: dist });
    cleanup.push(d.stop, () => rmSync(dist, { recursive: true, force: true }));

    const snap = async () => (await (await fetch(`http://${d.addr}/api/snapshot`)).json()) as { webStale?: boolean };
    expect((await snap()).webStale).toBeUndefined();

    // Rewrite the same bytes and push the mtime forward, the way an unchanged rebuild does.
    writeFileSync(join(dist, "index.html"), "v1-same-bytes");
    const later = new Date(Date.now() + 60_000);
    utimesSync(join(dist, "index.html"), later, later);
    expect((await snap()).webStale).toBeUndefined();
  });
});