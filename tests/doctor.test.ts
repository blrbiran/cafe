import { PROTOCOL_VERSION } from "@cafe/protocol/version";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { identity, startDaemon, useCleanup, tempDir, waitFor } from "./helpers.ts";
import { doctorSummary, runDoctor } from "../packages/cli/src/doctor.ts";
import { homeId } from "../packages/daemon/src/config.ts";

const BIN = resolve(import.meta.dirname, "../packages/cli/bin/cafe.js");
const cleanup = useCleanup();

function doctor(cwd: string, home: string, addr: string, userHome: string, ...args: string[]): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [BIN, "doctor", ...args], {
      cwd,
      env: { ...process.env, HOME: userHome, CAFE_HOME: home, CAFE_DAEMON: addr, CAFE_TOKEN: "t0k" },
    });
    let stdout = "";
    let stderr = "";
    p.stdout.on("data", (d) => (stdout += d));
    p.stderr.on("data", (d) => (stderr += d));
    p.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

describe("cafe doctor", () => {
  it("passes the checks it can verify and points at the next command", async () => {
    const root = await startDaemon("root", { mode: "root" });
    cleanup.push(root.stop);
    const tmp = tempDir(cleanup, "cafe-doc-");
    const cwd = join(tmp, "work");
    const home = join(tmp, "cafe-home");
    const userHome = join(tmp, "user-home");
    mkdirSync(cwd, { recursive: true });
    mkdirSync(home, { recursive: true });
    mkdirSync(userHome, { recursive: true });    writeFileSync(join(cwd, ".cafe"), "name: widgets\ndescription: answers widget questions\n");

    const r = await doctor(cwd, home, root.addr, userHome);
    expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(0);
    expect(r.stdout).toContain("daemon");
    expect(r.stdout).toContain("identity");
    expect(r.stdout).toContain("cafe extension install");
    // #267: the closing line agrees with the details — a warn is never summarized as "all passed".
    const warns = r.stdout.split("\n").filter((l) => l.startsWith("warn ")).length;
    const last = r.stdout.trim().split("\n").at(-1)!;
    if (warns) {
      expect(last).toBe(`${warns} warning${warns === 1 ? "" : "s"}, no failures`);
      expect(r.stdout).not.toContain("all checks passed");
    } else expect(last).toBe("all checks passed");
  });

  it("summarizes warnings and failures instead of claiming every check passed (#267)", () => {
    expect(doctorSummary([{ level: "ok" }, { level: "ok" }])).toBe("all checks passed");
    expect(doctorSummary([{ level: "ok" }, { level: "warn" }, { level: "warn" }])).toBe("2 warnings, no failures");
    expect(doctorSummary([{ level: "warn" }])).toBe("1 warning, no failures");
    expect(doctorSummary([{ level: "fail" }, { level: "warn" }])).toBe("1 failure, 1 warning");
    expect(doctorSummary([{ level: "fail" }, { level: "fail" }])).toBe("2 failures");
  });

  it("identifies a valid team roster and points to its status command", async () => {
    const root = await startDaemon("root", { mode: "root" });
    cleanup.push(root.stop);
    const cwd = tempDir(cleanup, "cafe-team-doc-");
    writeFileSync(join(cwd, ".cafe"), "name: widgets\nteam:\n  members:\n    - { name: lead, duty: orchestrator }\n    - { name: reviewer }\n");
    const nested = join(cwd, "docs");
    mkdirSync(nested);
    const r = await doctor(nested, root.home, root.addr, cwd, "--json");
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout).checks).toContainEqual(expect.objectContaining({
      name: "identity", level: "ok", detail: expect.stringMatching(/widgets.*2 members/), next: `cafe team status --dir '${realpathSync(cwd)}'`,
    }));
  });

  // Round 164: a warning means something this Host uses is missing; an unused runtime is optional.
  it.each([
    { name: "a machine that only asks", agents: [], baristas: [], warn: [] as string[] },
    { name: "a registered codex Agent here", agents: [{ host: "test-box", agent: "codex" }], baristas: [], warn: ["codex"] },
    { name: "a supervised codex Barista that failed to register", agents: [], baristas: [{ agent: "codex", running: false, state: "failed" }], warn: ["codex"] },
    { name: "a codex Agent on another Host", agents: [{ host: "other-box", agent: "codex" }], baristas: [], warn: [] },
    // Walkthrough P2-5: the daemon hands a headless pi Barista the extension; only terminal members need it installed.
    { name: "a supervised pi Barista", agents: [], baristas: [{ agent: "pi" }], warn: [] },
    { name: "a running team with a terminal pi member", agents: [], baristas: [],
      rosters: [{ rosterDir: "/lab", team: "lab", members: [{ name: "orch", mode: "tui" }], file: { state: "matches" } }], warn: ["extension"] },
  ])("warns only about runtimes this Host uses: $name", async ({ agents, baristas, warn, rosters = [] }) => {
    const home = tempDir(cleanup, "cafe-doc-runtimes-");
    const responses: Record<string, unknown> = {
      "/api/health": { host: "test-box", homeId: homeId(home), isRoot: true, protocolVersion: PROTOCOL_VERSION },
      "/api/team-rosters": rosters, "/api/agents": agents, "/api/baristas": baristas, "/api/doctor": { checks: [] },
    };
    const fetchImpl = vi.fn<typeof fetch>(async (input) => Response.json(responses[new URL(String(input)).pathname]));
    vi.stubEnv("PATH", "");
    cleanup.push(() => vi.unstubAllEnvs());
    const { checks } = await runDoctor({ base: "http://127.0.0.1:4777", home, userHome: home, cwd: home, fetchImpl });
    const byName = Object.fromEntries(checks.map((c) => [c.name, c]));
    for (const name of ["codex", "claude", "extension", "skill", "identity"]) {
      expect(byName[name]?.level, `${name}: ${byName[name]?.detail}`).toBe((warn as string[]).includes(name) ? "warn" : "ok");
    }
    expect(byName["codex-join"]).toBeUndefined();
    expect(byName.claude).toMatchObject({ missing: true });
  });

  it.each([
    { base: "http://127.0.0.1:4777", synced: true, local: true },
    { base: "http://127.0.0.1:4777", synced: false, local: true },
    { base: "http://127.0.0.1:14777", synced: true, local: false },
    { base: "https://remote.invalid:4777", synced: true, local: false },
  ])("diagnoses legacy unbound sessions at $base (synced: $synced) (#341)", async ({ base, synced, local }) => {
    const home = tempDir(cleanup, "cafe-doc-unbound-");
    const roster = join(home, "team");
    const other = join(roster, "other");
    const member = join(roster, "member");
    const alias = join(home, "team-alias");
    mkdirSync(member, { recursive: true });
    mkdirSync(other);
    const source = "name: lab\nteam:\n  members:\n    - { name: orch, duty: orchestrator, mode: tui }\n";
    writeFileSync(join(roster, ".cafe"), source);
    writeFileSync(join(other, ".cafe"), source);
    symlinkSync(roster, alias, "junction");
    const entry = {
      ...identity("lab", { cwd: member, mode: "tui", agent: "pi" }),
      address: "lab#1@test-box", agentId: "legacy", host: "test-box", status: "idle", registeredAt: 1, lastSeenAt: 1,
      aliases: [], legacyAliases: [],
    };
    const responses: Record<string, unknown> = {
      "/api/health": { host: "test-box", homeId: homeId(home), isRoot: true, protocolVersion: PROTOCOL_VERSION },
      "/api/team-rosters": synced ? [{ rosterDir: alias, team: "lab", channel: "lab", members: [], file: { state: "matches" } }] : [],
      "/api/agents": [
        entry,
        { ...entry, agent: "omp", address: "lab#2@test-box" },
        { ...entry, host: "other-box", address: "lab#1@other-box" },
        { ...entry, cwd: other, address: "lab#3@test-box" },
        { ...entry, status: "offline", address: "lab#4@test-box" },
        { ...entry, team: "lab", member: "orch", address: "orch@test-box" },
        { ...entry, role: "customer", address: "lab#5@test-box" },
        { ...entry, agent: "codex", address: "lab#6@test-box" },
      ],
      "/api/baristas": [],
      "/api/doctor": { checks: [] },
    };
    const fetchImpl = vi.fn<typeof fetch>(async (input) => Response.json(responses[new URL(String(input)).pathname]));
    vi.stubEnv("PATH", "");
    cleanup.push(() => vi.unstubAllEnvs());

    const result = await runDoctor({ base, home, userHome: home, verifyHome: local ? home : undefined, cwd: synced ? home : roster, fetchImpl });

    expect(result.ok).toBe(true);
    expect(fetchImpl.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
      "/api/health", "/api/team-rosters", "/api/agents", "/api/baristas", "/api/doctor",
    ]);
    const checks = result.checks.filter((check) => check.name === "team sessions");
    if (!local) {
      expect(checks).toEqual([]);
      return;
    }
    expect(checks).toEqual([expect.objectContaining({
      level: "warn", detail: expect.stringContaining("receive no team Orders"), next: expect.stringContaining("/cafe-team <name>"),
    })]);
    const detail = checks[0]!.detail;
    expect(detail.match(/\blab#\d+@[^\s)]+|\borch@test-box/g)).toEqual(["lab#1@test-box", "lab#2@test-box"]);
    expect(detail).toContain(member);
  });

  it("tells a directory without .cafe to run cafe init", async () => {
    const root = await startDaemon("root", { mode: "root" });
    cleanup.push(root.stop);
    const tmp = tempDir(cleanup, "cafe-doc-");
    const cwd = join(tmp, "work");
    const userHome = join(tmp, "user-home");
    mkdirSync(cwd, { recursive: true });
    mkdirSync(userHome, { recursive: true });

    const r = await doctor(cwd, join(tmp, "cafe-home"), root.addr, userHome);
    expect(r.stdout).toContain("cafe init");
  });

  it("fails with the upgrade steps when the running daemon speaks another protocol (Round 94)", async () => {
    const server = createServer((req, res) => {
      const url = req.url ?? "/";
      res.setHeader("content-type", "application/json");
      if (url.startsWith("/api/health")) return res.end(JSON.stringify({ ok: true, host: "oldbox", version: "0.1.5", isRoot: true }));
      res.statusCode = 404;
      res.end("{}");
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    cleanup.push(() => new Promise<void>((r) => server.close(() => r())));
    const addr = `127.0.0.1:${(server.address() as { port: number }).port}`;

    const tmp = tempDir(cleanup, "cafe-doc-");
    const cwd = join(tmp, "work");
    const home = join(tmp, "cafe-home");
    const userHome = join(tmp, "user-home");
    mkdirSync(cwd, { recursive: true });
    mkdirSync(home, { recursive: true });
    mkdirSync(userHome, { recursive: true });
    writeFileSync(join(cwd, ".cafe"), "name: widgets\ndescription: answers widget questions\n");

    const r = await doctor(cwd, home, addr, userHome);
    expect(r.stdout).toContain("protocol_mismatch: oldbox (cafe 0.1.5) speaks protocol 1");
    // #472: this machine's daemon on an older protocol is fixed by restarting it, as `cafe status` and
    // `cafe daemon status` say; a coordinated upgrade is the advice for another machine's daemon.
    expect(r.stdout).toContain("next: this machine's daemon still runs an older build: cafe daemon restart");
  });

  // #262: the CLI used to forward only tls/tls-links/barista/root from /api/doctor and drop every
  // other check, so a stale Web build or a pending config printed "all checks passed". Every daemon
  // check must appear (de-duplicated by name, the more severe one winning).
  it("forwards every daemon check instead of whitelisting a few (#262)", async () => {
    const tmp = tempDir(cleanup, "cafe-doc-");
    const home = join(tmp, "cafe-home");
    mkdirSync(home, { recursive: true });
    // A daemon that reports what the CLI cannot compute locally: a pending config change and a stale
    // Web build. Neither name is in the old whitelist, so both used to vanish.
    const fake = createServer((req, res) => {
      res.setHeader("content-type", "application/json");
      if ((req.url ?? "").startsWith("/api/health")) {
        return res.end(JSON.stringify({ ok: true, host: "hub", version: "0.2.0", protocolVersion: PROTOCOL_VERSION, isRoot: true, features: [] }));
      }
      if ((req.url ?? "").startsWith("/api/doctor")) {
        return res.end(JSON.stringify({
          ok: true,
          checks: [
            { name: "daemon", level: "ok", detail: "hub" },
            { name: "config", level: "warn", detail: "hot changes not applied: router.timeoutMs", next: "cafe config apply" },
            { name: "web", level: "warn", detail: "the build on disk is newer than the one served", next: "cafe daemon restart" },
            { name: "host-auth", level: "warn", detail: "these machines need Host enrollment: ssh1" },
            { name: "tls", level: "ok", detail: "on :4778" },
          ],
        }));
      }
      res.statusCode = 404;
      res.end("{}");
    });
    await new Promise<void>((ok) => fake.listen(0, "127.0.0.1", () => ok()));
    cleanup.push(() => new Promise<void>((ok) => fake.close(() => ok())));
    const addr = `127.0.0.1:${(fake.address() as { port: number }).port}`;
    const cwd = join(tmp, "work");
    const userHome = join(tmp, "user-home");
    mkdirSync(cwd, { recursive: true });
    mkdirSync(userHome, { recursive: true });
    writeFileSync(join(cwd, ".cafe"), "name: widgets\ndescription: answers widget questions\n");

    const r = await doctor(cwd, home, addr, userHome, "--json");
    expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(0);
    const checks = (JSON.parse(r.stdout) as { checks: Array<{ name: string; level: string }> }).checks;
    const byName = (name: string) => checks.filter((c) => c.name === name);
    for (const name of ["config", "web", "host-auth", "tls"]) {
      expect(byName(name), name).toHaveLength(1);
    }
    expect(byName("config")[0]!.level).toBe("warn");
    expect(byName("web")[0]!.level).toBe("warn");
    expect(byName("host-auth")[0]!.level).toBe("warn");
  });

  it("fails when the daemon cannot be reached", async () => {
    const tmp = tempDir(cleanup, "cafe-doc-");
    const r = await doctor(tmp, join(tmp, "cafe-home"), "127.0.0.1:9", join(tmp, "user-home"));
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/daemon[\s\S]*fail/);
  });

  it("uses the saved config token when CAFE_TOKEN is unset (#52)", async () => {
    const fake = createServer((req, res) => {
      if (req.url !== "/api/health") return res.writeHead(404).end();
      if (req.headers.authorization !== "Bearer t0k") return res.writeHead(401).end();
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ host: "token-checked", isRoot: true, protocolVersion: PROTOCOL_VERSION }));
    });
    await new Promise<void>((ok) => fake.listen(0, "127.0.0.1", () => ok()));
    cleanup.push(() => new Promise<void>((ok) => fake.close(() => ok())));
    const addr = `127.0.0.1:${(fake.address() as { port: number }).port}`;
    const tmp = tempDir(cleanup, "cafe-doc-");
    const home = join(tmp, "cafe-home");
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, "config.yml"), "token: t0k\n");
    const userHome = join(tmp, "user-home");
    mkdirSync(userHome, { recursive: true });

    const r = await new Promise<{ status: number | null; stdout: string }>((done) => {
      const p = spawn(process.execPath, [BIN, "doctor"], {
        cwd: tmp,
        env: { ...process.env, HOME: userHome, CAFE_HOME: home, CAFE_DAEMON: addr, CAFE_TOKEN: undefined },
      });
      let stdout = "";
      p.stdout.on("data", (d) => (stdout += d));
      p.on("close", (status) => done({ status, stdout }));
    });
    expect(r.status, r.stdout).toBe(0);
    expect(r.stdout).toMatch(/ok\s+daemon\s+token-checked/);
  });

  it("reports a /cafe command file it does not own", async () => {
    const root = await startDaemon("root", { mode: "root" });
    cleanup.push(root.stop);
    const tmp = tempDir(cleanup, "cafe-doc-");
    const cwd = join(tmp, "work");
    const home = join(tmp, "cafe-home");
    const userHome = join(tmp, "user-home");
    mkdirSync(cwd, { recursive: true });
    mkdirSync(home, { recursive: true });
    mkdirSync(join(userHome, ".claude/commands"), { recursive: true });
    writeFileSync(join(cwd, ".cafe"), "name: widgets\ndescription: answers widget questions\n");
    const own = join(userHome, ".claude/commands/cafe.md");
    writeFileSync(own, "my command");

    const r = await doctor(cwd, home, root.addr, userHome);
    expect(r.stdout).toContain("/cafe");
    expect(r.stdout).toContain("not managed by cafe");
    expect(r.stdout).toContain("cafe commands install --agent claude --force");
    expect(readFileSync(own, "utf8")).toBe("my command");
  });
});

