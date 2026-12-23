import { describe, expect, it } from "vitest";
import { DIALOG_LIMIT_COMMAND, renderTeamPlaybook } from "@cafe/protocol";
import { DIALOG_STEER_TEXT, RpcDialogCanceller } from "../packages/daemon/src/rpc-ui.ts";

// #293: a headless RPC worker's dialog used to wait forever (heartbeats kept the Order alive).
const recorded = `${JSON.stringify({ id: DIALOG_LIMIT_COMMAND, type: "response", command: "prompt", success: true })}\n`;

describe("headless dialogs are answered as cancelled (#293)", () => {
  const run = (chunks: string[]) => {
    const sent: string[] = [];
    const notes: string[] = [];
    const c = new RpcDialogCanceller((l) => sent.push(l), (d) => notes.push(`${d.method}:${d.title ?? ""}`));
    for (const chunk of chunks) c.write(chunk);
    return { sent: sent.map((l) => JSON.parse(l)), notes };
  };

  it("cancels select/confirm/input/editor, also when a frame arrives in pieces", () => {
    const select = JSON.stringify({ type: "extension_ui_request", id: "a1", method: "select", title: "[A or B] Pick", options: ["A", "B"] });
    const confirm = JSON.stringify({ type: "extension_ui_request", id: "a2", method: "confirm", title: "Go?", message: "" });
    const { sent, notes } = run([`{"type":"message_update"}\n${select.slice(0, 20)}`, `${select.slice(20)}\n${confirm}\n`,
      `${JSON.stringify({ type: "extension_ui_request", id: "a3", method: "input", title: "Name" })}\n${JSON.stringify({ type: "extension_ui_request", id: "a4", method: "editor", title: "Edit" })}\n`]);
    expect(sent.filter((f) => f.type === "extension_ui_response")).toEqual(["a1", "a2", "a3", "a4"].map((id) => ({ type: "extension_ui_response", id, cancelled: true })));
    expect(notes).toEqual(["select:[A or B] Pick", "confirm:Go?", "input:Name", "editor:Edit"]);
  });

  // #316: omp's `form` (ctx.ui.formDialog) blocks until answered too; so would any future dialog.
  it("cancels omp's form and any unknown blocking request, and counts them toward the steer", () => {
    const sent: Array<{ type: string; id?: string; cancelled?: boolean }> = [];
    const notes: string[] = [];
    const limits: string[] = [];
    const c = new RpcDialogCanceller((l) => sent.push(JSON.parse(l)), (d) => notes.push(d.method), (action, n) => limits.push(`${action}:${n}`));
    c.write(`${JSON.stringify({ type: "extension_ui_request", id: "f1", method: "form", html: "<form><input name='x' value='1'></form>" })}\n`);
    c.write(`${JSON.stringify({ type: "extension_ui_request", id: "k1", method: "ask", questions: [] })}\n`);
    c.write(`${JSON.stringify({ type: "extension_ui_request", id: "z1", method: "someFutureDialog" })}\n`);
    expect(sent.filter((f) => f.type === "extension_ui_response")).toEqual(["f1", "k1", "z1"].map((id) => ({ type: "extension_ui_response", id, cancelled: true })));
    expect(notes).toEqual(["form", "ask", "someFutureDialog"]);
    expect(limits).toEqual(["steer:3"]);
  });

  it("steers a model that keeps opening dialogs, then stops the run (r53)", () => {
    const sent: Array<{ type: string; message?: string }> = [];
    const limits: string[] = [];
    let now = 0;
    const c = new RpcDialogCanceller((l) => sent.push(JSON.parse(l)), () => {}, (action, n) => limits.push(`${action}:${n}`), () => now);
    const dialog = (i: number) => `${JSON.stringify({ type: "extension_ui_request", id: `d${i}`, method: "select", title: "Pick" })}\n`;
    for (let i = 1; i <= 10; i++) { now += 1000; c.write(dialog(i)); }
    // #495: the extension records the reason first; its response releases the abort.
    expect(sent.at(-1)).toEqual({ id: DIALOG_LIMIT_COMMAND, type: "prompt", message: `/${DIALOG_LIMIT_COMMAND} 10` });
    expect(limits).toEqual(["steer:3", "steer:6", "steer:9"]);
    c.write(recorded);
    expect(limits).toEqual(["steer:3", "steer:6", "steer:9", "abort:10"]);
    expect(sent.filter((f) => f.type === "steer")).toEqual([{ type: "steer", message: DIALOG_STEER_TEXT }, { type: "steer", message: DIALOG_STEER_TEXT }, { type: "steer", message: DIALOG_STEER_TEXT }]);
    expect(sent.at(-1)).toEqual({ type: "abort" });
    // A run that ends resets the count: two runs with 6 dialogs each never abort.
    limits.length = 0;
    for (let run = 0; run < 2; run++) {
      for (let i = 0; i < 6; i++) { now += 1000; c.write(dialog(100 + run * 10 + i)); }
      c.write(`${JSON.stringify({ type: "agent_end", messages: [] })}\n`);
    }
    expect(limits.filter((l) => l.startsWith("abort"))).toEqual([]);
    // Dialogs spread beyond the window never add up to an abort.
    limits.length = 0;
    for (let i = 11; i <= 30; i++) { now += 5 * 60_000; c.write(dialog(i)); }
    expect(limits.filter((l) => l.startsWith("abort"))).toEqual([]);
  });

  it("keeps the same dialog budget across an OMP continuation", () => {
    const dialog = (id: number) => `${JSON.stringify({ type: "extension_ui_request", id: `d${id}`, method: "select" })}\n`;
    const { sent } = run([
      ...Array.from({ length: 6 }, (_, i) => dialog(i)),
      `${JSON.stringify({ type: "agent_end", willContinue: true, messages: [] })}\n`,
      ...Array.from({ length: 4 }, (_, i) => dialog(i + 6)),
      recorded,
    ]);
    expect(sent.filter((frame) => frame.type === "abort")).toEqual([{ type: "abort" }]);
  });

  it("stops the run without the recorded reason when it opens another dialog first, and never the next run (#495)", () => {
    const dialog = (id: number) => `${JSON.stringify({ type: "extension_ui_request", id: `d${id}`, method: "select" })}\n`;
    const dialogs = (n: number) => Array.from({ length: n }, (_, i) => dialog(i));
    const aborts = (chunks: string[]) => run(chunks).sent.filter((frame) => frame.type === "abort").length;
    expect(aborts(dialogs(10))).toBe(0);
    expect(aborts(dialogs(11))).toBe(1);
    // A late response is not a second abort; one that arrives after the run ended aborts nothing.
    expect(aborts([...dialogs(11), recorded])).toBe(1);
    expect(aborts([...dialogs(10), `${JSON.stringify({ type: "agent_end", messages: [] })}\n`, recorded])).toBe(0);
  });

  it("leaves fire-and-forget requests and other frames alone", () => {
    const { sent } = run([
      `${JSON.stringify({ type: "extension_ui_request", id: "n", method: "notify", message: "hi" })}\n`,
      `${JSON.stringify({ type: "extension_ui_request", id: "w", method: "setWidget", widgetKey: "x" })}\n`,
      // #316: every fire-and-forget method of pi and omp, and omp's cancel of an earlier request.
      ...["setStatus", "setTitle", "set_editor_text", "open_url", "cancel"].map((method) => `${JSON.stringify({ type: "extension_ui_request", id: `ff-${method}`, method, targetId: "f1" })}\n`),
      // A request without an id cannot be answered.
      `${JSON.stringify({ type: "extension_ui_request", method: "form", html: "<form></form>" })}\n`,
      `${JSON.stringify({ type: "tool_execution_end", text: "extension_ui_request select" })}\nnot json extension_ui_request\n`,
    ]);
    expect(sent).toEqual([]);
  });

  it("tells every member to escalate instead of opening a dialog", () => {
    const roster = [{ name: "orch", duty: "orchestrator", online: true, frontDoor: true }, { name: "dev", duty: "developer", online: true, access: "write" as const }];
    const text = renderTeamPlaybook({ team: "lab", channel: "lab", self: roster[1]!, orchestrator: "orch", roster });
    expect(text).toMatch(/Never ask through an interactive dialog tool \(such as ask_user_question\)/);
  });
});
