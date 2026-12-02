// #293: a headless pi/omp worker runs in `--mode rpc`, where a dialog (`ctx.ui.select/confirm/input/
// editor`, e.g. an "ask the user" tool) becomes an `extension_ui_request` on stdout and waits for an
// `extension_ui_response` on stdin. Nobody sits at a headless worker, so the request used to wait
// forever while heartbeats kept the Order alive. The supervisor answers each dialog at once with
// `cancelled: true`: the tool returns, the model goes on, and the playbook tells it to ask the person
// through cafe (escalate) instead.

import { StringDecoder } from "node:string_decoder";

/** Dialog methods that block until answered. Fire-and-forget methods (notify, setStatus, …) are ignored. */
const DIALOGS = new Set(["select", "confirm", "input", "editor"]);

export interface CancelledDialog { id: string; method: string; title?: string }

/** r53 (r52 review item 11): a model that keeps re-opening dialogs is told to stop, then stopped. */
export const DIALOG_STEER_EVERY = 3;
export const DIALOG_ABORT_AT = 10;
export const DIALOG_WINDOW_MS = 10 * 60_000;
export const DIALOG_STEER_TEXT = "Nobody can answer a dialog in this headless session: every dialog you open is answered as cancelled. Stop opening dialogs. If you need a decision from a person, call cafe_ask with escalate: true; otherwise finish with what you know and say what is undecided.";

/** Reads the worker's stdout as JSON lines and answers every blocking dialog as cancelled. */
export class RpcDialogCanceller {
  private buffer = "";
  // A multi-byte character can be split across chunks; decode the stream, not each chunk.
  private readonly decoder = new StringDecoder("utf8");
  private readonly respond: (line: string) => void;
  private readonly onCancel: (d: CancelledDialog) => void;
  private readonly onLimit: (action: "steer" | "abort", count: number) => void;
  private readonly now: () => number;
  /** When recent dialogs were cancelled (within DIALOG_WINDOW_MS). */
  private recent: number[] = [];
  constructor(
    respond: (line: string) => void,
    onCancel: (d: CancelledDialog) => void,
    onLimit: (action: "steer" | "abort", count: number) => void = () => {},
    now: () => number = Date.now,
  ) {
    this.respond = respond;
    this.onCancel = onCancel;
    this.onLimit = onLimit;
    this.now = now;
  }

  /** Every third cancelled dialog steers the model away; the tenth in the window aborts the run. */
  private limit(): void {
    const at = this.now();
    this.recent = [...this.recent.filter((t) => at - t < DIALOG_WINDOW_MS), at];
    const n = this.recent.length;
    if (n >= DIALOG_ABORT_AT) {
      this.recent = [];
      this.respond(`${JSON.stringify({ type: "abort" })}\n`);
      this.onLimit("abort", n);
    } else if (n % DIALOG_STEER_EVERY === 0) {
      this.respond(`${JSON.stringify({ type: "steer", message: DIALOG_STEER_TEXT })}\n`);
      this.onLimit("steer", n);
    }
  }

  write(chunk: Buffer | string): void {
    this.buffer += typeof chunk === "string" ? chunk : this.decoder.write(chunk);
    // A single frame can be large (tool output); keep at most 4 MiB of an unterminated line.
    if (this.buffer.length > 4 * 1024 * 1024 && !this.buffer.includes("\n")) this.buffer = "";
    let nl: number;
    while ((nl = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, nl).trim();
      this.buffer = this.buffer.slice(nl + 1);
      // A run that ended resets the cap: a loop is within one run, and an abort must not land on the
      // next Order because earlier runs each cancelled a few dialogs.
      if (line.startsWith('{"type":"agent_end"')) { this.recent = []; continue; }
      // Cheap prefilter before JSON.parse: most frames are model output.
      if (!line.startsWith("{") || !line.includes("extension_ui_request")) continue;
      let frame: { type?: unknown; id?: unknown; method?: unknown; title?: unknown };
      try { frame = JSON.parse(line); } catch { continue; }
      if (frame.type !== "extension_ui_request" || typeof frame.id !== "string" || typeof frame.method !== "string" || !DIALOGS.has(frame.method)) continue;
      this.respond(`${JSON.stringify({ type: "extension_ui_response", id: frame.id, cancelled: true })}\n`);
      this.onCancel({ id: frame.id, method: frame.method, ...(typeof frame.title === "string" ? { title: frame.title.slice(0, 200) } : {}) });
      this.limit();
    }
  }
}