describe("headless runtime freshness (#347)", () => {
  const script = '#!/bin/sh\nprintf "runtime-ready\\n"\nwhile IFS= read -r line; do :; done\n';

  async function runningRuntime(cwd: string, agent: string, ...runtimePaths: string[]) {
    writeFileSync(join(cwd, ".cafe"), "name: runtime-test\n");
    cleanup.push(() => vi.unstubAllEnvs());
    vi.stubEnv("PATH", [...runtimePaths, "/usr/bin", "/bin"].join(delimiter));
    const d = await startDaemon("runtime-doctor", { mode: "root", noSupervisor: false });
    cleanup.push(d.stop);
    vi.stubEnv("PATH", "");
    const sup = d.daemon.supervisor!;
    const [worker] = sup.start({ dir: cwd, bin: agent, access: "workspace-write" });
    await waitFor(() => existsSync(worker!.log) && readFileSync(worker!.log, "utf8").includes("runtime-ready"));
    const userHome = tempDir(cleanup, "cafe-doc-user-");
    const checks = async () => {
      const result = await doctor(cwd, d.home, d.addr, userHome, "--json");
      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
      return (JSON.parse(result.stdout) as { checks: import("../packages/cli/src/doctor.ts").DoctorCheck[] }).checks;
    };
    return { checks, worker, sup };
  }

  it("does not assume which launcher ran when two PATH candidates appear runnable", async () => {
    const cwd = tempDir(cleanup, "cafe-doc-runtime-");
    const first = join(cwd, "first", "pi");
    mkdirSync(join(cwd, "first"));
    mkdirSync(join(cwd, "second"));
    // On Linux the guard's PATH lookup can skip this executable when its interpreter is missing.
    writeFileSync(first, process.platform === "linux" ? `#!${join(cwd, "missing-interpreter")}\n` : script, { mode: 0o755 });
    writeFileSync(join(cwd, "second", "pi"), script, { mode: 0o755 });
    const { checks } = await runningRuntime(cwd, "pi", "first", "second");
    writeFileSync(`${first}.new`, script, { mode: 0o755 });
    renameSync(`${first}.new`, first);
    expect((await checks()).find((c) => c.name === "runtime freshness")).toBeUndefined();
  });

  it.each([
    { agent: "pi", pkg: "@earendil-works/pi-coding-agent", entry: "dist/bundle/cli.js", chunks: "dist/bundle/chunks", wrapper: false },
    { agent: "omp", pkg: "@oh-my-pi/pi-coding-agent", entry: "dist/cli.js", chunks: undefined, wrapper: false },
    { agent: "omp", pkg: "@oh-my-pi/pi-coding-agent", entry: "dist/cli.js", chunks: undefined, wrapper: true },
  ])("warns on $agent runtime changes (wrapper: $wrapper) without restarting", async ({ agent, pkg, entry, chunks, wrapper }) => {
    const cwd = tempDir(cleanup, "cafe-doc-runtime-");
    const pkgDir = join(cwd, "node_modules", pkg);
    const runtimePath = join(pkgDir, wrapper ? "omp" : entry);
    const runtimeBin = join(cwd, "runtime-bin");
    mkdirSync(resolve(runtimePath, ".."), { recursive: true });
    mkdirSync(runtimeBin);
    writeFileSync(runtimePath, script, { mode: 0o755 });
    const manifest = join(pkgDir, "package.json");
    const writeManifest = (version: string) => writeFileSync(manifest, JSON.stringify({ name: pkg, version, bin: { [agent]: entry } }));
    writeManifest("1.0.0");
    symlinkSync(runtimePath, join(runtimeBin, agent));
    if (chunks) {
      mkdirSync(join(pkgDir, chunks));
      writeFileSync(join(pkgDir, chunks, "chunk-old.js"), "old\n");
    }
    // The daemon uses a relative PATH entry, resolved in the worker's cwd, not the CLI's PATH.
    const { checks, worker, sup } = await runningRuntime(cwd, agent, "runtime-bin");
    expect((await checks()).find((c) => c.name === "runtime freshness")).toBeUndefined();

    // A new non-runtime file can change the package root's timestamps without changing its code.
    writeFileSync(join(pkgDir, "unrelated.txt"), "local note\n");
    expect((await checks()).find((c) => c.name === "runtime freshness")).toBeUndefined();
    if (wrapper) {
      // This manifest does not name the launched executable, even though the package name matches.
      writeManifest("2.0.0");
      expect((await checks()).find((c) => c.name === "runtime freshness")).toBeUndefined();
    }
    if (chunks) {
      renameSync(join(pkgDir, chunks, "chunk-old.js"), join(pkgDir, chunks, "chunk-new.js"));
    } else {
      // Simulate atomic replacement while preserving the exact version and executable contents.
      writeFileSync(`${runtimePath}.new`, script, { mode: 0o755 });
      renameSync(`${runtimePath}.new`, runtimePath);
    }
    const changed = (await checks()).filter((c) => c.name === "runtime freshness");
    expect(changed).toEqual([expect.objectContaining({
      level: "warn", detail: expect.stringMatching(new RegExp(`${agent} ${wrapper || !chunks ? "executable" : "package"}.*changed.*may`)), next: expect.stringContaining("cafe daemon restart"),
    })]);
    expect(changed[0]?.detail).not.toContain(pkgDir);
    expect(sup.list()[0]).toMatchObject({ pid: worker!.pid, restarts: 0, running: true });
  });
});

