import { describe, expect, it } from "vitest";
import { WorkerLogFilter } from "../packages/daemon/src/proc/logFilter.ts";

// #125: pi/omp stream every partial snapshot of a message (`message_update`) and every tool output
// update. Writing each one whole made a single 400-delta answer ~9 MiB and pushed the worker log to
// its cap in ~20 minutes. The filter keeps the information (delta text, event shape) and drops the
// repeated snapshot.

function frame(value: unknown): string {
  return `${JSON.stringify(value)}\n`;
}

describe("worker log filter (#125)", () => {
  it("keeps only the delta of a message_update", () => {
    const filter = new WorkerLogFilter();
    const out: string[] = [];
    let text = "";
    // #125 criterion 3: at least 800 deltas, the size of a long real answer.
    for (let i = 0; i < 800; i++) {
      text += `word${i} `;
      out.push(String(filter.write(Buffer.from(frame({
        type: "message_update",
        messageId: "m1",
        assistantMessageEvent: { type: "text_delta", delta: `word${i} ` },
        // the snapshot grows quadratically in the real stream
        message: { role: "assistant", content: [{ type: "text", text }] },
      })))));
    }
    out.push(String(filter.write(Buffer.from(frame({ type: "message_end", messageId: "m1" })))));
    out.push(String(filter.flush()));
    const log = out.join("");
    const lines = log.trim().split("\n");
    expect(lines).toHaveLength(801);
    const first = JSON.parse(lines[0]!);
    expect(first).toMatchObject({ type: "message_update", messageId: "m1", delta: "word0 " });
    expect(lines[0]!.length).toBeLessThan(200);
    // The last frame is untouched.
    expect(JSON.parse(lines.at(-1)!)).toMatchObject({ type: "message_end", messageId: "m1" });
    // And the whole 800-delta stream stays linear and small (the unfiltered snapshots grow O(n²):
    // ~2.5 MiB of text for these 800 deltas).
    expect(Buffer.byteLength(log)).toBeLessThan(800 * 200);
  });

  it("drops repeated tool_execution_update snapshots but keeps the tool identity", () => {
    const filter = new WorkerLogFilter();
    const out = String(filter.write(Buffer.from(frame({ type: "tool_execution_update", toolCallId: "t1", name: "bash", partial: "x".repeat(50_000) }))));
    expect(JSON.parse(out)).toMatchObject({ type: "tool_execution_update", toolCallId: "t1", name: "bash" });
  });

  it("passes non-JSON lines, unknown frames and split lines through unchanged", () => {
    const filter = new WorkerLogFilter();
    const a = filter.write(Buffer.from("plain stderr line\n{\"type\":\"agent_end\","));
    const b = filter.write(Buffer.from("\"timestamp\":1}\n"));
    expect(String(a)).toBe("plain stderr line\n");
    expect(String(b)).toBe("{\"type\":\"agent_end\",\"timestamp\":1}\n");
    expect(String(filter.flush())).toBe("");
  });

  it("does not grow a frame it cannot parse and preserves a trailing partial line on flush", () => {
    const filter = new WorkerLogFilter();
    filter.write(Buffer.from("{not json but a whole line}\n"));
    filter.write(Buffer.from("tail without newline"));
    expect(String(filter.flush())).toBe("tail without newline");
  });

  it("stops buffering an unterminated frame past the cap instead of growing without bound", () => {
    const filter = new WorkerLogFilter();
    const huge = "x".repeat(WorkerLogFilter.MAX_CARRY + 1);
    expect(String(filter.write(Buffer.from(huge)))).toBe(huge);
    expect(String(filter.flush())).toBe("");
  });
});