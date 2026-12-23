// #293: a headless pi/omp worker runs in `--mode rpc`, where a dialog (`ctx.ui.select/confirm/input/
// editor`, e.g. an "ask the user" tool) becomes an `extension_ui_request` on stdout and waits for an
// `extension_ui_response` on stdin (omp also sends `form`, #316). Nobody sits at a headless worker, so the request used to wait
// forever while heartbeats kept the Order alive. The supervisor answers each dialog at once with
// `cancelled: true`: the tool returns, the model goes on, and the playbook tells it to ask the person
// through cafe (escalate) instead.

import { StringDecoder } from "node:string_decoder";
import { DIALOG_LIMIT_COMMAND, DIALOG_STEER_TEXT } from "@cafe/protocol";

/**
 * #316: requests that never wait for an answer (pi and omp). Every other `extension_ui_request` with an
 * id blocks until answered: pi's select/confirm/input/editor, omp's `form` (ctx.ui.formDialog, no
 * opt-in) and `ask`, and whatever dialog a later runtime adds. Listing the blocking ones instead let
 * omp's `form` hang a worker with no log line. omp's `cancel` withdraws an earlier request: no answer.
 */
const FIRE_AND_FORGET = new Set(["notify", "setStatus", "setWidget", "setTitle", "set_editor_text", "open_url", "cancel"]);

export interface CancelledDialog { id: string; method: string; title?: string }

/** r53 (r52 review item 11): a model that keeps re-opening dialogs is told to stop, then stopped. */
export const DIALOG_STEER_EVERY = 3;
export const DIALOG_ABORT_AT = 10;
export const DIALOG_WINDOW_MS = 10 * 60_000;
// #303: shared with the pi/omp extension, which must recognise it.
export { DIALOG_STEER_TEXT };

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
  /** #495: the extension was asked to record the limit; its answer releases the abort. */
  private recording = false;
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

  /**
   * Every third cancelled dialog steers the model away; the tenth in the window stops the run. The
   * extension first records the reason on its current Order (#495): the runtimes handle stdin commands
   * concurrently, so the abort waits for that command's response. A run that opens yet another dialog
   * before the response is aborted without it.
   */
  private limit(): void {
    const at = this.now();
    this.recent = [...this.recent.filter((t) => at - t < DIALOG_WINDOW_MS), at];
    const n = this.recent.length;
    if (n >= DIALOG_ABORT_AT) {
      if (this.recording) return this.abort();
      this.recording = true;
      this.respond(`${JSON.stringify({ id: DIALOG_LIMIT_COMMAND, type: "prompt", message: `/${DIALOG_LIMIT_COMMAND} ${n}` })}\n`);
    } else if (n % DIALOG_STEER_EVERY === 0) {
      this.respond(`${JSON.stringify({ type: "steer", message: DIALOG_STEER_TEXT })}\n`);
      this.onLimit("steer", n);
    }
  }

  private abort(): void {
    const n = this.recent.length;
    this.reset();
    this.respond(`${JSON.stringify({ type: "abort" })}\n`);
    this.onLimit("abort", n);
  }

  private reset(): void {
    this.recent = [];
    this.recording = false;
  }

  write(chunk: Buffer | string): void {
    this.buffer += typeof chunk === "string" ? chunk : this.decoder.write(chunk);
    // A single frame can be large (tool output); keep at most 4 MiB of an unterminated line.
    if (this.buffer.length > 4 * 1024 * 1024 && !this.buffer.includes("\n")) this.buffer = "";
    let nl: number;
    while ((nl = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, nl).trim();
      this.buffer = this.buffer.slice(nl + 1);
      // OMP can temporarily end a turn while the same run is waiting for background work.
      // Reset only on the terminal boundary, so that run cannot start its dialog budget over.
      if (line.startsWith('{"type":"agent_end"')) {
        if (this.recent.length) {
          try { if (JSON.parse(line).willContinue !== true) this.reset(); } catch { /* not an end frame */ }
        }
        continue;
      }
      if (this.recording && line.includes(`"${DIALOG_LIMIT_COMMAND}"`)) {
        let frame: { type?: unknown; id?: unknown } | undefined;
        try { frame = JSON.parse(line); } catch { /* not a response */ }
        if (frame?.type === "response" && frame.id === DIALOG_LIMIT_COMMAND) { this.abort(); continue; }
      }
      // Cheap prefilter before JSON.parse: most frames are model output.
      if (!line.startsWith("{") || !line.includes("extension_ui_request")) continue;
      let frame: { type?: unknown; id?: unknown; method?: unknown; title?: unknown };
      try { frame = JSON.parse(line); } catch { continue; }
      if (frame.type !== "extension_ui_request" || typeof frame.id !== "string" || typeof frame.method !== "string" || FIRE_AND_FORGET.has(frame.method)) continue;
      this.respond(`${JSON.stringify({ type: "extension_ui_response", id: frame.id, cancelled: true })}\n`);
      this.onCancel({ id: frame.id, method: frame.method, ...(typeof frame.title === "string" ? { title: frame.title.slice(0, 200) } : {}) });
      this.limit();
    }
  }
}
