import type { AgentRecord } from "@cafe/protocol";

/**
 * E2 (#293): one interpretation of the live work state of an Agent, shared by the CLI, the Web, the
 * observer digest and the router. The inputs are the live `AgentRecord` fields; the durable Thread
 * status is passed explicitly because a registry row and a journal row can disagree after a close.
 *
 * A `waitingFor` is runtime-reported evidence (v4-25), never inferred from silence. `stale` says the
 * live record still claims work on a Thread that has since closed; it carries only the claim, so a
 * stale record can never point a consumer at a closed Order.
 */
export type WorkState =
  | { kind: "idle" }
  | { kind: "working"; threadId?: string; orderId?: string; unboundPrompt?: AgentRecord["waitingFor"] }
  | { kind: "waiting-input"; waiting: NonNullable<AgentRecord["waitingFor"]>; threadId: string; orderId: string }
  | { kind: "stale"; claim: "working" | "waiting-input" };

type LiveState = Pick<AgentRecord, "status" | "activeOrders" | "activeThreadId" | "activeOrderId" | "waitingFor">;

/** The Agent's current binding: the newest active Order, else the legacy single pair. */
function binding(agent: LiveState): { threadId?: string; orderId?: string } {
  if (agent.activeOrders?.length) {
    const last = agent.activeOrders[agent.activeOrders.length - 1]!;
    return { threadId: last.threadId, orderId: last.orderId };
  }
  return {
    ...(agent.activeThreadId ? { threadId: agent.activeThreadId } : {}),
    ...(agent.activeOrderId ? { orderId: agent.activeOrderId } : {}),
  };
}

function matches(waiting: NonNullable<AgentRecord["waitingFor"]>, thread: { threadId: string; orderId: string }): boolean {
  return waiting.threadId === thread.threadId && waiting.orderId === thread.orderId;
}

export function projectWorkState(
  agent: LiveState,
  thread?: { threadId: string; orderId: string; open: boolean },
): WorkState {
  // An offline record makes no live claim: a cached waitingFor must not outlive the session.
  if (agent.status === "offline") return { kind: "idle" };
  const waiting = agent.waitingFor;
  const bound = waiting !== undefined && !!waiting.threadId && !!waiting.orderId;

  if (agent.status === "busy" && bound) {
    if (!thread) return { kind: "waiting-input", waiting, threadId: waiting.threadId!, orderId: waiting.orderId! };
    if (thread.open && matches(waiting, thread)) {
      return { kind: "waiting-input", waiting, threadId: thread.threadId, orderId: thread.orderId };
    }
    if (!thread.open && matches(waiting, thread)) return { kind: "stale", claim: "waiting-input" };
  }

  if (agent.status === "busy") {
    const current = binding(agent);
    if (thread && !thread.open) {
      const namesThread = current.threadId === thread.threadId && current.orderId === thread.orderId;
      return namesThread ? { kind: "stale", claim: "working" } : { kind: "working", ...current };
    }
    return {
      kind: "working",
      ...current,
      ...(waiting && !bound ? { unboundPrompt: waiting } : {}),
    };
  }

  return { kind: "idle" };
}
