import { describe, expect, it } from "vitest";
import cafe from "@cafe/pi-extension";
import { unknownParamsError } from "../packages/pi-extension/src/params.ts";

// #200 criterion 4: a misspelled argument fails loudly instead of silently dropping the parent link.
function registeredTools() {
  const tools = new Map<string, any>();
  const api = {
    on: () => () => {},
    registerTool: (t: any) => void tools.set(t.name, t),
    registerCommand: () => {},
    registerMessageRenderer: () => {},
    sendMessage: () => {},
  };
  cafe(api as any);
  return tools;
}

describe("cafe tools refuse unknown parameters (#200)", () => {
  it("names the key, suggests the right spelling, and lists the known ones", () => {
    const msg = unknownParamsError("cafe_ask", { properties: { body: {}, parentOrderId: {}, parentThreadId: {} } }, { body: "x", parent_order_id: "O" });
    expect(msg).toContain("parent_order_id (did you mean parentOrderId?)");
    expect(msg).toContain("Nothing was sent");
    expect(unknownParamsError("cafe_ask", { properties: { body: {} } }, { body: "x" })).toBeUndefined();
  });

  it("marks every cafe tool schema strict and refuses before doing anything", async () => {
    const tools = registeredTools();
    expect([...tools.keys()].sort()).toEqual(["cafe_agents", "cafe_ask", "cafe_decline", "cafe_reply", "cafe_result"]);
    for (const t of tools.values()) expect(t.parameters.additionalProperties).toBe(false);
    // No client is connected: reaching the body would throw "not connected", not the parameter error.
    await expect(tools.get("cafe_ask").execute("x", { body: "hi", to: "dev", delegate: true, parent_order_id: "O", parent_thread_id: "T" }))
      .rejects.toThrow(/unknown parameters parent_order_id \(did you mean parentOrderId\?\), parent_thread_id \(did you mean parentThreadId\?\)/);
    await expect(tools.get("cafe_reply").execute("x", { text: "done", report_order_id: "O" })).rejects.toThrow(/did you mean reportOrderId/);
  });
});
