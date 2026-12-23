// Round 165: the machine that creates the first invitation becomes the hub (spec
// docs/superpowers/specs/2026-12-20-cafe-hub-by-invite-design.md). Real CLI processes and real
// daemons in scratch Homes on free ports; discovery off.
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse, stringify } from "yaml";
import { tempDir, useCleanup } from "./helpers.ts";

const BIN = resolve(import.meta.dirname, "../packages/cli/bin/cafe.js");
const cleanup = useCleanup();

async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const port = (s.address() as { port: number }).port;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

async function scratch(extra: Record<string, unknown> = {}): Promise<string> {
  const home = tempDir(cleanup, "cafe-hub-invite-");
  writeFileSync(join(home, "config.yml"), stringify({ host: "desk", port: await freePort(), discovery: false, security: { mode: "tls", tls: { port: await freePort() } }, ...extra }));
  cleanup.push(() => {
    // The PID first: a test that moved the port in config.yml leaves `daemon stop` aiming elsewhere,
    // and a daemon whose Home is then removed would run on forever (Round 172: 1 leak per full run).
    let pid = 0;
    try { pid = Number(readFileSync(join(home, "daemon.lock"), "utf8")); } catch { /* not running */ }
    cafe(home, "daemon", "stop");
    try { if (pid > 0) process.kill(pid); } catch { /* already gone */ }
  });
  return home;
}

function cafe(home: string, ...args: string[]) {
  return spawnSync(process.execPath, [BIN, ...args], {
    env: { ...process.env, CAFE_HOME: home, CAFE_DAEMON: "", CAFE_TOKEN: "", CAFE_DISCOVERY: "0" }, encoding: "utf8", timeout: 30_000,
  });
}

const mode = (home: string) => parse(readFileSync(join(home, "config.yml"), "utf8")).mode;
const health = async (home: string) => {
  const port = parse(readFileSync(join(home, "config.yml"), "utf8")).port;
  return await (await fetch(`http://127.0.0.1:${port}/api/health`, { headers: { connection: "close" } })).json() as { isRoot: boolean; pid: number };
};

describe("cafe host invite makes the inviting machine the hub", () => {
  it("restarts a running plain daemon as the Root, says so, and prints the invitation", async () => {
    const home = await scratch();
    expect(cafe(home, "daemon", "start").status).toBe(0);
    const before = await health(home);
    const r = cafe(home, "host", "invite", "--name", "laptop");
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
    expect(r.stdout.split("\n")[0]).toMatch(/^this machine is now the hub \(the Root\) of its network \(mode: root in config\.yml; its daemon was restarted\)/);
    expect(r.stdout).toContain("cafe connect ");
    expect(mode(home)).toBe("root");
    const after = await health(home);
    expect(after.pid).not.toBe(before.pid);
    expect(after.isRoot).toBe(true);
    // A second invitation does not restart anything or repeat the line.
    const again = cafe(home, "--json", "host", "invite", "--name", "laptop2");
    expect(JSON.parse(again.stdout).becameRoot).toBeUndefined();
    expect((await health(home)).pid).toBe(after.pid);
  }, 60_000);

  it("rejects a plaintext invite before promoting or starting the Home", async () => {
    const home = await scratch({ security: { mode: "plaintext" } });
    const path = join(home, "config.yml");
    const before = readFileSync(path, "utf8");
    const result = cafe(home, "--json", "host", "invite", "--name", "laptop");
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({ error: "tls_required", next: expect.stringContaining("security.mode tls") });
    expect(readFileSync(path, "utf8")).toBe(before);
  }, 30_000);

  it("starts the daemon as the Root when none is running", async () => {
    const home = await scratch();
    const r = cafe(home, "--json", "host", "invite", "--name", "laptop");
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout).becameRoot).toBe(true);
    expect(mode(home)).toBe("root");
  }, 60_000);

  it("refuses on a machine set to use another hub, and changes nothing", async () => {
    const home = await scratch({ root: "10.9.9.9:4777" });
    const r = cafe(home, "host", "invite", "--name", "laptop");
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("this machine is set to use the hub at 10.9.9.9:4777");
    expect(r.stderr).toContain("next: run cafe host invite on the machine at 10.9.9.9:4777");
    expect(mode(home)).toBeUndefined();
  }, 30_000);

  it("--replace never promotes: letting a machine back in presumes this machine is already the hub", async () => {
    const home = await scratch();
    const r = cafe(home, "host", "invite", "--replace", "laptop");
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("next: run cafe host invite --replace laptop on the hub");
    expect(mode(home)).toBeUndefined();
  }, 30_000);
});

