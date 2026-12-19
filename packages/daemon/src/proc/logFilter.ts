/**
 * #125: a supervised Pi/OMP worker's stdout is the runtime's RPC stream, not a log. Every
 * `message_update` carries the whole partial message so far (quadratic in the delta count), and
 * `tool_execution_update` repeats growing tool output. Writing those verbatim pushed a worker log
 * to its 16 MiB cap in about 20 minutes, throwing away the useful lines with the noise.
 *
 * This filter is line-oriented: complete lines are parsed, the two streaming types are reduced to
 * their incremental information (the delta, or just the tool identity), frames that repeat what is
 * already logged are reduced to a count or a role (Round 161), and everything else —
 * non-JSON stderr, unknown frames, malformed lines — passes through byte-for-byte. A trailing
 * partial line is buffered until it completes or the caller flushes.
 */
export class WorkerLogFilter {
  private carry = "";
  /** A frame this long is not the runtime's own line framing; stop buffering and pass it through. */
  static readonly MAX_CARRY = 1_048_576;
  /**
   * #362: headless workers inherited global pi extensions that repaint their UI on every tick
   * (`setStatus`/`setWidget`), and those frames were 77–99% of the log bytes, pushing the real
   * transcript out of the 16 MiB single rotation. They carry nothing a headless run can act on.
   * Keep one bounded sample per method per window. Key churn cannot grow the table or bypass the limit.
   */
  static readonly UI_WINDOW_MS = 60_000;
  private readonly now: () => number;
  private ui = new Map<string, { at: number; suppressed: number }>();

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  write(chunk: Buffer | string): string {
    const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
    if (!text) return "";
    const combined = this.carry + text;
    const lastNewline = combined.lastIndexOf("\n");
    if (lastNewline < 0) {
      // An unterminated frame past the cap is not a JSON line we can filter; emit it and reset.
      if (combined.length > WorkerLogFilter.MAX_CARRY) {
        this.carry = "";
        return combined;
      }
      this.carry = combined;
      return "";
    }
    this.carry = combined.slice(lastNewline + 1);
    return this.filterLines(combined.slice(0, lastNewline + 1));
  }

  flush(): string {
    if (!this.carry) return "";
    const rest = this.carry;
    this.carry = "";
    return rest;
  }

  private filterLines(block: string): string {
    let out = "";
    for (const line of block.split("\n")) {
      if (!line) continue;
      const kept = this.filterLine(line);
      if (kept) out += `${kept}\n`;
    }
    return out;
  }

  private filterLine(line: string): string {
    if (line[0] !== "{") return line;
    let frame: unknown;
    try {
      frame = JSON.parse(line);
    } catch {
      return line;
    }
    if (!frame || typeof frame !== "object") return line;
    const f = frame as {
      type?: unknown;
      messageId?: unknown;
      toolCallId?: unknown;
      name?: unknown;
      assistantMessageEvent?: { type?: unknown; delta?: unknown };
    };
    if (f.type === "message_update") {
      const delta = f.assistantMessageEvent?.type === "text_delta" ? f.assistantMessageEvent.delta : undefined;
      return JSON.stringify({
        type: "message_update",
        ...(typeof f.messageId === "string" ? { messageId: f.messageId } : {}),
        ...(typeof delta === "string" ? { delta } : {}),
      });
    }
    // Round 161: a frame that only repeats what the log already has keeps its shape, its array as a count;
    // `message_start` keeps the role (the whole message is logged at its `message_end`).
    const repeated = typeof f.type === "string" ? COUNTED.get(f.type) : undefined;
    if (repeated && Array.isArray((frame as Record<string, unknown>)[repeated])) {
      return JSON.stringify({ ...frame, [repeated]: ((frame as Record<string, unknown>)[repeated] as unknown[]).length });
    }
    if (f.type === "message_start") {
      const role = (frame as { message?: { role?: unknown } }).message?.role;
      return JSON.stringify({ ...frame, message: typeof role === "string" ? { role } : {} });
    }
    if (f.type === "tool_execution_update") {
      return JSON.stringify({
        type: "tool_execution_update",
        ...(typeof f.toolCallId === "string" ? { toolCallId: f.toolCallId } : {}),
        ...(typeof f.name === "string" ? { name: f.name } : {}),
      });
    }
    if (f.type === "extension_ui_request") {
      const ui = f as { method?: unknown; widgetKey?: unknown; statusKey?: unknown; titleKey?: unknown };
      const key = typeof ui.widgetKey === "string" ? ui.widgetKey : typeof ui.statusKey === "string" ? ui.statusKey : typeof ui.titleKey === "string" ? ui.titleKey : undefined;
      // Only the repaint methods: dialogs, `notify` and unknown frames keep their exact text.
      if (typeof ui.method === "string" && UI_REPAINT.has(ui.method)) {
        const at = this.now();
        const seen = this.ui.get(ui.method);
        if (seen && at - seen.at < WorkerLogFilter.UI_WINDOW_MS) {
          seen.suppressed++;
          return "";
        }
        // The count is for the whole method, not any one key. Keep just the first key as a sample.
        const summary = seen?.suppressed
          ? `${JSON.stringify({ type: "extension_ui_request", method: ui.method, suppressedInWindow: seen.suppressed })}\n`
          : "";
        this.ui.set(ui.method, { at, suppressed: 0 });
        return summary + JSON.stringify({ type: "extension_ui_request", method: ui.method, ...(key ? { key: key.slice(0, 120) } : {}) });
      }
    }
    return line;
  }
}

/**
 * Round 161: frames whose big array repeats what is already logged: the command list a runtime prints at
 * every start (65% of a real 18-day log), and the whole run's messages at `agent_end` (each one is already
 * in its `message_end`).
 */
const COUNTED = new Map([["available_commands_update", "commands"], ["agent_end", "messages"]]);

/** #362: UI-only repaint methods a headless worker never displays; see `rpc-ui.ts` FIRE_AND_FORGET. */
const UI_REPAINT = new Set(["setStatus", "setWidget", "setTitle", "set_editor_text"]);