/**
 * #125: a supervised Pi/OMP worker's stdout is the runtime's RPC stream, not a log. Every
 * `message_update` carries the whole partial message so far (quadratic in the delta count), and
 * `tool_execution_update` repeats growing tool output. Writing those verbatim pushed a worker log
 * to its 16 MiB cap in about 20 minutes, throwing away the useful lines with the noise.
 *
 * This filter is line-oriented: complete lines are parsed, the two streaming types are reduced to
 * their incremental information (the delta, or just the tool identity), and everything else —
 * non-JSON stderr, unknown frames, malformed lines — passes through byte-for-byte. A trailing
 * partial line is buffered until it completes or the caller flushes.
 */
export class WorkerLogFilter {
  private carry = "";
  /** A frame this long is not the runtime's own line framing; stop buffering and pass it through. */
  static readonly MAX_CARRY = 1_048_576;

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
      out += `${this.filterLine(line)}\n`;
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
    if (f.type === "tool_execution_update") {
      return JSON.stringify({
        type: "tool_execution_update",
        ...(typeof f.toolCallId === "string" ? { toolCallId: f.toolCallId } : {}),
        ...(typeof f.name === "string" ? { name: f.name } : {}),
      });
    }
    return line;
  }
}