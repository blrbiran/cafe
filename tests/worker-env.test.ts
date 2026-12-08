import { describe, expect, it } from "vitest";
import { sanitizedEnv, workerBaseEnv, workerEnv } from "../packages/daemon/src/proc/worker-env.ts";

/**
 * Round 92 (#319 v9 E1): the supervisor's three environments, pinned before anyone narrows them.
 * User decision (2026-12-08): a supervised worker inherits the person's whole development
 * environment; an unverified binary gets a fixed allow-list.
 */
const person: NodeJS.ProcessEnv = {
  PATH: "/usr/bin", LANG: "zh_CN.UTF-8", TMPDIR: "/tmp/x", HOME: "/Users/p", SHELL: "/bin/zsh",
  ANTHROPIC_API_KEY: "sk-a", HTTPS_PROXY: "http://proxy", SSH_AUTH_SOCK: "/tmp/ssh", NVM_DIR: "/Users/p/.nvm",
  CAFE_TOKEN: "person-token", CAFE_PROBE: "1", CAFE_PROBE_OUT: "/tmp/out",
};

describe("worker environments (#319 v9 E1)", () => {
  it("gives an unverified binary only the allow-list, with HOME inside cafe's home", () => {
    const env = sanitizedEnv("/cafe", person);
    expect(Object.keys(env).sort()).toEqual(["HOME", "LANG", "PATH", "PI_OFFLINE", "TMPDIR", "XDG_CACHE_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME"]);
    expect(env.HOME).toBe("/cafe");
    expect(env.CAFE_TOKEN).toBeUndefined();
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
  });

  it("passes the person's whole environment to a worker, with cafe's variables on top", () => {
    const base = workerBaseEnv({ addr: "127.0.0.1:4777", token: "daemon-token", graceMs: 5000 }, person);
    const env = workerEnv(base, { CAFE_AGENT_RESUME_FILE: "/cafe/agent-identities/x.json" });
    for (const key of ["PATH", "LANG", "HOME", "SHELL", "ANTHROPIC_API_KEY", "HTTPS_PROXY", "SSH_AUTH_SOCK", "NVM_DIR"]) expect(env[key], key).toBe(person[key]);
    expect(env).toMatchObject({ CAFE_DAEMON: "127.0.0.1:4777", CAFE_TOKEN: "daemon-token", CAFE_HEADLESS: "1", CAFE_GUARD_FD: "3", CAFE_GUARD_GRACE_MS: "5000", CAFE_AGENT_RESUME_FILE: "/cafe/agent-identities/x.json" });
  });

  it("does not leak the person's own CAFE_TOKEN when the daemon has none (review M2)", () => {
    // `CAFE_TOKEN: undefined` overrides the inherited value and spawn drops it. A tidy-looking
    // `...(token ? { CAFE_TOKEN: token } : {})` would pass the person's token to the worker instead.
    const env = workerEnv(workerBaseEnv({ addr: "a", token: undefined, graceMs: 1 }, person), {});
    expect(env.CAFE_TOKEN).toBeUndefined();
  });

  it("never turns a production worker into a probe, whoever set the switch", () => {
    const base = workerBaseEnv({ addr: "a", token: undefined, graceMs: 1 }, person);
    const env = workerEnv(base, { CAFE_PROBE: "1", CAFE_PROBE_OUT: "/x" });
    expect("CAFE_PROBE" in env).toBe(false);
    expect("CAFE_PROBE_OUT" in env).toBe(false);
  });

  it("lets a worker's own variables win over the daemon-wide base", () => {
    const base = workerBaseEnv({ addr: "a", token: "t", graceMs: 1 }, { CAFE_TEAM_MEMBER: "stale" });
    expect(workerEnv(base, { CAFE_TEAM_MEMBER: "dev" }).CAFE_TEAM_MEMBER).toBe("dev");
  });
});
