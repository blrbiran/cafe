import type { AgentRecord, ThreadMeta } from "@cafe/protocol";

type ClarificationRow = Pick<ThreadMeta, "clarification" | "status"> & Partial<Pick<ThreadMeta, "turns">>;

export function clarificationIsPending(t: ClarificationRow): boolean {
  const q = t.clarification;
  return !!q && (t.turns ?? 1) === 1 && (q.state === undefined || q.state === "awaiting");
}

export function clarificationLabel(t: ClarificationRow): string | undefined {
  const q = t.clarification;
  if (!q) return undefined;
  if (q.state === "expired") return q.expiredReason === "parent_cancelled" ? "withdrawn: the task was cancelled" : "expired: the asker is offline";
  if (clarificationIsPending(t)) return "needs your answer";
  return q.acknowledged ? "answer received" : t.status === "failed" ? "answer delivery failed" : "answer accepted";
}

export function clarificationAnswerHint(t: ThreadMeta): string | undefined {
  if (!t.parentThreadId || !clarificationIsPending(t)) return undefined;
  return `cafe answer ${t.parentThreadId} ${t.threadId} '<answer>'`;
}

/** The clock label for a list row (`cafe threads`). */
const when = (t: Pick<ThreadMeta, "createdAt" | "closedAt">, time: (at: number) => string): string =>
  t.closedAt === undefined ? `created ${time(t.createdAt)}` : `closed ${time(t.closedAt)}`;

/**
 * One `cafe threads` row (#143). A Notice is fire-and-forget: delivery is the outcome, so it is
 * labelled as a notice rather than left to read like an unanswered question.
 */
export function formatThreadRow(
  t: Pick<ThreadMeta, "threadId" | "status" | "kind" | "createdAt" | "closedAt" | "channel" | "from" | "targets" | "summary"> & Partial<Pick<ThreadMeta, "mirror" | "turns" | "clarification">>,
  agents: Map<string, AgentRecord>,
  time: (at: number) => string = defaultTime,
): string {
  const channel = (t.channel ?? "default") === "default" ? "" : `#${t.channel} `;
  const targets = t.targets.map((id) => agents.get(id)?.address ?? id).join(",") || "-";
  const kind = t.kind === "notice" ? "notice " : "";
  const status = clarificationLabel(t) ?? t.status;
  return `${kind}${status.padEnd(9)} ${t.threadId}  ${when(t, time)}  ${channel}${t.from.address} → ${targets}  ${t.summary.replace(/\s+/g, " ").slice(0, 60)}${t.mirror ? `  [${mirrorText(t.mirror)}]` : ""}`;
}

/** v4-20: a copy of another Host's open Order, in plain words. */
export function mirrorText(m: NonNullable<ThreadMeta["mirror"]>): string {
  const day = (at: number) => new Date(at).toISOString().slice(0, 10);
  return m.state === "set_aside"
    ? `set aside on ${day(m.setAsideAt ?? m.since)} (owner ${m.owner} unreachable)`
    : `waiting on ${m.owner} (${m.forgotten ? "removed from the network" : `last seen ${new Date(m.since).toISOString().slice(0, 16).replace("T", " ")}`}); a copy, not counted as in progress`;
}

function defaultTime(at: number): string {
  return new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}