describe("cafe daemon start --root", () => {
  it("restarts a running plain daemon into the role instead of only saving it (#384)", async () => {
    const home = await scratch();
    expect(cafe(home, "daemon", "start").status).toBe(0);
    const r = cafe(home, "daemon", "start", "--root");
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain("this machine is now the hub");
    expect(r.stdout).toMatch(/\(host desk, root, pid \d+\)/);
    expect((await health(home)).isRoot).toBe(true);
  }, 60_000);
});

describe("undoing the hub", () => {
  it("a TLS Root turned back into a plain daemon does not expect a hub that is itself", async () => {
    const { startDaemon } = await import("./helpers.ts");
    const home = tempDir(cleanup, "cafe-hub-undo-");
    const tls = { security: { mode: "tls", tls: { port: 0 } } };
    const root = await startDaemon("undo-hub", { home, mode: "root", config: tls });
    const id = root.daemon.hostId;
    expect(root.daemon.rootHostId).toBe(id);
    await root.stop();
    const plain = await startDaemon("undo-hub", { home, config: tls });
    cleanup.push(plain.stop);
    expect(plain.daemon.hostId).toBe(id);
    expect(plain.daemon.rootHostId).toBeUndefined();
    expect(plain.daemon.expectsRoot()).toBe(false);
  }, 30_000);
});

// Round 165 walkthrough: `cafe daemon stop` then `cafe agents` started the daemon again, said
// "no agents yet" and sent the person to `cafe init`. A person's stop holds until they start it.
describe("cafe daemon stop holds", () => {
  it("commands that only need a daemon say it is stopped instead of starting it; cafe daemon start clears it", async () => {
    const home = await scratch();
    expect(cafe(home, "daemon", "start").status).toBe(0);
    expect(cafe(home, "daemon", "stop").status).toBe(0);
    const port = parse(readFileSync(join(home, "config.yml"), "utf8")).port;
    for (let i = 0; i < 50 && await fetch(`http://127.0.0.1:${port}/api/health`).then(() => true, () => false); i++) await new Promise((r) => setTimeout(r, 100));
    for (const args of [["agents"], ["ask", "--to", "x", "hi"], ["barista", "list"]]) {
      const r = cafe(home, ...args);
      expect(r.status, args.join(" ")).toBe(1);
      expect(r.stderr).toContain("the cafe daemon is stopped (someone ran cafe daemon stop)\nnext: cafe daemon start");
    }
    // Round 166: under --json the next step is its own field, not a line inside the message.
    const json = cafe(home, "agents", "--json");
    expect(json.status).toBe(1);
    expect(JSON.parse(json.stdout)).toEqual({ error: "daemon_stopped", message: "the cafe daemon is stopped (someone ran cafe daemon stop)", next: "cafe daemon start" });
    expect(await fetch(`http://127.0.0.1:${port}/api/health`).then(() => true, () => false)).toBe(false);
    const started = cafe(home, "daemon", "start");
    expect(started.status).toBe(0);
    expect(started.stderr).toBe("");
    expect(cafe(home, "agents").status).toBe(0);
  }, 60_000);

  it("a command that starts a daemon on the way says so", async () => {
    const home = await scratch();
    const r = cafe(home, "agents");
    expect(r.status).toBe(0);
    expect(r.stderr.replace(/^cafe daemon \(pid \d+\) is still starting…\n/gm, "")).toMatch(/^cafe: the daemon was not running, so it was started \(http:\/\/127\.0\.0\.1:\d+\)\n$/);
  }, 60_000);
});

describe("cafe config set of a restart-only key", () => {
  it("says restart required only while this Home's own daemon runs", async () => {
    const home = await scratch();
    expect(cafe(home, "config", "set", "mode", "daemon").stdout).toContain("(saved; takes effect when the daemon starts)");
    expect(cafe(home, "daemon", "start").status).toBe(0);
    expect(cafe(home, "config", "set", "port", "47999").stdout).toContain("(saved; restart required: cafe daemon restart)");
  }, 60_000);
});
