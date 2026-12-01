import type { ThreadMeta } from "@cafe/protocol";

/**
 * #176: one line for `cafe thread` saying what happened to the work: a front door that delegated
 * (and how much) or finished alone, or how many sub-tasks any other Thread spawned.
 */
export function delegationLine(meta: Pick<ThreadMeta, "delegationTarget" | "delegatedChildren">): string | undefined {
  const n = meta.delegatedChildren ?? 0;
  const tasks = `${n} sub-task${n === 1 ? "" : "s"}`;
  if (meta.delegationTarget === "delegated") return `front door: delegated ${tasks} (cafe thread <id> --children)`;
  if (meta.delegationTarget === "self") return "front door: finished it alone (no sub-tasks)";
  return n > 0 ? `sub-tasks: ${n} (cafe thread <id> --children)` : undefined;
}
