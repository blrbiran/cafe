/**
 * A failure the CLI has already classified (#382/#387, #383). `code` is what `--json` reports, so a
 * script can branch on `foreign_daemon`, `not_initialized`, `bad_request` or `not_found` instead of
 * parsing a message string.
 */
export class CliError extends Error {
  readonly code: string;
  /** Structured detail (for example the daemon's validation `issues`), reported by `--json`. */
  readonly issues?: unknown;
  constructor(code: string, message: string, issues?: unknown) {
    super(message);
    this.name = "CliError";
    this.code = code;
    this.issues = issues;
  }
}

/** Turn a daemon HTTP error body into one human line, without repeating its code. */
export function formatApiError(body: { error?: unknown; message?: unknown }, status: number): string {
  const code = String(body.error ?? status);
  const message = String(body.message ?? "");
  if (!message) return code;
  return message.startsWith(code) ? message : `${code}: ${message}`;
}
