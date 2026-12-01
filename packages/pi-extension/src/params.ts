import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { TSchema } from "typebox";

/**
 * #200 criterion 4: a misspelled tool argument must fail, not vanish. A front door that wrote
 * `parent_order_id` got a child Thread with no parent link and spent two turns guessing why. The tool
 * schemas set `additionalProperties: false` (pi's validator then says "unknown field"); this check runs
 * again inside `execute` for a runtime whose validator lets extra keys through, and names the key the
 * caller most likely meant.
 */
const fold = (k: string) => k.toLowerCase().replace(/[_\-\s]/g, "");

export function unknownParamsError(tool: string, schema: { properties?: Record<string, unknown> }, params: unknown): string | undefined {
  if (!params || typeof params !== "object") return undefined;
  const known = Object.keys(schema.properties ?? {});
  const unknown = Object.keys(params).filter((k) => !known.includes(k));
  if (!unknown.length) return undefined;
  const parts = unknown.map((k) => {
    const guess = known.find((n) => fold(n) === fold(k));
    return guess ? `${k} (did you mean ${guess}?)` : k;
  });
  return `${tool}: unknown parameter${unknown.length > 1 ? "s" : ""} ${parts.join(", ")}. Nothing was sent. Known parameters: ${known.join(", ") || "none"}.`;
}

/**
 * Wrap a tool definition: its schema refuses extra keys, and `execute` refuses them too (with a
 * "did you mean" hint) in case the runtime's validator does not.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- mirrors ToolDefinition's own default
export function strictTool<TParams extends TSchema, TDetails = unknown, TState = any>(def: ToolDefinition<TParams, TDetails, TState>): ToolDefinition<TParams, TDetails, TState> {
  (def.parameters as { additionalProperties?: boolean }).additionalProperties = false;
  const run = def.execute as (...args: unknown[]) => unknown;
  const execute = async (...args: unknown[]) => {
    const err = unknownParamsError(def.name, def.parameters as { properties?: Record<string, unknown> }, args[1]);
    if (err) throw new Error(err);
    return run.apply(def, args);
  };
  return { ...def, execute } as ToolDefinition<TParams, TDetails, TState>;
}
