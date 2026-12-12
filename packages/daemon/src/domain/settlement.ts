import type { OrderKind } from "@cafe/protocol";

type Target = "pending" | "acked" | "done" | "failed";

export function isPendingTarget(state: Target): boolean {
  return state === "pending" || state === "acked";
}

export function hasPendingTarget(states: Iterable<Target>): boolean {
  for (const state of states) if (isPendingTarget(state)) return true;
  return false;
}

/** After a target transition. A notice sent to nobody still waits for its deadline. */
export function settledStatus(kind: OrderKind, targets: ReadonlyMap<string, Target>, replied: boolean): "done" | "failed" | undefined {
  if (hasPendingTarget(targets.values())) return undefined;
  if (kind === "notice") return targets.size ? "done" : undefined;
  return replied ? "done" : "failed";
}
