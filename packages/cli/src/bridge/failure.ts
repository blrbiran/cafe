/**
 * Round 162: why a member's turn failed, said one way for every runtime.
 *
 * Each runtime has its own vocabulary of error classes (Claude Code's `StopFailure` kinds, Codex's
 * `codexErrorInfo`); `transientError` is the one table of the classes that clear on their own. The
 * wording lives only in `stoppedReason`, so a Claude Code session and a Codex member say the same thing
 * for the same situation. The reason is said as the member's session's state, so an asking agent does
 * not try to fix it itself.
 */

export type Runtime = "claude" | "codex";

/** Error classes each runtime documents as passing (load, rate limits, dropped connections). */
const TRANSIENT: Record<Runtime, ReadonlySet<string>> = {
  // Claude Code's types document these as retryable.
  claude: new Set(["rate_limit", "overloaded", "server_error"]),
  // `codex app-server generate-json-schema` (0.176) CodexErrorInfo.
  codex: new Set([
    "rateLimitExceeded",
    "serverOverloaded",
    "internalServerError",
    "flexUnavailable",
    "policyCapacityUnavailable",
    "httpConnectionFailed",
    "responseStreamConnectionFailed",
    "responseStreamDisconnected",
    "responseTooManyFailedAttempts",
    "activeTurnNotSteerable",
  ]),
};

export const transientError = (runtime: Runtime, kind: string): boolean => TRANSIENT[runtime].has(kind);

export interface StoppedReason {
  /** The runtime's class of the error, when it gave one. */
  kind?: string;
  transient?: boolean;
  /** Claude Code's classes are API errors; Codex's also cover the sandbox and policy. */
  api?: boolean;
  /** What the session last showed (its own error message). */
  shown?: string;
  /** The member is a session someone sits at; otherwise it runs in the background. */
  terminal: boolean;
  /** Said when there is no class, e.g. "a refusal" (default "an error"). */
  what?: string;
}

export function stoppedReason(r: StoppedReason): string {
  const fixer = r.terminal ? "that needs someone at its terminal" : "that needs a person to fix its setup";
  const what = r.kind ? `${r.api ? "an API error" : "an error"} (${r.kind}) ${r.transient ? "that may clear on its own" : fixer}` : (r.what ?? "an error");
  const shown = r.shown?.trim();
  if (!shown) return `its session stopped with ${what}${r.kind ? "" : ` (no message; see its ${r.terminal ? "terminal" : "log"})`}`;
  return `its session stopped with ${what}; it last showed: ${shown.length > 240 ? `${shown.slice(0, 239)}…` : shown}`;
}

/** Why an engine's turn failed, for the decline. One wording for every holder of an engine. */
export function turnFailure(agent: "codex" | "claude", r: { error?: string; errorKind?: string }, terminal = false): string {
  return r.errorKind
    ? stoppedReason({ kind: r.errorKind, transient: transientError(agent, r.errorKind), shown: r.error, terminal })
    : `${agent} failed: ${r.error ?? "unknown error"}`;
}

/** Codex's `codexErrorInfo` is a string or a one-key object (`{ httpConnectionFailed: {…} }`); `other` says nothing. */
export function codexErrorKind(info: unknown): string | undefined {
  const kind = typeof info === "string" ? info : info && typeof info === "object" ? Object.keys(info)[0] : undefined;
  return kind && kind !== "other" ? kind : undefined;
}

/**
 * Codex thread items that cannot change anything. Any other item (a command, a file change, a tool or MCP
 * call, a subagent, and any type a later Codex adds) means the turn may have acted.
 */
const PASSIVE_CODEX_ITEMS = new Set(["userMessage", "hookPrompt", "agentMessage", "reasoning", "plan", "contextCompaction"]);

export const codexActed = (types: Iterable<string>): boolean => {
  for (const t of types) if (!PASSIVE_CODEX_ITEMS.has(t)) return true;
  return false;
};
