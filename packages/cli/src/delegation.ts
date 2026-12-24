import type { ThreadMeta } from "@cafe/protocol";
import { isOpenStatus } from "@cafe/protocol/status";

/**
 * #176: one line for `cafe thread` saying what happened to the work: a front door that delegated
 * (and how much) or finished alone, or how many sub-tasks any other Thread spawned.
 */
export function delegationLine(meta: Pick<ThreadMeta, "delegationTarget" | "delegatedChildren"> & { status?: ThreadMeta["status"] }): string | undefined {
  const n = meta.delegatedChildren ?? 0;
  const tasks = `${n} sub-task${n === 1 ? "" : "s"}`;
  if (meta.delegationTarget === "delegated") return `front door: delegated ${tasks} (cafe thread <id> --children)`;
  // r57: "self" only means no sub-task so far; while the Order runs the front door may still delegate.
  // Round 192: and an Order that failed was finished by nobody.
  if (meta.delegationTarget === "self") {
    if (isOpenStatus(meta.status)) return "front door: no sub-tasks so far";
    return meta.status === undefined || meta.status === "done" ? "front door: finished it alone (no sub-tasks)" : undefined;
  }
  return n > 0 ? `sub-tasks: ${n} (cafe thread <id> --children)` : undefined;
}
