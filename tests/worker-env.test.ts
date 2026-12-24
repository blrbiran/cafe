import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { WORKER_IDENTITY_VARS, workerBaseEnv, workerEnv } from "../packages/daemon/src/proc/worker-env.ts";

/**
 * Round 92 (#319 v9 E1): the worker environment, pinned before anyone narrows them.
 * User decision (2026-12-08): a supervised worker inherits the person's whole development
 * environment.
 */
const person: NodeJS.ProcessEnv = {
  PATH: "/usr/bin", LANG: "zh_CN.UTF-8", TMPDIR: "/tmp/x", HOME: "/Users/p", SHELL: "/bin/zsh",
  ANTHROPIC_API_KEY: "sk-a", HTTPS_PROXY: "http://proxy", SSH_AUTH_SOCK: "/tmp/ssh", NVM_DIR: "/Users/p/.nvm",
  CAFE_TOKEN: "person-token",
};

describe("worker environments (#319 v9 E1)", () => {
  it("passes the person's whole environment to a worker, with cafe's variables on top", () => {
    const base = workerBaseEnv({ addr: "127.0.0.1:4777", graceMs: 5000 }, person);
    const env = workerEnv(base, { CAFE_AGENT_RESUME_FILE: "/cafe/agent-identities/x.json" });
    for (const key of ["PATH", "LANG", "HOME", "SHELL", "ANTHROPIC_API_KEY", "HTTPS_PROXY", "SSH_AUTH_SOCK", "NVM_DIR"]) expect(env[key], key).toBe(person[key]);
    expect(env).toMatchObject({ CAFE_DAEMON: "127.0.0.1:4777", CAFE_HEADLESS: "1", CAFE_GUARD_FD: "3", CAFE_GUARD_GRACE_MS: "5000", CAFE_AGENT_RESUME_FILE: "/cafe/agent-identities/x.json" });
  });

  it("gives a worker no token and none of the daemon's own identity variables (decision b)", () => {
    // Every worker call is loopback, where no token is checked; the env copy was only a leak.
    const daemonEnv = { ...person, CAFE_TOKEN: "network-credential", CAFE_TEAM_MEMBER: "lead", CAFE_TEAM_DIR: "/r", CAFE_VIA: "x@y", CAFE_CONNECTOR_KEY: "k", CAFE_READONLY_TOOLS: "read", CAFE_HOME: "/h", CAFE_DISCOVERY: "0" };
    const env = workerEnv(workerBaseEnv({ addr: "a", graceMs: 1 }, daemonEnv), {});
    for (const name of WORKER_IDENTITY_VARS) expect(name in env, name).toBe(false);
    // Tuning and paths are the person's environment (decision a).
    expect(env).toMatchObject({ CAFE_HOME: "/h", CAFE_DISCOVERY: "0" });
  });

  it("classifies every CAFE_* variable the code reads (a new identity variable cannot leak silently)", () => {
    // Literal reads only: a dynamically built name escapes this check (spec §6).
    const INHERITED = new Set(["CAFE_DAEMON", "CAFE_HEADLESS", "CAFE_GUARD_FD", "CAFE_GUARD_GRACE_MS", "CAFE_HOME", "CAFE_HOST_AGENT", "CAFE_DISCOVERY"]);
    const tuning = (n: string) => /_(MS|MAX|BIN|BYTES|FRAMES|TRIES|BACKOFF_MS|MAX_RESTARTS)$/.test(n) || /^CAFE_(NODE|PI_EXTENSION|MDNS_SERVICE|SERVICE_ACCOUNT_HOME|TRIAL_DONE|TEST_[A-Z_]+|SSE_[A-Z_]+|KNOWN_ORDERS_MAX|META_CACHE_MAX)$/.test(n);
    const identity = new Set<string>(WORKER_IDENTITY_VARS);
    const names = new Set<string>();
    const walk = (dir: string): void => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, e.name);
        if (e.isDirectory()) { if (e.name !== "node_modules" && e.name !== "dist") walk(p); continue; }
        if (!/\.tsx?$/.test(e.name)) continue;
        for (const m of readFileSync(p, "utf8").matchAll(/env\.(CAFE_[A-Z_]+)|"(CAFE_[A-Z_]+)"/g)) names.add((m[1] ?? m[2])!);
      }
    };
    const root = join(import.meta.dirname, "..", "packages");
    for (const pkg of readdirSync(root)) { try { walk(join(root, pkg, "src")); } catch { /* no src */ } }
    const unclassified = [...names].filter((n) => !identity.has(n) && !INHERITED.has(n) && !tuning(n));
    expect(unclassified).toEqual([]);
  });

  it("lets a worker's own variables win over the daemon-wide base", () => {
    const base = workerBaseEnv({ addr: "a", graceMs: 1 }, { CAFE_TEAM_MEMBER: "stale" });
    expect(workerEnv(base, { CAFE_TEAM_MEMBER: "dev" }).CAFE_TEAM_MEMBER).toBe("dev");
  });
});
