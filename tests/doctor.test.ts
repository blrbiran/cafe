import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startDaemon } from "./helpers.ts";
import { doctorSummary } from "../packages/cli/src/doctor.ts";

const BIN = resolve(import.meta.dirname, "../packages/cli/bin/cafe.js");
const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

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
    const tmp = mkdtempSync(join(tmpdir(), "cafe-doc-"));
    cleanup.push(() => rmSync(tmp, { recursive: true, force: true }));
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
    const cwd = mkdtempSync(join(tmpdir(), "cafe-team-doc-"));
    cleanup.push(() => rmSync(cwd, { recursive: true, force: true }));
    writeFileSync(join(cwd, ".cafe"), "name: widgets\nteam:\n  members:\n    - { name: lead, duty: orchestrator }\n    - { name: reviewer }\n");
    const nested = join(cwd, "docs");
    mkdirSync(nested);
    const r = await doctor(nested, root.home, root.addr, cwd, "--json");
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout).checks).toContainEqual(expect.objectContaining({
      name: "identity", level: "ok", detail: expect.stringMatching(/widgets.*2 members/), next: `cafe team status --dir '${realpathSync(cwd)}'`,
    }));
  });

  it("tells a directory without .cafe to run cafe init", async () => {
    const root = await startDaemon("root", { mode: "root" });
    cleanup.push(root.stop);
    const tmp = mkdtempSync(join(tmpdir(), "cafe-doc-"));
    cleanup.push(() => rmSync(tmp, { recursive: true, force: true }));
    const cwd = join(tmp, "work");
    const userHome = join(tmp, "user-home");
    mkdirSync(cwd, { recursive: true });
    mkdirSync(userHome, { recursive: true });

    const r = await doctor(cwd, join(tmp, "cafe-home"), root.addr, userHome);
    expect(r.stdout).toContain("cafe init");
  });

  it("warns when the running daemon does not advertise features (v4-12)", async () => {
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

    const tmp = mkdtempSync(join(tmpdir(), "cafe-doc-"));
    cleanup.push(() => rmSync(tmp, { recursive: true, force: true }));
    const cwd = join(tmp, "work");
    const home = join(tmp, "cafe-home");
    const userHome = join(tmp, "user-home");
    mkdirSync(cwd, { recursive: true });
    mkdirSync(home, { recursive: true });
    mkdirSync(userHome, { recursive: true });
    writeFileSync(join(cwd, ".cafe"), "name: widgets\ndescription: answers widget questions\n");

    const r = await doctor(cwd, home, addr, userHome);
    expect(r.stdout).toContain("does not advertise features");
  });

  // #262: the CLI used to forward only tls/tls-links/barista/root from /api/doctor and drop every
  // other check, so a stale Web build or a pending config printed "all checks passed". Every daemon
  // check must appear (de-duplicated by name, the more severe one winning).
  it("forwards every daemon check instead of whitelisting a few (#262)", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cafe-doc-"));
    cleanup.push(() => rmSync(tmp, { recursive: true, force: true }));
    const home = join(tmp, "cafe-home");
    mkdirSync(home, { recursive: true });
    // A daemon that reports what the CLI cannot compute locally: a pending config change and a stale
    // Web build. Neither name is in the old whitelist, so both used to vanish.
    const fake = createServer((req, res) => {
      res.setHeader("content-type", "application/json");
      if ((req.url ?? "").startsWith("/api/health")) {
        return res.end(JSON.stringify({ ok: true, host: "hub", version: "0.2.0", isRoot: true, features: [] }));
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
    const tmp = mkdtempSync(join(tmpdir(), "cafe-doc-"));
    cleanup.push(() => rmSync(tmp, { recursive: true, force: true }));
    const r = await doctor(tmp, join(tmp, "cafe-home"), "127.0.0.1:9", join(tmp, "user-home"));
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/daemon[\s\S]*fail/);
  });

  it("uses the saved config token when CAFE_TOKEN is unset (#52)", async () => {
    const local = await startDaemon("child");
    cleanup.push(local.stop);
    // A fake Root that only answers with the saved token; the real root check would 401 without it.
    const fake = createServer((req, res) => {
      if (req.headers.authorization === "Bearer t0k") {
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ host: "root", isRoot: true, version: "0.1.3" }));
      } else {
        res.writeHead(401, { "content-type": "application/json" }).end("{}");
      }
    });
    await new Promise<void>((ok) => fake.listen(0, "127.0.0.1", () => ok()));
    cleanup.push(() => new Promise<void>((ok) => fake.close(() => ok())));
    const port = (fake.address() as { port: number }).port;
    const tmp = mkdtempSync(join(tmpdir(), "cafe-doc-"));
    cleanup.push(() => rmSync(tmp, { recursive: true, force: true }));
    const home = join(tmp, "cafe-home");
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, "config.yml"), `port: 0\nroot: 127.0.0.1:${port}\ntoken: t0k\nsecurity:\n  mode: plaintext\n`);
    const userHome = join(tmp, "user-home");
    mkdirSync(userHome, { recursive: true });

    const r = await new Promise<{ status: number | null; stdout: string }>((done) => {
      const p = spawn(process.execPath, [BIN, "doctor"], {
        cwd: tmp,
        env: { ...process.env, HOME: userHome, CAFE_HOME: home, CAFE_DAEMON: local.addr },
      });
      let stdout = "";
      p.stdout.on("data", (d) => (stdout += d));
      p.on("close", (status) => done({ status, stdout }));
    });
    expect(r.status, r.stdout).toBe(0);
    expect(r.stdout).toMatch(/ok\s+root\s+127\.0\.0\.1/);
  });

  it("reports a /cafe command file it does not own", async () => {
    const root = await startDaemon("root", { mode: "root" });
    cleanup.push(root.stop);
    const tmp = mkdtempSync(join(tmpdir(), "cafe-doc-"));
    cleanup.push(() => rmSync(tmp, { recursive: true, force: true }));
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

// #81A: `cafe doctor` said nothing about TLS, so "connected, but in plaintext" could not be seen.
describe("cafe doctor reports TLS (#81A)", () => {
  function dirs() {
    const tmp = mkdtempSync(join(tmpdir(), "cafe-doc-tls-"));
    cleanup.push(() => rmSync(tmp, { recursive: true, force: true }));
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
    const tmp = mkdtempSync(join(tmpdir(), "cafe-status-tls-"));
    cleanup.push(() => rmSync(tmp, { recursive: true, force: true }));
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
    const tmp = mkdtempSync(join(tmpdir(), "cafe-doc-tls-"));
    cleanup.push(() => rmSync(tmp, { recursive: true, force: true }));
    const home = join(tmp, "cafe-home");
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, "config.yml"), `port: 0\nroot: 127.0.0.1:${rootPort}\ntoken: t0k\nsecurity:\n  mode: tls\n`);
    const userHome = join(tmp, "user-home");
    mkdirSync(userHome, { recursive: true });
    return { tmp, home, userHome };
  }

  it("reports the hub from the daemon's view and never sends the token to the Root in plaintext", async () => {
    const local = await startDaemon("child");
    cleanup.push(local.stop);
    const root = await fakeRoot();
    const { tmp, home, userHome } = tlsHome(root.port);
    const r = await doctor(tmp, home, local.addr, userHome);
    expect(root.hits).toEqual([]);
    expect(r.stdout).toMatch(/root\s+hub offline/);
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
    const tmp = mkdtempSync(join(tmpdir(), "cafe-doc-"));
    cleanup.push(() => rmSync(tmp, { recursive: true, force: true }));
    const userHome = join(tmp, "user-home");
    mkdirSync(userHome, { recursive: true });
    const r = await doctor(tmp, join(tmp, "cafe-home"), root.addr, userHome);
    expect(r.stdout).toMatch(/fail\s+tls-links\s+refusing plaintext links from oldbox/);
    expect(r.status).toBe(1);
  });
});
