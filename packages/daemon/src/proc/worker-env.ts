import { join } from "node:path";

/**
 * Round 92 (#319 v9 E1): every environment the supervisor hands a child process, built in one place.
 *
 * Two kinds, deliberately different:
 *
 * - **`sanitizedEnv`** — for a binary cafe has not verified (the runtime version check and the
 *   isolation probe): a fixed allow-list. No token, no daemon address, no node injection, no user
 *   profile — `HOME` and the XDG directories point into cafe's own home.
 * - **`workerEnv`** — for a supervised Barista. The user decided (2026-12-08) that a worker inherits
 *   the person's whole development environment (model credentials, proxies, SSH agent, toolchains):
 *   an allow-list cannot know what an agent's shell needs. cafe adds its own variables on top and
 *   removes the two probe switches, which must never turn a production worker into a probe.
 *
 * This module is the seam for narrowing what a worker receives (a Barista-scoped credential instead of
 * the daemon token is the open question); until then it is behavior-preserving.
 */

/** A minimal environment for an unverified binary: no token, daemon, node injection or user profile. */
export function sanitizedEnv(home: string, from: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return {
    PATH: from.PATH ?? "",
    ...(from.LANG ? { LANG: from.LANG } : {}),
    ...(from.TMPDIR ? { TMPDIR: from.TMPDIR } : {}),
    ...(from.SYSTEMROOT ? { SYSTEMROOT: from.SYSTEMROOT } : {}),
    HOME: home,
    XDG_CONFIG_HOME: join(home, "xdg_config_home"),
    XDG_CACHE_HOME: join(home, "xdg_cache_home"),
    XDG_DATA_HOME: join(home, "xdg_data_home"),
    XDG_STATE_HOME: join(home, "xdg_state_home"),
    PI_OFFLINE: "1",
  };
}

/** The daemon-wide part of every worker's environment, captured once when the supervisor starts. */
export function workerBaseEnv(daemon: { addr: string; token: string | undefined; graceMs: number }, from: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return {
    ...from,
    CAFE_DAEMON: daemon.addr,
    CAFE_TOKEN: daemon.token,
    CAFE_HEADLESS: "1",
    CAFE_GUARD_FD: "3",
    CAFE_GUARD_GRACE_MS: String(daemon.graceMs),
  };
}

/** One worker's environment: the base, this worker's own variables, and never a probe switch. */
export function workerEnv(base: NodeJS.ProcessEnv, own: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base, ...own };
  // A daemon-level probe switch must never turn a production worker into a probe.
  delete env.CAFE_PROBE;
  delete env.CAFE_PROBE_OUT;
  return env;
}
