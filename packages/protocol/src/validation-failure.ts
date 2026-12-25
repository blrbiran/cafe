import type { core, ZodType } from "zod";
import { didYouMean } from "./suggest.ts";

/** The fields of an object schema, through `optional`, `default` and refinements. */
export function shapeOf(type: unknown): Record<string, unknown> | undefined {
  let t: any = type;
  for (let i = 0; i < 5 && t; i++) {
    if (t._def?.shape) return t._def.shape;
    t = t._def?.innerType;
  }
  return undefined;
}

function schemaAt(root: ZodType, path: readonly PropertyKey[]): unknown {
  let t: any = root;
  for (const part of path) {
    if (typeof part === "string") { t = shapeOf(t)?.[part]; continue; }
    while (t && !t._def?.element) t = t._def?.innerType;
    t = t?._def.element;
  }
  return t;
}

/** Zod reports one issue for all unknown keys of an object; a person needs one per key, with its name in the path. */
function perField(issue: core.$ZodIssue, schema?: ZodType): core.$ZodIssue[] {
  if (issue.code !== "unrecognized_keys") return [issue];
  const known = schema ? Object.keys(shapeOf(schemaAt(schema, issue.path)) ?? {}) : [];
  return issue.keys.map((key) => ({ ...issue, keys: [key], path: [...issue.path, key], message: `unknown field${didYouMean(key, known, { prefix: true })}` }));
}

const LIMITS: Record<string, string> = { ">": "more than", ">=": "at least", "<": "less than", "<=": "at most" };

/** What is wrong with one field, in words for a person and without the rejected input. */
export function issueText(issue: core.$ZodIssue): string {
  if (issue.code === "invalid_value") return `Expected ${issue.values.map((value) => `'${String(value)}'`).join(" | ")}`;
  if (issue.code === "invalid_type" && issue.message.endsWith("received undefined")) return "Required";
  if (issue.code === "invalid_type" && (issue.expected as string) === "int") return "Expected an integer";
  // Zod writes a limit as "Too small: expected number to be >0"; a limit with its own message stays as it is.
  return issue.message
    .replace(/^Too (?:small|big): expected \w+ to (be|have) ([<>]=?)/, (_, verb: string, sign: string) => `Must ${verb} ${LIMITS[sign]} `)
    .replace(/^Invalid input: expected record/, "Expected object")
    .replace(/^Invalid input: e/, "E");
}

/**
 * #383/#391: one place that turns Zod's raw issue data into a body a person can read.
 *
 * The structured `issues` stay available for `--json` consumers, but the `message` is a single
 * line: schema paths and constraints, never the rejected input. Both the HTTP order endpoint and
 * the agent/peer RPC entry points use this, so the same bad body reads the same way everywhere. `schema` lets an unknown
 * field name the known one it is close to.
 */
export function validationFailure(raw: readonly core.$ZodIssue[], schema?: ZodType) {
  // Zod also checks the length of a value of the wrong type; the type says it all.
  const wrongType = new Set<string>();
  const errors = raw.flatMap((issue) => perField(issue, schema)).filter((issue) => {
    const path = issue.path.join(".");
    if (wrongType.has(path)) return false;
    if (issue.code === "invalid_type") wrongType.add(path);
    return true;
  });
  const issues = errors.slice(0, 8).map((issue) => ({
    path: inlineValidationText(issue.path.join(".") || "(root)", 80),
    code: issue.code,
    message: inlineValidationText(issueText(issue), 200),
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
