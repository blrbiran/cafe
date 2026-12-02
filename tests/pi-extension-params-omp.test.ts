import { describe, expect, it, vi } from "vitest";

// #284: on omp the module name `typebox` resolves to omp's own implementation, whose Type.Object()
// returns a compiled function object with no `properties` (observed on omp 19.0.1). Reproduce that
// here so the real fix path (objectParams → strictTool) is exercised, not a hand-made schema.
vi.mock("typebox", async (importOriginal) => {
  const real = await importOriginal<typeof import("typebox")>();
  const compiled = () => Object.assign((y: unknown) => y, { ir: {}, hasSteps: false, run() { return true; }, $: {} });
  return { ...real, Type: { ...real.Type, Object: () => compiled() } };
});

describe("cafe tools under an omp-style Type.Object (#284)", () => {
  it("accepts real keys, still refuses a misspelling, and reports no problem", async () => {
    const { objectParams, paramKeys, strictTool, strictToolProblem } = await import("../packages/pi-extension/src/params.ts");
    const schema = objectParams({ body: {} as any, parentOrderId: {} as any });
    expect(typeof schema).toBe("function");
    expect((schema as any).properties).toBeUndefined();
    expect(paramKeys(schema)).toEqual(["body", "parentOrderId"]);
    const tool = strictTool({ name: "cafe_ask", label: "", description: "", parameters: schema, execute: async (_id: string, p: any) => ({ content: [{ type: "text", text: p.body }] }) } as any);
    await expect((tool.execute as any)("x", { body: "hi" })).resolves.toMatchObject({ content: [{ text: "hi" }] });
    await expect((tool.execute as any)("x", { body: "hi", parent_order_id: "O" })).rejects.toThrow(/unknown parameter parent_order_id \(did you mean parentOrderId\?\)/);
    expect(strictToolProblem([tool])).toBeUndefined();
  });

  it("the extension's own tools take their parameters", async () => {
    const { default: cafe } = await import("@cafe/pi-extension");
    const tools = new Map<string, any>();
    cafe({ on: () => () => {}, registerTool: (t: any) => void tools.set(t.name, t), registerCommand: () => {}, registerMessageRenderer: () => {}, sendMessage: () => {} } as any);
    // No daemon: a call that passes the parameter check fails with "not connected", never "unknown parameter".
    await expect(tools.get("cafe_ask").execute("x", { body: "hi", to: "dev" })).rejects.toThrow(/not connected/);
    await expect(tools.get("cafe_reply").execute("x", { text: "t", finalResult: true })).rejects.not.toThrow(/unknown parameter/);
    await expect(tools.get("cafe_ask").execute("x", { body: "hi", parent_order_id: "O" })).rejects.toThrow(/did you mean parentOrderId/);
  });
});