// #81A: `cafe doctor` said nothing about TLS, so "connected, but in plaintext" could not be seen.
describe("cafe doctor reports TLS (#81A)", () => {
  function dirs() {
    const tmp = tempDir(cleanup, "cafe-doc-tls-");
    const cwd = join(tmp, "work");
    const userHome = join(tmp, "user-home");
    mkdirSync(cwd, { recursive: true });
    mkdirSync(userHome, { recursive: true });
    return { tmp, cwd, userHome };
  }

  it("shows the TLS port and leaf lifetime of a TLS daemon", async () => {
    const root = await startDaemon("root", { mode: "root", config: { security: { mode: "tls", tls: { port: 0 } } } });
    cleanup.push(root.stop);
    const { tmp, cwd, userHome } = dirs();
    const r = await doctor(cwd, join(tmp, "cafe-home"), root.addr, userHome);
    expect(r.stdout).toMatch(new RegExp(`tls\\s+on :${root.server.tlsPort}`));
    expect(r.stdout).toMatch(/leaf valid \d+ more days/);
  });

  it("says TLS is off instead of staying silent", async () => {
    const root = await startDaemon("root", { mode: "root" });
    cleanup.push(root.stop);
    const { tmp, cwd, userHome } = dirs();
    const r = await doctor(cwd, join(tmp, "cafe-home"), root.addr, userHome);
    expect(r.stdout).toMatch(/tls\s+TLS is off/);
  });
});

