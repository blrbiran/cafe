import type { TargetState, ThreadEventBody, ThreadMeta, WaitingFor } from "./index.ts";
import { agentKey } from "./names.ts";
import { isOpenStatus } from "./status.ts";

// What a Thread or an event says, as plain functions. The Web page loads this module, so it must not
// import a schema at run time: that brings all of Zod into the page.

/** Duty matching is case/whitespace insensitive everywhere (v4-13 §7); `.cafe` normalizes on read,
 * but ad-hoc teams and hand-built records must not have a second, exact-match rule (#116). */
export function isOrchestratorDuty(duty: string | undefined): boolean {
  return (duty ?? "").trim().toLowerCase() === "orchestrator";
}

/** OMP handles cancellation of its own built-in ask, not a prompt belonging to other work. */
export function isAbortableOrderPrompt(waiting: Pick<WaitingFor, "kind" | "threadId" | "orderId">, threadId: string, orderId: string | undefined): boolean {
  return !!orderId && waiting.kind === "ask" && waiting.threadId === threadId && waiting.orderId === orderId;
}

/**
 * Round 165: the one rule for "an agent says it asks for someone, and nobody accountable vouches for
 * it". An authenticated Agent or the Home's own person sending it is not a claim to warn about.
 */
export function relayUnverified(o: { origin?: string; via?: unknown; provenanceVerified?: boolean; personSent?: true }): boolean {
  return (o.origin === "agent" || !!o.via) && o.provenanceVerified !== true && !o.personSent;
}

/** #274: how much of a child's conclusion a `subthread.closed` event carries. */
export const SUBTHREAD_REPLY_CHARS = 600;

export function orderReplyView(event: ThreadEventBody): Extract<ThreadEventBody, { type: "order.replied" }> | undefined {
  if (event.type === "order.replied") return event.auditOnly || event.awaitingOwner ? undefined : event;
  // #319 v17 §3.B: a stored `order.final-accepted` may name its answer instead of copying it; readers
  // are handed the hydrated event (`Store.hydrate`), so `text` is present wherever this view is kept.
  if (event.type === "order.final-accepted") return { type: "order.replied", agentId: event.agentId, assignmentId: event.assignmentId, final: true, text: event.text ?? "", attachments: event.attachments, ...(event.resultPending ? { resultPending: true as const } : {}) };
  if (event.type !== "order.overridden") return undefined;
  return { type: "order.replied", agentId: event.targetAgentId, text: event.text, final: event.final, source: "operator", attachments: event.attachments };
}

/**
 * Every Agent a Thread was given to or that asked in it, by `agentKey`: whatever became of it, in any
 * turn (Round 198, #569). The store's index and the Web's list both use it. A person is no Agent: a
 * question from a Codex shell is `codex@host`, like an Agent of that name.
 */
export function threadAgents(meta: Pick<ThreadMeta, "from" | "origin" | "via"> & Parameters<typeof recordedAddresses>[0]): string[] {
  const asker = askingAgent(meta);
  return [...new Set([...recordedAddresses(meta).values(), ...(asker ? [asker.address] : [])].map(agentKey))];
}

/** The Agent that asked: the sender, or the one whose shell ran `cafe ask` (`via`). Nothing when a person did. */
export function askingAgent(o: { from: { id: string; address: string }; origin?: string | undefined; via?: { id?: string | undefined; address: string } | undefined }): { id: string; address: string } | undefined {
  if (o.origin === "agent" && o.via?.id) return { id: o.via.id, address: o.via.address };
  return o.from?.id && o.from.address && !isPersonId(o.from.id) ? o.from : undefined;
}

/** Whether an asker is a person's surface (CLI, Web) and not a registered Agent. */
export function isPersonId(id: string): boolean {
  return id.startsWith("cli:");
}

const working = (t: { state: TargetState; startedAt?: number }) => t.state === "acked" && t.startedAt !== undefined;

