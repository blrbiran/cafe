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
    const filter = new WorkerLogFilter();    filter.write(Buffer.from("{not json but a whole line}\n"));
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
describe("UI repaint frames are throttled (#362)", () => {
  it("keeps one sample per method per window and counts the rest", () => {
    let now = 1_000;
    const filter = new WorkerLogFilter(() => now);
    let out = "";
    for (let i = 0; i < 100; i++) {
      now += 100; // 100 frames over 10 s, inside one 60 s window
      out += String(filter.write(Buffer.from(frame({ type: "extension_ui_request", id: `u${i}`, method: "setWidget", widgetKey: "background-tasks" }))));
    }
    const kept = out.trim().split("\n").filter(Boolean);
    expect(kept).toHaveLength(1);
    expect(JSON.parse(kept[0]!)).toMatchObject({ type: "extension_ui_request", method: "setWidget", key: "background-tasks" });
    // The next window carries the count of what was dropped, so the flood is still a number.
    now += 61_000;
    const next = String(filter.write(Buffer.from(frame({ type: "extension_ui_request", id: "v", method: "setWidget", widgetKey: "background-tasks" }))));
    const lines = next.trim().split("\n");
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0]!)).toMatchObject({ method: "setWidget", suppressedInWindow: 99 });
  });

  it("keeps blocking dialogs, notify and unknown frames verbatim", () => {
    const filter = new WorkerLogFilter(() => 1_000);
    for (const value of [
      { type: "extension_ui_request", id: "d", method: "select", title: "Pick A or B" },
      { type: "extension_ui_request", id: "n", method: "notify", message: "sixty-five" },
      { type: "extension_ui_request", id: "x", method: "someFutureThing", payload: 1 },
    ]) {
      expect(String(filter.write(Buffer.from(frame(value))))).toBe(frame(value));
    }
  });

  it("bounds log volume even when a runtime invents many repaint keys", () => {
    const filter = new WorkerLogFilter(() => 1_000);
    let kept = "";
    for (let i = 0; i < 500; i++) kept += filter.write(frame({ type: "extension_ui_request", id: `k${i}`, method: "setStatus", statusKey: `key${i}` }));
    expect(kept.trim().split("\n")).toHaveLength(1);
  });
});

// Round 161: a real 18-day headless log was 7.7 MiB, 65% of it `available_commands_update` (the same
// ~57 KB command list at every start) and 7% `agent_end` (every message of the run, already logged one
// by one in `message_end`). They are reduced to a count; the rest of the frame stays.
describe("frames that repeat what the log already has are counted (Round 161)", () => {
  it("counts the command list and the run's messages, keeping the other fields", () => {
    const filter = new WorkerLogFilter();
    const commands = Array.from({ length: 300 }, (_, i) => ({ name: `cmd${i}`, description: "x".repeat(150) }));
    const a = JSON.parse(filter.write(frame({ type: "available_commands_update", commands })));
    expect(a).toEqual({ type: "available_commands_update", commands: 300 });
    const messages = Array.from({ length: 40 }, () => ({ role: "assistant", content: "y".repeat(2000) }));
    const line = filter.write(frame({ type: "agent_end", messages, willRetry: false }));
    expect(JSON.parse(line)).toEqual({ type: "agent_end", messages: 40, willRetry: false });
    expect(line.length).toBeLessThan(100);
  });

  it("keeps only the role of message_start: its message is logged whole at message_end", () => {
    const filter = new WorkerLogFilter();
    const message = { role: "user", content: [{ type: "text", text: "z".repeat(5000) }] };
    expect(JSON.parse(filter.write(frame({ type: "message_start", message })))).toEqual({ type: "message_start", message: { role: "user" } });
    expect(JSON.parse(filter.write(frame({ type: "message_end", message })))).toEqual({ type: "message_end", message });
  });

  it("leaves a frame of those types without the array as it was", () => {
    const filter = new WorkerLogFilter();
    expect(filter.write("{\"type\":\"agent_end\",\"timestamp\":1}\n")).toBe("{\"type\":\"agent_end\",\"timestamp\":1}\n");
  });
});
