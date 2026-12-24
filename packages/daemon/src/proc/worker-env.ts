/**
 * Round 92 (#319 v9 E1): the environment the supervisor hands a Barista, built in one place. The user
 * decided (2026-12-08) that a worker inherits the person's whole development environment (model
 * credentials, proxies, SSH agent, toolchains): an allow-list cannot know what an agent's shell
 * needs. cafe adds its own variables on top.
 *
 * User decision b (2026-12-08, docs/superpowers/specs/2026-12-08-worker-credential-design.md): a
 * worker gets no daemon token (every worker call is loopback, where none is checked) and never
 * inherits another process's cafe identity variables. This is hygiene, not isolation: the token is
 * still readable over loopback and from the person's config file.
 */

/**
 * cafe variables that say who or what a process is. A worker never inherits them from the daemon's
 * environment; the supervisor sets the ones a worker owns (team member, roster, resume file).
 */
export const WORKER_IDENTITY_VARS = [
  "CAFE_TOKEN",
  "CAFE_TEAM_DIR",
  "CAFE_TEAM_MEMBER",
  "CAFE_TEAM_LAUNCH_SPEC",
  "CAFE_AGENT_RESUME_FILE",
  "CAFE_AGENT_DIR",
  "CAFE_READONLY_TOOLS",
  "CAFE_RELOADS",
  "CAFE_VIA",
  "CAFE_ATTACH",
  "CAFE_DECLINE",
  "CAFE_FILE_NAME",
  "CAFE_CONNECTOR_KEY",
  "CAFE_CONNECTOR_NAME",
  "CAFE_CONNECTOR_STATE",
  "CAFE_CONNECTOR_CONFIG",
  "CAFE_CONNECTOR_SKIP_RUNTIME",
] as const;

/** The daemon-wide part of every worker's environment, captured once when the supervisor starts. */
export function workerBaseEnv(daemon: { addr: string; graceMs: number }, from: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...from,
    CAFE_DAEMON: daemon.addr,
    CAFE_HEADLESS: "1",
    CAFE_GUARD_FD: "3",
    CAFE_GUARD_GRACE_MS: String(daemon.graceMs),
  };
  for (const name of WORKER_IDENTITY_VARS) delete env[name];
  return env;
}

/** One worker's environment: the base and this worker's own variables. */
export function workerEnv(base: NodeJS.ProcessEnv, own: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...base, ...own };
}