/** Round 194: somebody works on the latest Order, or has answered it. A candidate that gave up does not count. */
export function hasStarted(meta: Pick<ThreadMeta, "targetStates">): boolean {
  return (meta.targetStates ?? []).some((t) => working(t) || t.state === "replied" || t.state === "overridden");
}

/**
 * Round 194: the latest Order waits in its member's queue and starts by itself. The one rule, for every
 * runtime. Only an Order for one member: a fan-out or a Notice ends after a short window, started or not.
 */
export function isQueued(meta: Pick<ThreadMeta, "status"> & Partial<Pick<ThreadMeta, "kind" | "mode" | "targetStates">>): boolean {
  return isOpenStatus(meta.status) && meta.kind !== "notice" && meta.mode === "unicast" &&
    !!meta.targetStates?.some((t) => t.state === "acked") && !hasStarted(meta);
}

/** The conversation state a reader sees and can filter by, distinct from the underlying Order state. */
export function shownStatus(meta: Pick<ThreadMeta, "status"> & Partial<Pick<ThreadMeta, "kind" | "mode" | "targetStates" | "taskStatus" | "taskStop">>): ThreadMeta["status"] | "queued" | NonNullable<ThreadMeta["taskStatus"]> {
  if (isQueued(meta)) return "queued";
  return meta.taskStop ? meta.status : meta.taskStatus ?? meta.status;
}

/**
 * Who has the latest Order while it is open: whoever accepted it (it may have gone to the next
 * candidate), else the targets that have not answered. The one rule for the lists and the pages.
 */
export function holders(meta: Pick<ThreadMeta, "targets" | "targetStates">): string[] {
  const states = meta.targetStates ?? [];
  const accepted = states.filter((t) => t.state === "acked").map((t) => t.agentId);
  if (accepted.length) return accepted;
  const waiting = meta.targets.filter((id) => (states.find((t) => t.agentId === id)?.state ?? "pending") === "pending");
  return waiting.length ? waiting : meta.targets;
}

/** Round 194: when work on the latest Order began (the one at work now, else whoever answered). */
export function workStartedAt(meta: Pick<ThreadMeta, "targetStates">): number | undefined {
  const at = (meta.targetStates ?? []).filter((t) => t.startedAt !== undefined && t.state !== "declined" && t.state !== "failed").map((t) => t.startedAt!);
  return at.length ? Math.min(...at) : undefined;
}

/** Round 194: the turns a reader sees; a request that was edited before it started is one, not two. */
export function shownTurns(meta: Pick<ThreadMeta, "turns" | "editedTurns">): number {
  return meta.turns - (meta.editedTurns ?? 0);
}

/** A committed answer can be visible before the Thread's turn counter catches up. */
export function clarificationProgress(t: Pick<ThreadMeta, "clarification"> & Partial<Pick<ThreadMeta, "turns">>): "awaiting" | "accepted" | "expired" | undefined {
  const q = t.clarification;
  if (!q) return undefined;
  if (q.state === "accepted" || (t.turns ?? 1) > 1) return "accepted";
  return q.state ?? "awaiting";
}

/**
 * r56: every Agent address a Thread recorded (target states, replies, declines, a follow-up's answer,
 * r57: and earlier turns), by Agent ID. Display code falls back to it when the Agent is no longer in the registry.
 */
export function recordedAddresses(meta: Pick<ThreadMeta, "replies" | "declines"> & Partial<Pick<ThreadMeta, "targetStates" | "followupOutcome" | "earlierAddresses">>): Map<string, string> {
  const out = new Map<string, string>();
  const put = (id: string | undefined, address: string | undefined) => { if (id && address && !out.has(id)) out.set(id, address); };
  for (const s of meta.targetStates ?? []) put(s.agentId, s.address);
  for (const r of meta.replies ?? []) put(r.agentId, r.address);
  for (const d of meta.declines ?? []) put(d.agentId, d.address);
  if (meta.followupOutcome) put(meta.followupOutcome.answer.agentId, meta.followupOutcome.answer.address);
  for (const e of meta.earlierAddresses ?? []) put(e.agentId, e.address);
  return out;
}
