import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type, type TProperties, type TSchema } from "typebox";

/**
 * #200 criterion 4: a misspelled tool argument must fail, not vanish. A front door that wrote
 * `parent_order_id` got a child Thread with no parent link and spent two turns guessing why. The tool
 * schemas set `additionalProperties: false` (pi's validator then says "unknown field"); this check runs
 * again inside `execute` for a runtime whose validator lets extra keys through, and names the key the
 * caller most likely meant.
 *
 * #284: the parameter names come from the shape cafe wrote, never from the schema object the runtime
 * holds. omp maps the module name `typebox` to its own implementation, whose `Type.Object()` returns a
 * compiled schema (a function object) with no `properties`; reading names back from it refused every real key ("Known
 * parameters: none") and made cafe_ask/cafe_reply/cafe_result/cafe_decline unusable on omp.
 */
const fold = (k: string) => k.toLowerCase().replace(/[_\-\s]/g, "");

/** The parameter names each tool schema was built from, keyed by the schema object itself. */
const SHAPE_KEYS = new WeakMap<object, readonly string[]>();

/** `Type.Object(shape)` that remembers the names in `shape` whatever object the runtime returns. */
export function objectParams<T extends TProperties>(shape: T) {
  const schema = Type.Object(shape);
  SHAPE_KEYS.set(schema as object, Object.keys(shape));
  return schema;
}

/**
 * The parameter names of a tool schema: the shape cafe recorded, else a plain JSON schema's
 * `properties`, else `undefined` (unknown — the caller must not refuse anything on that basis).
 */
export function paramKeys(schema: unknown): readonly string[] | undefined {
  // omp's compiled schema is a function object (`(y) => o(y)` with ir/run/$ attached), not a plain object.
  if (!schema || (typeof schema !== "object" && typeof schema !== "function")) return undefined;
  const recorded = SHAPE_KEYS.get(schema);
  if (recorded) return recorded;
  const props = (schema as { properties?: unknown }).properties;
  return props && typeof props === "object" ? Object.keys(props) : undefined;
}

export function unknownParamsError(tool: string, known: readonly string[] | undefined, params: unknown): string | undefined {
  // Names unknown → leave the check to the runtime's own validator; never refuse a real key.
  if (!known || !params || typeof params !== "object") return undefined;
  const unknown = Object.keys(params).filter((k) => !known.includes(k));
  if (!unknown.length) return undefined;
  const parts = unknown.map((k) => {
    const guess = known.find((n) => fold(n) === fold(k));
    return guess ? `${k} (did you mean ${guess}?)` : k;
  });
  return `${tool}: unknown parameter${unknown.length > 1 ? "s" : ""} ${parts.join(", ")}. Nothing was sent. Known parameters: ${known.join(", ") || "none"}.`;
}

const STRICT_KEYS = Symbol.for("cafe.strictToolKeys");

/**
 * Wrap a tool definition: its schema refuses extra keys, and `execute` refuses them too (with a
 * "did you mean" hint) in case the runtime's validator does not.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- mirrors ToolDefinition's own default
export function strictTool<TParams extends TSchema, TDetails = unknown, TState = any>(def: ToolDefinition<TParams, TDetails, TState>): ToolDefinition<TParams, TDetails, TState> {
  const known = paramKeys(def.parameters);
  // Only a plain JSON object schema takes the flag; a runtime's compiled schema is left as it is.
  if ((def.parameters as { type?: unknown }).type === "object") (def.parameters as { additionalProperties?: boolean }).additionalProperties = false;
  const run = def.execute as (...args: unknown[]) => unknown;
  const execute = async (...args: unknown[]) => {
    const err = unknownParamsError(def.name, known, args[1]);
    if (err) throw new Error(err);
    return run.apply(def, args);
  };
  const tool = { ...def, execute } as ToolDefinition<TParams, TDetails, TState>;
  Object.defineProperty(tool, STRICT_KEYS, { value: known, enumerable: false });
  return tool;
}

/**
 * #284 criterion 4: a self-check run once at load. Each wrapped tool must know its own parameter
 * names and accept a call that uses all of them; otherwise the member's cafe tools are (partly)
 * unusable and registration says so, for `cafe doctor` and `cafe team status`.
 */
export function strictToolProblem(tools: readonly ToolDefinition<TSchema, unknown, unknown>[]): string | undefined {
  const problems: string[] = [];
  for (const t of tools) {
    if (!(STRICT_KEYS in t)) continue;
    const known = (t as unknown as Record<symbol, readonly string[] | undefined>)[STRICT_KEYS];
    if (!known) {
      problems.push(`${t.name}: parameter names unknown on this runtime`);
      continue;
    }
    const err = unknownParamsError(t.name, known, Object.fromEntries(known.map((k) => [k, true])));
    if (err) problems.push(err);
  }
  return problems.length ? problems.join("; ") : undefined;
}
