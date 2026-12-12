import type { ZodIssue } from "zod";

/**
 * #383/#391: one place that turns Zod's raw issue data into a body a person can read.
 *
 * The structured `issues` stay available for `--json` consumers, but the `message` is a single
 * line: schema paths and constraints, never the rejected input. Both the HTTP order endpoint and
 * the agent/peer RPC entry points use this, so the same bad body reads the same way everywhere.
 */
export function validationFailure(errors: readonly ZodIssue[]) {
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
