import { describe, expect, it } from "vitest";
import cafe from "@cafe/pi-extension";
import { isStrictTool, objectParams, paramKeys, strictTool, strictToolProblem, unknownParamsError } from "../packages/pi-extension/src/params.ts";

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
    const msg = unknownParamsError("cafe_ask", ["body", "parentOrderId", "parentThreadId"], { body: "x", parent_order_id: "O" });
    expect(msg).toContain("parent_order_id (did you mean parentOrderId?)");
    expect(msg).toContain("Nothing was sent");
    expect(unknownParamsError("cafe_ask", ["body"], { body: "x" })).toBeUndefined();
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

// #284: omp maps `typebox` to its own implementation; `Type.Object()` there returns a compiled schema
// with no `properties` (keys ir/hasSteps/…/run/$). Parameter names must not be read back from it.
// It is a function object (`(y) => o(y)`), as observed on omp 19.0.1.
const ompCompiled = () => Object.assign((y: unknown) => y, { ir: {}, hasSteps: false, clone() { return this; }, run() { return true; }, $: {} });

describe("cafe tool parameters on a runtime whose schema has no properties (#284)", () => {
  it("does not refuse real keys when the names cannot be known (never 'Known parameters: none')", async () => {
    expect(paramKeys(ompCompiled())).toBeUndefined();
    expect(unknownParamsError("cafe_ask", undefined, { body: "x" })).toBeUndefined();
    const tool = strictTool({ name: "probe", label: "probe", description: "", parameters: ompCompiled() as any, execute: async (_id: string, p: any) => ({ content: [{ type: "text", text: `ok ${p.word}` }] }) } as any);
    await expect((tool.execute as any)("x", { word: "hello" })).resolves.toMatchObject({ content: [{ text: "ok hello" }] });
    // A compiled schema is not given a JSON-schema flag it would not understand.
    expect((tool.parameters as any).additionalProperties).toBeUndefined();
    // …and the load-time self-check says so, for doctor / team status.
    expect(strictToolProblem([tool as any])).toBe("parameter names unknown on this runtime for probe");
  });

  it("keeps the names cafe wrote even when the runtime's schema object loses them", async () => {
    const schema = objectParams({ body: {} as any, parentOrderId: {} as any });
    // Simulate the runtime stripping `properties` from the object it holds.
    delete (schema as any).properties;
    // …and a function-shaped schema cafe recorded itself (omp's Type.Object result).
    const fnSchema = ompCompiled();
    expect(paramKeys(fnSchema)).toBeUndefined();
    expect(paramKeys(schema)).toEqual(["body", "parentOrderId"]);
    const tool = strictTool({ name: "cafe_ask", label: "", description: "", parameters: schema, execute: async () => ({ content: [] }) } as any);
    await expect((tool.execute as any)("x", { body: "x" })).resolves.toBeDefined();
    // A real misspelling is still refused, with the hint (#200 criterion 4 does not regress).
    await expect((tool.execute as any)("x", { body: "x", parent_order_id: "y" })).rejects.toThrow(/unknown parameter parent_order_id \(did you mean parentOrderId\?\)/);
    expect(strictToolProblem([tool as any])).toBeUndefined();
  });

  it("the real cafe tools are all wrapped and pass their own self-check", () => {
    const tools = registeredTools();
    // A cafe tool registered without strictTool would be invisible to the self-check and to #200.
    for (const t of tools.values()) expect(isStrictTool(t), t.name).toBe(true);
    expect(strictToolProblem([...tools.values()])).toBeUndefined();
    expect(paramKeys(tools.get("cafe_ask").parameters)).toContain("body");
    expect(paramKeys(tools.get("cafe_agents").parameters)).toEqual([]);
  });
});
