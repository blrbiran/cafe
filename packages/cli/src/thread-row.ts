import { clock } from "./clock.ts";
import { addressOn, clarificationProgress, holders, isOpenStatus, isQueued, shownStatus, taskStopReasonText, type AgentRecord, type TaskStopView, type ThreadMeta } from "@cafe/protocol";

type ClarificationRow = Pick<ThreadMeta, "clarification" | "status"> & Partial<Pick<ThreadMeta, "turns">>;

export function clarificationLabel(t: ClarificationRow): string | undefined {
  const q = t.clarification;
  if (!q) return undefined;
  const progress = clarificationProgress(t);
  if (progress === "expired") {
    if (q.expiredReason === "parent_cancelled") return "withdrawn: the task was cancelled";
    if (q.expiredReason === "parent_deleted") return "expired: the parent record was deleted here";
    return "expired: the asker is offline";
  }
  if (progress === "awaiting") return "needs your answer";
  return q.acknowledged ? "answer received" : t.status === "failed" ? "answer delivery failed" : "answer accepted";
}

/** #397: the line a parent shows while linked questions wait for this person's answer. */
export function openQuestionsLine(t: Pick<ThreadMeta, "threadId" | "openQuestions">): string | undefined {
  const n = t.openQuestions;
  if (!n) return undefined;
  return `${n === 1 ? "1 question needs" : `${n} questions need`} your answer: cafe thread ${t.threadId} --children`;
}

export function clarificationAnswerHint(t: ThreadMeta): string | undefined {
  if (!t.parentThreadId || clarificationProgress(t) !== "awaiting") return undefined;
  return `cafe answer ${t.parentThreadId} ${t.threadId} '<answer>'`;
}

/** #554: the line `cafe thread` shows while the request waits in its member's queue. */
export function queuedLine(t: Pick<ThreadMeta, "status" | "targets"> & Partial<Pick<ThreadMeta, "kind" | "mode" | "targetStates">>, address: (agentId: string) => string | undefined): string | undefined {
  if (!isQueued(t)) return undefined;
  const who = holders(t).map((id) => address(id) ?? "its member").join(", ");
  return `queued: starts by itself when ${who} finishes its current work`;
}

/** The clock label for a list row (`cafe threads`). */
const when = (t: Pick<ThreadMeta, "createdAt" | "closedAt">, time: (at: number) => string): string =>
  t.closedAt === undefined ? `created ${time(t.createdAt)}` : `closed ${time(t.closedAt)}`;

/**
 * One `cafe threads` row (#143). A Notice is fire-and-forget: delivery is the outcome, so it is
 * labelled as a notice rather than left to read like an unanswered question.
 */
export function formatThreadRow(
  t: Pick<ThreadMeta, "threadId" | "status" | "kind" | "createdAt" | "closedAt" | "channel" | "from" | "targets" | "summary"> & Partial<Pick<ThreadMeta, "mirror" | "mode" | "turns" | "clarification" | "openQuestions" | "taskStop" | "replies" | "declines" | "targetStates" | "taskStatus" | "followupOutcome" | "earlierAddresses" | "to">>,
  agents: Map<string, AgentRecord>,
  time: (at: number) => string = defaultTime,
): string {
  const channel = (t.channel ?? "default") === "default" ? "" : `#${t.channel} `;
  // Round 165/#451: an agent that has since gone offline is named by the address the Thread recorded, never its internal ID.
  const address = addressOn({ ...t, replies: t.replies ?? [], declines: t.declines ?? [] }, (id) => agents.get(id)?.address);
  const known = (id: string) => address(id) ?? "an agent no longer online";
  // Round 166: no target on a closed Thread means nobody got it; on an open one routing has not chosen yet.
  // Walkthrough P3-2: a question sent to a name still names it, so a typo does not read as "nobody".
  const targets = [...new Set((isOpenStatus(t.status) ? holders(t) : t.targets).map(known))].join(",") || (isOpenStatus(t.status) ? "(choosing)" : t.to ? `${t.to} (not delivered)` : "nobody");
  const kind = t.kind === "notice" ? "notice " : "";
  const stop = t.taskStop ? (t.taskStop.state === "stopped" ? "stopped" : t.taskStop.state === "stopping" ? "stopping" : "stop unconfirmed") : undefined;
  const status = clarificationLabel(t) ?? (t.openQuestions ? "needs your answer" : shownStatus(t));
  return `${kind}${status.padEnd(9)} ${t.threadId}  ${when(t, time)}  ${channel}${t.from.address} → ${targets}  ${t.summary.replace(/\s+/g, " ").slice(0, 60)}${stop ? `  [task: ${stop}]` : ""}${t.mirror ? `  [${mirrorText(t.mirror)}]` : ""}`;
}

/** v4-20: a copy of another Host's open Order, in plain words. */
export function mirrorText(m: NonNullable<ThreadMeta["mirror"]>): string {
  const day = (at: number) => new Date(at).toISOString().slice(0, 10);
  return m.state === "set_aside"
    ? `set aside on ${day(m.setAsideAt ?? m.since)} (owner ${m.owner} unreachable)`
    : `waiting on ${m.owner} (${m.forgotten ? "removed from the network" : `last seen ${new Date(m.since).toISOString().slice(0, 16).replace("T", " ")}`}); a copy, not counted as in progress`;
}

const defaultTime = (at: number): string => clock(at);

/**
 * Put a time on one rendered event line (\`cafe thread\`, \`cafe tail\`). A \`## speaker\` heading
 * carries it after the heading; any other line starts with it. A leading blank line stays first,
 * so the stamp never sits alone on an empty line (a follow-up opens with one).
 */
export function stampLine(line: string, stamp: string, separator = "  "): string {
  const lead = /^\n*/.exec(line)![0];
  const body = line.slice(lead.length);
  if (!body.startsWith("## ")) return `${lead}${stamp}${separator}${body}`;
  const end = body.indexOf("\n");
  return end < 0 ? `${lead}${body}  · ${stamp}` : `${lead}${body.slice(0, end)}  · ${stamp}${body.slice(end)}`;
}
/** #410: what `cafe stop` (and a stopped Thread) says, in plain words. */
export function taskStopLines(threadId: string, view: Pick<TaskStopView, "state" | "reasons">): string[] {
  const head = view.state === "stopped" ? `stopped the task in ${threadId}: nothing of it is running and nothing new will start`
    : view.state === "stopping" ? `stopping the task in ${threadId}…`
      : `stop requested for the task in ${threadId}; nothing new will start, but Cafe cannot confirm everything stopped:`;
  return [head, ...view.reasons.map((r) => `  ${taskStopReasonText(r)}`)];
}
