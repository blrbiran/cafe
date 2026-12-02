import { describe, expect, it } from "vitest";
import { renderTeamPlaybook } from "@cafe/protocol";
import { RpcDialogCanceller } from "../packages/daemon/src/rpc-ui.ts";

// #293: a headless RPC worker's dialog used to wait forever (heartbeats kept the Order alive).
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
    expect(sent).toEqual(["a1", "a2", "a3", "a4"].map((id) => ({ type: "extension_ui_response", id, cancelled: true })));
    expect(notes).toEqual(["select:[A or B] Pick", "confirm:Go?", "input:Name", "editor:Edit"]);
  });

  it("leaves fire-and-forget requests and other frames alone", () => {
    const { sent } = run([
      `${JSON.stringify({ type: "extension_ui_request", id: "n", method: "notify", message: "hi" })}\n`,
      `${JSON.stringify({ type: "extension_ui_request", id: "w", method: "setWidget", widgetKey: "x" })}\n`,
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