describe("cafe daemon status shows TLS (#81A)", () => {
  it("prints the TLS port and whether daemon links use wss", async () => {
    const root = await startDaemon("root", { mode: "root", config: { security: { mode: "tls", tls: { port: 0 } } } });
    cleanup.push(root.stop);
    const tmp = tempDir(cleanup, "cafe-status-tls-");
    const r = await new Promise<{ stdout: string }>((done) => {
      const p = spawn(process.execPath, [BIN, "daemon", "status"], { env: { ...process.env, CAFE_HOME: tmp, CAFE_DAEMON: root.addr, CAFE_TOKEN: "t0k" } });
      let stdout = "";
      p.stdout.on("data", (d) => (stdout += d));
      p.on("close", () => done({ stdout }));
    });
    expect(r.stdout).toMatch(new RegExp(`tls:\\s+on :${root.server.tlsPort} \\(daemon links use wss\\)`));
  });
});

// TLS invariant: the CLI never talks to the Root in plaintext. With TLS on, `cafe doctor` reports the
// hub as the local daemon sees it (it holds the wss uplink) instead of dialling http://<root> with the token.
describe("cafe doctor on a TLS machine", () => {
  async function fakeRoot() {
    const hits: string[] = [];
    const fake = createServer((req, res) => {
      hits.push(`${req.url} ${req.headers.authorization ?? ""}`);
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ host: "root", isRoot: true }));
    });
    await new Promise<void>((ok) => fake.listen(0, "127.0.0.1", () => ok()));
    cleanup.push(() => new Promise<void>((ok) => fake.close(() => ok())));
    return { hits, port: (fake.address() as { port: number }).port };
  }
  function tlsHome(rootPort: number) {
    const tmp = tempDir(cleanup, "cafe-doc-tls-");
    const home = join(tmp, "cafe-home");
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, "config.yml"), `port: 0\nroot: 127.0.0.1:${rootPort}\ntoken: t0k\nsecurity:\n  mode: tls\n`);
    const userHome = join(tmp, "user-home");
    mkdirSync(userHome, { recursive: true });
    return { tmp, home, userHome };
  }

  it("reports the hub from the daemon's view and never sends the token to the Root in plaintext", async () => {
    const root = await fakeRoot();
    const { tmp, home, userHome } = tlsHome(root.port);
    const local = createServer((req, res) => {
      const body = req.url === "/api/health"
        ? { host: "child", protocolVersion: PROTOCOL_VERSION, isRoot: false, rootOnline: false, rootExpected: true }
        : [];
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
    });
    await new Promise<void>((ok) => local.listen(0, "127.0.0.1", () => ok()));
    cleanup.push(() => new Promise<void>((ok) => local.close(() => ok())));
    const addr = `127.0.0.1:${(local.address() as { port: number }).port}`;
    const r = await doctor(tmp, home, addr, userHome);
    expect(root.hits).toEqual([]);
    expect(r.stdout).toMatch(/warn\s+root\s+hub unreachable/);
  });

  it("says it cannot check the hub while the daemon is down, still without dialling it", async () => {
    const root = await fakeRoot();
    const { tmp, home, userHome } = tlsHome(root.port);
    const r = await doctor(tmp, home, "127.0.0.1:1", userHome);
    expect(root.hits).toEqual([]);
    expect(r.stdout).toMatch(/root\s+.*daemon is not running/);
  });

  it("shows the plaintext links a TLS hub refused (#89)", async () => {
    const root = await startDaemon("root", { mode: "root", config: { security: { mode: "tls", tls: { port: 0 } } } });
    cleanup.push(root.stop);
    const child = await startDaemon("oldbox", { config: { root: root.addr } });
    cleanup.push(child.stop);
    const until = Date.now() + 10_000;
    while (!root.daemon.tlsStatus().refused && Date.now() < until) await new Promise((r) => setTimeout(r, 100));
    const tmp = tempDir(cleanup, "cafe-doc-");
    const userHome = join(tmp, "user-home");
    mkdirSync(userHome, { recursive: true });
    const r = await doctor(tmp, join(tmp, "cafe-home"), root.addr, userHome);
    expect(r.stdout).toMatch(/fail\s+tls-links\s+refusing plaintext links from oldbox/);
    expect(r.status).toBe(1);
  });
});
