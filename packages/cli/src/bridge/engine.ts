/** What a bridged Barista may do in its directory (v3-1 Q75). Never full access. */
export type Access = "read-only" | "workspace-write";

export type AgentKind = "codex" | "claude";

export interface TurnRequest {
  /** Full prompt for a fresh session (identity, history, question). */
  prompt: string;
  /** Short prompt used when `resume` continues a session that already holds the earlier turns. */
  followup: string;
  /** External session to continue (Codex thread id, Claude session id). */
  resume?: string;
  /** Nobody will resume this session: free what it holds after the turn. */
  oneShot?: boolean;
  signal: AbortSignal;
  /** Called once the session id is known, before the turn finishes (so a crash mid-turn still resumes). */
  onSession?: (sessionId: string) => void;
}

export interface TurnResult {
  status: "completed" | "interrupted" | "failed";
  text: string;
  sessionId?: string;
  error?: string;
  /** Round 162: the runtime's class of `error` when it gave one (Codex's `codexErrorInfo`). */
  errorKind?: string;
  /**
   * v4-30, Round 161: `false` only when the engine knows no action ran (safe to send again); `true` when
   * one may have (the turn began, a tool ran); omitted when it cannot tell. Carried onto an operational decline.
   */
  started?: boolean;
}

/** One coding agent. A bridge runs one turn at a time; `serve` runs several, each in a session of its own (Codex). */
export interface Engine {
  readonly kind: AgentKind;
  run(req: TurnRequest): Promise<TurnResult>;
  close(): Promise<void>;
}

export interface EngineOptions {
  dir: string;
  access: Access;
  model?: string;
  /** Executable (tests use fakes); defaults to `codex` / `claude`, or CAFE_CODEX_BIN / CAFE_CLAUDE_BIN. */
  bin?: string;
  log?: (msg: string) => void;
}
