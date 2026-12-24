/**
 * Round 160 (spec 2026-12-19 one Customer entry §3.2): who is running this CLI, read once from the
 * environment. MCP used to set these facts implicitly; an agent host's shell now gets the same ones:
 * the ask is recorded as relayed by an agent, labelled with the host, and a wait stops before the
 * host's shell timeout (nothing is cancelled; the output names the `cafe wait` that continues).
 * Explicit flags always win over these defaults.
 */
export const AGENT_WAIT_MS = 100_000;

export interface CallerDefaults {
  origin: "human" | "agent";
  as: string;
  /** Present only for an agent host: how long `ask` / `wait` follow before handing back. */
  waitTimeoutMs?: number;
  /** An agent host has no terminal to answer at: hand a member's question back at once. */
  handBackOnQuestion?: true;
}

type Env = Record<string, string | undefined>;

/**
 * What each agent runtime sets for the commands its shell runs, the most specific first: omp also sets
 * Claude Code's marker. Checked on Codex 0.176.1, omp 19.4.1, pi 1.7.0 and Claude Code 2.1.
 */
const AGENT_HOSTS: ReadonlyArray<{ as: string; marker: string; is?: string }> = [
  { as: "codex", marker: "CODEX_THREAD_ID" },
  { as: "omp", marker: "OMPCODE", is: "1" },
  { as: "pi", marker: "PI_CODING_AGENT" },
  { as: "claude-code", marker: "CLAUDECODE", is: "1" },
];

/** The variables `callerDefaults` reads. Only these are markers; the rest (CODEX_HOME, provider settings) is user config. */
export const AGENT_HOST_MARKERS: readonly string[] = AGENT_HOSTS.map((host) => host.marker);

export function callerDefaults(env: Env = process.env): CallerDefaults {
  const host = AGENT_HOSTS.find(({ marker, is }) => is === undefined ? env[marker] : env[marker] === is);
  if (!host) return { origin: "human", as: "cli" };
  return { origin: "agent", as: host.as, waitTimeoutMs: Number(env.CAFE_TEST_AGENT_WAIT_MS) || AGENT_WAIT_MS, handBackOnQuestion: true };
}

/**
 * A daemon spawned by an agent's first `cafe ask` must not pass the host's markers to the workers it
 * runs, or their own `cafe` calls would be labelled as that host.
 */
export function daemonSpawnEnv(env: Env = process.env): Env {
  const out: Env = { ...env };
  for (const key of AGENT_HOST_MARKERS) delete out[key];
  return out;
}
