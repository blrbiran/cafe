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

export function callerDefaults(env: Env = process.env): CallerDefaults {
  const waitTimeoutMs = Number(env.CAFE_TEST_AGENT_WAIT_MS) || AGENT_WAIT_MS;
  // Codex sets CODEX_THREAD_ID for every command it runs (CLI, desktop app, IDE; verified on 0.176.1).
  if (env.CODEX_THREAD_ID) return { origin: "agent", as: "codex", waitTimeoutMs, handBackOnQuestion: true };
  // Claude Code sets CLAUDECODE=1 in its Bash tool.
  if (env.CLAUDECODE === "1") return { origin: "agent", as: "claude-code", waitTimeoutMs, handBackOnQuestion: true };
  return { origin: "human", as: "cli" };
}

/** The variables `callerDefaults` reads. Only these are markers; the rest (CODEX_HOME, provider settings) is user config. */
const AGENT_HOST_MARKERS = ["CODEX_THREAD_ID", "CLAUDECODE"] as const;

/**
 * A daemon spawned by an agent's first `cafe ask` must not pass the host's markers to the workers it
 * runs, or their own `cafe` calls would be labelled as that host.
 */
export function daemonSpawnEnv(env: Env = process.env): Env {
  const out: Env = { ...env };
  for (const key of AGENT_HOST_MARKERS) delete out[key];
  return out;
}
