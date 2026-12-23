import type { ZodIssue, ZodTypeAny } from "zod";
import { didYouMean } from "./suggest.ts";

/** The fields of an object schema, through `optional`, `default` and refinements. */
export function shapeOf(type: unknown): Record<string, unknown> | undefined {
  let t: any = type;
  for (let i = 0; i < 5 && t; i++) {
    const shape = t._def?.shape;
    if (shape) return typeof shape === "function" ? shape() : shape;
    t = t._def?.innerType ?? t._def?.schema;
  }
  return undefined;
}

function schemaAt(root: ZodTypeAny, path: readonly (string | number)[]): unknown {
  let t: any = root;
  for (const part of path) {
    if (typeof part === "string") { t = shapeOf(t)?.[part]; continue; }
    while (t && !t._def?.type?._def) t = t._def?.innerType ?? t._def?.schema;
    t = t?._def.type;
  }
  return t;
}

/** Zod reports one issue for all unknown keys of an object; a person needs one per key, with its name in the path. */
function perField(issue: ZodIssue, schema?: ZodTypeAny): ZodIssue[] {
  if (issue.code !== "unrecognized_keys") return [issue];
  const known = schema ? Object.keys(shapeOf(schemaAt(schema, issue.path)) ?? {}) : [];
  return issue.keys.map((key) => ({ ...issue, keys: [key], path: [...issue.path, key], message: `unknown field${didYouMean(key, known, { prefix: true })}` }));
}

/**
 * #383/#391: one place that turns Zod's raw issue data into a body a person can read.
 *
 * The structured `issues` stay available for `--json` consumers, but the `message` is a single
 * line: schema paths and constraints, never the rejected input. Both the HTTP order endpoint and
 * the agent/peer RPC entry points use this, so the same bad body reads the same way everywhere. `schema` lets an unknown
 * field name the known one it is close to.
 */
export function validationFailure(raw: readonly ZodIssue[], schema?: ZodTypeAny) {
  const errors = raw.flatMap((issue) => perField(issue, schema));
  const issues = errors.slice(0, 8).map((issue) => ({
    path: inlineValidationText(issue.path.join(".") || "(root)", 80),
    code: issue.code,
    // Zod's default enum message includes the rejected input. The schema's options suffice.
    message: inlineValidationText(issue.code === "invalid_enum_value"
      ? `Expected ${issue.options.map((option) => `'${option}'`).join(" | ")}`
      : issue.message, 200),
  }));
  const more = errors.length - issues.length;
  const suffix = more > 0 ? `; and ${more} more issue${more === 1 ? "" : "s"}` : "";
  const line = issues.map(({ path, message }) => `${path}: ${message}`).join("; ");
  return { message: `${inlineValidationText(line, 512 - suffix.length)}${suffix}`, issues };
}

/** Keep validation text on one line and within the response budget. */
function inlineValidationText(value: string, max: number): string {
  const text = value.replace(/[\s\u0000-\u001f\u007f]+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}
