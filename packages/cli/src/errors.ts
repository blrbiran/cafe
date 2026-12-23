import { CancelLinkedWork } from "@cafe/protocol";

/**
 * A failure the CLI has already classified (#382/#387, #383). `code` is what `--json` reports, so a
 * script can branch on `foreign_daemon`, `not_initialized`, `bad_request` or `not_found` instead of
 * parsing a message string.
 */
export class CliError extends Error {
  readonly code: string;
  /** Structured detail (for example the daemon's validation `issues`), reported by `--json`. */
  readonly issues?: unknown;
  readonly linkedWork?: CancelLinkedWork;
  constructor(code: string, message: string, issues?: unknown, linkedWork?: CancelLinkedWork) {
    super(message);
    this.name = "CliError";
    this.code = code;
    this.issues = issues;
    this.linkedWork = linkedWork;
  }
}

/**
 * Walkthrough P3-1: a failure whose message is already the sentence a person should read (a delivery
 * that reached nobody, a missing question). Text mode prints it without the `code: ` prefix other
 * CliErrors get; `--json` still reports the code in `error`.
 */
export class PlainCliError extends CliError {}

export const parseCancelLinkedWork = (value: unknown) => CancelLinkedWork.safeParse(value).data;

export function cancelLinkedWorkLines(value: unknown): string[] {
  const work = parseCancelLinkedWork(value);
  if (!work) return [];
  const plainId = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
  const lines = work.active.flatMap(({ threadId, orderId, host }) =>
    plainId.test(threadId) && plainId.test(orderId) && /^[a-z0-9._-]{1,128}$/i.test(host)
      ? [`  On ${host}, a local operator can run: cafe cancel ${threadId} --order ${orderId} --operator`]
      : []);
  return [...(work.active.length ? ["  Linked work was last seen still open. Only work known to this Host is listed."] : []), ...lines,
    ...(work.limited ? ["  Some linked work could not be checked here."] : [])];
}

export type AskReceipt = { threadId: string; orderId: string; bodyBytes: number; bodySha256: string };

/** A local routing/wait error after the daemon returned the IDs of an accepted submission. */
export class AskSubmittedError extends Error {
  readonly receipt: AskReceipt;
  constructor(cause: unknown, receipt: AskReceipt) {
    super("ask failed after submission", { cause });
    this.receipt = receipt;
  }
}

/** Separate a daemon's code from the message for both JSON and binary HTTP routes. */
export function apiErrorFields(body: { error?: unknown; message?: unknown } | null | undefined, fallbackCode: string): { code: string; message: string } {
  const code = typeof body?.error === "string" && body.error ? body.error : fallbackCode;
  const message = typeof body?.message === "string" ? body.message : "";
  return { code, message: message.startsWith(`${code}: `) ? message.slice(code.length + 2) : message };
}

/** Turn a daemon HTTP error body into one human line, without repeating its code. */
export function formatApiError(body: { error?: unknown; message?: unknown }, status: number): string {
  const code = String(body.error ?? status);
  const message = String(body.message ?? "");
  if (!message) return code;
  return message.startsWith(code) ? message : `${code}: ${message}`;
}

/** Preserve the scoped diagnostic without treating an arbitrary proxy body as a daemon error. */
export async function orderWaitHttpError(res: Response, context: string): Promise<Error> {
  if (res.status === 400 || res.status === 404) {
    const body = await res.json().catch(() => undefined) as { error?: unknown; message?: unknown } | undefined;
    if (typeof body?.error === "string" && typeof body.message === "string") {
      return Object.assign(new CliError(body.error, apiErrorFields(body, body.error).message), { status: res.status });
    }
  }
  return Object.assign(new Error(`${context}: ${res.status}`), { status: res.status });
}

/**
 * Round 166: under --json the next step is its own field. Only the `next:` line moves; any line after
 * it (a `warning:` an ask collected) stays in the message.
 */
export function splitNext(message: string): { message: string; next?: string } {
  const at = message.indexOf("\nnext: ");
  if (at < 0) return { message };
  const start = at + "\nnext: ".length;
  const end = message.indexOf("\n", start);
  const next = (end < 0 ? message.slice(start) : message.slice(start, end)).trim();
  return { message: message.slice(0, at) + (end < 0 ? "" : message.slice(end)), ...(next ? { next } : {}) };
}
